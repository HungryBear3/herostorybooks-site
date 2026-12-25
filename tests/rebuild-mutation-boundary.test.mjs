/**
 * Fail-closed mutation boundary for the legacy print rebuild.
 *
 * The real src/lib/rebuild-print-order.ts is imported and executed. Everything
 * it imports (except node:crypto and node:path) is replaced by a small inert
 * adapter, so these tests prove the orchestration and guards of that module,
 * not the behaviour of the real store, renderers, providers or helpers.
 * All records are fictional. There is no network, provider or artifact I/O.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { registerHooks } from 'node:module';

const TARGET = new URL('../src/lib/rebuild-print-order.ts', import.meta.url).href;
let targetUrl = TARGET;

// ── Inert adapters ─────────────────────────────────────────────────────────

const SYNTHETIC = {
  './orders.ts': `
    const w = () => globalThis.__rebuildWorld;
    export const readOrderVersioned = (...args) => w().read(...args);
    export const commitOrderConditional = (...args) => w().commit(...args);
    export const getOrderPhotoUrl = () => null;
    export const orderRequiresReferenceImage = () => false;
    export const getStoryPageCount = (format) => (format === 'premium' ? 32 : 24);
    export const isPrintFormat = (format) => format === 'classic' || format === 'premium';
    export const withBlobNamespace = (path) => 'test-ns/' + path;
  `,
  './pdf-builder.ts': `
    const w = () => globalThis.__rebuildWorld;
    export const buildPdf = async () => w().unintendedEffect('buildPdf');
    export const buildPrintInteriorPdf = async () => w().unintendedEffect('buildPrintInteriorPdf');
    export const getPrintInteriorPageCount = (story, order) => (order.bookFormat === 'premium' ? 38 : 32);
  `,
  './image-generator.ts': `
    const w = () => globalThis.__rebuildWorld;
    export const generateStoryImageResults = async () => w().unintendedEffect('generateStoryImageResults');
    export const requireCompleteImageResults = (results, expected, label) => {
      if (results.length !== expected || results.some((r) => !r.imageUrl)) {
        throw new Error('image_generation_incomplete:' + label);
      }
      return results;
    };
  `,
  './image-prompt-builder.ts': `
    export const buildPagePrompt = (input) => 'final:' + input.basePrompt;
  `,
  './story-generator.ts': `
    const w = () => globalThis.__rebuildWorld;
    export const generateStoryWithMeta = async () => w().unintendedEffect('generateStoryWithMeta');
    export const hasMediaBackedCustomStorySource = (order) =>
      order.theme === 'custom-voice-story' && Boolean(order.documentBlobPath);
  `,
  './fulfillment-types.ts': `
    export const NEW_PROOF_LAYOUT_VERSION = 'modern_full_bleed';
    export const withRecommendedPageMetadata = (story) => ({
      ...story,
      pages: story.pages.map((p) => ({
        ...p,
        textLayout: p.textLayout ?? { zone: 'bottom_band', colorMode: 'dark', panelStyle: 'translucent_cream' },
      })),
    });
  `,
  './story-page-contract.ts': `
    export const assertStoryPageSet = (pages, format) => {
      const expected = format === 'premium' ? 32 : 24;
      if (pages.length !== expected || pages.some((p) => !p.storyText || !p.currentImageUrl)) {
        throw new Error('page contract');
      }
    };
  `,
  './fulfillment.ts': `
    let n = 0;
    export const newProofVersion = () => 'pv_synthetic_' + (++n);
    export const proofArtifactPath = (version) => 'proofs/' + version + '.pdf';
  `,
  './review-source-identity.ts': `
    export const proofRenderSourceFingerprint = ({ story, order, imageUrls }) =>
      'pf_' + [story.title, story.pages[0].story, order.childName, imageUrls[1]].join('|');
  `,
  // Same evidence forms as the supplied approved-proof-policy.ts source.
  './approved-proof-policy.ts': `
    export const APPROVED_PROOF_IMMUTABLE = 'approved_proof_immutable';
    export const approvalEvidence = (order) => {
      if (order.reviewStatus === 'approved') return 'review_status_approved';
      if (order.proofApprovedAt) return 'proof_approved_at';
      if (order.printApprovedAt) return 'print_approved_at';
      if (order.fulfillmentStatus === 'proof_approved') return 'lifecycle_proof_approved';
      const audit = order.auditEvents;
      if (Array.isArray(audit) && audit.some((e) => e != null && typeof e === 'object' && e.type === 'whole_book_approved')) {
        return 'audit_whole_book_approved';
      }
      return null;
    };
    export const hasApprovalEvidence = (order) => approvalEvidence(order) !== null;
  `,
  '@vercel/blob': `
    export const put = (...args) => globalThis.__rebuildWorld.blobPut(...args);
  `,
  'node:fs/promises': `
    export const mkdir = (...args) => globalThis.__rebuildWorld.mkdir(...args);
    export const writeFile = (...args) => globalThis.__rebuildWorld.writeFile(...args);
  `,
};

const PASS_THROUGH = new Set(['node:crypto', 'node:path']);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === TARGET) {
      const resolved = nextResolve(specifier, context);
      targetUrl = resolved.url;
      return resolved;
    }
    if (context.parentURL === targetUrl) {
      if (Object.hasOwn(SYNTHETIC, specifier)) {
        return { url: 'inert:' + encodeURIComponent(specifier), format: 'module', shortCircuit: true };
      }
      if (PASS_THROUGH.has(specifier)) return nextResolve(specifier, context);
    }
    throw new Error('containment: unapproved import ' + specifier);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('inert:')) {
      const source = SYNTHETIC[decodeURIComponent(url.slice('inert:'.length))];
      return { format: 'module', source, shortCircuit: true };
    }
    if (url === targetUrl) return nextLoad(url, { ...context, format: 'module-typescript' });
    if (PASS_THROUGH.has(url)) return nextLoad(url, context);
    throw new Error('containment: unapproved load ' + url);
  },
});

const { rebuildPrintOrder, checkRebuildSafety, defaultUploadArtifact } = await import(TARGET);

// ── Synthetic world ────────────────────────────────────────────────────────

const ID = 'ord_fictional_rebuild';
const AT = '2026-02-03T04:05:06.000Z';
const FUTURE = '9999-12-31T23:59:59.999Z';
const PROOF_BYTES = '%PDF fictional proof';
const INTERIOR_BYTES = '%PDF fictional interior';

function baseOrder(overrides = {}) {
  return {
    id: ID,
    childName: 'Testa',
    childAge: 6,
    email: 'reader@example.invalid',
    theme: 'space-voyager',
    bookFormat: 'classic',
    formatLabel: 'Classic',
    priceCents: 5900,
    status: 'preview_ready',
    paymentStatus: 'paid',
    paidAt: '2026-01-02T03:04:05.000Z',
    // Deliberately below retail: a discounted settlement is still settled.
    settledAmountCents: 4425,
    fulfillmentStatus: 'proof_ready',
    fulfillmentKickoffId: null,
    fulfillmentKickoffAt: null,
    storyArtifactUrl: 'https://artifacts.invalid/legacy-proof.pdf',
    printInteriorArtifactUrl: 'https://artifacts.invalid/legacy-interior.pdf',
    printInteriorMd5: 'legacy-md5',
    printInteriorPageCount: 14,
    printCoverArtifactUrl: 'https://artifacts.invalid/legacy-cover.pdf',
    printCoverMd5: 'legacy-cover-md5',
    printJobId: null,
    printJobStatus: null,
    proofApprovalToken: 'legacy-token',
    proofApprovedAt: null,
    reviewStatus: 'in_review',
    pageArtifacts: Array.from({ length: 6 }, (_, i) => ({
      pageIndex: i,
      storyText: `legacy ${i}`,
      currentImageUrl: `https://artifacts.invalid/legacy-${i}.png`,
      accepted: false,
    })),
    auditEvents: [{ at: AT, type: 'proof_generated' }],
    createdAt: '2026-01-02T03:00:00.000Z',
    updatedAt: AT,
    ...overrides,
  };
}

/** Versioned JSON store: every read is detached and every write is a CAS. */
function createWorld(record, hooks = {}) {
  const w = {
    hooks,
    text: record === null ? null : JSON.stringify(record),
    version: 1,
    reads: 0,
    casAttempts: [],
    casCommits: 0,
    uploads: [],
    events: [],
    unintended: [],
    blobPuts: [],
    fsCalls: [],
    unintendedEffect(name) {
      w.unintended.push(name);
      throw new Error('unintended default effect: ' + name);
    },
    async read(id, opts) {
      assert.equal(id, ID);
      assert.notEqual(opts?.preferRecentCommit, true, 'guard reads must not use the recent-commit cache');
      w.reads += 1;
      const n = w.reads;
      w.events.push('read');
      await hooks.beforeRead?.(n);
      const snapshot = w.text === null ? null : { order: JSON.parse(w.text), version: `v${w.version}` };
      await hooks.afterRead?.(n);
      return snapshot;
    },
    async commit(order, expectedVersion) {
      w.casAttempts.push(expectedVersion);
      w.events.push('cas');
      await hooks.duringCas?.();
      if (w.text === null || expectedVersion !== `v${w.version}`) return { ok: false };
      w.text = JSON.stringify(order);
      w.version += 1;
      w.casCommits += 1;
      return { ok: true, version: `v${w.version}` };
    },
    // Concurrent writers.
    change(patch) {
      w.text = JSON.stringify({ ...JSON.parse(w.text), ...patch });
      w.version += 1;
    },
    remove() {
      w.text = null;
      w.version += 1;
    },
    record: () => JSON.parse(w.text),
    blobPut: () => w.unintendedEffect('blob.put'),
    mkdir: () => w.unintendedEffect('fs.mkdir'),
    writeFile: () => w.unintendedEffect('fs.writeFile'),
  };
  globalThis.__rebuildWorld = w;
  return w;
}

function storyFor(order) {
  const count = order.bookFormat === 'premium' ? 32 : 24;
  return {
    title: 'Rebuilt Title',
    characterDescription: 'A fictional reader.',
    pages: Array.from({ length: count }, (_, i) => ({
      pageNum: i + 1,
      sceneTitle: `Scene ${i + 1}`,
      story: `Rebuilt page ${i + 1}.`,
      imagePrompt: `prompt ${i}`,
    })),
  };
}

function createDeps(w) {
  return {
    now: () => new Date(AT),
    async generateStoryWithMeta(order) {
      w.events.push('story');
      await w.hooks.duringStory?.();
      return { story: storyFor(order), meta: { source: 'template', model: 'template:Fictional', generatedAt: AT } };
    },
    async generateImageResults(prompts) {
      w.events.push('images');
      await w.hooks.duringImages?.();
      return prompts.map((promptUsed, i) => ({
        imageUrl: `https://artifacts.invalid/new-${i}.png`,
        provider: 'inert',
        model: 'inert-model',
        promptUsed,
        latencyMs: 0,
        error: null,
      }));
    },
    async buildPdf() {
      w.events.push('proof');
      await w.hooks.duringProof?.();
      return Buffer.from(PROOF_BYTES);
    },
    async buildPrintInteriorPdf() {
      w.events.push('interior');
      await w.hooks.duringInterior?.();
      return Buffer.from(INTERIOR_BYTES);
    },
    async uploadArtifact(orderId, buffer, filename) {
      w.events.push('upload');
      w.uploads.push({ orderId, filename, bytes: buffer.toString() });
      const n = w.uploads.length;
      await w.hooks.duringUpload?.(n);
      return `https://artifacts.invalid/${orderId}/${filename}`;
    },
  };
}

const FULL_SEQUENCE = [
  'read', 'story', 'images', 'proof', 'interior',
  'read', 'upload', 'read', 'upload', 'read', 'cas',
];

function createBarrier() {
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  return {
    entered,
    release,
    async wait() {
      enter();
      await released;
    },
  };
}

// ── Containment ────────────────────────────────────────────────────────────

test('containment: unapproved imports are refused by the loader', async () => {
  await assert.rejects(import('node:net'), /containment: unapproved import/);
  await assert.rejects(import('fictional-unapproved-package'), /containment: unapproved import/);
  await assert.rejects(import('../src/lib/orders.ts'), /containment: unapproved import/);
});

test('containment: an unintended default effect throws and is counted', async () => {
  const w = createWorld(baseOrder());
  await assert.rejects(rebuildPrintOrder(ID, {}, {}), /unintended default effect: generateStoryWithMeta/);
  assert.deepEqual(w.unintended, ['generateStoryWithMeta']);
  assert.deepEqual(w.casAttempts, []);
});

// ── Prework refusals ───────────────────────────────────────────────────────

const PRINT = 'print_submission_unreconciled';
const SHIPPED = 'already_shipped';
const LULU = 'already_submitted_to_lulu';
const CLAIM = 'fulfillment_claim_held';
const REFUNDED = 'order_refunded';
const REFUND_CLAIM = 'refund_in_progress';
const UNSETTLED = 'payment_unsettled';
const APPROVED = 'approved_proof_immutable';
const HOLD = 'manual_hold';
const MALFORMED_AUDIT = 'audit_evidence_malformed';

// Confirmation-email shapes, following the intent and receipt commits in
// confirmation-email-dispatch.ts. INTENT omits the resend claim on purpose, so
// the confirmation evidence has to refuse by itself.
const INTENT = {
  confirmationEmailState: 'DISPATCH_INTENT_RECORDED',
  confirmationEmailHoldReason: null,
  confirmationEmailAttemptId: 'SENSITIVE-attempt',
  confirmationEmailFirstDispatchIntentAt: AT,
  confirmationEmailDispatchDeadlineAt: AT,
};
const INTENT_CLAIM = {
  emailResendClaimId: 'SENSITIVE-claim',
  emailResendClaimKind: 'order_confirmation',
  emailResendClaimArtifact: 'SENSITIVE-session',
  emailResendClaimAt: AT,
};
const ACCEPTED_ATTEMPT = {
  attemptId: 'SENSITIVE-attempt',
  claimId: 'SENSITIVE-claim',
  intentAt: AT,
  outcome: 'accepted',
  providerMessageId: 'SENSITIVE-message',
};
// A settled receipt keeps its attempt id as history, but releases the claim
// and clears the deadline.
const ACCEPTED_RECEIPT = {
  confirmationEmailState: 'ACCEPTED',
  confirmationEmailHoldReason: null,
  confirmationEmailAttemptId: 'SENSITIVE-attempt',
  confirmationEmailFirstDispatchIntentAt: AT,
  confirmationEmailDispatchDeadlineAt: null,
  confirmationEmailSentAt: AT,
  confirmationEmailAcceptedAt: AT,
  confirmationEmailProviderMessageId: 'SENSITIVE-message',
  confirmationEmailAttempts: [ACCEPTED_ATTEMPT],
  emailResendClaimId: null,
  emailResendClaimKind: null,
  emailResendClaimArtifact: null,
  emailResendClaimAt: null,
};

// SENSITIVE marks values that must never surface in a refusal.
const REFUSALS = [
  // Approval evidence.
  ['approval: reviewStatus', { reviewStatus: 'approved' }, APPROVED],
  ['approval: proofApprovedAt', { proofApprovedAt: AT }, APPROVED],
  ['approval: malformed proofApprovedAt', { proofApprovedAt: 'SENSITIVE' }, APPROVED],
  ['approval: empty proofApprovedAt', { proofApprovedAt: '' }, APPROVED],
  ['approval: printApprovedAt', { printApprovedAt: AT }, APPROVED],
  ['approval: empty printApprovedAt', { printApprovedAt: '' }, APPROVED],
  ['approval: lifecycle status', { fulfillmentStatus: 'proof_approved' }, APPROVED],
  ['approval: audit event', { auditEvents: [{ at: AT, type: 'whole_book_approved' }] }, APPROVED],
  ['audit: non-array', { auditEvents: 'SENSITIVE' }, MALFORMED_AUDIT],
  ['audit: null entry', { auditEvents: [null] }, MALFORMED_AUDIT],
  ['audit: untyped entry', { auditEvents: [{ at: AT, note: 'SENSITIVE' }] }, MALFORMED_AUDIT],

  // printJobStatus with no job id.
  ['print status only: rejected', { printJobStatus: 'REJECTED' }, PRINT],
  ['print status only: cancelled', { printJobStatus: 'CANCELLED' }, PRINT],
  ['print status only: unrecognized', { printJobStatus: 'SENSITIVE-zorp' }, PRINT],
  ['print status only: empty', { printJobStatus: '' }, PRINT],
  ['print status only: number', { printJobStatus: 7 }, PRINT],
  ['print status only: object', { printJobStatus: { odd: 'SENSITIVE' } }, PRINT],

  // Independent submission and shipping evidence.
  ['physical: printJobId', { printJobId: 'job-fictional' }, LULU],
  ['physical: empty printJobId', { printJobId: '' }, PRINT],
  ['physical: numeric printJobId', { printJobId: 42 }, PRINT],
  ['physical: printSubmittedAt', { printSubmittedAt: 'SENSITIVE' }, PRINT],
  ['physical: printSubmissionAttemptedAt', { printSubmissionAttemptedAt: AT }, PRINT],
  ['physical: printSubmissionProofVersion', { printSubmissionProofVersion: 'SENSITIVE' }, PRINT],
  ['physical: printJobReconciliation', { printJobReconciliation: { version: 1, jobId: 'SENSITIVE' } }, PRINT],
  ['physical: malformed printJobReconciliation', { printJobReconciliation: false }, PRINT],
  ['physical: trackingNumber', { trackingNumber: 'SENSITIVE' }, SHIPPED],
  ['physical: trackingUrl', { trackingUrl: 'https://SENSITIVE.invalid' }, SHIPPED],
  ['physical: shippedAt', { shippedAt: AT }, SHIPPED],
  ['physical: shippedEmailSentAt', { shippedEmailSentAt: AT }, SHIPPED],
  ['physical: shipped email claim', { emailResendClaimKind: 'shipped' }, SHIPPED],
  ['physical: status shipped', { status: 'shipped' }, SHIPPED],
  ['physical: status in production', { status: 'print_in_production' }, 'already_in_production'],
  ['physical: unknown order status', { status: 'SENSITIVE-delivered' }, PRINT],
  ['physical: missing order status', { status: undefined }, PRINT],
  ['physical: submitting_to_print', { fulfillmentStatus: 'submitting_to_print' }, LULU],
  ['physical: complete', { fulfillmentStatus: 'complete' }, LULU],
  ['ambiguity error only', { fulfillmentStatus: 'failed_manual_review', fulfillmentLastError: 'print_submission_ambiguous: SENSITIVE' }, PRINT],
  ['malformed last error', { fulfillmentLastError: { odd: 'SENSITIVE' } }, PRINT],

  // Legacy ambiguity latch, with no other submission evidence on the record.
  ['ambiguity latch: true', { printLegacyAmbiguityObserved: true }, PRINT],
  ['ambiguity latch: null', { printLegacyAmbiguityObserved: null }, PRINT],
  ['ambiguity latch: string false', { printLegacyAmbiguityObserved: 'false' }, PRINT],
  ['ambiguity latch: string true', { printLegacyAmbiguityObserved: 'true' }, PRINT],
  ['ambiguity latch: empty string', { printLegacyAmbiguityObserved: '' }, PRINT],
  ['ambiguity latch: other string', { printLegacyAmbiguityObserved: 'SENSITIVE' }, PRINT],
  ['ambiguity latch: zero', { printLegacyAmbiguityObserved: 0 }, PRINT],
  ['ambiguity latch: one', { printLegacyAmbiguityObserved: 1 }, PRINT],
  ['ambiguity latch: object', { printLegacyAmbiguityObserved: { odd: 'SENSITIVE' } }, PRINT],
  ['ambiguity latch: empty array', { printLegacyAmbiguityObserved: [] }, PRINT],
  ['ambiguity latch: array of false', { printLegacyAmbiguityObserved: [false] }, PRINT],

  // Refund claims, including orphan fields.
  ['refund claim: complete', { refundClaimId: 'SENSITIVE', refundClaimAt: AT, refundPaymentIntent: 'SENSITIVE' }, REFUND_CLAIM],
  ['refund claim: id only', { refundClaimId: 'SENSITIVE' }, REFUND_CLAIM],
  ['refund claim: orphan time', { refundClaimAt: AT }, REFUND_CLAIM],
  ['refund claim: orphan intent', { refundPaymentIntent: 'SENSITIVE' }, REFUND_CLAIM],
  ['refund claim: empty id', { refundClaimId: '' }, REFUND_CLAIM],

  // Payment.
  ['payment: full refund', { paymentStatus: 'refunded', refundedAt: AT }, REFUNDED],
  ['payment: refundedAt while paid', { refundedAt: AT }, REFUNDED],
  ['payment: stripeRefundId while paid', { stripeRefundId: 'SENSITIVE' }, REFUNDED],
  ['payment: refundReason only', { refundReason: 'SENSITIVE' }, REFUNDED],
  ['payment: refunded amount while paid', { stripeRefundedAmountCents: 100 }, REFUNDED],
  ['payment: malformed refunded amount', { stripeRefundedAmountCents: 'SENSITIVE' }, REFUNDED],
  ['payment: partial refund', { paymentStatus: 'partially_refunded' }, 'not_paid'],
  ['payment: failed', { paymentStatus: 'failed' }, 'not_paid'],
  ['payment: pending', { paymentStatus: 'pending' }, 'not_paid'],
  ['payment: unknown', { paymentStatus: 'mystery' }, 'not_paid'],
  ['payment: absent', { paymentStatus: undefined }, 'not_paid'],
  ['settlement: missing paidAt', { paidAt: undefined }, UNSETTLED],
  ['settlement: null paidAt', { paidAt: null }, UNSETTLED],
  ['settlement: malformed paidAt', { paidAt: 'SENSITIVE' }, UNSETTLED],
  ['settlement: future paidAt', { paidAt: FUTURE }, UNSETTLED],
  ['settlement: missing amount', { settledAmountCents: undefined }, UNSETTLED],
  ['settlement: zero amount', { settledAmountCents: 0 }, UNSETTLED],
  ['settlement: negative amount', { settledAmountCents: -1 }, UNSETTLED],
  ['settlement: fractional amount', { settledAmountCents: 10.5 }, UNSETTLED],
  ['settlement: string amount', { settledAmountCents: '4425' }, UNSETTLED],
  ['payment audit: settlement conflict', { auditEvents: [{ at: AT, type: 'payment_settlement_conflict' }] }, UNSETTLED],
  ['payment audit: terminal state', { auditEvents: [{ at: AT, type: 'payment_terminal_state_recorded' }] }, UNSETTLED],
  ['payment audit: upgrade conflict', { auditEvents: [{ at: AT, type: 'print_upgrade_settlement_conflict' }] }, UNSETTLED],
  ['payment audit: refund issued', { auditEvents: [{ at: AT, type: 'refund_issued' }] }, REFUNDED],

  // Claims.
  ['claim: active', { fulfillmentKickoffId: 'SENSITIVE', fulfillmentKickoffAt: new Date().toISOString() }, CLAIM],
  ['claim: expired', { fulfillmentKickoffId: 'SENSITIVE', fulfillmentKickoffAt: '2020-01-01T00:00:00.000Z' }, CLAIM],
  ['claim: malformed time', { fulfillmentKickoffId: 'SENSITIVE', fulfillmentKickoffAt: 'not-a-time' }, CLAIM],
  ['claim: id without time', { fulfillmentKickoffId: 'SENSITIVE' }, CLAIM],
  ['claim: time without id', { fulfillmentKickoffAt: AT }, CLAIM],
  ['claim: empty id', { fulfillmentKickoffId: '' }, CLAIM],
  ['claim: in-progress state without lease', { fulfillmentStatus: 'generating_images' }, CLAIM],
  ['claim: unknown lifecycle state', { fulfillmentStatus: 'SENSITIVE' }, CLAIM],
  ['claim: email resend', { emailResendClaimId: 'SENSITIVE', emailResendClaimKind: 'proof_ready' }, CLAIM],
  ['claim: orphan email resend time', { emailResendClaimAt: AT }, CLAIM],

  // Confirmation dispatch: active, held, pending or unknown states.
  ['confirmation: intent with its claim', { ...INTENT, ...INTENT_CLAIM }, CLAIM],
  ['confirmation: intent without a claim', INTENT, CLAIM],
  ['confirmation: intent state only', { confirmationEmailState: 'DISPATCH_INTENT_RECORDED' }, CLAIM],
  ['confirmation: reconciliation hold', { ...INTENT, confirmationEmailState: 'RECONCILIATION_REQUIRED', confirmationEmailHoldReason: 'ambiguous_dispatch' }, CLAIM],
  ['confirmation: reconciliation state only', { confirmationEmailState: 'RECONCILIATION_REQUIRED' }, CLAIM],
  ['confirmation: reconciled accepted', { ...ACCEPTED_RECEIPT, confirmationEmailState: 'RECONCILED_ACCEPTED' }, CLAIM],
  ['confirmation: owner-authorized resend', { ...ACCEPTED_RECEIPT, confirmationEmailState: 'OWNER_AUTHORIZED_RESEND_SENT' }, CLAIM],
  ['confirmation: snapshotted', { confirmationEmailState: 'SNAPSHOTTED' }, CLAIM],
  ['confirmation: retryable failure', { confirmationEmailState: 'PROVABLY_PRE_DISPATCH_FAILED' }, CLAIM],
  ['confirmation: unknown state', { confirmationEmailState: 'SENSITIVE' }, CLAIM],
  ['confirmation: empty state', { confirmationEmailState: '' }, CLAIM],
  ['confirmation: object state', { confirmationEmailState: { odd: 'SENSITIVE' } }, CLAIM],

  // Confirmation evidence with no state to explain it.
  ['confirmation orphan: attempt id', { confirmationEmailAttemptId: 'SENSITIVE' }, CLAIM],
  ['confirmation orphan: empty attempt id', { confirmationEmailAttemptId: '' }, CLAIM],
  ['confirmation orphan: deadline', { confirmationEmailDispatchDeadlineAt: AT }, CLAIM],
  ['confirmation orphan: malformed deadline', { confirmationEmailDispatchDeadlineAt: 'SENSITIVE' }, CLAIM],
  ['confirmation orphan: hold reason', { confirmationEmailHoldReason: 'legacy_unresolved' }, CLAIM],
  ['confirmation orphan: malformed hold reason', { confirmationEmailHoldReason: false }, CLAIM],
  ['confirmation orphan: first intent', { confirmationEmailFirstDispatchIntentAt: AT }, CLAIM],
  ['confirmation orphan: attempt history', { confirmationEmailAttempts: [ACCEPTED_ATTEMPT] }, CLAIM],
  ['confirmation orphan: provider message', { confirmationEmailProviderMessageId: 'SENSITIVE' }, CLAIM],
  ['confirmation orphan: acceptance time', { confirmationEmailAcceptedAt: AT }, CLAIM],
  ['confirmation orphan: envelope reference', { confirmationEmailEnvelopeRef: { key: 'SENSITIVE' } }, CLAIM],
  ['confirmation: malformed legacy receipt', { confirmationEmailSentAt: 'SENSITIVE' }, CLAIM],

  // ACCEPTED counts as settled only with a complete, consistent receipt.
  ['confirmation accepted: state only', { confirmationEmailState: 'ACCEPTED' }, CLAIM],
  ['confirmation accepted: claim remains', { ...ACCEPTED_RECEIPT, ...INTENT_CLAIM }, CLAIM],
  ['confirmation accepted: deadline remains', { ...ACCEPTED_RECEIPT, confirmationEmailDispatchDeadlineAt: AT }, CLAIM],
  ['confirmation accepted: hold remains', { ...ACCEPTED_RECEIPT, confirmationEmailHoldReason: 'receipt_write_failed' }, CLAIM],
  ['confirmation accepted: missing sent time', { ...ACCEPTED_RECEIPT, confirmationEmailSentAt: null }, CLAIM],
  ['confirmation accepted: malformed acceptance time', { ...ACCEPTED_RECEIPT, confirmationEmailAcceptedAt: 'SENSITIVE' }, CLAIM],
  ['confirmation accepted: missing first intent', { ...ACCEPTED_RECEIPT, confirmationEmailFirstDispatchIntentAt: null }, CLAIM],
  ['confirmation accepted: empty message id', { ...ACCEPTED_RECEIPT, confirmationEmailProviderMessageId: '' }, CLAIM],
  ['confirmation accepted: missing attempt id', { ...ACCEPTED_RECEIPT, confirmationEmailAttemptId: null }, CLAIM],
  ['confirmation accepted: malformed history', { ...ACCEPTED_RECEIPT, confirmationEmailAttempts: 'SENSITIVE' }, CLAIM],
  ['confirmation accepted: null history entry', { ...ACCEPTED_RECEIPT, confirmationEmailAttempts: [null] }, CLAIM],
  ['confirmation accepted: other attempt', { ...ACCEPTED_RECEIPT, confirmationEmailAttemptId: 'SENSITIVE-other' }, CLAIM],
  ['confirmation accepted: ambiguous attempt', { ...ACCEPTED_RECEIPT, confirmationEmailAttempts: [{ ...ACCEPTED_ATTEMPT, outcome: 'ambiguous' }] }, CLAIM],
  ['confirmation accepted: other message', { ...ACCEPTED_RECEIPT, confirmationEmailAttempts: [{ ...ACCEPTED_ATTEMPT, providerMessageId: 'SENSITIVE-other' }] }, CLAIM],

  // Dispositions and holds.
  ['disposition', { internalDisposition: 'abandoned_internal_test' }, 'internal_disposition'],
  ['disposition: orphan time', { internalDispositionAt: AT }, 'internal_disposition'],
  ['hold: manual_hold mode', { fulfillmentMode: 'manual_hold' }, HOLD],
  ['hold: manual intervention', { manualInterventionRequired: true }, HOLD],
  ['hold: malformed manual intervention', { manualInterventionRequired: 'SENSITIVE' }, HOLD],
  ['hold: QA blocker', { qaBlockedReason: 'SENSITIVE' }, HOLD],

  // Existing narrower refusals.
  ['existing: digital', { bookFormat: 'digital' }, 'not_print_format'],
  ['existing: media-backed story', { theme: 'custom-voice-story', documentBlobPath: 'fictional.pdf' }, 'media_story_manual_review_required'],
  ['existing: shipped outranks media', { theme: 'custom-voice-story', documentBlobPath: 'fictional.pdf', status: 'shipped' }, SHIPPED],
];

for (const [label, overrides, reason] of REFUSALS) {
  test(`prework refusal, no effects: ${label}`, async () => {
    const w = createWorld(baseOrder(overrides));
    const before = w.text;
    for (const dryRun of [false, true]) {
      const outcome = await rebuildPrintOrder(ID, { dryRun }, createDeps(w));
      assert.equal(outcome.ok, false);
      assert.equal(outcome.reason, reason);
      assert.equal(JSON.stringify(outcome).includes('SENSITIVE'), false);
    }
    assert.deepEqual(w.events, ['read', 'read'], 'one read per call and nothing else');
    assert.deepEqual(w.uploads, []);
    assert.deepEqual(w.casAttempts, []);
    assert.deepEqual(w.unintended, []);
    assert.equal(w.text, before, 'record and artifact references are byte-identical');
    assert.equal(w.version, 1);
  });
}

test('prework refusal: missing record', async () => {
  const w = createWorld(null);
  const outcome = await rebuildPrintOrder(ID, {}, createDeps(w));
  assert.equal(outcome.reason, 'order_not_found');
  assert.deepEqual(w.events, ['read']);
});

// ── Allowed controls ───────────────────────────────────────────────────────

test('safety check stays open for settled, unapproved, unsubmitted legacy orders', () => {
  const allowed = [
    {},
    { status: 'order_received' },
    { fulfillmentStatus: undefined },
    { fulfillmentStatus: 'not_started' },
    { fulfillmentStatus: 'delivery_email_failed' },
    { fulfillmentStatus: 'failed_manual_review', fulfillmentLastError: 'pdf_generation_failed' },
    { fulfillmentMode: 'auto' },
    { manualInterventionRequired: false },
    { stripeRefundedAmountCents: 0 },
    { auditEvents: undefined },
    { settledAmountCents: 5900 },
  ];
  for (const overrides of allowed) {
    const order = baseOrder(overrides);
    const before = JSON.stringify(order);
    assert.equal(checkRebuildSafety(order), null, JSON.stringify(overrides));
    assert.equal(JSON.stringify(order), before);
  }
});

for (const [label, confirmation] of [
  ['accepted receipt with a retained attempt id', ACCEPTED_RECEIPT],
  ['legacy sent receipt without a state', { confirmationEmailSentAt: AT }],
]) {
  test(`settled confirmation rebuilds and is preserved: ${label}`, async () => {
    const w = createWorld(baseOrder(confirmation));
    const confirmationFields = () => Object.fromEntries(
      Object.entries(w.record()).filter(([key]) => /^(confirmationEmail|emailResendClaim)/.test(key)),
    );
    const before = confirmationFields();
    assert.deepEqual(before, confirmation);
    const outcome = await rebuildPrintOrder(ID, {}, createDeps(w));
    assert.equal(outcome.ok, true);
    assert.deepEqual(w.events, FULL_SEQUENCE);
    assert.deepEqual(w.casAttempts, ['v1']);
    assert.equal(w.casCommits, 1);
    assert.deepEqual(confirmationFields(), before);
    assert.deepEqual(w.unintended, []);
  });
}

for (const [label, overrides] of [
  ['false', { printLegacyAmbiguityObserved: false }],
  ['absent', {}],
]) {
  test(`permitted ambiguity latch rebuilds and is unchanged: ${label}`, async () => {
    const w = createWorld(baseOrder(overrides));
    const before = w.text;
    const planned = await rebuildPrintOrder(ID, { dryRun: true }, createDeps(w));
    assert.equal(planned.ok, true);
    assert.deepEqual(w.events, ['read']);
    assert.equal(w.text, before);

    w.events.length = 0;
    const outcome = await rebuildPrintOrder(ID, {}, createDeps(w));
    assert.equal(outcome.ok, true);
    assert.deepEqual(w.events, FULL_SEQUENCE);
    assert.equal(w.casCommits, 1);
    const after = w.record();
    assert.equal(Object.hasOwn(after, 'printLegacyAmbiguityObserved'), label === 'false');
    assert.equal(after.printLegacyAmbiguityObserved, overrides.printLegacyAmbiguityObserved);
    assert.deepEqual(w.unintended, []);
  });
}

// Payment time against the current wall clock. createDeps always supplies an
// audit time later than paidAt, so these also show deps.now is not the clock.

const PAID_AT = '2026-01-02T03:04:05.000Z';
const PAID_AT_MS = Date.parse(PAID_AT);

async function withClock(clock, run) {
  const original = Date.now;
  Date.now = clock;
  try {
    return await run();
  } finally {
    Date.now = original;
  }
}

for (const [label, nowMs] of [['at paidAt', PAID_AT_MS], ['just after paidAt', PAID_AT_MS + 1]]) {
  test(`wall clock ${label} permits dry run and rebuild`, async () => {
    const w = createWorld(baseOrder({ paidAt: PAID_AT }));
    await withClock(() => nowMs, async () => {
      const planned = await rebuildPrintOrder(ID, { dryRun: true }, createDeps(w));
      assert.equal(planned.ok, true);
      assert.deepEqual(w.events, ['read']);
      w.events.length = 0;
      const outcome = await rebuildPrintOrder(ID, {}, createDeps(w));
      assert.equal(outcome.ok, true);
    });
    assert.deepEqual(w.events, FULL_SEQUENCE);
    assert.equal(w.casCommits, 1);
    assert.equal(w.record().paidAt, PAID_AT);
    assert.deepEqual(w.unintended, []);
  });
}

const UNUSABLE_CLOCKS = [
  ['just before paidAt', PAID_AT_MS - 1],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
];

for (const [label, nowMs] of UNUSABLE_CLOCKS) {
  test(`wall clock ${label} refuses before any effect`, async () => {
    const w = createWorld(baseOrder({ paidAt: PAID_AT }));
    const before = w.text;
    await withClock(() => nowMs, async () => {
      for (const dryRun of [false, true]) {
        const outcome = await rebuildPrintOrder(ID, { dryRun }, createDeps(w));
        assert.equal(outcome.ok, false);
        assert.equal(outcome.reason, UNSETTLED);
      }
    });
    assert.deepEqual(w.events, ['read', 'read']);
    assert.deepEqual(w.uploads, []);
    assert.deepEqual(w.casAttempts, []);
    assert.deepEqual(w.unintended, []);
    assert.equal(w.text, before);
    assert.equal(w.version, 1);
  });

  // The record and its version never change here, so only a fresh clock read at
  // the next boundary can refuse.
  for (const [point, hook, at, uploads] of [
    ['before upload 1', 'duringInterior', undefined, 0],
    ['inside upload 1', 'duringUpload', 1, 1],
    ['inside upload 2', 'duringUpload', 2, 2],
  ]) {
    test(`wall clock becoming ${label} ${point} stops at the next boundary`, async () => {
      let nowMs2 = PAID_AT_MS + 1;
      const w = createWorld(baseOrder({ paidAt: PAID_AT }), {
        [hook]: (n) => {
          if (n === at) nowMs2 = nowMs;
        },
      });
      const before = w.text;
      const outcome = await withClock(() => nowMs2, () => rebuildPrintOrder(ID, {}, createDeps(w)));
      assert.equal(outcome.ok, false);
      assert.equal(outcome.reason, UNSETTLED);
      assert.equal(w.uploads.length, uploads);
      assert.equal(w.reads, uploads + 2);
      assert.deepEqual(w.casAttempts, []);
      assert.equal(w.text, before);
      assert.equal(w.version, 1);
      assert.deepEqual(w.unintended, []);
    });
  }
}

test('dry run of an eligible order plans without effects', async () => {
  const w = createWorld(baseOrder());
  const before = w.text;
  const outcome = await rebuildPrintOrder(ID, { dryRun: true }, createDeps(w));
  assert.equal(outcome.ok, true);
  assert.equal(outcome.dryRun, true);
  assert.equal(outcome.result, undefined);
  assert.equal(outcome.plan.targetStoryPageCount, 24);
  assert.deepEqual(w.events, ['read']);
  assert.equal(w.text, before);
});

for (const [bookFormat, pages, interiorPages] of [['classic', 24, 32], ['premium', 32, 38]]) {
  test(`stable ${bookFormat} rebuild rechecks at each boundary and commits once`, async () => {
    const w = createWorld(baseOrder({ bookFormat }));
    const original = w.record();
    const outcome = await rebuildPrintOrder(ID, {}, createDeps(w));
    assert.equal(outcome.ok, true);
    assert.equal(outcome.result.pageCount, pages);
    assert.equal(outcome.result.interiorPageCount, interiorPages);
    assert.deepEqual(w.events, FULL_SEQUENCE);
    assert.deepEqual(w.casAttempts, ['v1']);
    assert.equal(w.casCommits, 1);
    assert.equal(w.version, 2);
    assert.deepEqual(w.unintended, []);

    const after = w.record();
    assert.equal(after.pageArtifacts.length, pages);
    assert.equal(after.storyArtifactUrl, outcome.result.proofUrl);
    assert.equal(after.printInteriorArtifactUrl, outcome.result.interiorUrl);
    assert.equal(after.printCoverArtifactUrl, null);
    assert.equal(after.reviewStatus, 'in_review');
    assert.equal(after.paidAt, original.paidAt);
    assert.equal(after.settledAmountCents, original.settledAmountCents);
    assert.deepEqual(after.auditEvents[0], original.auditEvents[0]);
    assert.equal(after.auditEvents.length, 2);
    assert.equal(after.auditEvents[1].type, 'proof_rebuilt');
    assert.deepEqual(w.uploads.map((u) => u.bytes), [PROOF_BYTES, INTERIOR_BYTES]);
    assert.notEqual(w.uploads[0].filename, w.uploads[1].filename);
  });
}

// ── Races ──────────────────────────────────────────────────────────────────

const CHANGES = [
  ['approval', (w) => w.change({ reviewStatus: 'approved', proofApprovedAt: AT }), APPROVED],
  ['refund', (w) => w.change({ paymentStatus: 'refunded', refundedAt: AT }), REFUNDED],
  ['refund claim', (w) => w.change({ refundClaimId: 'claim-fictional' }), REFUND_CLAIM],
  ['physical status', (w) => w.change({ printJobStatus: 'CREATED' }), PRINT],
  ['kickoff claim', (w) => w.change({ fulfillmentKickoffId: 'kick-fictional', fulfillmentKickoffAt: AT }), CLAIM],
  ['confirmation intent', (w) => w.change(INTENT), CLAIM],
  ['confirmation reconciliation', (w) => w.change({
    ...INTENT,
    confirmationEmailState: 'RECONCILIATION_REQUIRED',
    confirmationEmailHoldReason: 'ambiguous_dispatch',
  }), CLAIM],
  ['future payment time', (w) => w.change({ paidAt: FUTURE }), UNSETTLED],
  ['ambiguity latch', (w) => w.change({ printLegacyAmbiguityObserved: true }), PRINT],
  ['malformed ambiguity latch', (w) => w.change({ printLegacyAmbiguityObserved: 'false' }), PRINT],
  ['version only', (w) => w.change({}), 'order_changed_during_rebuild'],
  ['disappearance', (w) => w.remove(), 'order_not_found'],
];

const onlyAt = (target, wait) => (n) => (n === target ? wait() : undefined);

const POINTS = [
  { name: 'during story generation', hook: 'duringStory', atBarrier: 0, uploads: 0, reads: 2, cas: 0 },
  { name: 'during image generation', hook: 'duringImages', atBarrier: 0, uploads: 0, reads: 2, cas: 0 },
  { name: 'during proof render', hook: 'duringProof', atBarrier: 0, uploads: 0, reads: 2, cas: 0 },
  { name: 'during interior render', hook: 'duringInterior', atBarrier: 0, uploads: 0, reads: 2, cas: 0 },
  // The first upload was already authorised by the read that just completed.
  { name: 'after the read that precedes upload 1', hook: 'afterRead', n: 2, atBarrier: 0, uploads: 1, reads: 3, cas: 0 },
  { name: 'inside upload 1', hook: 'duringUpload', n: 1, atBarrier: 1, uploads: 1, reads: 3, cas: 0 },
  { name: 'inside upload 2', hook: 'duringUpload', n: 2, atBarrier: 2, uploads: 2, reads: 4, cas: 0 },
  { name: 'after the final read, before CAS', hook: 'afterRead', n: 4, atBarrier: 2, uploads: 2, reads: 4, cas: 1 },
];

for (const point of POINTS) {
  for (const [change, apply, recheckReason] of CHANGES) {
    test(`race ${point.name}: ${change}`, async () => {
      const barrier = createBarrier();
      const hook = point.n ? onlyAt(point.n, barrier.wait) : barrier.wait;
      const w = createWorld(baseOrder(), { [point.hook]: hook });
      const pending = rebuildPrintOrder(ID, {}, createDeps(w));
      await Promise.race([
        barrier.entered,
        pending.then(() => { throw new Error('rebuild finished without reaching the barrier'); }),
      ]);
      assert.equal(w.uploads.length, point.atBarrier, 'uploads started when the change lands');
      assert.equal(w.casAttempts.length, 0);

      apply(w);
      const concurrentText = w.text;
      const concurrentVersion = w.version;
      barrier.release();

      const outcome = await pending;
      assert.equal(outcome.ok, false);
      assert.equal(outcome.reason, point.cas ? 'order_changed_during_rebuild' : recheckReason);
      assert.equal(w.uploads.length, point.uploads);
      assert.equal(w.reads, point.reads);
      assert.deepEqual(w.casAttempts, point.cas ? ['v1'] : [], 'never rebased or retried');
      assert.equal(w.casCommits, 0);
      assert.equal(w.text, concurrentText, 'concurrent evidence is untouched');
      assert.equal(w.version, concurrentVersion);
      assert.deepEqual(w.unintended, []);
    });
  }
}

// ── Failures ───────────────────────────────────────────────────────────────

for (const failingRead of [1, 2, 3, 4]) {
  test(`read ${failingRead} failing stops the rebuild without retry`, async () => {
    const w = createWorld(baseOrder(), {
      beforeRead(n) {
        if (n === failingRead) throw new Error('synthetic read failure');
      },
    });
    const before = w.text;
    await assert.rejects(rebuildPrintOrder(ID, {}, createDeps(w)), /synthetic read failure/);
    assert.equal(w.reads, failingRead);
    assert.equal(w.uploads.length, Math.max(0, failingRead - 2));
    assert.deepEqual(w.casAttempts, []);
    assert.equal(w.text, before);
  });
}

for (const failingUpload of [1, 2]) {
  test(`upload ${failingUpload} failing is not retried and never commits`, async () => {
    const w = createWorld(baseOrder(), {
      duringUpload(n) {
        if (n === failingUpload) throw new Error('synthetic upload failure');
      },
    });
    const before = w.text;
    await assert.rejects(rebuildPrintOrder(ID, {}, createDeps(w)), /synthetic upload failure/);
    assert.equal(w.uploads.length, failingUpload);
    assert.equal(w.reads, failingUpload + 1);
    assert.deepEqual(w.casAttempts, []);
    assert.equal(w.text, before);
  });
}

test('a throwing CAS is attempted once and propagates', async () => {
  const w = createWorld(baseOrder(), {
    duringCas() {
      throw new Error('synthetic CAS failure');
    },
  });
  const before = w.text;
  await assert.rejects(rebuildPrintOrder(ID, {}, createDeps(w)), /synthetic CAS failure/);
  assert.deepEqual(w.events, FULL_SEQUENCE);
  assert.deepEqual(w.casAttempts, ['v1']);
  assert.equal(w.text, before);
});

// ── Dependency mutation ────────────────────────────────────────────────────

test('mutating dependencies cannot alter the snapshot, artifacts or evidence', async () => {
  const w = createWorld(baseOrder());
  const original = w.record();
  const inert = createDeps(w);
  let mutations = 0;
  let retainedStory;
  let retainedMeta;
  let retainedImages;
  let retainedInterior;

  const vandalizeOrder = (order) => {
    mutations += 1;
    order.id = 'ord_vandal';
    order.childName = 'Vandal';
    order.paidAt = null;
    order.settledAmountCents = 1;
    order.refundClaimId = 'claim-vandal';
    order.auditEvents.length = 0;
    order.pageArtifacts.length = 0;
  };
  const vandalizeRender = (story, order, urls) => {
    vandalizeOrder(order);
    story.title = 'Vandal';
    story.pages[0].story = 'Vandal';
    story.pages[0].textLayout.zone = 'vandal';
    urls.fill('https://artifacts.invalid/vandal.png');
  };

  const outcome = await rebuildPrintOrder(ID, {}, {
    ...inert,
    async generateStoryWithMeta(order) {
      const generated = await inert.generateStoryWithMeta(order);
      retainedStory = generated.story;
      retainedMeta = generated.meta;
      vandalizeOrder(order);
      return generated;
    },
    async generateImageResults(prompts) {
      retainedStory.title = 'Vandal';
      retainedStory.pages[1].story = 'Vandal';
      retainedMeta.model = 'vandal';
      retainedImages = await inert.generateImageResults(prompts);
      prompts.fill('vandal');
      return retainedImages;
    },
    async buildPdf(story, order, urls) {
      retainedImages[0].imageUrl = 'https://artifacts.invalid/vandal.png';
      vandalizeRender(story, order, urls);
      return inert.buildPdf();
    },
    async buildPrintInteriorPdf(story, order, urls) {
      assert.equal(story.title, 'Rebuilt Title', 'second renderer gets its own copy');
      assert.equal(order.childName, 'Testa');
      assert.equal(urls[1], 'https://artifacts.invalid/new-0.png');
      vandalizeRender(story, order, urls);
      retainedInterior = await inert.buildPrintInteriorPdf();
      return retainedInterior;
    },
    async uploadArtifact(orderId, buffer, filename) {
      const url = await inert.uploadArtifact(orderId, buffer, filename);
      retainedInterior.fill(0);
      buffer.fill(0);
      return url;
    },
  });

  assert.equal(mutations, 3, 'every vandalizing dependency ran');
  assert.equal(outcome.ok, true);
  assert.equal(w.casCommits, 1);
  const after = w.record();
  assert.equal(after.id, original.id);
  assert.equal(after.childName, original.childName);
  assert.equal(after.paidAt, original.paidAt);
  assert.equal(after.settledAmountCents, original.settledAmountCents);
  assert.equal(after.refundClaimId, undefined);
  assert.deepEqual(after.auditEvents[0], original.auditEvents[0]);
  assert.equal(after.auditEvents[1].meta.previousPageCount, 6);
  assert.equal(after.printTitle, 'Rebuilt Title');
  assert.equal(after.storyMeta.model, 'template:Fictional');
  assert.equal(after.pageArtifacts[0].storyText, 'Rebuilt page 1.');
  assert.equal(after.pageArtifacts[1].storyText, 'Rebuilt page 2.');
  assert.equal(after.pageArtifacts[0].textLayout.zone, 'bottom_band');
  assert.equal(after.pageArtifacts[0].currentImageUrl, 'https://artifacts.invalid/new-0.png');
  assert.equal(after.pageArtifacts[0].versionHistory[0].promptUsed, 'final:prompt 0');
  assert.equal(after.proofSourceFingerprint, 'pf_Rebuilt Title|Rebuilt page 1.|Testa|https://artifacts.invalid/new-0.png');
  assert.deepEqual(w.uploads.map((u) => [u.orderId, u.bytes]), [[ID, PROOF_BYTES], [ID, INTERIOR_BYTES]]);
  assert.equal(after.printInteriorMd5, crypto.createHash('md5').update(INTERIOR_BYTES).digest('hex'));
});

// ── Default uploader ───────────────────────────────────────────────────────

async function withToken(token, run) {
  const previous = process.env.BLOB_READ_WRITE_TOKEN;
  if (token === null) delete process.env.BLOB_READ_WRITE_TOKEN;
  else process.env.BLOB_READ_WRITE_TOKEN = token;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = previous;
  }
}

test('default blob upload forbids overwrite, for both rebuild artifacts', async () => {
  await withToken('synthetic-token', async () => {
    const w = createWorld(baseOrder());
    w.blobPut = async (path, body, options) => {
      w.blobPuts.push({ path, body: body.toString(), options });
      return { url: 'https://artifacts.invalid/' + path };
    };
    const deps = createDeps(w);
    delete deps.uploadArtifact;
    const outcome = await rebuildPrintOrder(ID, {}, deps);
    assert.equal(outcome.ok, true);
    assert.equal(w.blobPuts.length, 2);
    assert.deepEqual(w.blobPuts.map((p) => p.body), [PROOF_BYTES, INTERIOR_BYTES]);
    for (const call of w.blobPuts) {
      assert.ok(call.path.startsWith(`test-ns/orders/${ID}/`));
      assert.equal(call.options.allowOverwrite, false);
      assert.equal(call.options.addRandomSuffix, false);
    }
    assert.deepEqual(w.unintended, []);
  });
});

test('default blob upload propagates an existing-object refusal without retry', async () => {
  await withToken('synthetic-token', async () => {
    const w = createWorld(baseOrder());
    w.blobPut = async (path) => {
      w.blobPuts.push(path);
      throw new Error('synthetic object exists');
    };
    await assert.rejects(defaultUploadArtifact(ID, Buffer.from('x'), 'proofs/a.pdf'), /synthetic object exists/);
    assert.equal(w.blobPuts.length, 1);
    assert.deepEqual(w.unintended, []);
  });
});

test('default filesystem upload uses exclusive create and propagates EEXIST', async () => {
  await withToken(null, async () => {
    const w = createWorld(baseOrder());
    w.mkdir = async () => { w.fsCalls.push('mkdir'); };
    w.writeFile = async (path, body, options) => {
      w.fsCalls.push('writeFile');
      assert.ok(path.endsWith('a.pdf'));
      assert.deepEqual(options, { flag: 'wx' });
      if (w.fsCalls.length > 2) throw Object.assign(new Error('synthetic exists'), { code: 'EEXIST' });
    };
    const url = await defaultUploadArtifact(ID, Buffer.from('x'), 'proofs/a.pdf');
    assert.ok(url.endsWith(`/api/order/${ID}/artifact/proofs/a.pdf`));
    await assert.rejects(defaultUploadArtifact(ID, Buffer.from('y'), 'proofs/a.pdf'), { code: 'EEXIST' });
    assert.deepEqual(w.fsCalls, ['mkdir', 'writeFile', 'mkdir', 'writeFile']);
    assert.deepEqual(w.unintended, []);
  });
});
