import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  triggerFulfillment,
  approvePrintProof,
  backoffMs,
  MAX_RETRIES,
  proofSourceFingerprint,
  rebuildProofFromPageArtifacts,
  type FulfillmentDeps,
} from '../src/lib/fulfillment.ts';
import {
  createOrderRecord,
  persistOrder,
  getOrder,
  recordStripeTerminalPaymentState,
  updateFulfillmentState,
  withOrderTransaction,
} from '../src/lib/orders.ts';
import type { OrderRecord } from '../src/lib/orders.ts';
import type { StoryContent } from '../src/lib/fulfillment-types.ts';
import { padPageSet } from './support/full-page-set.ts';

// ── Shared test fixtures ──────────────────────────────────────────────────────

const MOCK_STORY: StoryContent = {
  title: "Luna's Great Adventure",
  dedication: 'For Luna, with love.',
  characterDescription: 'A brave child named Luna.',
  // 24 story pages — the digital/classic contract now enforced before proof
  // readiness. The first three keep their named scenes; the rest are valid
  // filler so the set satisfies the count/contiguity gate.
  pages: [
    { pageNum: 1, sceneTitle: 'The Beginning', story: 'Luna set off on her quest.', imagePrompt: 'Luna in a forest' },
    { pageNum: 2, sceneTitle: 'The Challenge', story: 'Luna faced a great challenge.', imagePrompt: 'Luna climbing' },
    { pageNum: 3, sceneTitle: 'The Victory', story: 'Luna triumphed and returned home.', imagePrompt: 'Luna cheering' },
    ...Array.from({ length: 21 }, (_, i) => ({
      pageNum: i + 4,
      sceneTitle: `Scene ${i + 4}`,
      story: `Luna adventure page ${i + 4}.`,
      imagePrompt: `Luna scene ${i + 4}`,
    })),
  ],
};

const MOCK_PDF = Buffer.from('%PDF-1.4 mock');

const PASS_DEPS: FulfillmentDeps = {
  generateStory: async () => MOCK_STORY,
  generateImages: async (prompts) => prompts.map((_, index) => `https://cdn.example.com/page-${index + 1}.jpg`),
  buildPdf: async () => MOCK_PDF,
  buildPrintInteriorPdf: async () => Buffer.from('%PDF-1.4 mock-interior'),
  buildPrintCoverPdf: () => Buffer.from('%PDF-1.4 mock-cover'),
  calculateCoverDimensions: async () => ({ widthPt: 1200, heightPt: 650 }),
  uploadArtifact: async (orderId, _buffer, filename) => `https://cdn.example.com/${orderId}/${filename}`,
  submitPrint: async () => ({ jobId: 'lulu-job-001' }),
  sleep: async () => {},
  getBaseUrl: () => 'https://test.herostorybooks.com',
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeTmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-fulfill-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  return dir;
}

function cleanupTmpDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HSB_ORDER_STORE_DIR;
}

async function makeOrder(
  overrides: Partial<OrderRecord> = {},
  dir: string,
): Promise<OrderRecord> {
  const base = createOrderRecord(
    { childName: 'Luna', bookFormat: 'digital', email: 'luna@example.com' },
    {
      id: `ord_${Math.random().toString(36).slice(2, 10)}`,
      now: '2026-04-23T10:00:00Z',
      fulfillmentMode: 'auto',
    },
  );
  const order: OrderRecord = { ...base, ...overrides };
  await persistOrder(order);
  return order;
}

// ── backoffMs ─────────────────────────────────────────────────────────────────

test('backoffMs grows exponentially: 5s, 25s, 125s', () => {
  assert.equal(backoffMs(1), 5_000);
  assert.equal(backoffMs(2), 25_000);
  assert.equal(backoffMs(3), 125_000);
});

test('source-level: fulfillment artifact uploads refuse overwrite for immutable retries/rebuilds', () => {
  const src = readFileSync(new URL('../src/lib/fulfillment.ts', import.meta.url), 'utf8');
  assert.match(src, /allowOverwrite:\s*false/);
  assert.doesNotMatch(src, /allowOverwrite:\s*true/);
});

test('source-level: proof release timestamp writes are narrow and cannot replay stale artifacts', () => {
  const src = readFileSync(new URL('../src/lib/fulfillment.ts', import.meta.url), 'utf8');
  assert.match(src, /function proofReleasePatch\(order: OrderRecord\)/);
  const start = src.indexOf('function proofReleasePatch');
  const end = src.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start, 'proofReleasePatch must be bounded');
  const body = src.slice(start, end);
  assert.match(body, /customerProofReleasedAt:/);
  assert.doesNotMatch(body, /persistedState|pageArtifacts|storyArtifactUrl|proofVersion/);
  assert.match(src, /proofReleasePatch\(order\)/);
  assert.doesNotMatch(src, /proofReleasePatch\(order,\s*final(?:Digital|PrintProof)Patch\)/);
});

// ── Payment gate ──────────────────────────────────────────────────────────────

test('triggerFulfillment: unpaid order is skipped — no fulfillmentStatus set', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'pending' }, dir);
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    // fulfillmentStatus should remain unset (undefined/not_started)
    assert.ok(
      !after?.fulfillmentStatus || after.fulfillmentStatus === 'not_started',
      `Expected no fulfillment, got ${after?.fulfillmentStatus}`,
    );
  } finally {
    cleanupTmpDir(dir);
  }
});

test('triggerFulfillment: non-existent order is a no-op', async () => {
  const dir = makeTmpDir();
  try {
    await assert.doesNotReject(() => triggerFulfillment('ord_does_not_exist', PASS_DEPS));
  } finally {
    cleanupTmpDir(dir);
  }
});

test('updateFulfillmentState: refuses fulfillment/artifact advancement for unpaid orders', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'pending', bookFormat: 'digital' }, dir);

    await assert.rejects(
      () => updateFulfillmentState(order.id, {
        fulfillmentStatus: 'complete',
        status: 'preview_ready',
        storyArtifactUrl: 'https://cdn.example.com/unpaid.pdf',
      }),
      /Refusing fulfillment mutation.*paymentStatus=pending/,
    );

    const after = await getOrder(order.id);
    assert.equal(after?.paymentStatus, 'pending');
    assert.ok(!after?.storyArtifactUrl, 'unpaid order must not persist a story artifact');
    assert.notEqual(after?.fulfillmentStatus, 'complete');
  } finally { cleanupTmpDir(dir); }
});

test('updateFulfillmentState: paid webhook stamp is preserved with fulfillment writes', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'pending', bookFormat: 'digital' }, dir);

    await updateFulfillmentState(order.id, {
      paymentStatus: 'paid',
      stripeSessionId: 'cs_test_paid_preserved',
      fulfillmentStatus: 'complete',
      status: 'preview_ready',
      storyArtifactUrl: 'https://cdn.example.com/paid.pdf',
    });

    const after = await getOrder(order.id);
    assert.equal(after?.paymentStatus, 'paid');
    assert.equal(after?.stripeSessionId, 'cs_test_paid_preserved');
    assert.equal(after?.fulfillmentStatus, 'complete');
    assert.equal(after?.status, 'preview_ready');
  } finally { cleanupTmpDir(dir); }
});

test('updateFulfillmentState: paid proof release timestamp is allowed and preserved', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'classic' }, dir);
    const releasedAt = '2026-07-03T09:00:00.000Z';

    await updateFulfillmentState(order.id, { customerProofReleasedAt: releasedAt });

    const after = await getOrder(order.id);
    assert.equal(after?.customerProofReleasedAt, releasedAt);
  } finally { cleanupTmpDir(dir); }
});

// ── Digital fulfillment ───────────────────────────────────────────────────────

test('triggerFulfillment refuses media-backed stories before claim, retries, providers, or mutation', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'digital',
      fulfillmentMode: 'auto',
      fulfillmentStatus: 'not_started',
      voiceBlobPath: 'orders/media/story-source/voice.webm',
      voiceConsentAt: '2026-04-27T09:00:00Z',
    }, dir);
    const before = await getOrder(order.id);
    let storyProviderCalls = 0;
    const result = await triggerFulfillment(order.id, {
      ...PASS_DEPS,
      generateStoryWithMeta: async () => {
        storyProviderCalls += 1;
        throw new Error('must not run');
      },
      sleep: async () => {},
    });

    assert.deepEqual(result, {
      status: 'skipped_already_running',
      fulfillmentStatus: 'media_story_manual_review_required',
    });
    assert.equal(storyProviderCalls, 0);
    assert.deepEqual(await getOrder(order.id), before);
  } finally { cleanupTmpDir(dir); }
});

test('paid digital order preserves artifact and reports delivery_email_failed without provider config', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
    assert.equal(after?.status, 'preview_ready');
    assert.ok(after?.storyArtifactUrl?.startsWith('https://'));
    assert.ok(!after?.customerProofReleasedAt, 'missing Resend key must not mark delivery released');
  } finally {
    cleanupTmpDir(dir);
  }
});

test('digital fulfillment final write preserves proof audit event and page artifacts together', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    assert.equal(after?.pageArtifacts?.length, MOCK_STORY.pages.length);
    assert.equal(after?.auditEvents?.filter((e) => e.type === 'proof_generated').length, 1);
    assert.equal(after?.auditEvents?.[0]?.meta?.pageCount, MOCK_STORY.pages.length);
    assert.ok(after?.storyArtifactUrl?.includes('.pdf'));
  } finally {
    cleanupTmpDir(dir);
  }
});

test('digital fulfillment fails closed before PDF/upload when any generated image is missing', async () => {
  const dir = makeTmpDir();
  let buildCalls = 0;
  let uploadCalls = 0;
  try {
    const order = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'digital',
      photoBlobPath: 'orders/reference/photo-upload.jpg',
      photoBlobUrl: null,
    }, dir);
    await triggerFulfillment(order.id, {
      ...PASS_DEPS,
      generateImages: async (prompts) => prompts.map(() => null),
      buildPdf: async () => {
        buildCalls += 1;
        return MOCK_PDF;
      },
      uploadArtifact: async () => {
        uploadCalls += 1;
        return 'https://cdn.example.com/should-not-exist.pdf';
      },
    });
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'failed_manual_review');
    assert.match(after?.fulfillmentLastError ?? '', /image_generation_incomplete:digital_fulfillment/);
    assert.ok(!after?.storyArtifactUrl);
    assert.equal(after?.pageArtifacts?.length ?? 0, 0);
    assert.equal(buildCalls, 0);
    assert.equal(uploadCalls, 0);
  } finally {
    cleanupTmpDir(dir);
  }
});

test('digital fulfillment mints a review capability token', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    assert.ok(after?.proofApprovalToken, 'digital orders must get a private review capability');
  } finally {
    cleanupTmpDir(dir);
  }
});

// ── Print fulfillment — proof flow ────────────────────────────────────────────

test('paid print order preserves proof and reports delivery_email_failed without provider config', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'classic' }, dir);
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
    assert.equal(after?.status, 'preview_ready');
    assert.ok(after?.proofApprovalToken, 'print order should have a proofApprovalToken');
    assert.ok(after?.proofVersion);
    assert.ok(after?.storyArtifactUrl?.endsWith(`/proofs/${after.proofVersion}.pdf`));
    assert.ok(after?.printInteriorArtifactUrl?.endsWith(`/interiors/${after.proofVersion}.pdf`));
    assert.equal(after?.printInteriorMd5, '9438d3bf30c74a06e6be381d2632a06e');
    assert.equal(after?.printInteriorPageCount, 32);
    assert.equal(after?.printTitle, MOCK_STORY.title);
  } finally {
    cleanupTmpDir(dir);
  }
});

test('print order cannot enter print_in_production without proof approval', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'classic',
      fulfillmentStatus: 'proof_ready',
      storyArtifactUrl: 'https://cdn.example.com/proof.pdf',
      proofApprovalToken: 'valid-token-abc',
      shippingAddress: { line1: '123 Main St', line2: null, city: 'Springfield', state: 'IL', zip: '62701', country: 'US', name: 'Luna Parent', phone: '+12175550123' },
    }, dir);

    // Attempting to approve with wrong token should fail
    const badResult = await approvePrintProof(order.id, 'wrong-token', PASS_DEPS);
    assert.equal(badResult.ok, false);
    assert.match(badResult.error ?? '', /Invalid approval token/i);

    // Status should still be proof_ready
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'proof_ready');
  } finally {
    cleanupTmpDir(dir);
  }
});

test('valid token approves proof, creates cover artifact, and triggers print production', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'classic',
      fulfillmentStatus: 'proof_ready',
      status: 'preview_ready',
      storyArtifactUrl: 'https://cdn.example.com/proof.pdf',
      printInteriorArtifactUrl: 'https://cdn.example.com/interior.pdf',
      printInteriorMd5: 'INTERIORMD5',
      printInteriorPageCount: 32,
      printInteriorProofVersion: 'proof-v1',
      printTitle: MOCK_STORY.title,
      proofApprovalToken: 'valid-token-abc',
      shippingAddress: { line1: '123 Main St', line2: null, city: 'Springfield', state: 'IL', zip: '62701', country: 'US', name: 'Luna Parent', phone: '+12175550123' },
      reviewStatus: 'approved',
      pageArtifacts: padPageSet([]),
      proofVersion: 'proof-v1',
      proofReviewedAt: '2026-04-23T10:00:00Z',
      proofReviewedVersion: 'proof-v1',
    }, dir);

    // Persist the identity of the exact approved/acknowledged source. The print
    // release gate must reject stale or partial fixtures rather than treating a
    // valid capability token as whole-book approval.
    await persistOrder({
      ...order,
      proofSourceFingerprint: proofSourceFingerprint(order),
    });

    const result = await approvePrintProof(order.id, 'valid-token-abc', PASS_DEPS);
    assert.equal(result.ok, true, result.error);

    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'complete');
    assert.equal(after?.status, 'print_in_production');
    assert.ok(after?.printJobId, 'printJobId should be set after successful submission');
    assert.ok(after?.proofApprovedAt, 'proofApprovedAt should be set');
    assert.ok(after?.printCoverArtifactUrl?.includes('-cover.pdf'));
    assert.equal(after?.printCoverMd5, 'e274f158f3728fcf5ae211c63af31db8');
  } finally {
    cleanupTmpDir(dir);
  }
});

test('approvePrintProof: rejects non-existent order', async () => {
  const dir = makeTmpDir();
  try {
    const result = await approvePrintProof('ord_ghost', 'any-token', PASS_DEPS);
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Order not found/i);
  } finally {
    cleanupTmpDir(dir);
  }
});

// ── Failure + retry paths ─────────────────────────────────────────────────────

test('single failure followed by success resolves correctly', async () => {
  const dir = makeTmpDir();
  try {
    let callCount = 0;
    const flakyDeps: FulfillmentDeps = {
      ...PASS_DEPS,
      sleep: async () => {},
      generateStory: async () => {
        callCount++;
        if (callCount === 1) throw new Error('transient network error');
        return MOCK_STORY;
      },
    };
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, flakyDeps);
    const after = await getOrder(order.id);
    // With only 1 failure, retry should succeed
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
  } finally {
    cleanupTmpDir(dir);
  }
});

test('failures exhausting MAX_RETRIES move order to failed_manual_review', async () => {
  const dir = makeTmpDir();
  try {
    const alwaysFailDeps: FulfillmentDeps = {
      ...PASS_DEPS,
      sleep: async () => {},
      generateStory: async () => { throw new Error('persistent failure'); },
    };
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, alwaysFailDeps);
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'failed_manual_review');
    assert.equal(after?.fulfillmentAttempts, MAX_RETRIES);
    assert.match(after?.fulfillmentLastError ?? '', /persistent failure/);
    assert.equal(after?.fulfillmentKickoffId ?? null, null);
    assert.equal(after?.fulfillmentKickoffAt ?? null, null);
  } finally {
    cleanupTmpDir(dir);
  }
});

test('already-complete order is not re-processed', async () => {
  const dir = makeTmpDir();
  try {
    let callCount = 0;
    const countingDeps: FulfillmentDeps = {
      ...PASS_DEPS,
      generateStory: async () => { callCount++; return MOCK_STORY; },
    };
    const order = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'digital',
      fulfillmentStatus: 'complete',
    }, dir);
    await triggerFulfillment(order.id, countingDeps);
    assert.equal(callCount, 0, 'complete order should not be re-processed');
  } finally {
    cleanupTmpDir(dir);
  }
});

// ── 2026-05-08 retest regressions ────────────────────────────────────────────
//
// Required behavior after the retest failure:
//   1. Webhook response does not await long fulfillment.
//   2. paymentStatus=pending cannot produce complete fulfillment.
//   3. paid + stripeSessionId persisted → fulfillment kicks off.
//   4. No Lulu/print-job for digital, ever.
//
// (1) is pinned by source-level assertions in
//     tests/stripe-webhook-refund-replay.test.ts.
// (2)–(4) below.

test('payment pending cannot produce complete fulfillment (readback gate)', async () => {
  const dir = makeTmpDir();
  try {
    let storyCalls = 0;
    let imageCalls = 0;
    let pdfCalls = 0;
    let submitPrintCalls = 0;
    const counting: FulfillmentDeps = {
      ...PASS_DEPS,
      generateStory: async () => { storyCalls++; return MOCK_STORY; },
      generateImages: async (prompts) => { imageCalls++; return prompts.map(() => null); },
      buildPdf: async () => { pdfCalls++; return MOCK_PDF; },
      submitPrint: async () => { submitPrintCalls++; return { jobId: 'never' }; },
      sleep: async () => {}, // make readback retries instant in tests
    };
    // Persisted state shows pending — this is the 2026-05-08 retest shape.
    await makeOrder({ paymentStatus: 'pending', bookFormat: 'digital' }, dir);
    const id = (await getOrder('ord_does_not_matter_we_use_real_id'))?.id; // no-op probe

    const real = await makeOrder({ paymentStatus: 'pending', bookFormat: 'digital' }, dir);
    await triggerFulfillment(real.id, counting, { readbackMaxAttempts: 3, readbackInitialDelayMs: 0 });

    // Fulfillment must NOT have run.
    assert.equal(storyCalls, 0, 'story must not run on pending payment');
    assert.equal(imageCalls, 0, 'images must not run on pending payment');
    assert.equal(pdfCalls, 0, 'PDF must not build on pending payment');
    assert.equal(submitPrintCalls, 0, 'Lulu must never be called on pending payment');

    const after = await getOrder(real.id);
    assert.equal(after?.paymentStatus, 'pending', 'paymentStatus must remain pending');
    assert.ok(
      !after?.fulfillmentStatus || after.fulfillmentStatus === 'not_started',
      `fulfillmentStatus must NOT advance from pending payment (got ${after?.fulfillmentStatus})`,
    );
    assert.ok(!after?.storyArtifactUrl, 'no PDF should be uploaded for pending payment');
    void id;
  } finally { cleanupTmpDir(dir); }
});

test('paid update + queued kickoff preserves artifacts when delivery provider is unavailable', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder(
      { paymentStatus: 'paid', stripeSessionId: 'cs_test_paid_kickoff', bookFormat: 'digital' },
      dir,
    );
    await triggerFulfillment(order.id, PASS_DEPS);
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
    assert.equal(after?.paymentStatus, 'paid', 'paymentStatus must remain paid through fulfillment');
    assert.equal(after?.stripeSessionId, 'cs_test_paid_kickoff', 'stripeSessionId must persist through fulfillment');
    assert.ok(after?.storyArtifactUrl?.startsWith('https://'));
  } finally { cleanupTmpDir(dir); }
});

test('digital fulfillment never calls submitPrint — Lulu must not be triggered for digital', async () => {
  const dir = makeTmpDir();
  try {
    let submitPrintCalls = 0;
    const luluTrap: FulfillmentDeps = {
      ...PASS_DEPS,
      submitPrint: async () => {
        submitPrintCalls++;
        return { jobId: 'should-not-happen' };
      },
    };
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    await triggerFulfillment(order.id, luluTrap);
    assert.equal(submitPrintCalls, 0, 'submitPrint must NOT be called for digital orders');
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
    assert.ok(!after?.printJobId, 'digital order must not carry a print job id');
  } finally { cleanupTmpDir(dir); }
});

test('digital fulfillment: duplicate triggerFulfillment is idempotent (no double-generation, no Lulu call)', async () => {
  const dir = makeTmpDir();
  try {
    let storyCalls = 0;
    let imageCalls = 0;
    let pdfCalls = 0;
    let submitPrintCalls = 0;
    const counting: FulfillmentDeps = {
      ...PASS_DEPS,
      generateStory: async () => { storyCalls++; return MOCK_STORY; },
      generateImages: async (prompts) => {
        imageCalls++;
        return prompts.map((_, index) => `https://cdn.example.com/idempotent-${index + 1}.jpg`);
      },
      buildPdf: async () => { pdfCalls++; return MOCK_PDF; },
      submitPrint: async () => { submitPrintCalls++; return { jobId: 'never' }; },
    };
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);

    // First call — should kick off and complete.
    await triggerFulfillment(order.id, counting);
    assert.equal(storyCalls, 1);
    assert.equal(imageCalls, 1);
    assert.equal(pdfCalls, 1);

    // Replay — fulfillmentStatus is now 'complete'; trigger must skip.
    await triggerFulfillment(order.id, counting);
    assert.equal(storyCalls, 1, 'story generation must not run twice');
    assert.equal(imageCalls, 1, 'image generation must not run twice');
    assert.equal(pdfCalls, 1, 'PDF build must not run twice');
    assert.equal(submitPrintCalls, 0, 'Lulu must never be called for digital');
  } finally { cleanupTmpDir(dir); }
});

test('source-level: triggerFulfillment uses readback-until-paid gate + structured TriggerResult', () => {
  const src = readFileSync(new URL('../src/lib/fulfillment.ts', import.meta.url), 'utf8');
  // The fail-closed gate must exist.
  assert.match(src, /readbackUntilPaid/);
  assert.match(src, /paymentStatus !== 'paid'/);
  // The previous shortcut must NOT exist (it bypassed the gate).
  assert.doesNotMatch(src, /preloadedOrder/);
  // The structured TriggerResult union must exist so the kickoff helper
  // can distinguish "refused once, may retry" from "really done".
  assert.match(src, /export type TriggerResult/);
  assert.match(src, /'started'/);
  assert.match(src, /'not_paid_yet'/);
  assert.match(src, /'skipped_already_complete'/);
  assert.match(src, /'skipped_already_running'/);
  // Triggers no longer return void.
  assert.match(src, /Promise<TriggerResult>/);
});

test('triggerFulfillment returns not_paid_yet on a pending order (caller-controlled retry)', async () => {
  const dir = makeTmpDir();
  try {
    const real = await makeOrder({ paymentStatus: 'pending', bookFormat: 'digital' }, dir);
    const result = await triggerFulfillment(real.id, { ...PASS_DEPS, sleep: async () => {} }, {
      readbackMaxAttempts: 2,
      readbackInitialDelayMs: 0,
    });
    assert.equal(result.status, 'not_paid_yet');
    assert.ok(
      typeof (result as { attempts: number }).attempts === 'number'
        && (result as { attempts: number }).attempts >= 1,
      'not_paid_yet must include readback attempts count',
    );
  } finally { cleanupTmpDir(dir); }
});

test('triggerFulfillment returns started on a paid order', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder({ paymentStatus: 'paid', bookFormat: 'digital' }, dir);
    const result = await triggerFulfillment(order.id, PASS_DEPS);
    assert.equal(result.status, 'started');
    const after = await getOrder(order.id);
    assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
  } finally { cleanupTmpDir(dir); }
});

test('triggerFulfillment returns skipped_already_complete on replay against complete order', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder(
      { paymentStatus: 'paid', bookFormat: 'digital', fulfillmentStatus: 'complete' },
      dir,
    );
    const result = await triggerFulfillment(order.id, PASS_DEPS);
    assert.equal(result.status, 'skipped_already_complete');
  } finally { cleanupTmpDir(dir); }
});

test('triggerFulfillment returns skipped_already_running on a mid-flight order', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeOrder(
      { paymentStatus: 'paid', bookFormat: 'digital', fulfillmentStatus: 'generating_story' },
      dir,
    );
    const result = await triggerFulfillment(order.id, PASS_DEPS);
    assert.equal(result.status, 'skipped_already_running');
  } finally { cleanupTmpDir(dir); }
});

test('triggerFulfillment returns not_found for a missing order', async () => {
  const dir = makeTmpDir();
  try {
    const result = await triggerFulfillment('ord_does_not_exist', { ...PASS_DEPS, sleep: async () => {} }, {
      readbackMaxAttempts: 1,
      readbackInitialDelayMs: 0,
    });
    assert.equal(result.status, 'not_found');
  } finally { cleanupTmpDir(dir); }
});

// F1: proof publication must never erase or bypass a print-submission fence

const FENCE_AT = '2026-04-23T11:00:00.000Z';

/** A print order that passes every approvePrintProof release gate. */
async function makeApprovedPrintOrder(
  dir: string,
  overrides: Partial<OrderRecord> = {},
): Promise<OrderRecord> {
  const order = await makeOrder({
    paymentStatus: 'paid',
    bookFormat: 'classic',
    fulfillmentStatus: 'proof_ready',
    status: 'preview_ready',
    storyArtifactUrl: 'https://cdn.example.com/proof.pdf',
    printInteriorArtifactUrl: 'https://cdn.example.com/interior.pdf',
    printInteriorMd5: 'INTERIORMD5',
    printInteriorPageCount: 32,
    printInteriorProofVersion: 'proof-v1',
    printTitle: MOCK_STORY.title,
    proofApprovalToken: 'valid-token-abc',
    shippingAddress: { line1: '123 Main St', line2: null, city: 'Springfield', state: 'IL', zip: '62701', country: 'US', name: 'Luna Parent', phone: '+12175550123' },
    reviewStatus: 'approved',
    pageArtifacts: padPageSet([]),
    proofVersion: 'proof-v1',
    proofReviewedAt: '2026-04-23T10:00:00Z',
    proofReviewedVersion: 'proof-v1',
  }, dir);
  const ready: OrderRecord = {
    ...order,
    proofSourceFingerprint: proofSourceFingerprint(order),
    ...overrides,
  };
  await persistOrder(ready);
  return ready;
}

function storedBytes(dir: string, orderId: string): string {
  return readFileSync(path.join(dir, `${orderId}.json`), 'utf8');
}

test('print fence helper: refuses each fence condition alone and allows unfenced orders', async () => {
  // Resolved at run time so a missing export fails this test, not the module.
  const mod = (await import('../src/lib/fulfillment.ts')) as unknown as Record<string, unknown>;
  assert.equal(typeof mod.proofPublishPrintFenceRefusal, 'function');
  const refusal = mod.proofPublishPrintFenceRefusal as (order: OrderRecord) => string | null;
  const base: OrderRecord = {
    ...createOrderRecord({ childName: 'Luna', bookFormat: 'classic', email: 'luna@example.com' }),
    paymentStatus: 'paid',
    fulfillmentStatus: 'proof_ready',
    status: 'preview_ready',
  };
  const fences: Partial<OrderRecord>[] = [
    { printSubmissionAttemptedAt: FENCE_AT },
    { printJobId: 'lulu-job-existing' },
    { fulfillmentStatus: 'submitting_to_print' },
    { status: 'print_in_production' },
    { status: 'shipped' },
    { refundClaimId: 'refund-claim-1' },
  ];
  for (const fence of fences) {
    assert.equal(refusal({ ...base, ...fence }), 'print_submission_in_progress', JSON.stringify(fence));
  }
  assert.equal(refusal(base), null);
  assert.equal(refusal({ ...base, bookFormat: 'digital', fulfillmentStatus: 'complete' }), null);
  assert.equal(refusal({ ...base, fulfillmentStatus: 'failed_manual_review' }), null);
});

test('rebuild refuses a fenced order before any render or upload and writes nothing', async () => {
  const cases: Array<[string, Partial<OrderRecord>]> = [
    ['submitting with fence', { fulfillmentStatus: 'submitting_to_print', printSubmissionAttemptedAt: FENCE_AT, printSubmissionProofVersion: 'proof-v1' }],
    ['fence only', { printSubmissionAttemptedAt: FENCE_AT, printSubmissionProofVersion: 'proof-v1' }],
    ['submitting only', { fulfillmentStatus: 'submitting_to_print' }],
    ['print job bound', { printJobId: 'lulu-job-existing' }],
    ['in production', { fulfillmentStatus: 'complete', status: 'print_in_production' }],
    ['shipped', { fulfillmentStatus: 'complete', status: 'shipped' }],
    ['refund claimed', { refundClaimId: 'refund-claim-1', refundClaimAt: FENCE_AT }],
  ];
  for (const [label, fence] of cases) {
    const dir = makeTmpDir();
    try {
      const order = await makeApprovedPrintOrder(dir, fence);
      const before = storedBytes(dir, order.id);
      let builds = 0;
      let uploads = 0;
      const result = await rebuildProofFromPageArtifacts(order.id, {
        ...PASS_DEPS,
        buildPdf: async () => { builds += 1; return MOCK_PDF; },
        buildPrintInteriorPdf: async () => { builds += 1; return MOCK_PDF; },
        uploadArtifact: async () => { uploads += 1; return 'https://cdn.example.com/forbidden.pdf'; },
      });
      assert.deepEqual(result, { ok: false, error: 'print_submission_in_progress' }, label);
      assert.equal(builds, 0, `${label}: must not render`);
      assert.equal(uploads, 0, `${label}: must not upload`);
      assert.equal(storedBytes(dir, order.id), before, `${label}: record must be byte-identical`);
    } finally { cleanupTmpDir(dir); }
  }
});

test('race: approval that fences mid-render survives the slow rebuild and still binds its job', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeApprovedPrintOrder(dir, { reviewStatus: 'in_review' });
    let releaseSubmit!: () => void;
    const mayFinishSubmit = new Promise<void>((resolve) => { releaseSubmit = resolve; });
    let markSubmitEntered!: () => void;
    const submitEntered = new Promise<void>((resolve) => { markSubmitEntered = resolve; });
    const approvals: Array<ReturnType<typeof approvePrintProof>> = [];
    const fencedSnapshots: string[] = [];

    const rebuilt = await rebuildProofFromPageArtifacts(order.id, {
      ...PASS_DEPS,
      buildPdf: async () => {
        await withOrderTransaction(order.id, current => ({commit:{...current, reviewStatus:'approved'}, result:undefined}));
        const approval = approvePrintProof(order.id, 'valid-token-abc', {
          ...PASS_DEPS,
          submitPrint: async () => {
            markSubmitEntered();
            await mayFinishSubmit;
            return { jobId: 'lulu-job-race' };
          },
        });
        approvals.push(approval);
        await Promise.race([
          submitEntered,
          approval.then((r) => { throw new Error(`approval settled before submission: ${r.error}`); }),
        ]);
        fencedSnapshots.push(storedBytes(dir, order.id));
        return MOCK_PDF;
      },
    });
    const afterRebuild = storedBytes(dir, order.id);
    // Settle the in-flight approval before asserting so nothing dangles.
    releaseSubmit();
    const [approved] = await Promise.all(approvals);

    assert.deepEqual(rebuilt, { ok: false, error: 'print_submission_in_progress' });
    assert.equal(fencedSnapshots.length, 1);
    const fenced = JSON.parse(fencedSnapshots[0]) as OrderRecord;
    assert.equal(fenced.fulfillmentStatus, 'submitting_to_print');
    assert.ok(fenced.printSubmissionAttemptedAt, 'the race must actually cross the submission fence');
    assert.equal(afterRebuild, fencedSnapshots[0], 'rebuild must not alter the fenced record');
    assert.equal(approved?.ok, true, approved?.error);
    const after = await getOrder(order.id);
    assert.equal(after?.printJobId, 'lulu-job-race');
    assert.equal(after?.status, 'print_in_production');
    assert.equal(after?.printSubmissionAttemptedAt, fenced.printSubmissionAttemptedAt);
    assert.equal(after?.proofVersion, 'proof-v1');
    assert.equal(after?.proofReviewedVersion, 'proof-v1');
    assert.equal(after?.printInteriorArtifactUrl, order.printInteriorArtifactUrl);
  } finally { cleanupTmpDir(dir); }
});

test('integration: rebuild requested during provider submission cannot unbind the print job', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeApprovedPrintOrder(dir);
    const rebuilds: Array<{ ok: boolean; error?: string }> = [];
    const result = await approvePrintProof(order.id, 'valid-token-abc', {
      ...PASS_DEPS,
      submitPrint: async () => {
        rebuilds.push(await rebuildProofFromPageArtifacts(order.id, PASS_DEPS));
        return { jobId: 'lulu-job-integration' };
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(rebuilds, [{ ok: false, error: 'print_submission_in_progress' }]);
    const after = await getOrder(order.id);
    assert.equal(after?.printJobId, 'lulu-job-integration');
    assert.equal(after?.status, 'print_in_production');
    assert.equal(after?.fulfillmentStatus, 'complete');
    assert.doesNotMatch(after?.fulfillmentLastError ?? '', /print_submission_failed_before_attempt/);
  } finally { cleanupTmpDir(dir); }
});

test('race: refund claim committed mid-render blocks rebuild publication', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeApprovedPrintOrder(dir, { reviewStatus: 'in_review' });
    const snapshots: string[] = [];
    const result = await rebuildProofFromPageArtifacts(order.id, {
      ...PASS_DEPS,
      buildPdf: async () => {
        await withOrderTransaction(order.id, (current) => ({
          commit: { ...current, refundClaimId: 'refund-claim-race', refundClaimAt: FENCE_AT },
          result: undefined,
        }));
        snapshots.push(storedBytes(dir, order.id));
        return MOCK_PDF;
      },
    });
    assert.deepEqual(result, { ok: false, error: 'print_submission_in_progress' });
    assert.equal(snapshots.length, 1);
    assert.equal(storedBytes(dir, order.id), snapshots[0]);
  } finally { cleanupTmpDir(dir); }
});

test('claimed fulfillment stops without publishing, retrying or rolling back over a fence', async () => {
  const cases: Array<{
    bookFormat: 'digital' | 'classic';
    lastUploadPrefix: string;
    fence: Partial<OrderRecord>;
  }> = [
    {
      bookFormat: 'digital',
      lastUploadPrefix: 'proofs/',
      fence: { refundClaimId: 'refund-claim-1', refundClaimAt: FENCE_AT },
    },
    {
      bookFormat: 'classic',
      lastUploadPrefix: 'interiors/',
      fence: {
        fulfillmentStatus: 'submitting_to_print',
        printSubmissionAttemptedAt: FENCE_AT,
        printSubmissionProofVersion: 'pv_prior',
      },
    },
  ];
  for (const { bookFormat, lastUploadPrefix, fence } of cases) {
    const dir = makeTmpDir();
    try {
      const order = await makeOrder({ paymentStatus: 'paid', bookFormat }, dir);
      const snapshots: string[] = [];
      let builds = 0;
      await triggerFulfillment(order.id, {
        ...PASS_DEPS,
        buildPdf: async () => { builds += 1; return MOCK_PDF; },
        uploadArtifact: async (orderId, _buffer, filename) => {
          // Last awaited dependency before the publication transaction.
          if (filename.startsWith(lastUploadPrefix) && snapshots.length === 0) {
            await withOrderTransaction(orderId, (current) => ({
              commit: { ...current, ...fence },
              result: undefined,
            }));
            snapshots.push(storedBytes(dir, orderId));
          }
          return `https://cdn.example.com/${orderId}/${filename}`;
        },
      });
      assert.equal(snapshots.length, 1, `${bookFormat}: fence must have been injected`);
      assert.equal(storedBytes(dir, order.id), snapshots[0], `${bookFormat}: fenced record must be untouched`);
      assert.equal(builds, 1, `${bookFormat}: must not retry against a fence`);
    } finally { cleanupTmpDir(dir); }
  }
});

test('regression: unfenced print and digital rebuilds still publish', async () => {
  const dir = makeTmpDir();
  try {
    const print = await makeApprovedPrintOrder(dir, {
      reviewStatus: 'in_review',
      printCoverArtifactUrl: 'https://cdn.example.com/old-cover.pdf',
      printCoverMd5: 'OLDCOVER',
    });
    const printResult = await rebuildProofFromPageArtifacts(print.id, PASS_DEPS);
    assert.equal(printResult.ok, true, printResult.error);
    const afterPrint = await getOrder(print.id);
    assert.ok(afterPrint?.proofVersion);
    assert.notEqual(afterPrint?.proofVersion, 'proof-v1');
    assert.equal(afterPrint?.printInteriorProofVersion, afterPrint?.proofVersion);
    assert.equal(afterPrint?.proofReviewedAt, null);
    assert.equal(afterPrint?.proofReviewedVersion, null);
    assert.equal(afterPrint?.printCoverArtifactUrl, null);
    assert.equal(afterPrint?.printCoverMd5, null);

    const digital = await makeOrder({
      paymentStatus: 'paid',
      bookFormat: 'digital',
      fulfillmentStatus: 'complete',
      status: 'preview_ready',
      pageArtifacts: padPageSet([]),
    }, dir);
    const digitalResult = await rebuildProofFromPageArtifacts(digital.id, PASS_DEPS);
    assert.equal(digitalResult.ok, true, digitalResult.error);
    const afterDigital = await getOrder(digital.id);
    assert.ok(afterDigital?.proofVersion);
    assert.equal(afterDigital?.fulfillmentStatus, 'complete');
  } finally { cleanupTmpDir(dir); }
});

test('regression: stale-lease recovery still publishes print and digital proofs', async () => {
  for (const bookFormat of ['digital', 'classic'] as const) {
    const dir = makeTmpDir();
    try {
      const order = await makeOrder({
        paymentStatus: 'paid',
        bookFormat,
        fulfillmentStatus: 'generating_images',
        fulfillmentKickoffId: 'dead-worker',
        fulfillmentKickoffAt: '2026-04-23T10:00:00.000Z',
      }, dir);
      const result = await triggerFulfillment(order.id, PASS_DEPS);
      assert.equal(result.status, 'started');
      const after = await getOrder(order.id);
      assert.equal(after?.status, 'preview_ready');
      assert.ok(after?.proofVersion);
      assert.ok(after?.storyArtifactUrl?.endsWith(`/proofs/${after.proofVersion}.pdf`));
      assert.equal(after?.fulfillmentKickoffId, null);
    } finally { cleanupTmpDir(dir); }
  }
});

// F2: a refund landing during submitPrint must not lose the provider job id

const F2_PAYMENT: Partial<OrderRecord> = {
  stripeSessionId: 'cs_test_f2',
  stripePaymentIntentId: 'pi_test_f2',
};

/** Real webhook transition, not a hand-written record. */
async function landStripeReversal(
  orderId: string,
  kind: 'full' | 'partial' | 'dispute' = 'full',
): Promise<void> {
  const recorded = await recordStripeTerminalPaymentState(orderId, {
    stripeEventId: `evt_f2_${kind}`,
    eventType: kind === 'dispute' ? 'charge.dispute.created' : 'charge.refunded',
    providerObjectId: 'ch_test_f2',
    paymentIntentId: 'pi_test_f2',
    identitySource: 'payment_intent_index',
    refundKind: kind === 'dispute' ? null : kind,
    refundedAmountCents: kind === 'partial' ? 500 : 3900,
    occurredAt: '2026-04-23T12:00:00.000Z',
  });
  assert.equal(recorded?.outcome, 'converged');
}

async function patchStoredOrder(orderId: string, patch: Partial<OrderRecord>): Promise<void> {
  await withOrderTransaction(orderId, (current) => ({
    commit: { ...current, ...patch },
    result: undefined,
  }));
}

/** Approve, running `interleave` while the provider submission is in flight. */
async function approveWithInterleaving(
  dir: string,
  orderId: string,
  interleave: () => Promise<void>,
  jobId: unknown = 'lulu-job-f2',
) {
  let submits = 0;
  let during = '';
  const result = await approvePrintProof(orderId, 'valid-token-abc', {
    ...PASS_DEPS,
    submitPrint: async () => {
      submits += 1;
      await interleave();
      during = storedBytes(dir, orderId);
      return { jobId } as { jobId: string };
    },
  });
  return { result, submits, during };
}

/** A later approval must neither submit again nor alter the held record. */
async function assertNoResubmission(dir: string, orderId: string): Promise<void> {
  const before = storedBytes(dir, orderId);
  let submits = 0;
  await approvePrintProof(orderId, 'valid-token-abc', {
    ...PASS_DEPS,
    submitPrint: async () => { submits += 1; return { jobId: 'lulu-job-duplicate' }; },
  });
  assert.equal(submits, 0, 'must not submit a second print job');
  assert.equal(storedBytes(dir, orderId), before);
}

test('F2 control: ordinary submission binds the job and records no reconciliation evidence', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeApprovedPrintOrder(dir, F2_PAYMENT);
    const { result, submits } = await approveWithInterleaving(dir, order.id, async () => {});
    assert.equal(result.ok, true, result.error);
    assert.equal(submits, 1);
    const after = await getOrder(order.id);
    assert.equal(after?.printJobId, 'lulu-job-f2');
    assert.equal(after?.status, 'print_in_production');
    assert.equal(after?.fulfillmentStatus, 'complete');
    assert.equal(after?.printJobReconciliation, undefined);
  } finally { cleanupTmpDir(dir); }
});

test('F2 race: a Stripe reversal during submitPrint keeps the job id as reconciliation evidence only', async () => {
  for (const kind of ['full', 'partial', 'dispute'] as const) {
    const dir = makeTmpDir();
    try {
      const order = await makeApprovedPrintOrder(dir, F2_PAYMENT);
      const { result, submits, during } = await approveWithInterleaving(
        dir, order.id, () => landStripeReversal(order.id, kind),
      );
      assert.deepEqual(result, { ok: false, error: 'print_submission_ambiguous' }, kind);
      assert.equal(submits, 1, kind);

      const before = JSON.parse(during) as OrderRecord;
      assert.ok(before.printSubmissionAttemptedAt, kind);
      const after = await getOrder(order.id);
      assert.ok(after, kind);
      const { printJobReconciliation: evidence, ...rest } = after;
      assert.ok(evidence, `${kind}: provider job evidence must be durable`);
      const { recordedAt, ...identity } = evidence;
      assert.ok(Number.isFinite(Date.parse(recordedAt)), kind);
      assert.deepEqual(identity, {
        version: 1,
        reason: 'refund_during_submission',
        orderId: order.id,
        jobId: 'lulu-job-f2',
        submissionAttemptedAt: before.printSubmissionAttemptedAt,
        proofVersion: 'proof-v1',
      }, kind);
      assert.equal(after.printJobId ?? null, null, `${kind}: must not look like a bound job`);
      // Refund, order, fulfillment and fence fields are exactly as the refund left them.
      assert.deepEqual({ ...rest, updatedAt: before.updatedAt }, before, kind);
      await assertNoResubmission(dir, order.id);
    } finally { cleanupTmpDir(dir); }
  }
});

test('F2 race: a refund claim during submitPrint keeps the claim, the fence and the job evidence', async () => {
  const dir = makeTmpDir();
  try {
    const order = await makeApprovedPrintOrder(dir, F2_PAYMENT);
    const { result, submits, during } = await approveWithInterleaving(dir, order.id, () =>
      patchStoredOrder(order.id, {
        refundClaimId: 'refund-claim-f2',
        refundClaimAt: FENCE_AT,
        refundPaymentIntent: 'pi_test_f2',
      }));
    assert.deepEqual(result, { ok: false, error: 'print_submission_ambiguous' });
    assert.equal(submits, 1);
    const before = JSON.parse(during) as OrderRecord;
    const after = await getOrder(order.id);
    assert.ok(after);
    const { printJobReconciliation: evidence, ...rest } = after;
    assert.equal(evidence?.jobId, 'lulu-job-f2');
    assert.equal(evidence?.orderId, order.id);
    assert.equal(evidence?.submissionAttemptedAt, before.printSubmissionAttemptedAt);
    assert.equal(after.printJobId ?? null, null);
    assert.equal(after.refundClaimId, 'refund-claim-f2');
    assert.equal(after.fulfillmentStatus, 'submitting_to_print');
    assert.deepEqual({ ...rest, updatedAt: before.updatedAt }, {
      ...before,
      fulfillmentLastError: 'print_submission_ambiguous: print_job_binding_requires_reconciliation',
    });
    await assertNoResubmission(dir, order.id);
  } finally { cleanupTmpDir(dir); }
});

test('F2 conflict: existing job identity or a different submission attempt is never overwritten', async () => {
  const cases: Array<[string, Partial<OrderRecord>]> = [
    ['different bound job', { printJobId: 'lulu-job-other' }],
    ['same bound job', { printJobId: 'lulu-job-f2' }],
    ['existing evidence', {
      printJobReconciliation: {
        version: 1,
        reason: 'refund_during_submission',
        orderId: 'ord_prior',
        jobId: 'lulu-job-other',
        submissionAttemptedAt: FENCE_AT,
        proofVersion: 'proof-v0',
        recordedAt: FENCE_AT,
      },
    }],
    ['attempt drift', { printSubmissionAttemptedAt: FENCE_AT }],
    ['attempt cleared', { printSubmissionAttemptedAt: null }],
    ['proof version drift', { printSubmissionProofVersion: 'proof-v2' }],
  ];
  for (const [label, patch] of cases) {
    const dir = makeTmpDir();
    try {
      const order = await makeApprovedPrintOrder(dir, F2_PAYMENT);
      const { result, submits, during } = await approveWithInterleaving(dir, order.id, async () => {
        await landStripeReversal(order.id);
        await patchStoredOrder(order.id, patch);
      });
      assert.equal(result.ok, false, label);
      assert.equal(submits, 1, label);
      assert.equal(storedBytes(dir, order.id), during, `${label}: record must be untouched`);
    } finally { cleanupTmpDir(dir); }
  }
});

test('F2 malformed: an unusable provider job id is never recorded as evidence', async () => {
  for (const jobId of ['', ' lulu-job', 'lulu\njob', 'https://example.com/job', 'x'.repeat(129), 12345, null, undefined]) {
    const dir = makeTmpDir();
    try {
      const order = await makeApprovedPrintOrder(dir, F2_PAYMENT);
      let during = '';
      const result = await approvePrintProof(order.id, 'valid-token-abc', {
        ...PASS_DEPS,
        submitPrint: async () => {
          await landStripeReversal(order.id);
          during = storedBytes(dir, order.id);
          return { jobId } as unknown as { jobId: string };
        },
      });
      assert.equal(result.ok, false);
      assert.equal(storedBytes(dir, order.id), during, JSON.stringify(jobId) ?? 'undefined');
    } finally { cleanupTmpDir(dir); }
  }
});
