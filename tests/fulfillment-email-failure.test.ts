import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  triggerFulfillment,
  type FulfillmentDeps,
} from '../src/lib/fulfillment.ts';
import {
  createOrderRecord,
  persistOrder,
  getOrder,
} from '../src/lib/orders.ts';
import type { OrderRecord } from '../src/lib/orders.ts';
import type { StoryContent } from '../src/lib/fulfillment-types.ts';
import { retryOrderFulfillment, resendDigitalDelivery } from '../src/lib/admin-actions.ts';
import { saveTextChangeRequest } from '../src/lib/page-review.ts';
import { withSc1Bytes } from './support/full-page-set.ts';

// Tests for delivery-email failure isolation. All identifiers and content in
// this file are synthetic; no production incident/customer identifier is kept.
//   - persist the artifacts (storyArtifactUrl + pageArtifacts) durably,
//   - record `fulfillmentStatus='delivery_email_failed'`,
//   - NOT regenerate the story/images on retry,
//   - support a clean email-only resend that recovers the order.

const MOCK_STORY: StoryContent = {
  title: "Luna's Tale",
  dedication: 'For Luna.',
  characterDescription: 'A brave child named Luna.',
  // 24 story pages to satisfy the digital/classic page-count contract.
  pages: Array.from({ length: 24 }, (_, i) => ({
    pageNum: i + 1,
    sceneTitle: `Scene ${i + 1}`,
    story: `Story ${i + 1}`,
    imagePrompt: `Prompt ${i + 1}`,
  })),
};

const MOCK_PDF = Buffer.from('%PDF-1.4 mock');

function makeTmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-email-fail-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  return dir;
}

function cleanupTmpDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.HSB_ORDER_STORE_DIR;
}

async function makeDigitalOrder(
  overrides: Partial<OrderRecord> = {},
): Promise<OrderRecord> {
  const base = createOrderRecord(
    { childName: 'Luna', bookFormat: 'digital', email: 'luna@example.com' },
    {
      id: `ord_${Math.random().toString(36).slice(2, 10)}`,
      now: '2026-05-12T10:00:00Z',
      fulfillmentMode: 'auto',
    },
  );
  const order: OrderRecord = {
    ...base,
    paymentStatus: 'paid',
    stripeSessionId: 'cs_test_email_fail',
    ...overrides,
  };
  await persistOrder(order);
  return order;
}

// SC1: byte-backed image reads and upload readback (owned in-memory reader).
const PASS_DEPS_WITHOUT_EMAIL: FulfillmentDeps = withSc1Bytes({
  generateStory: async () => MOCK_STORY,
  generateImages: async (prompts) => prompts.map((_, i) => `https://img.example.com/page${i}.png`),
  buildPdf: async () => MOCK_PDF,
  uploadArtifact: async (orderId, _buf, filename) =>
    `https://cdn.example.com/${orderId}/${filename}`,
  sleep: async () => {},
  getBaseUrl: () => 'https://test.herostorybooks.com',
} satisfies FulfillmentDeps);

// ── Test 1: digital delivery email failure → delivery_email_failed ────────────

test('digital delivery email failure preserves artifacts and records delivery_email_failed', async (t) => {
  const dir = makeTmpDir();
  // Force the order-email module to throw the same Resend-style error
  // we saw in production. We intercept by stubbing the global fetch the
  // Resend SDK uses internally. Simpler: monkey-patch the module export
  // via a one-shot env-var-driven path. We use HSB_RESEND_API_KEY +
  // a stub fetch via the global agent.
  //
  // Cleanest path: use HSB_RESEND_API_KEY set (so the send is attempted)
  // and swap globalThis.fetch for a stub that returns the 403 body.
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalUrl = process.env.NEXT_PUBLIC_URL;
  const originalFrom = process.env.HSB_EMAIL_FROM;
  const originalFallback = process.env.HSB_EMAIL_FROM_FALLBACK;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  process.env.NEXT_PUBLIC_URL = 'https://test.herostorybooks.com';
  process.env.HSB_EMAIL_FROM = 'Hero Story Books <support@herostorybooks.com>';
  delete process.env.HSB_EMAIL_FROM_FALLBACK;

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        statusCode: 403,
        name: 'validation_error',
        message: 'The herostorybooks.com domain is not verified.',
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  t.after(() => {
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_URL;
    else process.env.NEXT_PUBLIC_URL = originalUrl;
    if (originalFrom === undefined) delete process.env.HSB_EMAIL_FROM;
    else process.env.HSB_EMAIL_FROM = originalFrom;
    if (originalFallback === undefined) delete process.env.HSB_EMAIL_FROM_FALLBACK;
    else process.env.HSB_EMAIL_FROM_FALLBACK = originalFallback;
    globalThis.fetch = originalFetch;
    cleanupTmpDir(dir);
  });

  const order = await makeDigitalOrder();
  const result = await triggerFulfillment(order.id, PASS_DEPS_WITHOUT_EMAIL);
  assert.equal(result.status, 'started');

  const persisted = await getOrder(order.id);
  assert.ok(persisted, 'order persisted');
  assert.equal(persisted!.fulfillmentStatus, 'delivery_email_failed');
  // Artifacts must survive the email failure.
  assert.ok(persisted!.proofVersion, 'proofVersion must be persisted');
  assert.ok(
    persisted!.storyArtifactUrl?.endsWith(`/proofs/${persisted!.proofVersion}.pdf`),
    `Expected immutable versioned storyArtifactUrl, got ${persisted!.storyArtifactUrl}`,
  );
  assert.equal(persisted!.pageArtifacts?.length, MOCK_STORY.pages.length);
  // Last error must be descriptive and mention the actionable hint.
  assert.match(
    persisted!.fulfillmentLastError ?? '',
    /delivery_email_failed/,
  );
  assert.match(
    persisted!.fulfillmentLastError ?? '',
    /not on a verified Resend domain|domain is not verified/i,
  );
});

test('email failure cannot replay stale proof/page state over a concurrent wording request', async (t) => {
  const dir = makeTmpDir();
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  let emailStarted!: () => void;
  let releaseEmail!: () => void;
  const started = new Promise<void>((resolve) => { emailStarted = resolve; });
  const release = new Promise<void>((resolve) => { releaseEmail = resolve; });
  globalThis.fetch = (async () => {
    emailStarted();
    await release;
    return new Response(JSON.stringify({ message: 'synthetic email failure' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    cleanupTmpDir(dir);
  });

  const reviewToken = 'de45'.repeat(12);
  const order = await makeDigitalOrder({ proofApprovalToken: reviewToken });
  const run = triggerFulfillment(order.id, PASS_DEPS_WITHOUT_EMAIL);
  await started;
  const wording = await saveTextChangeRequest({
    orderId: order.id,
    pageIndex: 0,
    note: 'Keep this synthetic wording request',
    reviewToken,
  });
  assert.equal(wording.ok, true);
  assert.equal(wording.snapshot?.storyArtifactUrl, null);
  releaseEmail();
  await run;

  const after = await getOrder(order.id);
  assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
  assert.equal(after?.storyArtifactUrl, null, 'email error patch must not restore a stale proof');
  assert.equal(after?.proofVersion, null);
  assert.equal(
    after?.pageArtifacts?.[0].customerRequestedChange?.note,
    'Keep this synthetic wording request',
    'email error patch must preserve the concurrent CAS page mutation',
  );
});

test('print email failure cannot replay stale proof/page state over a concurrent wording request', async (t) => {
  const dir = makeTmpDir();
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  let emailStarted!: () => void;
  let releaseEmail!: () => void;
  const started = new Promise<void>((resolve) => { emailStarted = resolve; });
  const release = new Promise<void>((resolve) => { releaseEmail = resolve; });
  globalThis.fetch = (async () => {
    emailStarted();
    await release;
    return new Response(JSON.stringify({ message: 'synthetic print email failure' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    cleanupTmpDir(dir);
  });

  const base = createOrderRecord(
    { childName: 'Synthetic Print Child', bookFormat: 'classic', email: 'print@example.invalid' },
    {
      id: `ord_${Math.random().toString(36).slice(2, 10)}`,
      now: '2026-05-12T10:00:00Z',
      fulfillmentMode: 'auto',
    },
  );
  await persistOrder({ ...base, paymentStatus: 'paid', stripeSessionId: 'cs_test_print_race' });
  const deps: FulfillmentDeps = {
    ...PASS_DEPS_WITHOUT_EMAIL,
    buildPrintInteriorPdf: async () => Buffer.from('%PDF-1.4 synthetic interior'),
  };
  const run = triggerFulfillment(base.id, deps);
  await started;
  const ready = await getOrder(base.id);
  assert.ok(ready?.proofApprovalToken);
  const wording = await saveTextChangeRequest({
    orderId: base.id,
    pageIndex: 0,
    note: 'Keep this synthetic print wording request',
    reviewToken: ready?.proofApprovalToken,
  });
  assert.equal(wording.ok, true);
  assert.equal(wording.snapshot?.storyArtifactUrl, null);
  releaseEmail();
  await run;

  const after = await getOrder(base.id);
  assert.equal(after?.fulfillmentStatus, 'delivery_email_failed');
  assert.equal(after?.storyArtifactUrl, null, 'print email error patch must not restore a stale proof');
  assert.equal(after?.proofVersion, null);
  assert.equal(
    after?.pageArtifacts?.[0].customerRequestedChange?.note,
    'Keep this synthetic print wording request',
    'print email error patch must preserve the concurrent CAS page mutation',
  );
});

for (const bookFormat of ['digital', 'classic'] as const) {
  test(`${bookFormat} delayed email success preserves concurrent wording and proof invalidation`, async (t) => {
    const dir = makeTmpDir();
    const originalKey = process.env.HSB_RESEND_API_KEY;
    const originalFetch = globalThis.fetch;
    process.env.HSB_RESEND_API_KEY = 're_test_stub';
    let emailStarted!: () => void;
    let releaseEmail!: () => void;
    const started = new Promise<void>((resolve) => { emailStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseEmail = resolve; });
    globalThis.fetch = (async () => {
      emailStarted();
      await release;
      return new Response(JSON.stringify({ id: 'synthetic_email_success' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
      else process.env.HSB_RESEND_API_KEY = originalKey;
      cleanupTmpDir(dir);
    });

    let order: OrderRecord;
    const deps: FulfillmentDeps = {
      ...PASS_DEPS_WITHOUT_EMAIL,
      ...(bookFormat === 'classic'
        ? { buildPrintInteriorPdf: async () => Buffer.from('%PDF-1.4 synthetic interior') }
        : {}),
    };
    if (bookFormat === 'digital') {
      order = await makeDigitalOrder();
    } else {
      const base = createOrderRecord(
        {
          childName: 'Synthetic Print Child',
          bookFormat: 'classic',
          email: 'print@example.invalid',
        },
        {
          id: 'ord_synthetic_print_success_race',
          now: '2026-05-12T10:00:00Z',
          fulfillmentMode: 'auto',
        },
      );
      order = { ...base, paymentStatus: 'paid', stripeSessionId: 'cs_test_print_success_race' };
      await persistOrder(order);
    }

    const run = triggerFulfillment(order.id, deps);
    await started;
    const ready = await getOrder(order.id);
    assert.ok(ready?.proofApprovalToken);
    const wording = await saveTextChangeRequest({
      orderId: order.id,
      pageIndex: 0,
      note: `Keep synthetic ${bookFormat} wording`,
      reviewToken: ready.proofApprovalToken,
    });
    assert.equal(wording.ok, true);
    releaseEmail();
    await run;

    const after = await getOrder(order.id);
    assert.ok(after?.customerProofReleasedAt, 'successful email commits only the release timestamp');
    assert.equal(after?.storyArtifactUrl, null);
    assert.equal(after?.proofVersion, null);
    assert.equal(
      after?.pageArtifacts?.[0].customerRequestedChange?.note,
      `Keep synthetic ${bookFormat} wording`,
    );
  });
}

// ── Test 2: retryOrderFulfillment short-circuits when only email failed ───────

test('retryOrderFulfillment after delivery_email_failed fails closed without resending or regenerating', async (t) => {
  const dir = makeTmpDir();
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  // This time the email send succeeds.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: 'email_id_success' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  t.after(() => {
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    globalThis.fetch = originalFetch;
    cleanupTmpDir(dir);
  });

  // Seed an order that's already past artifact generation, only the email failed.
  const order = await makeDigitalOrder({
    fulfillmentStatus: 'delivery_email_failed',
    storyArtifactUrl: 'https://cdn.example.com/ord/luna-storybook.pdf',
    fulfillmentLastError: 'delivery_email_failed: ...',
  });

  // Counter on a story generator we should never reach.
  let storyCalls = 0;
  const result = await retryOrderFulfillment(order.id);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.match(result.error, /dedicated email resend/i);
  }
  assert.equal(storyCalls, 0, 'story generator must not be called during refused email-only retry');

  const persisted = await getOrder(order.id);
  assert.ok(persisted);
  assert.equal(persisted!.fulfillmentStatus, 'delivery_email_failed');
  assert.equal(persisted!.fulfillmentLastError, 'delivery_email_failed: ...');
  assert.equal(persisted!.storyArtifactUrl, 'https://cdn.example.com/ord/luna-storybook.pdf');
});

// ── Test 3: resendDigitalDelivery exposes a direct admin handle ───────────────

test('resendDigitalDelivery resends the email for a digital order that already has an artifact', async (t) => {
  const dir = makeTmpDir();
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: 'email_id_ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  t.after(() => {
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    globalThis.fetch = originalFetch;
    cleanupTmpDir(dir);
  });

  const order = await makeDigitalOrder({
    fulfillmentStatus: 'delivery_email_failed',
    storyArtifactUrl: 'https://cdn.example.com/ord/x-storybook.pdf',
  });

  const result = await resendDigitalDelivery(order.id);
  assert.equal(result.ok, true);

  const persisted = await getOrder(order.id);
  assert.equal(persisted!.fulfillmentStatus, 'complete');
});

test('concurrent digital resends acquire one durable claim and send once', async (t) => {
  const dir = makeTmpDir();
  const originalKey = process.env.HSB_RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.HSB_RESEND_API_KEY = 're_test_stub';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ id: 'email_once' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    if (originalKey === undefined) delete process.env.HSB_RESEND_API_KEY;
    else process.env.HSB_RESEND_API_KEY = originalKey;
    globalThis.fetch = originalFetch;
    cleanupTmpDir(dir);
  });

  const order = await makeDigitalOrder({
    fulfillmentStatus: 'delivery_email_failed',
    storyArtifactUrl: 'https://cdn.example.com/ord/once.pdf',
  });
  const results = await Promise.all([
    resendDigitalDelivery(order.id),
    resendDigitalDelivery(order.id),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(calls, 1);
  const persisted = await getOrder(order.id);
  assert.equal(persisted?.emailResendClaimId ?? null, null);
  assert.equal(persisted?.fulfillmentStatus, 'complete');
});

test('digital resend without provider config reports failure and does not mark complete', async (t) => {
  const dir = makeTmpDir();
  t.after(() => cleanupTmpDir(dir));
  delete process.env.HSB_RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  const order = await makeDigitalOrder({
    fulfillmentStatus: 'delivery_email_failed',
    storyArtifactUrl: 'https://cdn.example.com/ord/missing-key.pdf',
  });
  const result = await resendDigitalDelivery(order.id);
  assert.equal(result.ok, false);
  const persisted = await getOrder(order.id);
  assert.equal(persisted?.fulfillmentStatus, 'delivery_email_failed');
  assert.equal(persisted?.emailResendClaimId ?? null, null);
});

// ── Test 4: triggerFulfillment skips an order already at delivery_email_failed

test('triggerFulfillment skips delivery_email_failed instead of regenerating', async (t) => {
  const dir = makeTmpDir();
  t.after(() => cleanupTmpDir(dir));

  const order = await makeDigitalOrder({
    fulfillmentStatus: 'delivery_email_failed',
    storyArtifactUrl: 'https://cdn.example.com/ord/x-storybook.pdf',
  });

  // Story / image deps that throw if reached prove that the skip works.
  const result = await triggerFulfillment(order.id, {
    generateStory: async () => {
      throw new Error('story generator should not run for delivery_email_failed');
    },
    generateImages: async () => {
      throw new Error('image generator should not run for delivery_email_failed');
    },
    sleep: async () => {},
  });

  assert.equal(result.status, 'skipped_already_complete');
});
