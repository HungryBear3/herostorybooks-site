/**
 * Rebuild a single existing print order through the corrected
 * (slice-1 + slice-2) pipeline.
 *
 * Why this exists:
 *   The 2 production print orders that landed before slice 1 contain
 *   legacy 6-page artifacts. Slice 1 made story generation format-aware
 *   (classic 24 / premium 32 real story pages) and slice 2 added
 *   intentional matter pages to the print interior. Those orders need
 *   to be reissued from the corrected pipeline so they don't print as
 *   filler-padded short books.
 *
 * What this slice does NOT do:
 *   - touch checkout / Stripe / webhook
 *   - alter accepted-image preservation logic (a clean rebuild is the
 *     correct answer when the page count and arc both change)
 *   - submit to Lulu
 *
 * Safety contract: rebuild is allowed ONLY when the order is print
 * format, paid, and not yet submitted to Lulu / in production /
 * shipped. Approval, refund, claim, hold or unsettled-payment evidence
 * also refuses. Anything else is refused with a structured reason.
 *
 * The order is re-read immediately before each upload and before the
 * single CAS; any version change refuses without rebase or retry. There is
 * no atomic fence across the artifact store and the order store: an upload
 * already in flight when evidence changes can still finish, leaving an
 * unreferenced immutable artifact, but no later upload or commit follows.
 */

import crypto from 'node:crypto';

import {
  buildPdf as defaultBuildPdf,
  buildPrintInteriorPdf as defaultBuildPrintInteriorPdf,
  getPrintInteriorPageCount,
} from './pdf-builder.ts';
import type { GeneratedImageResult } from './image-generator.ts';
import {
  generateStoryImageResults as defaultGenerateImageResults,
  requireCompleteImageResults,
} from './image-generator.ts';
import { buildPagePrompt } from './image-prompt-builder.ts';
import {
  commitOrderConditional,
  getOrderPhotoUrl,
  getStoryPageCount,
  isPrintFormat,
  orderRequiresReferenceImage,
  readOrderVersioned,
  withBlobNamespace,
  type OrderRecord,
  type PageArtifact,
} from './orders.ts';
import {
  generateStoryWithMeta as defaultGenerateStoryWithMeta,
  hasMediaBackedCustomStorySource,
  type StoryWithMeta,
} from './story-generator.ts';
import type { StoryContent } from './fulfillment-types.ts';
import { NEW_PROOF_LAYOUT_VERSION, withRecommendedPageMetadata } from './fulfillment-types.ts';
import { assertStoryPageSet } from './story-page-contract.ts';
import { newProofVersion, proofArtifactPath } from './fulfillment.ts';
import { proofRenderSourceFingerprint } from './review-source-identity.ts';
import { APPROVED_PROOF_IMMUTABLE, hasApprovalEvidence } from './approved-proof-policy.ts';

export type RebuildRefusalReason =
  | 'order_not_found'
  | 'not_print_format'
  | 'not_paid'
  | 'already_submitted_to_lulu'
  | 'already_in_production'
  | 'already_shipped'
  | 'order_refunded'
  | 'media_story_manual_review_required'
  | 'order_changed_during_rebuild'
  | typeof APPROVED_PROOF_IMMUTABLE
  | 'print_submission_unreconciled'
  | 'refund_in_progress'
  | 'internal_disposition'
  | 'manual_hold'
  | 'fulfillment_claim_held'
  | 'audit_evidence_malformed'
  | 'payment_unsettled';

export interface RebuildPlan {
  orderId: string;
  childName: string;
  bookFormat: 'classic' | 'premium' | 'digital';
  currentPageArtifactCount: number;
  currentPrintInteriorPageCount: number | null;
  targetStoryPageCount: number;
  targetInteriorPageCount: number;
  willClearPrintCover: boolean;
  willClearPrintJobId: boolean;
  willGenerateNewProofApprovalToken: boolean;
  willResetReviewState: boolean;
}

export interface RebuildSuccess {
  ok: true;
  dryRun: boolean;
  plan: RebuildPlan;
  /** Populated only when dryRun=false. */
  result?: {
    proofUrl: string;
    interiorUrl: string;
    interiorMd5: string;
    interiorPageCount: number;
    pageCount: number;
    proofApprovalToken: string;
  };
}

export interface RebuildRefusal {
  ok: false;
  reason: RebuildRefusalReason;
  detail?: string;
}

export type RebuildOutcome = RebuildSuccess | RebuildRefusal;

export interface RebuildDeps {
  generateStoryWithMeta?: (order: OrderRecord) => Promise<StoryWithMeta>;
  generateImageResults?: (
    prompts: string[],
    deps?: {
      referenceImageUrl?: string | null;
      referenceImageRequired?: boolean;
    },
  ) => Promise<GeneratedImageResult[]>;
  buildPdf?: typeof defaultBuildPdf;
  buildPrintInteriorPdf?: typeof defaultBuildPrintInteriorPdf;
  uploadArtifact?: (orderId: string, buffer: Buffer, filename: string) => Promise<string>;
  now?: () => Date;
}

// ── Helpers testable without storage ─────────────────────────────────

/**
 * Returns null when the order is safe to rebuild, or a structured
 * refusal reason otherwise. No I/O and no mutation, but not timeless: the
 * payment time is compared with the wall clock, read afresh on every call.
 */
export function checkRebuildSafety(order: OrderRecord): RebuildRefusal | null {
  if (!isPrintFormat(order.bookFormat)) {
    return { ok: false, reason: 'not_print_format', detail: `bookFormat=${order.bookFormat}` };
  }
  if (order.paymentStatus === 'refunded' || order.refundedAt || order.stripeRefundId) {
    return { ok: false, reason: 'order_refunded', detail: `paymentStatus=${order.paymentStatus}` };
  }
  if (order.paymentStatus !== 'paid') {
    return { ok: false, reason: 'not_paid', detail: `paymentStatus=${order.paymentStatus}` };
  }
  if (order.status === 'shipped') {
    return { ok: false, reason: 'already_shipped' };
  }
  if (order.status === 'print_in_production') {
    return { ok: false, reason: 'already_in_production' };
  }
  if (
    (order.printJobId && order.printJobId.length > 0)
    || order.fulfillmentStatus === 'submitting_to_print'
    || order.fulfillmentStatus === 'complete'
  ) {
    return {
      ok: false,
      reason: 'already_submitted_to_lulu',
      detail: `printJobId=${order.printJobId ?? 'null'} fulfillmentStatus=${order.fulfillmentStatus ?? 'null'}`,
    };
  }
  const physicalRefusal = physicalPrintRefusal(order);
  if (physicalRefusal) return physicalRefusal;
  if (hasMediaBackedCustomStorySource(order)) {
    return {
      ok: false,
      reason: 'media_story_manual_review_required',
      detail: 'Audio/document-backed Custom Stories require operator-authored prose; automated rebuild is disabled.',
    };
  }
  return authorityRefusal(order);
}

// Refusal details below name the evidence field only, never its value.

const SHIPPING_EVIDENCE_FIELDS: readonly (keyof OrderRecord)[] = [
  'shippedAt',
  'trackingNumber',
  'trackingUrl',
  'shippedEmailSentAt',
];

const SUBMISSION_EVIDENCE_FIELDS: readonly (keyof OrderRecord)[] = [
  'printJobId',
  'printJobStatus',
  'printSubmittedAt',
  'printSubmissionAttemptedAt',
  'printSubmissionProofVersion',
  'printJobReconciliation',
];

const REFUND_EVIDENCE_FIELDS: readonly (keyof OrderRecord)[] = [
  'refundedAt',
  'stripeRefundId',
  'refundReason',
];

const REFUND_CLAIM_FIELDS: readonly (keyof OrderRecord)[] = [
  'refundClaimId',
  'refundClaimAt',
  'refundPaymentIntent',
];

const DISPOSITION_FIELDS: readonly (keyof OrderRecord)[] = [
  'internalDisposition',
  'internalDispositionAt',
  'internalDispositionNote',
];

const CLAIM_FIELDS: readonly (keyof OrderRecord)[] = [
  'fulfillmentKickoffId',
  'fulfillmentKickoffAt',
  'emailResendClaimId',
  'emailResendClaimKind',
  'emailResendClaimArtifact',
  'emailResendClaimAt',
];

/** Cleared by every settled confirmation receipt, so any value is unresolved. */
const CONFIRMATION_UNRESOLVED_FIELDS: readonly (keyof OrderRecord)[] = [
  'confirmationEmailDispatchDeadlineAt',
  'confirmationEmailHoldReason',
];

/** Evidence that is unexplained when the record has no confirmation state. */
const CONFIRMATION_ATTEMPT_FIELDS: readonly (keyof OrderRecord)[] = [
  'confirmationEmailAttemptId',
  'confirmationEmailFirstDispatchIntentAt',
  'confirmationEmailAttempts',
  'confirmationEmailProviderMessageId',
  'confirmationEmailAcceptedAt',
  'confirmationEmailEnvelopeRef',
];

const CONFIRMATION_RECEIPT_TIMES: readonly (keyof OrderRecord)[] = [
  'confirmationEmailFirstDispatchIntentAt',
  'confirmationEmailSentAt',
  'confirmationEmailAcceptedAt',
];

const CONFIRMATION_RECEIPT_IDS: readonly (keyof OrderRecord)[] = [
  'confirmationEmailAttemptId',
  'confirmationEmailProviderMessageId',
];

const REBUILDABLE_ORDER_STATUSES: ReadonlySet<unknown> = new Set(['order_received', 'preview_ready']);

const REBUILDABLE_FULFILLMENT_STATUSES: ReadonlySet<unknown> = new Set([
  'not_started',
  'proof_ready',
  'delivery_email_failed',
  'failed_manual_review',
]);

const PAYMENT_CONFLICT_EVENTS: ReadonlySet<unknown> = new Set([
  'payment_settlement_conflict',
  'payment_terminal_state_recorded',
  'print_upgrade_settlement_conflict',
]);

/** Only null/undefined is absent. Empty or malformed values count as evidence. */
function isRecorded(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function refuseIfRecorded(
  order: OrderRecord,
  fields: readonly (keyof OrderRecord)[],
  reason: RebuildRefusalReason,
): RebuildRefusal | null {
  const field = fields.find((name) => isRecorded(order[name]));
  return field ? { ok: false, reason, detail: `evidence=${field}` } : null;
}

/** Any sign that a physical book was, or may have been, submitted or shipped. */
function physicalPrintRefusal(order: OrderRecord): RebuildRefusal | null {
  const recorded = refuseIfRecorded(order, SHIPPING_EVIDENCE_FIELDS, 'already_shipped')
    ?? refuseIfRecorded(order, SUBMISSION_EVIDENCE_FIELDS, 'print_submission_unreconciled');
  if (recorded) return recorded;
  if (order.emailResendClaimKind === 'shipped') {
    return { ok: false, reason: 'already_shipped', detail: 'evidence=emailResendClaimKind' };
  }
  // Optional latch that outlives the error text it was derived from. Only
  // absent or exactly false is clear; null and other malformed values refuse.
  const ambiguityObserved: unknown = (
    order as OrderRecord & { printLegacyAmbiguityObserved?: unknown }
  ).printLegacyAmbiguityObserved;
  if (ambiguityObserved !== undefined && ambiguityObserved !== false) {
    return { ok: false, reason: 'print_submission_unreconciled', detail: 'evidence=printLegacyAmbiguityObserved' };
  }
  const lastError: unknown = order.fulfillmentLastError;
  if (isRecorded(lastError)
    && (typeof lastError !== 'string' || lastError.includes('print_submission_ambiguous'))) {
    return { ok: false, reason: 'print_submission_unreconciled', detail: 'evidence=fulfillmentLastError' };
  }
  if (!REBUILDABLE_ORDER_STATUSES.has(order.status)) {
    return { ok: false, reason: 'print_submission_unreconciled', detail: 'evidence=status' };
  }
  return null;
}

function isTimestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/**
 * Confirmation-email dispatch that is active, held, pending or unexplained.
 *
 * An accepted receipt keeps its attempt id as history, so that id alone does
 * not mean a dispatch is active. ACCEPTED passes only with a complete receipt
 * whose attempt history agrees. Every other recorded state refuses.
 */
function confirmationRefusal(order: OrderRecord): RebuildRefusal | null {
  const refuse = (field: keyof OrderRecord): RebuildRefusal => ({
    ok: false,
    reason: 'fulfillment_claim_held',
    detail: `evidence=${field}`,
  });

  const unresolved = refuseIfRecorded(order, CONFIRMATION_UNRESOLVED_FIELDS, 'fulfillment_claim_held');
  if (unresolved) return unresolved;

  if (!isRecorded(order.confirmationEmailState)) {
    // Records older than the state model may carry only the sent receipt.
    if (isRecorded(order.confirmationEmailSentAt) && !isTimestamp(order.confirmationEmailSentAt)) {
      return refuse('confirmationEmailSentAt');
    }
    return refuseIfRecorded(order, CONFIRMATION_ATTEMPT_FIELDS, 'fulfillment_claim_held');
  }
  if (order.confirmationEmailState !== 'ACCEPTED') return refuse('confirmationEmailState');

  const badTime = CONFIRMATION_RECEIPT_TIMES.find((field) => !isTimestamp(order[field]));
  if (badTime) return refuse(badTime);
  const badId = CONFIRMATION_RECEIPT_IDS.find((field) => typeof order[field] !== 'string' || order[field] === '');
  if (badId) return refuse(badId);

  const attempts: unknown = order.confirmationEmailAttempts;
  const receiptMatches = Array.isArray(attempts) && attempts.some((attempt) =>
    attempt?.attemptId === order.confirmationEmailAttemptId
    && attempt.outcome === 'accepted'
    && attempt.providerMessageId === order.confirmationEmailProviderMessageId);
  return receiptMatches ? null : refuse('confirmationEmailAttempts');
}

/** Approval, refund, hold, claim and settlement evidence that forbids a rebuild. */
function authorityRefusal(order: OrderRecord): RebuildRefusal | null {
  if (hasApprovalEvidence(order) || isRecorded(order.proofApprovedAt) || isRecorded(order.printApprovedAt)) {
    return { ok: false, reason: APPROVED_PROOF_IMMUTABLE };
  }

  const recorded = refuseIfRecorded(order, REFUND_EVIDENCE_FIELDS, 'order_refunded')
    ?? refuseIfRecorded(order, REFUND_CLAIM_FIELDS, 'refund_in_progress')
    ?? refuseIfRecorded(order, DISPOSITION_FIELDS, 'internal_disposition')
    ?? refuseIfRecorded(order, CLAIM_FIELDS, 'fulfillment_claim_held')
    ?? refuseIfRecorded(order, ['qaBlockedReason'], 'manual_hold');
  if (recorded) return recorded;
  if (isRecorded(order.stripeRefundedAmountCents) && order.stripeRefundedAmountCents !== 0) {
    return { ok: false, reason: 'order_refunded', detail: 'evidence=stripeRefundedAmountCents' };
  }
  if (order.fulfillmentMode === 'manual_hold') {
    return { ok: false, reason: 'manual_hold', detail: 'evidence=fulfillmentMode' };
  }
  if (isRecorded(order.manualInterventionRequired) && order.manualInterventionRequired !== false) {
    return { ok: false, reason: 'manual_hold', detail: 'evidence=manualInterventionRequired' };
  }
  // An in-progress or unknown lifecycle state may still have an owner.
  if (isRecorded(order.fulfillmentStatus) && !REBUILDABLE_FULFILLMENT_STATUSES.has(order.fulfillmentStatus)) {
    return { ok: false, reason: 'fulfillment_claim_held', detail: 'evidence=fulfillmentStatus' };
  }

  const confirmation = confirmationRefusal(order);
  if (confirmation) return confirmation;

  const audit: unknown = order.auditEvents ?? [];
  if (!Array.isArray(audit) || audit.some((event) => typeof event?.type !== 'string')) {
    return { ok: false, reason: 'audit_evidence_malformed', detail: 'evidence=auditEvents' };
  }
  if (audit.some((event) => event.type === 'refund_issued')) {
    return { ok: false, reason: 'order_refunded', detail: 'evidence=auditEvents' };
  }
  if (audit.some((event) => PAYMENT_CONFLICT_EVENTS.has(event.type))) {
    return { ok: false, reason: 'payment_unsettled', detail: 'evidence=auditEvents' };
  }

  // Uses the real wall clock, never deps.now, which only stamps audit times.
  const paidAtMs = typeof order.paidAt === 'string' ? Date.parse(order.paidAt) : Number.NaN;
  const nowMs = Date.now();
  if (!Number.isFinite(nowMs)) {
    return { ok: false, reason: 'payment_unsettled', detail: 'evidence=wallClock' };
  }
  if (!Number.isFinite(paidAtMs) || paidAtMs > nowMs) {
    return { ok: false, reason: 'payment_unsettled', detail: 'evidence=paidAt' };
  }
  // The amount is not compared with the retail price: discounts are valid.
  if (!Number.isSafeInteger(order.settledAmountCents) || Number(order.settledAmountCents) <= 0) {
    return { ok: false, reason: 'payment_unsettled', detail: 'evidence=settledAmountCents' };
  }
  return null;
}

/**
 * Re-read the order right before an irreversible step. Refuses when it is gone,
 * no longer eligible, or at any version other than the one the rebuild started
 * from. Read failures propagate, so they also stop the rebuild.
 */
async function recheckRebuildBoundary(
  orderId: string,
  startingVersion: string,
): Promise<RebuildRefusal | null> {
  const current = await readOrderVersioned(orderId);
  if (!current) return { ok: false, reason: 'order_not_found', detail: orderId };
  const refusal = checkRebuildSafety(current.order);
  if (refusal) return refusal;
  if (current.version !== startingVersion) {
    return { ok: false, reason: 'order_changed_during_rebuild' };
  }
  return null;
}

/** Build the dry-run summary describing what a rebuild WOULD do. Pure. */
export function planRebuildPrintOrder(order: OrderRecord): RebuildPlan {
  const targetStoryPageCount = getStoryPageCount(order.bookFormat);
  // Synthesize a minimal StoryContent for the page-count helper. We
  // don't need the real generated story here — getPrintInteriorPageCount
  // only reads pages.length and bookFormat.
  const syntheticStory: StoryContent = {
    title: '',
    characterDescription: '',
    pages: Array.from({ length: targetStoryPageCount }, (_, i) => ({
      pageNum: i + 1,
      sceneTitle: '',
      story: '',
      imagePrompt: '',
    })),
  };
  const targetInteriorPageCount = getPrintInteriorPageCount(syntheticStory, order);
  return {
    orderId: order.id,
    childName: order.childName,
    bookFormat: order.bookFormat,
    currentPageArtifactCount: order.pageArtifacts?.length ?? 0,
    currentPrintInteriorPageCount: order.printInteriorPageCount ?? null,
    targetStoryPageCount,
    targetInteriorPageCount,
    willClearPrintCover: Boolean(order.printCoverArtifactUrl),
    willClearPrintJobId: Boolean(order.printJobId),
    willGenerateNewProofApprovalToken: true,
    willResetReviewState: true,
  };
}

// ── Persistence (slim local helper to avoid widening FulfillmentPatch) ──────

function md5Hex(buffer: Buffer): string {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

// ── Orchestration ───────────────────────────────────────────────────────────

export async function rebuildPrintOrder(
  orderId: string,
  opts: { dryRun?: boolean } = {},
  deps: RebuildDeps = {},
): Promise<RebuildOutcome> {
  const versioned = await readOrderVersioned(orderId);
  if (!versioned) {
    return { ok: false, reason: 'order_not_found', detail: orderId };
  }
  const startingVersion = versioned.version;
  // Private snapshot: dependencies only ever receive copies of it, because the
  // final commit is built from it.
  const order: OrderRecord = structuredClone(versioned.order);

  const refusal = checkRebuildSafety(order);
  if (refusal) return refusal;

  const plan = planRebuildPrintOrder(order);
  if (opts.dryRun) {
    return { ok: true, dryRun: true, plan };
  }

  // ── Real rebuild ──
  const _generateStoryWithMeta = deps.generateStoryWithMeta ?? defaultGenerateStoryWithMeta;
  const _generateImageResults = deps.generateImageResults ?? defaultGenerateImageResults;
  const _buildPdf = deps.buildPdf ?? defaultBuildPdf;
  const _buildPrintInteriorPdf = deps.buildPrintInteriorPdf ?? defaultBuildPrintInteriorPdf;
  const _upload = deps.uploadArtifact ?? defaultUploadArtifact;
  const now = (deps.now ?? (() => new Date()))();

  const { story: rawStory, meta: storyMeta } = structuredClone(
    await _generateStoryWithMeta(structuredClone(order)),
  );
  // Guarantee valid recommended per-page metadata before seeding artifacts or
  // rendering, so the (modern) rebuild never fails closed on missing metadata.
  const story = withRecommendedPageMetadata(rawStory);

  // Image generation — long-form story now means N images per print order.
  const characterAnchor = story.characterDescription ?? null;
  const imagePrompts = story.pages.map((p) =>
    buildPagePrompt({
      basePrompt: p.imagePrompt,
      storyText: p.story,
      order: {
        childName: order.childName,
        childAge: order.childAge,
        characterNotes: order.characterNotes,
        appearanceOptions: order.appearanceOptions,
        photoBlobPath: order.photoBlobPath ?? null,
        theme: order.theme,
      },
      characterAnchor,
      textLayout: p.textLayout,
    }),
  );
  const referenceImageUrl = getOrderPhotoUrl(order);
  const imageResults = requireCompleteImageResults(
    structuredClone(await _generateImageResults([...imagePrompts], {
      referenceImageUrl,
      referenceImageRequired: orderRequiresReferenceImage(order),
    })),
    story.pages.length,
    'print_rebuild',
  );

  // Clean rebuild: discard prior pageArtifacts. The legacy 6-page artifacts
  // do not map onto the new long-form arc (different scenes, different
  // page indices), and the slice 3 contract chooses correctness over
  // partial preservation. Customers re-approve the fresh proof.
  const newPageArtifacts: PageArtifact[] = story.pages.map((page, i): PageArtifact => {
    const result = imageResults[i];
    return {
      pageIndex: i,
      storyText: page.story,
      basePrompt: page.imagePrompt,
      sceneTitle: page.sceneTitle,
      textLayout: page.textLayout ?? null,
      characterAnchor,
      currentImageUrl: result?.imageUrl ?? null,
      acceptedImageUrl: null,
      generationProvider: result?.provider ?? null,
      generationModel: result?.model ?? null,
      generationConditioning: result?.conditioning ?? null,
      regenerateCount: 0,
      accepted: false,
      feedbackHistory: [],
      versionHistory: result?.imageUrl
        ? [
            {
              createdAt: now.toISOString(),
              imageUrl: result.imageUrl,
              provider: result.provider,
              model: result.model,
              promptUsed: imagePrompts[i] ?? page.imagePrompt,
              conditioning: result.conditioning ?? null,
              referencePhotoUrl: result.referencePhotoUrl ?? null,
            },
          ]
        : [],
    };
  });

  const allUrls: (string | null)[] = [
    imageResults[0]?.imageUrl ?? null,
    ...imageResults.map((r) => r.imageUrl),
  ];

  // Build BOTH artifacts: the customer-facing proof (buildPdf) AND the
  // print interior that goes to Lulu (buildPrintInteriorPdf). The slice
  // 2 print interior renderer is what introduces the matter pages and
  // reduces filler — that's the fix we're delivering to these orders.
  // Fail closed: the rebuilt page set must satisfy the book contract before we
  // publish a proof/interior or move the order to preview_ready. This is the
  // exact defect that produced a 6-page/14-page partial — a short regenerated
  // set now aborts the rebuild instead of shipping.
  assertStoryPageSet(newPageArtifacts, order.bookFormat, NEW_PROOF_LAYOUT_VERSION);
  const orderForBuild = { ...order, layoutVersion: NEW_PROOF_LAYOUT_VERSION };
  const proofBuffer = Buffer.from(
    await _buildPdf(structuredClone(story), structuredClone(orderForBuild), [...allUrls]),
  );
  const interiorBuffer = Buffer.from(
    await _buildPrintInteriorPdf(structuredClone(story), structuredClone(orderForBuild), [...allUrls]),
  );
  // Hash before the uploader sees the buffer.
  const interiorMd5 = md5Hex(interiorBuffer);
  const proofSourceFingerprint = proofRenderSourceFingerprint({ story, order: orderForBuild, imageUrls: allUrls });

  const proofVersion = newProofVersion();
  const proofPath = proofArtifactPath(proofVersion);
  const proofUploadRefusal = await recheckRebuildBoundary(orderId, startingVersion);
  if (proofUploadRefusal) return proofUploadRefusal;
  const proofUrl = await _upload(order.id, proofBuffer, proofPath);

  const interiorUploadRefusal = await recheckRebuildBoundary(orderId, startingVersion);
  if (interiorUploadRefusal) return interiorUploadRefusal;
  const interiorUrl = await _upload(order.id, interiorBuffer, `interiors/${proofVersion}.pdf`);
  const interiorPageCount = getPrintInteriorPageCount(story, order);

  const proofApprovalToken = crypto.randomBytes(24).toString('hex');

  // Persist the full rebuild as a single read-modify-write so partial
  // intermediate state doesn't leak. We deliberately go through
  // persistOrder rather than updateFulfillmentState so we can clear
  // multiple non-FulfillmentPatch fields (e.g., printCoverArtifactUrl)
  // and explicitly null the printJobId/Status fields in one write.
  const updated: OrderRecord = {
    ...order,
    storyArtifactUrl: proofUrl,
    proofSourceFingerprint,
    proofVersion,
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
    storyMeta,
    printInteriorArtifactUrl: interiorUrl,
    printInteriorMd5: interiorMd5,
    printInteriorPageCount: interiorPageCount,
    printInteriorProofVersion: proofVersion,
    printTitle: story.title,
    // Force cover regeneration on next print submission — old cover
    // dimensions were calculated against the wrong interior page count.
    printCoverArtifactUrl: null,
    printCoverMd5: null,
    // Clear any existing print-job state. Safety check above already
    // refused if a real Lulu job was in flight, so these should be null
    // anyway — being explicit guards against future safety regressions.
    printJobId: null,
    printJobStatus: null,
    printSubmissionAttemptedAt: null,
    printSubmissionProofVersion: null,
    pageArtifacts: newPageArtifacts,
    reviewStatus: 'in_review',
    proofApprovalToken,
    proofApprovedAt: null,
    proofReviewedAt: null,
    proofReviewedVersion: null,
    fulfillmentStatus: 'proof_ready',
    fulfillmentAttempts: 0,
    fulfillmentLastError: null,
    status: 'preview_ready',
    auditEvents: [
      ...(order.auditEvents ?? []),
      {
        at: now.toISOString(),
        type: 'proof_rebuilt',
        reason: 'rebuild_print_order',
        meta: {
          bookFormat: order.bookFormat,
          previousPageCount: order.pageArtifacts?.length ?? 0,
          newPageCount: newPageArtifacts.length,
          newInteriorPageCount: interiorPageCount,
        },
      },
    ],
    updatedAt: now.toISOString(),
  };
  const commitRefusal = await recheckRebuildBoundary(orderId, startingVersion);
  if (commitRefusal) return commitRefusal;
  const committed = await commitOrderConditional(updated, startingVersion);
  if (!committed.ok) {
    return { ok: false, reason: 'order_changed_during_rebuild' };
  }

  return {
    ok: true,
    dryRun: false,
    plan,
    result: {
      proofUrl,
      interiorUrl,
      interiorMd5,
      interiorPageCount,
      pageCount: newPageArtifacts.length,
      proofApprovalToken,
    },
  };
}

// ── Default upload (mirrors fulfillment.ts) ─────────────────────────────────

export async function defaultUploadArtifact(
  orderId: string,
  buffer: Buffer,
  filename: string,
): Promise<string> {
  const { put } = await import('@vercel/blob');
  const { withBlobNamespace } = await import('./orders.ts');
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (token) {
    const blob = await put(withBlobNamespace(`orders/${orderId}/${filename}`), buffer, {
      access: 'public',
      contentType: 'application/pdf',
      addRandomSuffix: false,
      allowOverwrite: false,
      token,
    });
    return blob.url;
  }
  const { mkdir, writeFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const dir = path.join(process.cwd(), '.data', 'artifacts', orderId);
  const filePath = path.join(dir, filename);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, buffer, { flag: 'wx' });
  const base = process.env.NEXT_PUBLIC_URL?.replace(/\/$/, '') || 'http://localhost:3000';
  return `${base}/api/order/${orderId}/artifact/${filename}`;
}
