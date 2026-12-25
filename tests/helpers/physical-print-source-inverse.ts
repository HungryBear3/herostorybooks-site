/**
 * Exact inverse of the approved physical-print evidence delta
 * (ad6aed4d over main 5b764372).
 *
 * This is the outermost layer over the historical source proofs. It accepts only
 * the complete approved bytes of three files, undoes each approved hunk at its
 * exact line, and must yield the complete prior bytes. The older inverses then
 * run unchanged on those prior bytes. Other paths are returned untouched.
 *
 * Both identities are fixed literals, kept apart from the hunk tables: a caller
 * may inject an altered table, but can never inject a pin.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

export interface PhysicalPrintRule {
  readonly id: string;
  /** Zero-based line of the hunk in the approved file. */
  readonly line: number;
  /** Zero-based line of the hunk in the prior file. */
  readonly priorLine: number;
  /** Exact approved text; empty when the delta only removed text. */
  readonly candidate: string;
  /** Exact prior text; empty when the delta only added text. */
  readonly prior: string;
  /** Neighbouring approved lines, required when `candidate` is empty. */
  readonly anchor?: { readonly before: string; readonly after: string };
}

export const PHYSICAL_PRINT_PATHS = [
  'src/lib/orders.ts',
  'src/lib/fulfillment.ts',
  'src/lib/order-incident.ts',
] as const;
export type PhysicalPrintPath = (typeof PHYSICAL_PRINT_PATHS)[number];

export function isPhysicalPrintPath(path: string): path is PhysicalPrintPath {
  return (PHYSICAL_PRINT_PATHS as readonly string[]).includes(path);
}

export interface PhysicalPrintPins {
  readonly acceptedSha256: string;
  readonly priorSha256: string;
}

export const PHYSICAL_PRINT_PINS: Readonly<Record<PhysicalPrintPath, PhysicalPrintPins>> = Object.freeze({
  'src/lib/orders.ts': Object.freeze({
    acceptedSha256: '9989513d4783c72c7fb8e5d6493045c4839388bc16f683c60694a99c651e03ba',
    priorSha256: '34933af1b11ec4f540115e28848db8b0449a4dc754e50232de3c7a8c82334af8',
  }),
  'src/lib/fulfillment.ts': Object.freeze({
    acceptedSha256: '885972812be5e0018508098b06ebcc841626dafe329a9c1e6915423261aee1d3',
    priorSha256: 'ec160ce13d85d98137151c4c44422d3c2e8e8fdde741cc43cb58dc076f05d7c4',
  }),
  'src/lib/order-incident.ts': Object.freeze({
    acceptedSha256: '28b7c437753010f43876d371f277156a16a4f0bd7e67f14b6bffdc7fc6c10ba4',
    priorSha256: '045bfadd7bcce15f5df5cccdfa334600b3369e43da4ae71e1a97ee1089edc471',
  }),
});

// Every table is in descending line order, so undoing one hunk never moves the
// lines of the hunks still to be undone.

const ORDERS_RULES: readonly PhysicalPrintRule[] = [
  {
    id: 'orders-terminal-latch',
    line: 4895,
    priorLine: 4891,
    candidate: `        // Latch what the replaced error proved; the error text is not copied.
        ...(hasPrintAmbiguityError(current) ? { printLegacyAmbiguityObserved: true } : {}),
`,
    prior: '',
  },
  {
    id: 'orders-async-failure-latch',
    line: 4862,
    priorLine: 4859,
    candidate: `          ...(hasPrintAmbiguityError(current) ? { printLegacyAmbiguityObserved: true } : {}),
`,
    prior: '',
  },
  {
    id: 'orders-retry-caller-policy',
    line: 2899,
    priorLine: 2893,
    candidate: `      if (current.fulfillmentKickoffId) return { abort: null };
      // Caller policy runs last, on every CAS attempt, and can only refuse. It
      // gets a deep copy so nothing it mutates can reach the committed record.
      if (!eligible || eligible(structuredClone(current)) !== true) return { abort: null };
`,
    prior: `      if (
        current.fulfillmentKickoffId
        || current.printSubmissionAttemptedAt
        || current.printJobId
        || current.status === 'print_in_production'
        || current.status === 'shipped'
      ) return { abort: null };
`,
  },
  {
    id: 'orders-retry-physical-hold',
    line: 2891,
    priorLine: 2886,
    candidate: `      // Likewise intrinsic: refund claims and any physical print evidence hold.
      if (redispatchHold(current)) return { abort: null };
`,
    prior: `      if (!eligible || !eligible(current)) return { abort: null };
`,
  },
  {
    id: 'orders-latch-field',
    line: 772,
    priorLine: 771,
    candidate: `  /** Latched when a terminal payment write replaces an explicit print-ambiguity
   *  error that may be the only physical evidence. Says only that ambiguity was
   *  observed: never an attempt time, proof version or provider detail. */
  printLegacyAmbiguityObserved?: boolean | null;
`,
    prior: '',
  },
  {
    id: 'orders-incident-import',
    line: 42,
    priorLine: 42,
    candidate: `import { hasPrintAmbiguityError, redispatchHold } from './order-incident.ts';
`,
    prior: '',
  },
];

const FULFILLMENT_RULES: readonly PhysicalPrintRule[] = [
  {
    id: 'failure-record-missing',
    line: 1898,
    priorLine: 1870,
    candidate: `      // A record that disappeared cannot prove that nothing was submitted.
      { notFound: () => true },
`,
    prior: `      { notFound: () => null },
`,
  },
  {
    id: 'failure-commit-result',
    line: 1896,
    priorLine: 1868,
    candidate: `        return { commit: next, result: unreconciled };
`,
    prior: `        return { commit: next, result: next };
`,
  },
  {
    id: 'failure-status-decision',
    line: 1890,
    priorLine: 1862,
    candidate: `          fulfillmentStatus: unreconciled ? 'submitting_to_print' : 'failed_manual_review',
          fulfillmentLastError: unreconciled
`,
    prior: `          fulfillmentStatus: ambiguous ? 'submitting_to_print' : 'failed_manual_review',
          fulfillmentLastError: ambiguous
`,
  },
  {
    id: 'failure-detail-codes',
    line: 1885,
    priorLine: 1857,
    candidate: String.raw`        const detail = expedited || /^(?:Refusing print: (?:not_print_order|order_not_paid|order_refunded|refund_in_progress|print_already_submitted|print_submission_unreconciled|proof_not_ready|whole_book_not_approved|pages_not_accepted|incomplete_page_set|proof_unavailable|proof_stale|proof_ack_missing|proof_ack_stale|print_artifacts_missing|print_interior_stale|shipping_address_missing|shipping_contact_missing|order_not_found|submission_attempt_fence_failed)|print_job_binding_requires_reconciliation|Lulu (?:auth failed [1-5]\d\d|auth unavailable|API error [1-5]\d\d|print-job transport failed|print-job response unreadable|API success response missing print job id; outcome requires reconciliation))$/.test(message)
`,
    prior: String.raw`        const detail = expedited || /^(?:Refusing print: (?:not_print_order|order_not_paid|order_refunded|refund_in_progress|print_already_submitted|proof_not_ready|whole_book_not_approved|pages_not_accepted|incomplete_page_set|proof_unavailable|proof_stale|proof_ack_missing|proof_ack_stale|print_artifacts_missing|print_interior_stale|shipping_address_missing|shipping_contact_missing|order_not_found|submission_attempt_fence_failed)|print_job_binding_requires_reconciliation|Lulu (?:auth failed [1-5]\d\d|auth unavailable|API error [1-5]\d\d|print-job transport failed|print-job response unreadable|API success response missing print job id; outcome requires reconciliation))$/.test(message)
`,
  },
  {
    id: 'failure-evidence-preserved',
    line: 1876,
    priorLine: 1853,
    candidate: `          return { abort: unreconciled };
        }
        // Evidence without a recorded attempt, or an ambiguity error already on
        // the record, is kept exactly as its writer left it.
        if (unreconciled && (!hasPrintAttemptRecord(fresh) || hasPrintAmbiguityError(fresh))) {
          return { abort: true };
`,
    prior: `          return { abort: null };
`,
  },
  {
    id: 'failure-evidence-read',
    line: 1874,
    priorLine: 1852,
    candidate: `        const unreconciled = hasPriorPrintEvidence(fresh);
`,
    prior: '',
  },
  {
    id: 'failure-transaction-decision',
    line: 1868,
    priorLine: 1847,
    candidate: `    // Decided from the record inside the transaction, again on every CAS retry:
    // evidence that landed after the failure must not be relabelled as a
    // submission that never happened.
    const ambiguous = await withOrderTransaction<boolean>(
`,
    prior: `    const current = await getOrder(orderId, expedited ? { logFailures: false } : {});
    const ambiguous = Boolean(current?.printSubmissionAttemptedAt);
    await withOrderTransaction(
`,
  },
  {
    id: 'approval-job-identity',
    line: 1816,
    priorLine: 1795,
    candidate: `          hasPrintJobIdentity(order)
`,
    prior: `          order.printJobId
`,
  },
  {
    id: 'release-evidence-hold',
    line: 1132,
    priorLine: 1115,
    candidate: `  // Any other sign of an earlier submission or refund claim. The current
  // submitting_to_print claim is not evidence and is checked by status below.
  const evidenceHold = printReleaseEvidenceHold(order);
  if (evidenceHold) return evidenceHold;
`,
    prior: '',
  },
  {
    id: 'release-job-identity',
    line: 1129,
    priorLine: 1112,
    candidate: `  if (hasPrintJobIdentity(order) || order.status === 'print_in_production' || order.status === 'shipped') {
`,
    prior: `  if (order.printJobId || order.status === 'print_in_production' || order.status === 'shipped') {
`,
  },
  {
    id: 'retry-backoff-recheck',
    line: 703,
    priorLine: 698,
    candidate: `
      // The record may have changed during the backoff. Re-prove the claim and
      // every hold in a CAS before spending another generation attempt.
      const resumed = await claimedFulfillmentTransition(orderId, claimId, {});
      if (resumed === APPROVED_PROOF_IMMUTABLE) {
        await releaseApprovedFulfillmentClaim(orderId, claimId);
        return APPROVED_PROOF_IMMUTABLE;
      }
      if (!resumed) {
        console.warn(\`[fulfillment] orderId=\${orderId} held or reclaimed during backoff; stopping without another attempt\`);
        return;
      }
`,
    prior: '',
  },
  {
    id: 'retry-exhausted-hold',
    line: 680,
    priorLine: 677,
    candidate: `        // A hold or another owner kept the record: nothing moved, so no alert.
        if (!exhausted) return;
`,
    prior: '',
  },
  {
    id: 'retry-cleanup-hold',
    line: 658,
    priorLine: 656,
    candidate: `        // A null cleanup means a hold or another owner kept the record as it was.
        if (cleanup && stillPaid && current) {
`,
    prior: `        if (stillPaid && current) {
`,
  },
  {
    id: 'publish-fence-shared-predicate',
    line: 365,
    priorLine: 357,
    candidate: `  // The shared predicate also reads the wider physical evidence on the record.
  return redispatchHold(order) ? 'print_submission_in_progress' : null;
`,
    prior: `  return order.printSubmissionAttemptedAt
    || order.printJobId
    || order.fulfillmentStatus === 'submitting_to_print'
    || order.status === 'print_in_production'
    || order.status === 'shipped'
    || order.refundClaimId
    ? 'print_submission_in_progress'
    : null;
`,
  },
  {
    id: 'fulfillment-incident-import',
    line: 25,
    priorLine: 25,
    candidate: `import {
  hasPrintAmbiguityError,
  hasPrintAttemptRecord,
  hasPrintJobIdentity,
  hasPriorPrintEvidence,
  printReleaseEvidenceHold,
  redispatchHold,
} from './order-incident.ts';
`,
    prior: '',
  },
];

const INCIDENT_RULES: readonly PhysicalPrintRule[] = [
  {
    id: 'incident-detail-code',
    line: 482,
    priorLine: 379,
    candidate: `      detailCode: hasLegacyPrintAmbiguity(order) ? 'print_submission_ambiguous' : 'pre_post_fence_unreconciled',
`,
    prior: `      detailCode: errorCode === 'none' ? 'pre_post_fence_unreconciled' : errorCode,
`,
  },
  {
    id: 'incident-error-code-removed',
    line: 476,
    priorLine: 372,
    candidate: '',
    prior: `    const errorCode = safeErrorCode(order.fulfillmentLastError);
`,
    anchor: {
      before: `      : fallback.kind === 'ok' ? fallback.ms : Number.NaN;
`,
      after: `    return buildIncident({
`,
    },
  },
  {
    id: 'incident-physical-fingerprint',
    line: 362,
    priorLine: 267,
    candidate: `  // Physical identity is the submission attempt alone, so a refund, dispute or
  // replaced fulfillment error cannot make the same incident look new.
  if (incidentClass === 'print_submission_ambiguous') {
    return opaqueHash(JSON.stringify([
      incidentClass,
      order.printSubmissionAttemptedAt || ['legacy', order.fulfillmentKickoffAt ?? null],
      order.printSubmissionProofVersion ?? null,
    ]));
  }
`,
    prior: '',
  },
  {
    id: 'incident-job-status-type',
    line: 301,
    priorLine: 206,
    candidate: `  const printJobStatus = typeof order.printJobStatus === 'string' ? order.printJobStatus.toLowerCase() : '';
`,
    prior: `  const printJobStatus = (order.printJobStatus ?? '').toLowerCase();
`,
  },
  {
    id: 'incident-evidence-predicates',
    line: 198,
    priorLine: 175,
    candidate: `}

/** The explicit legacy ambiguity error, while it is still on the record. */
export function hasPrintAmbiguityError(order: Partial<OrderRecord>): boolean {
  const error: unknown = order.fulfillmentLastError;
  return typeof error === 'string' && error.startsWith(PRINT_AMBIGUOUS_ERROR_PREFIX);
}

/** Null and undefined mean "never recorded". Every other value is evidence. */
function isRecorded(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/**
 * Ambiguity known without a recorded attempt: the explicit error, or the latch
 * left when that error was replaced. A malformed latch counts as set.
 */
function hasLegacyPrintAmbiguity(order: Partial<OrderRecord>): boolean {
  const latch: unknown = order.printLegacyAmbiguityObserved;
  return hasPrintAmbiguityError(order) || (isRecorded(latch) && latch !== false);
}

export type RedispatchHold = 'refund_in_progress' | 'print_submission_unreconciled';

const REFUND_CLAIM_FIELDS = ['refundClaimId', 'refundClaimAt', 'refundPaymentIntent'] as const;

const PHYSICAL_EVIDENCE_FIELDS = [
  'printSubmissionAttemptedAt',
  'printSubmissionProofVersion',
  'printSubmittedAt',
  'printJobId',
  'printJobStatus',
  'printJobReconciliation',
  'trackingNumber',
  'trackingUrl',
  'shippedAt',
  'shippedEmailSentAt',
] as const;

/**
 * Whether the record carries any sign of an earlier print submission.
 *
 * Presence alone decides. Empty, malformed, unsupported and unbound values all
 * count, and no provider status, including a rejection or cancellation, is ever
 * read as permission to submit. \`submitting_to_print\` is deliberately not
 * evidence: it is the claim a first submission must hold.
 */
export function hasPriorPrintEvidence(order: Partial<OrderRecord>): boolean {
  return PHYSICAL_EVIDENCE_FIELDS.some((field) => isRecorded(order[field]))
    || hasLegacyPrintAmbiguity(order)
    || order.status === 'print_in_production'
    || order.status === 'shipped';
}

/**
 * Why a print must not be released, from recorded evidence only. An authorized
 * claim with no other evidence is not held.
 */
export function printReleaseEvidenceHold(order: Partial<OrderRecord>): RedispatchHold | null {
  if (REFUND_CLAIM_FIELDS.some((field) => isRecorded(order[field]))) return 'refund_in_progress';
  return hasPriorPrintEvidence(order) ? 'print_submission_unreconciled' : null;
}

/**
 * Why automatic work must not be dispatched again, or null when nothing on the
 * record suggests a physical job or an open refund. The same evidence as the
 * print-release hold, plus the claim state itself: automatic work never owns a
 * print claim, so to it a standing claim is always a hold.
 */
export function redispatchHold(order: Partial<OrderRecord>): RedispatchHold | null {
  return printReleaseEvidenceHold(order)
    ?? (order.fulfillmentStatus === 'submitting_to_print' ? 'print_submission_unreconciled' : null);
`,
    prior: '',
  },
  {
    id: 'incident-identity-predicates',
    line: 173,
    priorLine: 173,
    candidate: `  // provider response may simply have been lost. Legacy records may carry only
  // the explicit error.
  // A terminal payment write replaces that error and latches a boolean instead.
  return hasPrintAttemptRecord(order) || hasLegacyPrintAmbiguity(order);
}

/**
 * A usable provider job id: a non-blank string, or a positive finite integer.
 * Says nothing about printing, cancellation or delivery.
 */
export function hasPrintJobIdentity(order: OrderRecord): boolean {
  const jobId: unknown = order.printJobId;
  if (typeof jobId === 'string') return jobId.trim() !== '';
  return typeof jobId === 'number' && Number.isInteger(jobId) && jobId > 0;
}

/** A shipment recorded on the order itself, separate from any provider status. */
export function hasShipmentRecord(order: OrderRecord): boolean {
  const shippedAt: unknown = order.shippedAt;
  return typeof shippedAt === 'string' && Number.isFinite(Date.parse(shippedAt));
}

/** The durable pre-POST fence. An unparseable value still proves an attempt. */
export function hasPrintAttemptRecord(order: OrderRecord): boolean {
`,
    prior: `  // provider response may simply have been lost.
`,
  },
  {
    id: 'incident-ambiguity-resolution',
    line: 171,
    priorLine: 167,
    candidate: `  if (hasPrintJobIdentity(order) || hasShipmentRecord(order)) return false;
`,
    prior: `  if ((order.fulfillmentStatus ?? 'not_started') !== 'submitting_to_print') return false;
  // A known provider job means the submission is reconciled, not ambiguous.
  if (order.printJobId) return false;
  if (order.printJobStatus) return false;
  if ((order.fulfillmentLastError ?? '').startsWith(PRINT_AMBIGUOUS_ERROR_PREFIX)) return true;
`,
  },
  {
    id: 'incident-ambiguity-contract',
    line: 163,
    priorLine: 163,
    candidate: ` * Only a job identity or a recorded shipment resolves it. Payment state,
 * disposition, the mutable fulfillment label and a provider status with no job
 * identity never do: none of them says whether a physical job exists.
 *
`,
    prior: '',
  },
  {
    id: 'incident-taxonomy-comment',
    line: 30,
    priorLine: 30,
    candidate: `  /** Past the durable pre-POST fence with no provider job and no shipment,
   *  whatever later labels say. A physical book may already exist. Never retryable; an operator must
`,
    prior: `  /** \`submitting_to_print\` past the durable pre-POST fence with no provider
   *  job. A physical book may already exist. Never retryable; an operator must
`,
  },
];

export const PHYSICAL_PRINT_RULES: Readonly<Record<PhysicalPrintPath, readonly PhysicalPrintRule[]>> = {
  'src/lib/orders.ts': ORDERS_RULES,
  'src/lib/fulfillment.ts': FULFILLMENT_RULES,
  'src/lib/order-incident.ts': INCIDENT_RULES,
};

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Offset at which a zero-based line starts, or -1 when there is no such line. */
function lineOffset(source: string, line: number): number {
  let offset = 0;
  for (let i = 0; i < line; i += 1) {
    const newline = source.indexOf('\n', offset);
    if (newline < 0) return -1;
    offset = newline + 1;
  }
  return offset;
}

/** The approved text a hunk is found by: its own, or its two neighbours. */
export function physicalPrintLocator(rule: PhysicalPrintRule): string {
  if (rule.candidate !== '') return rule.candidate;
  assert.ok(rule.anchor, `physical print ${rule.id}: a pure removal needs both neighbours`);
  return rule.anchor.before + rule.anchor.after;
}

/** Undo one approved hunk; its text must occur once, at its exact line. */
export function invertPhysicalPrintHunk(source: string, rule: PhysicalPrintRule): string {
  const locator = physicalPrintLocator(rule);
  assert.equal(source.split(locator).length - 1, 1, `physical print ${rule.id}: exact occurrence`);
  const lead = rule.candidate === '' ? rule.anchor!.before.length : 0;
  const start = source.indexOf(locator) + lead;
  assert.equal(start, lineOffset(source, rule.line), `physical print ${rule.id}: exact position`);
  return source.slice(0, start) + rule.prior + source.slice(start + rule.candidate.length);
}

/** Reapply one approved hunk at its exact line in the prior file. */
export function replayPhysicalPrintHunk(source: string, rule: PhysicalPrintRule): string {
  const start = lineOffset(source, rule.priorLine);
  assert.ok(start >= 0 && source.startsWith(rule.prior, start), `physical print ${rule.id}: exact prior position`);
  return source.slice(0, start) + rule.candidate + source.slice(start + rule.prior.length);
}

/**
 * Complete approved bytes in, complete prior bytes out. Paths outside the delta
 * pass through unchanged. `rules` is a parameter only so negative controls can
 * prove that an altered table is rejected.
 */
export function withoutPhysicalPrintLayer(
  path: string,
  source: string,
  rules?: readonly PhysicalPrintRule[],
): string {
  if (!isPhysicalPrintPath(path)) return source;
  const { acceptedSha256, priorSha256 } = PHYSICAL_PRINT_PINS[path];
  assert.equal(sha256(source), acceptedSha256, `${path}: physical print accepted whole bytes`);
  let prior = source;
  for (const rule of rules ?? PHYSICAL_PRINT_RULES[path]) prior = invertPhysicalPrintHunk(prior, rule);
  assert.equal(sha256(prior), priorSha256, `${path}: physical print prior whole bytes`);
  return prior;
}

/** The forward direction, held to the same two pins. */
export function replayPhysicalPrintLayer(
  path: PhysicalPrintPath,
  prior: string,
  rules: readonly PhysicalPrintRule[] = PHYSICAL_PRINT_RULES[path],
): string {
  const { acceptedSha256, priorSha256 } = PHYSICAL_PRINT_PINS[path];
  assert.equal(sha256(prior), priorSha256, `${path}: physical print replay prior whole bytes`);
  let accepted = prior;
  for (const rule of rules) accepted = replayPhysicalPrintHunk(accepted, rule);
  assert.equal(sha256(accepted), acceptedSha256, `${path}: physical print replay accepted whole bytes`);
  return accepted;
}
