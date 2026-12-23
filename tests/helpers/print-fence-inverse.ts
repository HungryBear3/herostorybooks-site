/**
 * Exact inverse of the approved print-fence release delta (F1 + F2).
 *
 * This is a new outer layer over the historical source proofs. It accepts only
 * the complete approved bytes, undoes each approved change exactly once, and
 * must yield the complete prior bytes. The historical proofs then run unchanged
 * on those prior bytes. Both identities are fixed literals, never Git HEAD.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

export interface PrintFenceRule {
  readonly id: string;
  /** Exact approved text. */
  readonly candidate: string;
  /** Exact text it replaced; empty for a pure addition. */
  readonly base: string;
}

export interface PrintFenceLayer {
  readonly acceptedSha256: string;
  readonly priorSha256: string;
  readonly rules: readonly PrintFenceRule[];
}

export const PRINT_FENCE_PATHS = ['src/lib/orders.ts', 'src/lib/fulfillment.ts'] as const;
export type PrintFencePath = (typeof PRINT_FENCE_PATHS)[number];

export function isPrintFencePath(path: string): path is PrintFencePath {
  return (PRINT_FENCE_PATHS as readonly string[]).includes(path);
}

const ORDERS_RULES: readonly PrintFenceRule[] = [
  {
    id: 'orders-evidence-type',
    candidate: `/**
 * Internal evidence that the print provider returned a job id for one exact
 * submission attempt after a refund or refund claim had blocked normal binding.
 * It is NOT a bound print job: it implies no success, production or cancellation,
 * and must never be copied to \`printJobId\` or a customer surface automatically.
 */
export interface PrintJobReconciliationEvidence {
  version: 1;
  reason: 'refund_during_submission';
  orderId: string;
  jobId: string;
  /** Exact \`printSubmissionAttemptedAt\` fence this response belongs to. */
  submissionAttemptedAt: string;
  proofVersion: string;
  recordedAt: string;
}

`,
    base: '',
  },
  {
    id: 'orders-evidence-field',
    candidate: `  /** Internal only, written once. See PrintJobReconciliationEvidence. */
  printJobReconciliation?: PrintJobReconciliationEvidence | null;
`,
    base: '',
  },
];

const FULFILLMENT_RULES: readonly PrintFenceRule[] = [
  {
    id: 'publish-fence-helpers',
    candidate: `/**
 * Refuse proof publication once a print submission or refund owns the order.
 * Publishing would clear the submission fence and swap the artifacts out from
 * under an irreversible provider call.
 */
export function proofPublishPrintFenceRefusal(
  order: Pick<
    OrderRecord,
    'printSubmissionAttemptedAt' | 'printJobId' | 'fulfillmentStatus' | 'status' | 'refundClaimId'
  >,
): 'print_submission_in_progress' | null {
  return order.printSubmissionAttemptedAt
    || order.printJobId
    || order.fulfillmentStatus === 'submitting_to_print'
    || order.status === 'print_in_production'
    || order.status === 'shipped'
    || order.refundClaimId
    ? 'print_submission_in_progress'
    : null;
}

type ProofPublishOutcome = 'published' | 'source_changed' | 'print_submission_in_progress';

/** Translate a claimed run's publication outcome into the retry contract. */
function assertClaimedProofPublished(outcome: ProofPublishOutcome): void {
  // The fence owner is authoritative: runWithRetry stops on this error without
  // retrying and without writing a failure status over the print/refund state.
  if (outcome === 'print_submission_in_progress') {
    throw new Error('fulfillment_claim_lost_or_policy_blocked');
  }
  if (outcome !== 'published') throw new Error('proof_source_changed_during_build');
}

`,
    base: '',
  },
  {
    id: 'publish-transaction-guards',
    candidate: `): Promise<ProofPublishOutcome> {
  return withOrderTransaction<ProofPublishOutcome>(
    orderId,
    (current) => {
      if (claimId && current.fulfillmentKickoffId !== claimId) return { abort: 'source_changed' };
      // Re-evaluated on every CAS attempt, before the patch can touch the fence.
      const fenceRefusal = proofPublishPrintFenceRefusal(current);
      if (fenceRefusal) return { abort: fenceRefusal };
      // Never revive or publish onto an order refunded while bytes rendered.
      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
        return { abort: 'source_changed' };
      }
      if (claimId && (current.fulfillmentMode !== 'auto' || current.internalDisposition != null)) {
        return { abort: 'source_changed' };
      }
      if (hasMediaBackedCustomStorySource(current)) return { abort: 'source_changed' };
`,
    base: `): Promise<boolean> {
  return withOrderTransaction(
    orderId,
    (current) => {
      if (claimId && current.fulfillmentKickoffId !== claimId) return { abort: false };
      // Never revive or publish onto an order refunded while bytes rendered.
      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
        return { abort: false };
      }
      if (claimId && (current.fulfillmentMode !== 'auto' || current.internalDisposition != null)) {
        return { abort: false };
      }
      if (hasMediaBackedCustomStorySource(current)) return { abort: false };
`,
  },
  {
    id: 'publish-transaction-outcome',
    candidate: `      if (proofSourceFingerprint(next, currentPages) !== sourceFingerprint) {
        return { abort: 'source_changed' };
      }
      return { commit: next, result: 'published' };
    },
    { notFound: () => 'source_changed' },
`,
    base: `      if (proofSourceFingerprint(next, currentPages) !== sourceFingerprint) {
        return { abort: false };
      }
      return { commit: next, result: true };
    },
    { notFound: () => false },
`,
  },
  {
    id: 'digital-outcome-binding',
    candidate: '  const digitalOutcome = await commitProofPatchIfSourceCurrent(\n',
    base: '  const digitalPublished = await commitProofPatchIfSourceCurrent(\n',
  },
  {
    id: 'digital-outcome-check',
    candidate: '  assertClaimedProofPublished(digitalOutcome);\n',
    base: `  if (!digitalPublished) throw new Error('proof_source_changed_during_build');
`,
  },
  {
    id: 'print-outcome-binding',
    candidate: '  const printOutcome = await commitProofPatchIfSourceCurrent(\n',
    base: '  const printPublished = await commitProofPatchIfSourceCurrent(\n',
  },
  {
    id: 'print-outcome-check',
    candidate: '  assertClaimedProofPublished(printOutcome);\n',
    base: `  if (!printPublished) throw new Error('proof_source_changed_during_build');
`,
  },
  {
    id: 'refund-race-evidence-helper',
    candidate: `const PRINT_JOB_EVIDENCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * When a refund or refund claim blocked normal binding, attach the provider job
 * id as separate reconciliation evidence. Returns null unless the record still
 * carries this exact submission attempt and holds no other job identity.
 * Changes no refund, order, fulfillment or fence field.
 */
function withRefundRaceJobEvidence(
  current: OrderRecord,
  attempt: {
    orderId: string;
    submissionAttemptedAt: string | null | undefined;
    proofVersion: string | null | undefined;
    jobId: unknown;
  },
): OrderRecord | null {
  const refundLanded = current.paymentStatus === 'refunded'
    || current.paymentStatus === 'partially_refunded'
    || Boolean(current.refundedAt || current.stripeRefundId || current.refundClaimId);
  if (
    !refundLanded
    || current.id !== attempt.orderId
    || !attempt.submissionAttemptedAt
    || current.printSubmissionAttemptedAt !== attempt.submissionAttemptedAt
    || !attempt.proofVersion
    || current.printSubmissionProofVersion !== attempt.proofVersion
    || current.printJobId != null
    || current.printJobReconciliation != null
    || typeof attempt.jobId !== 'string'
    || !PRINT_JOB_EVIDENCE_ID.test(attempt.jobId)
  ) return null;
  const recordedAt = new Date().toISOString();
  return {
    ...current,
    printJobReconciliation: {
      version: 1,
      reason: 'refund_during_submission',
      orderId: attempt.orderId,
      jobId: attempt.jobId,
      submissionAttemptedAt: attempt.submissionAttemptedAt,
      proofVersion: attempt.proofVersion,
      recordedAt,
    },
    updatedAt: recordedAt,
  };
}

`,
    base: '',
  },
  {
    id: 'refund-race-evidence-commit',
    candidate: `      ) {
        // Same CAS as the binding decision. The null result still raises the
        // reconciliation error below, so evidence is never treated as success.
        const held = withRefundRaceJobEvidence(current, {
          orderId: order.id,
          submissionAttemptedAt: expectedSubmissionAt,
          proofVersion: expectedProofVersion,
          jobId: result?.jobId,
        });
        return held ? { commit: held, result: null } : { abort: null };
      }
`,
    base: '      ) return { abort: null };\n',
  },
  {
    id: 'rebuild-entry-fence',
    candidate: `  const fenceRefusal = proofPublishPrintFenceRefusal(order);
  if (fenceRefusal) return { ok: false, error: fenceRefusal };
`,
    base: '',
  },
  {
    id: 'rebuild-outcome-binding',
    candidate: '  const rebuiltOutcome = await commitProofPatchIfSourceCurrent(',
    base: '  const rebuiltPublished = await commitProofPatchIfSourceCurrent(',
  },
  {
    id: 'rebuild-outcome-check',
    candidate: `  if (rebuiltOutcome === 'print_submission_in_progress') {
    return { ok: false, error: rebuiltOutcome };
  }
  if (rebuiltOutcome !== 'published') return { ok: false, error: 'proof_source_changed_during_rebuild' };
`,
    base: `  if (!rebuiltPublished) return { ok: false, error: 'proof_source_changed_during_rebuild' };
`,
  },
];

export const PRINT_FENCE_LAYERS: Readonly<Record<PrintFencePath, PrintFenceLayer>> = {
  'src/lib/orders.ts': {
    acceptedSha256: 'b6dbb56fd93491d5526eca071d5f1354955c297a755aef670bb41124493ff74e',
    priorSha256: '3791a21a790ab146d5de964db0e410cba0f5c2dd1380623f2386885e549a9bd6',
    rules: ORDERS_RULES,
  },
  'src/lib/fulfillment.ts': {
    acceptedSha256: 'aa8e7fcf4349beb57562d439f88f5efd57173c72d8cbccabb26a8a7b2796bfe8',
    priorSha256: 'cbb825311a9179dc2b92c298cc51089b5b6caa4f6562e636d674f260753c4617',
    rules: FULFILLMENT_RULES,
  },
};

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Undo one approved change; its text must occur exactly once. */
export function invertPrintFenceHunk(source: string, rule: PrintFenceRule): string {
  assert.equal(source.split(rule.candidate).length - 1, 1, `print fence ${rule.id}: exact occurrence`);
  return source.replace(rule.candidate, () => rule.base);
}

/**
 * Complete approved bytes in, complete prior bytes out. `rules` is a parameter
 * only so negative controls can prove that an altered table is rejected.
 */
export function withoutPrintFenceLayer(
  path: PrintFencePath,
  source: string,
  rules: readonly PrintFenceRule[] = PRINT_FENCE_LAYERS[path].rules,
): string {
  const { acceptedSha256, priorSha256 } = PRINT_FENCE_LAYERS[path];
  assert.equal(sha256(source), acceptedSha256, `${path}: print fence accepted whole bytes`);
  let prior = source;
  for (const rule of rules) prior = invertPrintFenceHunk(prior, rule);
  assert.equal(sha256(prior), priorSha256, `${path}: print fence prior whole bytes`);
  return prior;
}
