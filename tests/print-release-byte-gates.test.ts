/**
 * SC1 print-release byte gates across the production interfaces:
 *  - lulu.prepareStandardPrintTransport (token before the fence, body from the
 *    fenced record, the only post-fence await is the POST, token margin) and the
 *    expedited token margin;
 *  - strict PDF renderer options (frozenImageBuffers / strictImageInputs: no
 *    fetch, no placeholder, embed errors propagate, buffers unmutated);
 *  - page-review binding: publication reset, acknowledgment and whole-book
 *    approval digests;
 *  - rebuildPrintOrder binding;
 *  - approvePrintProof E1 / E2 / fence with an injected owned reader and an
 *    injected prepared post-fence submit.
 * Fake provider transport only (injected fetch); every endpoint is .invalid or
 * a synthetic fixture origin. No network, no real order, payment or print.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { clearTokenCache, prepareExpeditedPrintTransport, prepareStandardPrintTransport } from '../src/lib/lulu.ts';
import { buildPdf, buildPrintInteriorPdf } from '../src/lib/pdf-builder.ts';
import { sha256 } from '../src/lib/initial-shipping-contract.ts';
import { prepareProductionDispatch } from '../src/lib/initial-shipping-dispatch.ts';
import {
  __resetOrderStoreAdapterFactoryForTests,
  createOrderRecord,
  getOrder,
  persistOrder,
  withOrderTransaction,
  type OrderRecord,
} from '../src/lib/orders.ts';
import { approvePrintProof, proofSourceFingerprint } from '../src/lib/fulfillment.ts';
import { CLEARED_PROOF_STATE, acknowledgeProofReview, approveWholeBook } from '../src/lib/page-review.ts';
import { rebuildPrintOrder, type RebuildDeps } from '../src/lib/rebuild-print-order.ts';
import { ensureRecommendedTextLayout, NEW_PROOF_LAYOUT_VERSION, type StoryContent } from '../src/lib/fulfillment-types.ts';
import { sha256Hex, verifyBindingInvariants } from '../src/lib/artifact-byte-binding.ts';
import { createSc1Fixture, fillerPage, padPageSet, sc1BindSeed, sc1Pdf, sc1Png, type Sc1Fixture } from './support/full-page-set.ts';

const LULU = 'https://lulu.example.invalid';
const TOKEN_URL = `${LULU}/auth/realms/glasstree/protocol/openid-connect/token`;
const PRINT_JOBS_URL = `${LULU}/print-jobs/`;
const NOW = '2026-11-20T12:00:00.000Z';
const ADDRESS = { line1: '1 Fixture Way', line2: null, city: 'Chicago', state: 'IL', zip: '60640', country: 'US', name: 'Fixture Recipient', phone: '+13125550100' };
const TOKEN = 'sc1-release-approval-token';

const MANAGED_ENV = [
  'HSB_ORDER_STORE_DIR', 'BLOB_READ_WRITE_TOKEN', 'HSB_REQUIRE_DURABLE_PERSISTENCE', 'HSB_BLOB_NAMESPACE', 'VERCEL_ENV',
  'LULU_CLIENT_KEY', 'LULU_CLIENT_SECRET', 'LULU_API_URL', 'LULU_SHIPPING_LEVEL', 'HSB_SUPPORT_EMAIL', 'EMAIL_FROM',
  'HSB_INITIAL_EXPEDITED_PROVIDER_QUALIFICATION',
] as const;

async function withEnv(run: () => Promise<void>): Promise<void> {
  const saved = new Map(MANAGED_ENV.map((key) => [key, process.env[key]]));
  const root = mkdtempSync(path.join(os.tmpdir(), 'hsb-sc1-release-'));
  const realFetch = globalThis.fetch;
  for (const key of MANAGED_ENV) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = path.join(root, 'orders');
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  process.env.LULU_CLIENT_KEY = 'synthetic-client';
  process.env.LULU_CLIENT_SECRET = 'synthetic-secret';
  process.env.LULU_API_URL = LULU;
  __resetOrderStoreAdapterFactoryForTests();
  clearTokenCache();
  globalThis.fetch = (async () => { throw new Error('UNEXPECTED_GLOBAL_FETCH'); }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
    clearTokenCache();
    __resetOrderStoreAdapterFactoryForTests();
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface LuluCalls { token: number; posts: Array<Record<string, unknown>> }

function luluFetch(calls: LuluCalls, tokenResponse: () => Response = () => new Response(JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600 }), { status: 200 })): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === TOKEN_URL) { calls.token += 1; return tokenResponse(); }
    if (url === PRINT_JOBS_URL) {
      calls.posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: 9911, status: 'CREATED' }), { status: 200 });
    }
    throw new Error('UNMATCHED_SYNTHETIC_FETCH');
  }) as typeof fetch;
}

function printOrder(id: string, fixture: Sc1Fixture, overrides: Partial<OrderRecord> = {}, bind = { acknowledged: true, approved: true }): OrderRecord {
  const base: OrderRecord = {
    ...createOrderRecord({ childName: 'Fixture Hero', bookFormat: 'classic', email: 'buyer@example.invalid' }, { id, now: NOW }),
    paymentStatus: 'paid',
    paidAt: NOW,
    settledAmountCents: 3900,
    status: 'preview_ready',
    fulfillmentStatus: 'proof_ready',
    reviewStatus: 'approved',
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
    pageArtifacts: padPageSet([fillerPage(0)]).map((page) => ({ ...page, textLayout: ensureRecommendedTextLayout(page.textLayout) })),
    proofReviewedAt: NOW,
    proofReviewedVersion: 'seed',
    proofApprovalToken: TOKEN,
    printTitle: 'Fixture Hero Story',
    printInteriorPageCount: 32,
    shippingAddress: { ...ADDRESS },
    ...overrides,
  };
  base.proofSourceFingerprint = proofSourceFingerprint(base);
  const bound = sc1BindSeed(base, { fixture, ...bind });
  const coverBytes = sc1Pdf(`cover ${id}`);
  const coverUrl = `https://blob.sc1-fixture.test/orders/${id}/fixture-hero-cover.pdf`;
  fixture.serve(coverUrl, coverBytes);
  return {
    ...bound,
    printCoverArtifactUrl: coverUrl,
    printCoverMd5: crypto.createHash('md5').update(coverBytes).digest('hex'),
    printCoverSha256: sha256Hex(coverBytes),
  };
}

// ── lulu.prepareStandardPrintTransport ───────────────────────────────────────

test('standard transport: the token is resolved at prepare; the POST body comes from the fenced record', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const calls: LuluCalls = { token: 0, posts: [] };
  const order = printOrder('ord_sc1_lulu_1', fixture);
  const post = await prepareStandardPrintTransport(order, { fetch: luluFetch(calls) });
  assert.equal(calls.token, 1);
  assert.equal(calls.posts.length, 0, 'prepare never posts');
  const fenced = { ...order, printInteriorArtifactUrl: 'https://blob.sc1-fixture.test/fenced-interior.pdf', printSubmissionAttemptedAt: NOW };
  const result = await post(fenced);
  assert.equal(result.jobId, '9911');
  assert.equal(calls.token, 1, 'no auth await after the fence');
  assert.equal(calls.posts.length, 1);
  const lineItem = (calls.posts[0]!.line_items as Array<Record<string, Record<string, unknown>>>)[0]!;
  assert.equal(lineItem.interior!.source_url, fenced.printInteriorArtifactUrl);
  assert.equal(lineItem.cover!.source_md5_sum, order.printCoverMd5);
  assert.equal((calls.posts[0]!.shipping_address as Record<string, unknown>).phone_number, ADDRESS.phone);
  // A cached token with more than the margin remaining is reused.
  await prepareStandardPrintTransport(order, { fetch: luluFetch(calls) });
  assert.equal(calls.token, 1);
}));

test('standard transport: a fresh token within the margin and auth failures refuse with fixed classes', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const order = printOrder('ord_sc1_lulu_2', fixture);
  const short: LuluCalls = { token: 0, posts: [] };
  await assert.rejects(
    prepareStandardPrintTransport(order, { fetch: luluFetch(short, () => new Response(JSON.stringify({ access_token: 't', expires_in: 300 }), { status: 200 })) }),
    { message: 'Lulu auth unavailable' },
  );
  assert.equal(short.posts.length, 0);
  clearTokenCache();
  const denied: LuluCalls = { token: 0, posts: [] };
  await assert.rejects(
    prepareStandardPrintTransport(order, { fetch: luluFetch(denied, () => new Response('{"detail":"Fixture Recipient"}', { status: 401 })) }),
    { message: 'Lulu auth failed 401' },
  );
  clearTokenCache();
  await assert.rejects(
    prepareStandardPrintTransport(order, { fetch: (async () => { throw new Error('reset Fixture Recipient'); }) as typeof fetch }),
    { message: 'Lulu auth unavailable' },
  );
}));

test('expedited transport: a token within the margin refuses shipping_dispatch_auth_unavailable', () => withEnv(async () => {
  process.env.LULU_API_URL = 'https://api.sandbox.lulu.com';
  let posts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/openid-connect/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: 200 });
    posts += 1;
    throw new Error('UNMATCHED_SYNTHETIC_FETCH');
  }) as typeof fetch;
  const provider = { endpointOrigin: 'https://api.sandbox.lulu.com', accountBinding: sha256('synthetic-client') } as never;
  await assert.rejects(prepareExpeditedPrintTransport(provider), { message: 'shipping_dispatch_auth_unavailable' });
  assert.equal(posts, 0);
}));

// ── Strict PDF renderer options ──────────────────────────────────────────────

function story(pages: number): StoryContent {
  return {
    title: 'Fixture Story',
    characterDescription: 'A child.',
    pages: Array.from({ length: pages }, (_, i) => ({ pageNum: i + 1, sceneTitle: `Scene ${i + 1}`, story: `Story ${i + 1}.`, imagePrompt: 'p' })),
  };
}

const renderOrder = () => createOrderRecord({ childName: 'Fixture Hero', bookFormat: 'digital', email: 'b@example.invalid' }, { id: 'ord_sc1_pdf', now: NOW });

test('strict render: frozen buffers are embedded with no fetch and are not mutated', () => withEnv(async () => {
  const urls = ['https://img.example.test/0.png', 'https://img.example.test/0.png', 'https://img.example.test/1.png'];
  const buffers = [sc1Png(1, 4, 4), sc1Png(1, 4, 4), sc1Png(2, 4, 4)];
  const hashes = buffers.map((b) => sha256Hex(b));
  const pdf = await buildPdf(story(2), renderOrder(), urls, { frozenImageBuffers: buffers, strictImageInputs: true });
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.deepEqual(buffers.map((b) => sha256Hex(b)), hashes);
  const interior = await buildPrintInteriorPdf(story(2), { ...renderOrder(), bookFormat: 'classic' }, urls, { frozenImageBuffers: buffers, strictImageInputs: true });
  assert.equal(interior.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.deepEqual(buffers.map((b) => sha256Hex(b)), hashes);
}));

test('strict render: absent/mismatched slots, embed failures and an unbound back cover are refused', () => withEnv(async () => {
  const urls = ['https://img.example.test/0.png', 'https://img.example.test/0.png', 'https://img.example.test/1.png'];
  const good = [sc1Png(1), sc1Png(1), sc1Png(2)];
  await assert.rejects(buildPdf(story(2), renderOrder(), urls, { frozenImageBuffers: good.slice(0, 2), strictImageInputs: true }), { message: 'sc1_terminal:render_input_missing' });
  await assert.rejects(buildPdf(story(3), renderOrder(), urls, { frozenImageBuffers: good, strictImageInputs: true }), { message: 'sc1_terminal:render_input_missing' });
  await assert.rejects(buildPdf(story(2), renderOrder(), urls, { strictImageInputs: true } as never), { message: 'sc1_terminal:render_input_missing' });
  const broken = Buffer.from([0xff, 0xd8, 0xff]);
  await assert.rejects(buildPdf(story(2), renderOrder(), urls, { frozenImageBuffers: [good[0]!, good[1]!, broken], strictImageInputs: true }), { message: 'sc1_terminal:render_embed_failed' });
  await assert.rejects(buildPdf(story(2), renderOrder(), urls, { frozenImageBuffers: [broken, broken, good[2]!], strictImageInputs: true }), { message: 'sc1_terminal:render_embed_failed' });
  await assert.rejects(buildPrintInteriorPdf(story(2), { ...renderOrder(), bookFormat: 'classic' }, urls, { frozenImageBuffers: [good[0]!, good[1]!, broken], strictImageInputs: true }), { message: 'sc1_terminal:render_embed_failed' });
  await assert.rejects(buildPdf(story(2), renderOrder(), urls, { frozenImageBuffers: good, strictImageInputs: true, backCoverUrl: 'https://img.example.test/back.png' }), { message: 'sc1_terminal:render_input_unbound' });
}));

// ── page-review binding, acknowledgment and approval ─────────────────────────

test('page-review: CLEARED_PROOF_STATE clears the binding and both digests', () => {
  assert.equal(CLEARED_PROOF_STATE.proofArtifactBinding, null);
  assert.equal(CLEARED_PROOF_STATE.proofReviewedBindingDigest, null);
  assert.equal(CLEARED_PROOF_STATE.wholeBookApprovedBindingDigest, null);
});

test('page-review: acknowledgment refuses unbound/corrupt bindings and records the bound digest', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  // Each variant is its own record: a whole-record overwrite may not move the proof group.
  const variant = (id: string) => printOrder(id, fixture, { reviewStatus: 'in_review', proofReviewedAt: null, proofReviewedVersion: null }, { acknowledged: false, approved: false });
  const unbound = variant('ord_sc1_ack_missing');
  await persistOrder({ ...unbound, proofArtifactBinding: null });
  const missing = await acknowledgeProofReview(unbound.id, { proofVersion: unbound.proofVersion! });
  assert.deepEqual({ ok: missing.ok, status: missing.status, error: missing.error }, { ok: false, status: 409, error: 'binding_missing' });

  const tampered = variant('ord_sc1_ack_corrupt');
  await persistOrder({ ...tampered, proofArtifactBinding: { ...tampered.proofArtifactBinding!, bindingDigest: '0'.repeat(64) } });
  const corrupt = await acknowledgeProofReview(tampered.id, { proofVersion: tampered.proofVersion! });
  assert.equal(corrupt.error, 'binding_corrupt');

  const seeded = variant('ord_sc1_ack');
  await persistOrder(seeded);
  const ack = await acknowledgeProofReview(seeded.id, { proofVersion: seeded.proofVersion! });
  assert.equal(ack.ok, true, ack.error);
  const after = (await getOrder(seeded.id))!;
  assert.equal(after.proofReviewedBindingDigest, seeded.proofArtifactBinding!.bindingDigest);

  // An acknowledged version whose digest is missing is not idempotently accepted.
  await withOrderTransaction<null>(seeded.id, (current) => ({ commit: { ...current, proofReviewedBindingDigest: null }, result: null }), { notFound: () => null });
  const again = await acknowledgeProofReview(seeded.id, { proofVersion: seeded.proofVersion! });
  assert.equal(again.ok, true, again.error);
  assert.equal((await getOrder(seeded.id))!.proofReviewedBindingDigest, seeded.proofArtifactBinding!.bindingDigest);
}));

test('page-review: whole-book approval requires a valid binding and the acknowledged digest', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const variant = (id: string) => printOrder(id, fixture, { reviewStatus: 'in_review' }, { acknowledged: true, approved: false });
  const unbound = variant('ord_sc1_approve_missing');
  await persistOrder({ ...unbound, proofArtifactBinding: null, proofReviewedBindingDigest: null });
  assert.equal((await approveWholeBook(unbound.id)).error, 'binding_missing');
  const stale = variant('ord_sc1_approve_stale');
  await persistOrder({ ...stale, proofReviewedBindingDigest: 'f'.repeat(64) });
  assert.equal((await approveWholeBook(stale.id)).error, 'proof_ack_stale');
  const seeded = variant('ord_sc1_approve');
  await persistOrder(seeded);
  const ok = await approveWholeBook(seeded.id);
  assert.equal(ok.ok, true, ok.error);
  const after = (await getOrder(seeded.id))!;
  assert.equal(after.reviewStatus, 'approved');
  assert.equal(after.wholeBookApprovedBindingDigest, seeded.proofArtifactBinding!.bindingDigest);
}));

// ── rebuildPrintOrder binding ────────────────────────────────────────────────

test('rebuildPrintOrder: strict renders, readback and a rebuildPrintOrder binding in the same commit', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const seeded: OrderRecord = {
    ...createOrderRecord({ childName: 'Fixture Hero', bookFormat: 'classic', email: 'b@example.invalid', theme: 'space-voyager' }, { id: 'ord_sc1_rebuild', now: NOW }),
    paymentStatus: 'paid',
    fulfillmentStatus: 'proof_ready',
    proofReviewedBindingDigest: 'a'.repeat(64),
    wholeBookApprovedBindingDigest: 'b'.repeat(64),
    printCoverSha256: 'c'.repeat(64),
    printSubmissionEvidenceDigest: 'd'.repeat(64),
  };
  await persistOrder(seeded);
  const strictSeen: boolean[] = [];
  const deps: RebuildDeps = {
    generateStoryWithMeta: async () => ({
      story: { title: 'Rebuilt', characterDescription: 'A child.', pages: story(24).pages },
      meta: { source: 'template', model: 'template:Adventure', generatedAt: NOW },
    }) as never,
    generateImageResults: async (prompts) => prompts.map((p, i) => ({ imageUrl: `https://img.example.test/rebuilt-${i}.png`, provider: 'fal', model: 'fal-flux', promptUsed: p, latencyMs: 0, error: null })),
    buildPdf: async (_s, _o, _u, options) => { strictSeen.push(options?.strictImageInputs === true && Array.isArray(options.frozenImageBuffers)); return sc1Pdf('rebuilt proof'); },
    buildPrintInteriorPdf: async (_s, _o, _u, options) => { strictSeen.push(options?.strictImageInputs === true && Array.isArray(options.frozenImageBuffers)); return sc1Pdf('rebuilt interior'); },
    uploadArtifact: fixture.uploadArtifact,
    readArtifactBytes: fixture.reader,
    now: () => new Date(NOW),
  };
  const result = await rebuildPrintOrder(seeded.id, { dryRun: false }, deps);
  assert.equal(result.ok, true);
  assert.deepEqual(strictSeen, [true, true]);
  const after = (await getOrder(seeded.id))!;
  assert.equal(after.proofArtifactBinding?.producer, 'rebuildPrintOrder');
  assert.equal(after.proofReviewedBindingDigest ?? null, null);
  assert.equal(after.wholeBookApprovedBindingDigest ?? null, null);
  assert.equal(after.printCoverSha256 ?? null, null);
  assert.equal(after.printSubmissionEvidenceDigest ?? null, null);
  assert.ok(fixture.reads.some((r) => r.role === 'proof') && fixture.reads.some((r) => r.role === 'interior'), 'uploaded artifacts are read back');
  const { pageImageUrlsFromArtifacts } = await import('../src/lib/fulfillment.ts');
  assert.equal(verifyBindingInvariants(after, { print: true, pageImageUrls: pageImageUrlsFromArtifacts(after.pageArtifacts ?? []) }), null);
}));

// ── approvePrintProof E1 / E2 / fence ────────────────────────────────────────

test('release: bound, acknowledged, approved bytes pass E1 and E2; the fence records evidence; one POST', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const order = printOrder('ord_sc1_release_ok', fixture);
  await persistOrder(order);
  const events: string[] = [];
  const result = await approvePrintProof(order.id, TOKEN, {
    readArtifactBytes: fixture.reader,
    prepareSubmitPrint: async () => {
      events.push('prepare');
      return async (fenced) => {
        events.push(`post:${fenced.printSubmissionEvidenceDigest ? 'evidence' : 'none'}`);
        return { jobId: 'job_sc1_1' };
      };
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, ['prepare', 'post:evidence']);
  const after = (await getOrder(order.id))!;
  assert.equal(after.printJobId, 'job_sc1_1');
  assert.match(after.printSubmissionEvidenceDigest ?? '', /^[a-f0-9]{64}$/);
  assert.ok(fixture.reads.some((r) => r.role === 'cover'), 'E2 reads the served cover');
}));

test('release: tampered served bytes refuse at E1 before any claim or provider preparation', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const order = printOrder('ord_sc1_release_tamper', fixture);
  await persistOrder(order);
  fixture.serve(order.printInteriorArtifactUrl!, sc1Pdf('substituted interior'));
  let prepared = 0;
  const result = await approvePrintProof(order.id, TOKEN, {
    readArtifactBytes: fixture.reader,
    prepareSubmitPrint: async () => { prepared += 1; return async () => ({ jobId: 'never' }); },
  });
  assert.deepEqual(result, { ok: false, error: 'artifact_bytes_mismatch' });
  assert.equal(prepared, 0);
  const after = (await getOrder(order.id))!;
  assert.equal(after.fulfillmentStatus, 'proof_ready');
  assert.equal(after.printSubmissionAttemptedAt ?? null, null);
}));

test('release: an unbound record or an invalid token causes zero artifact reads', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const unbound = printOrder('ord_sc1_release_unbound', fixture);
  await persistOrder({ ...unbound, proofArtifactBinding: null });
  assert.deepEqual(await approvePrintProof(unbound.id, TOKEN, { readArtifactBytes: fixture.reader }), { ok: false, error: 'binding_missing' });
  const order = printOrder('ord_sc1_release_token', fixture);
  await persistOrder(order);
  assert.deepEqual(await approvePrintProof(order.id, 'wrong-token-value-0000000000', { readArtifactBytes: fixture.reader }), { ok: false, error: 'Invalid approval token' });
  assert.equal(fixture.reads.length, 0);
}));

// ── initial-shipping-dispatch ────────────────────────────────────────────────

test('dispatch: a standard-lane order returns standard with the reader option and reads nothing', () => withEnv(async () => {
  const fixture = createSc1Fixture();
  const order = printOrder('ord_sc1_dispatch', fixture);
  assert.deepEqual(await prepareProductionDispatch(order, undefined, { readArtifactBytes: fixture.reader }), { kind: 'standard' });
  assert.equal(fixture.reads.length, 0);
}));
