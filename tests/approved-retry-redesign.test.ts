/*
 * Approved-proof immutability / automatic-retry slice.
 *
 * Real entrypoints only: the admin retry route, retryOrderFulfillment,
 * triggerFulfillment, rebuildProofFromPageArtifacts, regeneratePage,
 * publishProofGuarded, the admin DTO projections and the sweep predicate, over
 * a temp local order store with its real file CAS. Claim/start races use a
 * synthetic file-backed CAS adapter whose conflicts are genuine version
 * mismatches. Providers are fakes; no network, no sleeps, no Resend key (so the
 * unchanged missing-key semantics stay 'started' + delivery_email_failed).
 * The policy predicate and the order transaction are never mocked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  __resetOrderStoreAdapterFactoryForTests,
  __setOrderStoreAdapterFactoryForTests,
  createOrderRecord,
  getOrder,
  persistOrder,
  prepareOrderForAdminFulfillmentRetry,
  recordStripeTerminalPaymentState,
  withOrderTransaction,
  type OrderRecord,
  type OrderStoreAdapter,
} from '../src/lib/orders.ts';
import { MAX_RETRIES, rebuildProofFromPageArtifacts, triggerFulfillment, type FulfillmentDeps } from '../src/lib/fulfillment.ts';
import { publishProofGuarded, regeneratePage, type RegenerateDeps } from '../src/lib/page-review.ts';
import { retryOrderFulfillment } from '../src/lib/admin-actions.ts';
import { toAdminOrderDetail, toAdminOrderListItem } from '../src/lib/admin-order-dto.ts';
import { evaluateFulfillmentSweepEligibility } from '../src/lib/fulfillment-sweep.ts';
import {
  APPROVED_PROOF_IMMUTABLE,
  approvalEvidence,
  automaticRetryRefusal,
  fulfillmentClaimState,
  hasApprovalEvidence,
  isAutomaticRetryAvailable,
} from '../src/lib/approved-proof-policy.ts';
import { deriveOrderAttention } from '../src/lib/order-stage.ts';
import { padPageSet } from './support/full-page-set.ts';

// The admin route imports `next/server`, which plain Node cannot resolve on its
// own. Register the repository's existing resolution hook test-locally (a
// cached no-op when the runner already preloaded it), then import the real
// route dynamically so its module graph resolves through that hook.
await import(new URL('./helpers/ci-native-aliases.mjs', import.meta.url).href);
const { POST: retryRoute } = await import('../src/app/api/admin/orders/[orderId]/retry/route.ts');

const ADMIN_KEY = 'approved-retry-synthetic-operator-key';
const T = '2026-11-01T10:00:00.000Z';
const FORMATS = ['digital', 'classic', 'premium'] as const;
type Format = (typeof FORMATS)[number];
const APPROVED_SKIP = { status: 'skipped_already_complete', fulfillmentStatus: APPROVED_PROOF_IMMUTABLE };

const ENV_KEYS = [
  'HSB_ORDER_STORE_DIR',
  'BLOB_READ_WRITE_TOKEN',
  'HSB_REQUIRE_DURABLE_PERSISTENCE',
  'HSB_RESEND_API_KEY',
  'RESEND_API_KEY',
  'HSB_ORDER_ADMIN_KEY',
  'VERCEL',
] as const;

interface Store { dir: string; raw: (id: string) => string; close: () => void }

function openStore(): Store {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-approved-retry-'));
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HSB_ORDER_STORE_DIR = dir;
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  process.env.HSB_ORDER_ADMIN_KEY = ADMIN_KEY;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.HSB_RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.VERCEL;
  __resetOrderStoreAdapterFactoryForTests();
  return {
    dir,
    raw: (id) => readFileSync(path.join(dir, `${id}.json`), 'utf8'),
    close() {
      __resetOrderStoreAdapterFactoryForTests();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const PROOF_EVENT = { at: T, type: 'proof_generated' as const, meta: { pageCount: 24 } };

function baseOrder(id: string, format: Format, overrides: Partial<OrderRecord> = {}): OrderRecord {
  const created = createOrderRecord(
    { childName: 'Synthetic Hero', bookFormat: format, email: 'buyer@example.invalid' },
    { id, now: T, fulfillmentMode: 'auto' },
  );
  return {
    ...created,
    paymentStatus: 'paid',
    paidAt: T,
    fulfillmentStatus: 'failed_manual_review',
    fulfillmentLastError: 'synthetic_prior_failure',
    storyArtifactUrl: `https://example.invalid/${id}/proofs/pv_old.pdf`,
    proofVersion: 'pv_old',
    proofSourceFingerprint: 'fp_old',
    proofApprovalToken: 'a1'.repeat(24),
    reviewStatus: 'in_review',
    pageArtifacts: padPageSet([], format === 'premium' ? 32 : 24),
    auditEvents: [PROOF_EVENT],
    ...(format === 'digital'
      ? {}
      : {
          printInteriorArtifactUrl: `https://example.invalid/${id}/interiors/pv_old.pdf`,
          printInteriorProofVersion: 'pv_old',
          printTitle: 'Synthetic Title',
        }),
    ...overrides,
  };
}

interface Form { label: string; apply: (order: OrderRecord) => OrderRecord }

const FORMS: Form[] = [
  { label: 'reviewStatus', apply: (o) => ({ ...o, reviewStatus: 'approved' }) },
  { label: 'proofApprovedAt', apply: (o) => ({ ...o, proofApprovedAt: T }) },
  { label: 'printApprovedAt', apply: (o) => ({ ...o, printApprovedAt: T }) },
  { label: 'lifecycle', apply: (o) => ({ ...o, fulfillmentStatus: 'proof_approved' }) },
  {
    label: 'audit',
    apply: (o) => ({ ...o, auditEvents: [...(o.auditEvents ?? []), { at: T, type: 'whole_book_approved' as const }] }),
  },
];

const STORY = {
  title: 'Synthetic Approved Story',
  characterDescription: 'Synthetic character',
  pages: Array.from({ length: 24 }, (_, i) => ({
    pageNum: i + 1,
    sceneTitle: `Scene ${i + 1}`,
    story: `Story ${i + 1}`,
    imagePrompt: `Prompt ${i + 1}`,
    textLayout: { zone: 'bottom_band' as const, colorMode: 'dark' as const, panelStyle: 'translucent_cream' as const },
  })),
};

type Phase = 'story' | 'images' | 'pdf' | 'interior' | 'upload';
type Hook = (call: number) => Promise<void>;

function countingDeps(hooks: Partial<Record<Phase, Hook>> = {}) {
  const calls: Record<Phase, number> = { story: 0, images: 0, pdf: 0, interior: 0, upload: 0 };
  const hit = async (phase: Phase) => {
    calls[phase] += 1;
    const hook = hooks[phase];
    if (hook) await hook(calls[phase]);
  };
  const deps: FulfillmentDeps = {
    generateStory: async () => { await hit('story'); return STORY; },
    generateImages: async (prompts) => {
      await hit('images');
      return prompts.map((_, i) => `https://example.invalid/generated-${i}.png`);
    },
    buildPdf: async () => { await hit('pdf'); return Buffer.from('%PDF synthetic proof'); },
    buildPrintInteriorPdf: async () => { await hit('interior'); return Buffer.from('%PDF synthetic interior'); },
    uploadArtifact: async (orderId, _buffer, filename) => {
      await hit('upload');
      return `https://example.invalid/${orderId}/${filename}`;
    },
    sleep: async () => {},
    getBaseUrl: () => 'https://hsb.test',
  };
  return { calls, deps };
}

const totalWork = (calls: Record<Phase, number>) =>
  calls.story + calls.images + calls.pdf + calls.interior + calls.upload;

/** Commit an approval form through the real order transaction (a genuine concurrent writer). */
async function injectApproval(id: string, form: Form): Promise<OrderRecord> {
  await withOrderTransaction(id, (current) => ({ commit: form.apply(current), result: null }));
  const committed = await getOrder(id);
  assert.ok(committed && hasApprovalEvidence(committed), `${form.label}: approval committed`);
  return committed;
}

/** The only fields a refused run may still write: its own lease release and a fixed code. */
const LEASE_RELEASE_FIELDS = ['fulfillmentStatus', 'fulfillmentKickoffId', 'fulfillmentKickoffAt', 'fulfillmentLastError', 'updatedAt'];

function immutableView(order: OrderRecord): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...order };
  for (const key of LEASE_RELEASE_FIELDS) delete copy[key];
  return copy;
}

function assertRefusedRelease(after: OrderRecord, atApproval: OrderRecord, form: Form, stoppedStatus: string): void {
  assert.deepEqual(immutableView(after), immutableView(atApproval), `${form.label}: proof, pages, approval and audit preserved`);
  assert.equal(after.fulfillmentKickoffId ?? null, null, `${form.label}: lease released`);
  assert.equal(after.fulfillmentKickoffAt ?? null, null);
  assert.equal(after.fulfillmentLastError, APPROVED_PROOF_IMMUTABLE);
  assert.equal(after.fulfillmentStatus, form.label === 'lifecycle' ? 'proof_approved' : stoppedStatus);
  assert.ok(hasApprovalEvidence(after));
}

function approveFileSync(file: string, form: Form): void {
  const current = JSON.parse(readFileSync(file, 'utf8')) as OrderRecord;
  writeFileSync(file, JSON.stringify(form.apply(current), null, 2), 'utf8');
}

/**
 * Synthetic file-backed CAS: same files getOrder reads, version = content hash,
 * compare-and-write within one synchronous turn. `beforeReplace` lets a test
 * commit a concurrent approval just before a given replace, so that replace
 * loses a genuine version conflict.
 */
function fileCasAdapter(
  dir: string,
  beforeReplace: (index: number, file: string) => void,
  afterReplace?: (file: string) => void,
) {
  const results: string[] = [];
  let index = 0;
  const fileOf = (pathname: string) => path.join(dir, pathname.slice(pathname.lastIndexOf('/') + 1));
  const versionOf = (body: string) => `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
  const adapter: OrderStoreAdapter = {
    kind: 'synthetic-file-cas',
    async readVersioned(pathname) {
      const file = fileOf(pathname);
      if (!existsSync(file)) return null;
      const body = readFileSync(file, 'utf8');
      return { body, version: versionOf(body) };
    },
    async createIfAbsent(pathname, body) {
      const file = fileOf(pathname);
      if (existsSync(file)) return { ok: false as const, reason: 'exists' as const };
      writeFileSync(file, body, 'utf8');
      return { ok: true as const, version: versionOf(body) };
    },
    async replaceIfVersion(pathname, body, expectedVersion) {
      const file = fileOf(pathname);
      beforeReplace(index, file);
      index += 1;
      const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
      if (current === null || versionOf(current) !== expectedVersion) {
        results.push('conflict');
        return { ok: false as const, reason: 'version_conflict' as const };
      }
      writeFileSync(file, body, 'utf8');
      results.push('ok');
      afterReplace?.(file);
      return { ok: true as const, version: versionOf(body) };
    },
  };
  __setOrderStoreAdapterFactoryForTests(() => adapter);
  return { results };
}

function fakeGenerate(onCall: () => void | Promise<void>): NonNullable<RegenerateDeps['generatePageImage']> {
  return (async (input: { prompt: string }) => {
    await onCall();
    return {
      imageUrl: 'https://example.invalid/regenerated.png',
      provider: 'fal',
      model: 'synthetic-model',
      promptUsed: input.prompt,
      latencyMs: 1,
      error: null,
      conditioning: 'text_only',
      referencePhotoUrl: null,
    };
  }) as unknown as NonNullable<RegenerateDeps['generatePageImage']>;
}

// ── Pure policy ─────────────────────────────────────────────────────────────

test('policy: every approval form is evidence for every format; unapproved is not', () => {
  for (const format of FORMATS) {
    const base = baseOrder(`ord_policy_${format}`, format);
    assert.equal(approvalEvidence(base), null);
    assert.equal(automaticRetryRefusal(base), null);
    assert.equal(isAutomaticRetryAvailable(base), true);
    for (const form of FORMS) {
      const approved = form.apply(base);
      assert.notEqual(approvalEvidence(approved), null, `${format}/${form.label}`);
      assert.equal(hasApprovalEvidence(approved), true);
      assert.equal(automaticRetryRefusal(approved), APPROVED_PROOF_IMMUTABLE);
      assert.equal(isAutomaticRetryAvailable(approved), false);
    }
  }
  const now = Date.parse('2026-11-01T10:10:00.000Z');
  assert.equal(fulfillmentClaimState({ fulfillmentKickoffId: null, fulfillmentKickoffAt: null }, now), 'none');
  assert.equal(fulfillmentClaimState({ fulfillmentKickoffId: 'c', fulfillmentKickoffAt: '2026-11-01T10:08:00.000Z' }, now), 'active');
  assert.equal(fulfillmentClaimState({ fulfillmentKickoffId: 'c', fulfillmentKickoffAt: '2026-11-01T10:00:00.000Z' }, now), 'held');
  assert.equal(fulfillmentClaimState({ fulfillmentKickoffId: 'c', fulfillmentKickoffAt: 'not-a-date' }, now), 'held');
  assert.equal(fulfillmentClaimState({ fulfillmentKickoffId: 'c', fulfillmentKickoffAt: '2026-11-02T10:00:00.000Z' }, now), 'held');
});

// ── Zero-work early refusals ────────────────────────────────────────────────

test('retry route: explicit 409 refusal for approved digital and print, no write', async () => {
  const store = openStore();
  try {
    for (const format of FORMATS) {
      for (const form of [FORMS[0], FORMS[1], FORMS[4]]) {
        const id = `ord_route_${format}_${form.label}`;
        await persistOrder(form.apply(baseOrder(id, format)));
        const before = store.raw(id);
        const response = await retryRoute(
          new Request(`https://hsb.test/api/admin/orders/${id}/retry`, {
            method: 'POST',
            headers: { 'x-hsb-order-admin-key': ADMIN_KEY },
          }),
          { params: Promise.resolve({ orderId: id }) },
        );
        assert.equal(response.status, 409, `${format}/${form.label}`);
        const body = (await response.json()) as { ok?: boolean; error?: string };
        assert.equal(body.ok, undefined, 'a refusal is never reported as ok');
        assert.match(body.error ?? '', /approved_proof_immutable/);
        assert.equal(store.raw(id), before, `${format}/${form.label}: no write`);
      }
    }
  } finally {
    store.close();
  }
});

test('retryOrderFulfillment and triggerFulfillment refuse every approval form before any work', async () => {
  const store = openStore();
  try {
    for (const format of FORMATS) {
      for (const form of FORMS) {
        const id = `ord_early_${format}_${form.label}`;
        await persistOrder(form.apply(baseOrder(id, format)));
        const before = store.raw(id);
        const work = countingDeps();
        const retried = await retryOrderFulfillment(id, work.deps);
        assert.equal(retried.ok, false, `${format}/${form.label}`);
        if (!retried.ok) {
          assert.equal(retried.status, 409);
          assert.match(retried.error, /approved_proof_immutable/);
          assert.doesNotMatch(retried.error, /approved while the retry ran/);
        }
        const triggered = await triggerFulfillment(id, work.deps);
        assert.deepEqual(triggered, APPROVED_SKIP, `${format}/${form.label}`);
        assert.equal(totalWork(work.calls), 0, `${format}/${form.label}: zero provider/render/upload work`);
        assert.equal(store.raw(id), before, `${format}/${form.label}: bytes unchanged`);
      }
    }
  } finally {
    store.close();
  }
});

// ── Races at the authoritative boundaries ───────────────────────────────────

test('approval committed concurrently with the kickoff claim CAS is refused on the fresh record', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [['digital', FORMS[1]], ['classic', FORMS[2]], ['digital', FORMS[4]], ['premium', FORMS[0]]];
    for (const [format, form] of cases) {
      const id = `ord_claim_race_${format}_${form.label}`;
      await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const cas = fileCasAdapter(store.dir, (index, file) => { if (index === 0) approveFileSync(file, form); });
      const work = countingDeps();
      const result = await triggerFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
      assert.deepEqual(cas.results, ['conflict'], 'the stale claim lost a genuine CAS and nothing was written');
      const after = await getOrder(id);
      assert.ok(after && hasApprovalEvidence(after));
      assert.equal(after.fulfillmentKickoffId ?? null, null);
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
      assert.equal(after.proofVersion, 'pv_old');
      assert.equal(totalWork(work.calls), 0);
    }
  } finally {
    store.close();
  }
});

test('approval committed between claim and start is refused at the start boundary and the lease released', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [['digital', FORMS[0]], ['classic', FORMS[2]]];
    for (const [format, form] of cases) {
      const id = `ord_start_race_${format}_${form.label}`;
      await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const cas = fileCasAdapter(store.dir, (index, file) => { if (index === 1) approveFileSync(file, form); });
      const work = countingDeps();
      const result = await triggerFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
      assert.deepEqual(cas.results.slice(0, 2), ['ok', 'conflict'], 'claim committed, start lost a genuine CAS');
      const after = await getOrder(id);
      assert.ok(after && hasApprovalEvidence(after));
      assert.equal(after.fulfillmentKickoffId ?? null, null);
      assert.equal(after.fulfillmentKickoffAt ?? null, null);
      assert.equal(after.fulfillmentLastError, APPROVED_PROOF_IMMUTABLE);
      assert.equal(after.fulfillmentStatus, 'not_started');
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
      assert.equal(after.proofVersion, 'pv_old');
      assert.equal(totalWork(work.calls), 0);
    }
  } finally {
    store.close();
  }
});

test('approval landing during generation stops the leased run before images, renders or uploads', async () => {
  const store = openStore();
  try {
    for (const form of FORMS) {
      const id = `ord_leased_${form.label}`;
      await persistOrder(baseOrder(id, 'digital', { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { order?: OrderRecord } = {};
      const work = countingDeps({ story: async () => { seen.order = await injectApproval(id, form); } });
      const result = await triggerFulfillment(id, work.deps);
      assert.deepEqual(result, APPROVED_SKIP, form.label);
      assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 });
      const after = await getOrder(id);
      assert.ok(after && seen.order);
      assertRefusedRelease(after, seen.order, form, 'failed_manual_review');
    }
  } finally {
    store.close();
  }
});

test('approval landing after upload refuses final publication for digital and print', async () => {
  const store = openStore();
  try {
    for (const format of ['digital', 'classic'] as const) {
      for (const form of FORMS) {
        const id = `ord_publish_${format}_${form.label}`;
        await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
        const injectAt = format === 'digital' ? 1 : 2;
        const seen: { order?: OrderRecord } = {};
        const work = countingDeps({
          upload: async (call) => { if (call === injectAt) seen.order = await injectApproval(id, form); },
        });
        const result = await triggerFulfillment(id, work.deps);
        assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
        assert.equal(work.calls.upload, injectAt);
        assert.equal(work.calls.pdf, 1);
        const after = await getOrder(id);
        assert.ok(after && seen.order);
        assertRefusedRelease(after, seen.order, form, 'failed_manual_review');
        assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
        assert.equal(after.proofVersion, 'pv_old');
        assert.equal(after.proofSourceFingerprint, 'fp_old');
        if (format === 'classic') {
          assert.equal(after.printInteriorArtifactUrl, `https://example.invalid/${id}/interiors/pv_old.pdf`);
          assert.equal(after.printInteriorProofVersion, 'pv_old');
        }
      }
    }
  } finally {
    store.close();
  }
});

// ── Explicit admin outcomes and positive controls ──────────────────────────

test('admin retry reports an explicit refusal, never success, when approval races the run', async () => {
  const store = openStore();
  try {
    for (const format of ['digital', 'classic'] as const) {
      const id = `ord_retry_race_${format}`;
      await persistOrder(baseOrder(id, format));
      const work = countingDeps({ story: async () => { await injectApproval(id, FORMS[0]); } });
      const result = await retryOrderFulfillment(id, work.deps);
      assert.equal(result.ok, false, format);
      if (!result.ok) {
        assert.equal(result.status, 409);
        assert.match(result.error, /approved while the retry ran/);
      }
      assert.equal(work.calls.images, 0);
      const after = await getOrder(id);
      assert.ok(after && hasApprovalEvidence(after));
      assert.equal(after.fulfillmentStatus, 'failed_manual_review');
      assert.equal(after.fulfillmentLastError, APPROVED_PROOF_IMMUTABLE);
      assert.equal(after.fulfillmentKickoffId ?? null, null);
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
    }
  } finally {
    store.close();
  }
});

test('unapproved controls: retry and initial generation still publish immutable versioned proofs', async () => {
  const store = openStore();
  try {
    const id = 'ord_positive_retry';
    await persistOrder(baseOrder(id, 'digital'));
    const work = countingDeps();
    const retried = await retryOrderFulfillment(id, work.deps);
    assert.deepEqual(retried, { ok: true });
    const after = await getOrder(id);
    assert.ok(after?.proofVersion && after.proofVersion !== 'pv_old');
    assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/${after.proofVersion}.pdf`);
    assert.equal(after.fulfillmentStatus, 'delivery_email_failed', 'missing-key semantics unchanged');
    assert.equal(after.fulfillmentKickoffId ?? null, null);
    assert.equal(after.reviewStatus, 'in_review');

    const printId = 'ord_positive_initial_print';
    await persistOrder(baseOrder(printId, 'classic', {
      fulfillmentStatus: 'not_started',
      fulfillmentLastError: null,
      storyArtifactUrl: null,
      proofVersion: null,
      proofSourceFingerprint: null,
      printInteriorArtifactUrl: null,
      printInteriorProofVersion: null,
      pageArtifacts: [],
    }));
    const printWork = countingDeps();
    const started = await triggerFulfillment(printId, printWork.deps);
    assert.deepEqual(started, { status: 'started' });
    const printed = await getOrder(printId);
    assert.ok(printed?.proofVersion);
    assert.equal(printed.storyArtifactUrl, `https://example.invalid/${printId}/proofs/${printed.proofVersion}.pdf`);
    assert.equal(printed.printInteriorArtifactUrl, `https://example.invalid/${printId}/interiors/${printed.proofVersion}.pdf`);
    assert.equal(printed.fulfillmentStatus, 'delivery_email_failed');
  } finally {
    store.close();
  }
});

test('print delivery_email_failed retry advice is truthful reconciliation guidance, not a resend promise', async () => {
  const store = openStore();
  try {
    for (const format of ['classic', 'premium'] as const) {
      const id = `ord_print_email_${format}`;
      await persistOrder(baseOrder(id, format, {
        fulfillmentStatus: 'delivery_email_failed',
        fulfillmentLastError: 'delivery_email_failed: synthetic',
      }));
      const before = store.raw(id);
      const work = countingDeps();
      const result = await retryOrderFulfillment(id, work.deps);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.status, 409);
        assert.match(result.error, /reconciliation/i);
        assert.doesNotMatch(result.error, /resend action/i);
      }
      assert.equal(totalWork(work.calls), 0);
      assert.equal(store.raw(id), before);
    }
    const digitalId = 'ord_digital_email_control';
    await persistOrder(baseOrder(digitalId, 'digital', { fulfillmentStatus: 'delivery_email_failed' }));
    const digital = await retryOrderFulfillment(digitalId, countingDeps().deps);
    assert.equal(digital.ok, false);
    if (!digital.ok) assert.match(digital.error, /dedicated email resend/i);
  } finally {
    store.close();
  }
});

// ── Independent build/rebuild and page-review publication ──────────────────

test('independent rebuild refuses approved books before rendering and re-checks fresh records after slow work', async () => {
  const store = openStore();
  try {
    for (const form of FORMS) {
      const id = `ord_rebuild_early_${form.label}`;
      await persistOrder(form.apply(baseOrder(id, 'digital')));
      const before = store.raw(id);
      const work = countingDeps();
      const result = await rebuildProofFromPageArtifacts(id, work.deps);
      assert.deepEqual(result, { ok: false, error: APPROVED_PROOF_IMMUTABLE }, form.label);
      assert.equal(totalWork(work.calls), 0);
      assert.equal(store.raw(id), before);
    }

    const races: Array<{ format: Format; phase: Phase; uploads: number }> = [
      { format: 'digital', phase: 'pdf', uploads: 0 },
      { format: 'digital', phase: 'upload', uploads: 1 },
      { format: 'classic', phase: 'interior', uploads: 1 },
    ];
    for (const race of races) {
      for (const form of [FORMS[1], FORMS[4]]) {
        const id = `ord_rebuild_race_${race.format}_${race.phase}_${form.label}`;
        await persistOrder(baseOrder(id, race.format));
        const seen: { order?: OrderRecord } = {};
        const hooks: Partial<Record<Phase, Hook>> = {};
        hooks[race.phase] = async () => { if (!seen.order) seen.order = await injectApproval(id, form); };
        const work = countingDeps(hooks);
        const result = await rebuildProofFromPageArtifacts(id, work.deps);
        assert.deepEqual(result, { ok: false, error: APPROVED_PROOF_IMMUTABLE }, `${race.phase}/${form.label}`);
        assert.equal(work.calls.upload, race.uploads);
        assert.ok(seen.order);
        assert.deepEqual(await getOrder(id), seen.order, 'not one field changed after approval');
      }
    }
  } finally {
    store.close();
  }
});

test('page regeneration refuses approved books before the provider and after slow generation', async () => {
  const store = openStore();
  try {
    for (const form of FORMS) {
      const id = `ord_regen_early_${form.label}`;
      await persistOrder(form.apply(baseOrder(id, 'digital')));
      const before = store.raw(id);
      let providerCalls = 0;
      const result = await regeneratePage(
        { orderId: id, pageIndex: 0, feedback: 'synthetic change' },
        { generatePageImage: fakeGenerate(() => { providerCalls += 1; }), skipProofRebuild: true },
      );
      assert.equal(result.status, 409, form.label);
      assert.equal(result.error, 'already_approved');
      assert.equal(providerCalls, 0);
      assert.equal(store.raw(id), before);
    }

    const id = 'ord_regen_race';
    await persistOrder(baseOrder(id, 'classic'));
    const seen: { order?: OrderRecord } = {};
    const result = await regeneratePage(
      { orderId: id, pageIndex: 0, feedback: 'synthetic change' },
      { generatePageImage: fakeGenerate(async () => { seen.order = await injectApproval(id, FORMS[2]); }), skipProofRebuild: true },
    );
    assert.equal(result.status, 409);
    assert.equal(result.error, 'already_approved');
    const after = await getOrder(id);
    assert.ok(after && seen.order);
    assert.deepEqual(after.pageArtifacts, seen.order.pageArtifacts);
    assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
    assert.equal(after.proofVersion, 'pv_old');
    assert.equal(after.printInteriorArtifactUrl, `https://example.invalid/${id}/interiors/pv_old.pdf`);
    assert.equal(after.printApprovedAt, T);
    assert.equal(after.auditEvents?.at(-1)?.type, 'page_regenerate_rejected');
  } finally {
    store.close();
  }
});

test('guarded proof publication refuses every approval form without a write', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [['digital', FORMS[4]], ['classic', FORMS[2]], ['premium', FORMS[1]], ['digital', FORMS[3]]];
    for (const [format, form] of cases) {
      const id = `ord_publish_guard_${format}_${form.label}`;
      await persistOrder(form.apply(baseOrder(id, format)));
      const before = store.raw(id);
      const result = await publishProofGuarded(id, {
        ok: true,
        proofUrl: 'https://example.invalid/new.pdf',
        sourceFingerprint: 'fp_new',
        proofVersion: 'pv_new',
      });
      assert.deepEqual(result, { refreshed: false, error: 'already_approved' }, `${format}/${form.label}`);
      assert.equal(store.raw(id), before);
    }
  } finally {
    store.close();
  }
});

// ── Admin projection and sweep ─────────────────────────────────────────────

test('admin DTO: held/active claims and approved refusals are ops_recovery, distinct from soft QA', () => {
  const artifact = { fulfillmentStatus: 'complete' as const, fulfillmentLastError: null };
  const soft = baseOrder('ord_dto_soft', 'digital', artifact);
  const held = baseOrder('ord_dto_held', 'digital', {
    ...artifact,
    fulfillmentKickoffId: 'claim-held-synthetic',
    fulfillmentKickoffAt: '2026-01-01T00:00:00.000Z',
  });
  const active = baseOrder('ord_dto_active', 'digital', {
    ...artifact,
    fulfillmentKickoffId: 'claim-active-synthetic',
    fulfillmentKickoffAt: new Date().toISOString(),
  });
  const refused = baseOrder('ord_dto_refused', 'digital', {
    reviewStatus: 'approved',
    fulfillmentStatus: 'failed_manual_review',
    fulfillmentLastError: APPROVED_PROOF_IMMUTABLE,
  });
  const failed = baseOrder('ord_dto_failed', 'digital');

  assert.deepEqual(toAdminOrderListItem(soft).attention,
    { severity: 'warn', reason: 'proof_ready_not_sent', queue: 'qa_review', nextActionOwner: 'qa' });
  assert.deepEqual(toAdminOrderListItem(held).attention,
    { severity: 'blocked', reason: 'fulfillment_claim_held', queue: 'ops_recovery', nextActionOwner: 'ops' });
  assert.deepEqual(toAdminOrderListItem(active).attention,
    { severity: 'warn', reason: 'fulfillment_claim_active', queue: 'ops_recovery', nextActionOwner: 'ops' });
  assert.deepEqual(toAdminOrderListItem(refused).attention,
    { severity: 'blocked', reason: 'approved_proof_retry_refused', queue: 'ops_recovery', nextActionOwner: 'ops' });
  assert.deepEqual(toAdminOrderListItem(failed).attention,
    { severity: 'blocked', reason: 'manual_review_required', queue: 'qa_review', nextActionOwner: 'qa' });

  for (const order of [soft, held, active, refused]) {
    assert.equal(toAdminOrderListItem(order).automaticRetryAvailable, false, order.id);
  }
  assert.equal(toAdminOrderListItem(failed).automaticRetryAvailable, true);
  for (const form of FORMS) {
    for (const format of FORMATS) {
      assert.equal(toAdminOrderListItem(form.apply(baseOrder('ord_dto_form', format))).automaticRetryAvailable, false);
    }
  }

  for (const order of [held, refused]) {
    const detail = toAdminOrderDetail(order);
    assert.deepEqual(detail.attention, toAdminOrderListItem(order).attention);
    assert.equal(Object.hasOwn(detail, 'automaticRetryAvailable'), false, 'detail is not widened');
  }
  const serialized = JSON.stringify([toAdminOrderListItem(held), toAdminOrderDetail(held)]);
  assert.equal(serialized.includes('claim-held-synthetic'), false, 'no raw claim diagnostics cross');
  assert.equal(serialized.includes('fulfillmentKickoff'), false);
});

test('sweep never selects an approved book for automatic regeneration', () => {
  const cfg = { nowMs: Date.parse(T) + 60 * 60 * 1000, graceMs: 15 * 60 * 1000 };
  const base = baseOrder('ord_sweep', 'digital', { fulfillmentStatus: 'not_started', fulfillmentLastError: null });
  assert.deepEqual(evaluateFulfillmentSweepEligibility(base, cfg), { eligible: true, ageMs: 60 * 60 * 1000 });
  for (const form of FORMS) {
    assert.deepEqual(
      evaluateFulfillmentSweepEligibility(form.apply(base), cfg),
      { eligible: false, reason: APPROVED_PROOF_IMMUTABLE },
      form.label,
    );
  }
});

test('ops grid shows Retry only from the server-derived affordance', () => {
  const src = readFileSync(new URL('../src/app/admin/orders/ops-client.tsx', import.meta.url), 'utf8');
  assert.ok(src.includes('order.automaticRetryAvailable === true'));
  assert.equal(src.includes(`f === 'failed_manual_review' && order.paymentStatus === 'paid'`), false);
});

// ── Correction slice: intrinsic writer guard, post-publication approval, non-started results, held claims ──

test('prepareOrderForAdminFulfillmentRetry refuses approval intrinsically with an absent or permissive policy', async () => {
  const store = openStore();
  try {
    for (const format of FORMATS) {
      for (const form of FORMS) {
        const id = `ord_prepare_${format}_${form.label}`;
        await persistOrder(form.apply(baseOrder(id, format)));
        const before = store.raw(id);
        assert.equal(await prepareOrderForAdminFulfillmentRetry(id), null, `${format}/${form.label}: no policy`);
        assert.equal(
          await prepareOrderForAdminFulfillmentRetry(id, () => true),
          null,
          `${format}/${form.label}: a permissive policy cannot reset an approved book`,
        );
        assert.equal(store.raw(id), before, `${format}/${form.label}: proof and approval bytes unchanged`);
      }
      const controlId = `ord_prepare_control_${format}`;
      await persistOrder(baseOrder(controlId, format));
      const prepared = await prepareOrderForAdminFulfillmentRetry(controlId, () => true);
      assert.ok(prepared, `${format}: unapproved control is prepared`);
      assert.equal(prepared.fulfillmentStatus, 'not_started');
      assert.equal(prepared.fulfillmentMode, 'auto');
      assert.equal(prepared.storyArtifactUrl, `https://example.invalid/${controlId}/proofs/pv_old.pdf`);
    }
  } finally {
    store.close();
  }
});

test('approval after publication and before the email precheck is an explicit non-success that keeps the published proof', async () => {
  const store = openStore();
  try {
    for (const format of ['digital', 'classic'] as const) {
      for (const form of [FORMS[0], FORMS[4]]) {
        const id = `ord_after_publish_${format}_${form.label}`;
        const oldUrl = `https://example.invalid/${id}/proofs/pv_old.pdf`;
        const publishedStatus = format === 'digital' ? 'complete' : 'proof_ready';
        await persistOrder(baseOrder(id, format));
        const seen: { order?: OrderRecord } = {};
        // Storage barrier: the first write attempted after the new proof is
        // durably published (the email precheck) loses a genuine CAS to approval.
        const cas = fileCasAdapter(store.dir, (_index, file) => {
          if (seen.order) return;
          const current = JSON.parse(readFileSync(file, 'utf8')) as OrderRecord;
          if (current.fulfillmentStatus !== publishedStatus || current.storyArtifactUrl === oldUrl) return;
          approveFileSync(file, form);
          seen.order = JSON.parse(readFileSync(file, 'utf8')) as OrderRecord;
        });
        const work = countingDeps();
        const result = await retryOrderFulfillment(id, work.deps);
        __resetOrderStoreAdapterFactoryForTests();
        assert.ok(seen.order, `${format}/${form.label}: approval committed after publication`);
        assert.ok(cas.results.includes('conflict'), 'the precheck lost a genuine CAS');
        assert.equal(result.ok, false, `${format}/${form.label}`);
        if (!result.ok) {
          assert.equal(result.status, 409);
          assert.match(result.error, /after the retry published/);
          assert.match(result.error, /approved_proof_immutable/);
          assert.doesNotMatch(result.error, /nothing was published/i);
        }
        const after = await getOrder(id);
        assert.ok(after);
        assertRefusedRelease(after, seen.order, form, publishedStatus);
        assert.notEqual(after.storyArtifactUrl, oldUrl, 'the published proof is retained, not rolled back');
        assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/${after.proofVersion}.pdf`);
        assert.equal(after.customerProofReleasedAt ?? null, null, 'no delivery was recorded');
      }
    }
  } finally {
    store.close();
  }
});

test('admin retry result is bound to the run outcome, not an approval that lands after the run settled', async () => {
  const store = openStore();
  try {
    const id = 'ord_approved_after_settled_run';
    await persistOrder(baseOrder(id, 'digital'));
    let approvedAfterRun = false;
    fileCasAdapter(store.dir, () => {}, (file) => {
      if (approvedAfterRun) return;
      const current = JSON.parse(readFileSync(file, 'utf8')) as OrderRecord;
      if (current.fulfillmentStatus !== 'delivery_email_failed' || current.fulfillmentKickoffId) return;
      approveFileSync(file, FORMS[0]);
      approvedAfterRun = true;
    });
    const result = await retryOrderFulfillment(id, countingDeps().deps);
    __resetOrderStoreAdapterFactoryForTests();
    assert.equal(approvedAfterRun, true, 'approval landed only after the terminal run write');
    assert.deepEqual(result, { ok: true });
    const after = await getOrder(id);
    assert.ok(after && hasApprovalEvidence(after));
    assert.equal(after.fulfillmentStatus, 'delivery_email_failed');
    assert.equal(after.fulfillmentKickoffId ?? null, null);
  } finally {
    store.close();
  }
});

test('admin retry maps skipped and refused trigger results to fixed non-success outcomes without clearing evidence', async () => {
  const store = openStore();
  try {
    const cases: Array<[string, (order: OrderRecord) => OrderRecord, RegExp]> = [
      ['policy', (o) => ({ ...o, fulfillmentMode: 'manual_hold' }), /not eligible for automatic fulfillment/],
      [
        'live_claim',
        (o) => ({ ...o, fulfillmentKickoffId: 'synthetic-live-claim', fulfillmentKickoffAt: new Date().toISOString() }),
        /another fulfillment run/,
      ],
    ];
    for (const [label, change, wording] of cases) {
      const id = `ord_not_started_${label}`;
      await persistOrder(baseOrder(id, 'digital'));
      // Replace 0 is the retry preparation; replace 1 is the kickoff claim.
      fileCasAdapter(store.dir, (index, file) => {
        if (index !== 1) return;
        const current = JSON.parse(readFileSync(file, 'utf8')) as OrderRecord;
        writeFileSync(file, JSON.stringify(change(current), null, 2), 'utf8');
      });
      const work = countingDeps();
      const result = await retryOrderFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(result.ok, false, label);
      if (!result.ok) {
        assert.equal(result.status, 409);
        assert.match(result.error, /did not start/);
        assert.match(result.error, wording);
      }
      assert.equal(totalWork(work.calls), 0, `${label}: zero work`);
      const after = await getOrder(id);
      assert.ok(after);
      if (label === 'live_claim') {
        assert.equal(after.fulfillmentKickoffId, 'synthetic-live-claim', 'held claim evidence is not cleared');
      }
    }
  } finally {
    store.close();
  }
});

test('held generation claims without a published artifact are blocked ops_recovery; fresh generation stays normal', () => {
  const now = '2026-11-01T10:10:00.000Z';
  const noArtifact = (id: string, overrides: Partial<OrderRecord> = {}) => baseOrder(id, 'digital', {
    fulfillmentStatus: 'generating_images',
    fulfillmentLastError: null,
    storyArtifactUrl: null,
    proofVersion: null,
    proofSourceFingerprint: null,
    proofApprovalToken: null,
    updatedAt: '2026-11-01T10:09:00.000Z',
    ...overrides,
  });
  const HELD = { severity: 'blocked', reason: 'fulfillment_claim_held', queue: 'ops_recovery', nextActionOwner: 'ops' };
  const heldCases = [
    ['expired', '2026-11-01T09:00:00.000Z'],
    ['unparseable', 'not-a-date'],
    ['future', '2026-11-02T10:00:00.000Z'],
  ] as const;
  for (const [label, at] of heldCases) {
    const order = noArtifact(`ord_held_no_artifact_${label}`, { fulfillmentKickoffId: 'claim-held-synthetic', fulfillmentKickoffAt: at });
    assert.deepEqual(deriveOrderAttention(order, { now }), HELD, label);
    const failed = { ...order, fulfillmentStatus: 'failed_manual_review' as const };
    assert.deepEqual(deriveOrderAttention(failed, { now }), HELD, `${label}: ranked ahead of manual review`);
  }
  const expired = noArtifact('ord_held_no_artifact_dto', {
    fulfillmentKickoffId: 'claim-held-synthetic',
    fulfillmentKickoffAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(toAdminOrderListItem(expired).attention, HELD);
  assert.equal(toAdminOrderListItem(expired).automaticRetryAvailable, false);
  assert.equal(JSON.stringify(toAdminOrderListItem(expired)).includes('claim-held-synthetic'), false);

  const active = noArtifact('ord_active_generation', {
    fulfillmentKickoffId: 'claim-active-synthetic',
    fulfillmentKickoffAt: '2026-11-01T10:09:00.000Z',
  });
  assert.deepEqual(deriveOrderAttention(active, { now }),
    { severity: 'warn', reason: 'paid_artifact_grace_window', queue: 'fulfillment_recovery', nextActionOwner: 'ops' });
  const unclaimed = noArtifact('ord_unclaimed_old', { updatedAt: '2026-11-01T09:00:00.000Z' });
  assert.deepEqual(deriveOrderAttention(unclaimed, { now }),
    { severity: 'blocked', reason: 'paid_no_artifact', queue: 'fulfillment_recovery', nextActionOwner: 'ops' });
});

// ── Second correction slice: financial/policy precedence, retry-boundary approval, wording, claim-boundary attention ──

const STRIPE_IDS = { stripeSessionId: 'cs_synthetic_hold', stripePaymentIntentId: 'pi_synthetic_hold' };

interface Hold { label: string; apply: (id: string) => Promise<void> }

async function recordTerminal(id: string, eventType: 'charge.refunded' | 'charge.dispute.created'): Promise<void> {
  const recorded = await recordStripeTerminalPaymentState(id, {
    stripeEventId: `evt_${eventType}_${id}`,
    eventType,
    providerObjectId: eventType === 'charge.refunded' ? 'ch_synthetic_refund' : 'dp_synthetic_dispute',
    paymentIntentId: STRIPE_IDS.stripePaymentIntentId,
    refundKind: eventType === 'charge.refunded' ? 'full' : null,
    refundedAmountCents: eventType === 'charge.refunded' ? 1900 : null,
    occurredAt: T,
  });
  assert.equal(recorded?.outcome, 'converged', `${eventType}: recorded by the real terminal-payment writer`);
}

async function patchOrder(id: string, patch: Partial<OrderRecord>): Promise<void> {
  await withOrderTransaction(id, (current) => ({ commit: { ...current, ...patch }, result: null }));
}

const HOLDS: Hold[] = [
  { label: 'refund', apply: (id) => recordTerminal(id, 'charge.refunded') },
  { label: 'dispute', apply: (id) => recordTerminal(id, 'charge.dispute.created') },
  { label: 'refundClaim', apply: (id) => patchOrder(id, { refundClaimId: 'synthetic-refund-claim', refundClaimAt: T }) },
  { label: 'manual_hold', apply: (id) => patchOrder(id, { fulfillmentMode: 'manual_hold' }) },
  { label: 'internalDisposition', apply: (id) => patchOrder(id, { internalDisposition: 'abandoned_internal_test', internalDispositionAt: T }) },
];

/** File-backed CAS whose replace awaits a hook first, so a real concurrent writer can commit inside that CAS. */
function asyncFileCasAdapter(dir: string, beforeReplace: (next: OrderRecord) => Promise<void>) {
  const results: string[] = [];
  const fileOf = (pathname: string) => path.join(dir, pathname.slice(pathname.lastIndexOf('/') + 1));
  const versionOf = (body: string) => `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
  const adapter: OrderStoreAdapter = {
    kind: 'synthetic-async-file-cas',
    async readVersioned(pathname) {
      const file = fileOf(pathname);
      if (!existsSync(file)) return null;
      const body = readFileSync(file, 'utf8');
      return { body, version: versionOf(body) };
    },
    async createIfAbsent(pathname, body) {
      const file = fileOf(pathname);
      if (existsSync(file)) return { ok: false as const, reason: 'exists' as const };
      writeFileSync(file, body, 'utf8');
      return { ok: true as const, version: versionOf(body) };
    },
    async replaceIfVersion(pathname, body, expectedVersion) {
      await beforeReplace(JSON.parse(body) as OrderRecord);
      const file = fileOf(pathname);
      const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
      if (current === null || versionOf(current) !== expectedVersion) {
        results.push('conflict');
        return { ok: false as const, reason: 'version_conflict' as const };
      }
      writeFileSync(file, body, 'utf8');
      results.push('ok');
      return { ok: true as const, version: versionOf(body) };
    },
  };
  __setOrderStoreAdapterFactoryForTests(() => adapter);
  return { results };
}

test('stale worker: a financial/policy hold landing with approval mid-run outranks approval; the record stays byte-identical', async () => {
  const store = openStore();
  try {
    for (const hold of HOLDS) {
      for (const sequence of ['approval_first', 'hold_first'] as const) {
        const label = `${hold.label}/${sequence}`;
        const id = `ord_stale_${hold.label}_${sequence}`;
        await persistOrder(baseOrder(id, 'digital', { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
        const seen: { raw?: string } = {};
        const work = countingDeps({
          story: async () => {
            if (sequence === 'approval_first') {
              await injectApproval(id, FORMS[0]);
              await hold.apply(id);
            } else {
              await hold.apply(id);
              await injectApproval(id, FORMS[0]);
            }
            seen.raw = store.raw(id);
          },
        });
        const result = await triggerFulfillment(id, work.deps);
        assert.notDeepEqual(result, APPROVED_SKIP, `${label}: the hold, not approval, decides the stale worker exit`);
        assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 }, label);
        assert.ok(seen.raw);
        assert.equal(store.raw(id), seen.raw, `${label}: no write after the hold landed`);
        const after = await getOrder(id);
        assert.ok(after && hasApprovalEvidence(after));
        assert.ok(after.fulfillmentKickoffId, `${label}: original kickoff evidence retained`);
        assert.notEqual(after.fulfillmentLastError, APPROVED_PROOF_IMMUTABLE, label);
        if (hold.label === 'refund') assert.match(after.fulfillmentLastError ?? '', /^stripe_charge_refunded: ch_synthetic_refund$/);
        if (hold.label === 'dispute') assert.match(after.fulfillmentLastError ?? '', /^stripe_dispute_created: dp_synthetic_dispute$/);
      }
    }
  } finally {
    store.close();
  }
});

test('release CAS rechecks the authoritative holds: a terminal payment landing inside the approved release CAS is never overwritten', async () => {
  const store = openStore();
  try {
    for (const hold of [HOLDS[0], HOLDS[1]]) {
      for (const format of ['digital', 'classic'] as const) {
        const id = `ord_release_race_${hold.label}_${format}`;
        await persistOrder(baseOrder(id, format, { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
        const seen: { raw?: string; fired?: boolean } = {};
        const cas = asyncFileCasAdapter(store.dir, async (next) => {
          if (seen.fired || next.fulfillmentLastError !== APPROVED_PROOF_IMMUTABLE || next.fulfillmentKickoffId) return;
          seen.fired = true;
          await hold.apply(id);
          seen.raw = store.raw(id);
        });
        const work = countingDeps({ story: async () => { await injectApproval(id, FORMS[1]); } });
        const result = await triggerFulfillment(id, work.deps);
        __resetOrderStoreAdapterFactoryForTests();
        assert.equal(seen.fired, true, `${hold.label}/${format}: the terminal payment landed inside the release CAS`);
        assert.ok(cas.results.includes('conflict'), 'the release lost a genuine CAS to the terminal payment write');
        assert.deepEqual(result, APPROVED_SKIP, 'the run still reports the fixed approval refusal');
        assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 });
        assert.ok(seen.raw);
        assert.equal(store.raw(id), seen.raw, `${hold.label}/${format}: terminal record byte-identical`);
        const after = await getOrder(id);
        assert.ok(after && hasApprovalEvidence(after));
        assert.ok(after.fulfillmentKickoffId, 'kickoff evidence retained');
        assert.match(after.fulfillmentLastError ?? '', /^stripe_/);
      }
    }
  } finally {
    store.close();
  }
});

test('start boundary: a terminal payment or disposition committed together with approval outranks the approval refusal without a write', async () => {
  const store = openStore();
  try {
    for (const hold of [HOLDS[0], HOLDS[1], HOLDS[4]]) {
      const id = `ord_start_hold_${hold.label}`;
      await persistOrder(baseOrder(id, 'digital', { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { raw?: string; fired?: boolean } = {};
      const cas = asyncFileCasAdapter(store.dir, async (next) => {
        if (seen.fired || next.fulfillmentStatus !== 'generating_story') return;
        seen.fired = true;
        await injectApproval(id, FORMS[0]);
        await hold.apply(id);
        seen.raw = store.raw(id);
      });
      const work = countingDeps();
      const result = await triggerFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(seen.fired, true, `${hold.label}: approval and hold landed inside the start CAS`);
      assert.ok(cas.results.includes('conflict'));
      assert.deepEqual(result, { status: 'skipped_already_running', fulfillmentStatus: 'not_started' }, hold.label);
      assert.equal(totalWork(work.calls), 0);
      assert.ok(seen.raw);
      assert.equal(store.raw(id), seen.raw, `${hold.label}: record byte-identical`);
    }
  } finally {
    store.close();
  }
});

test('approval during stale-source cleanup returns the explicit refusal: lease released, no further attempt, proof preserved', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [...FORMS.map((form) => ['digital', form] as [Format, Form]), ['classic', FORMS[2]]];
    for (const [format, form] of cases) {
      const id = `ord_obsolete_${format}_${form.label}`;
      await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { order?: OrderRecord } = {};
      const work = countingDeps({
        story: async (call) => {
          if (call === 1) seen.order = await injectApproval(id, form);
          throw new Error('proof_source_changed_during_build');
        },
      });
      const result = await triggerFulfillment(id, work.deps);
      assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
      assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 }, 'no further attempt');
      const after = await getOrder(id);
      assert.ok(after && seen.order);
      assertRefusedRelease(after, seen.order, form, 'failed_manual_review');
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
      assert.equal(after.proofVersion, 'pv_old');
    }
  } finally {
    store.close();
  }
});

test('approval between retry attempts returns the explicit refusal: lease released, no further attempt, proof preserved', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [...FORMS.map((form) => ['digital', form] as [Format, Form]), ['classic', FORMS[2]]];
    for (const [format, form] of cases) {
      const id = `ord_between_${format}_${form.label}`;
      await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { order?: OrderRecord } = {};
      const work = countingDeps({
        story: async (call) => {
          if (call === 1) seen.order = await injectApproval(id, form);
          throw new Error('synthetic_provider_failure');
        },
      });
      const result = await triggerFulfillment(id, work.deps);
      assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
      assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 }, 'no further attempt');
      const after = await getOrder(id);
      assert.ok(after && seen.order);
      assertRefusedRelease(after, seen.order, form, 'failed_manual_review');
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
      assert.equal(after.proofVersion, 'pv_old');
    }
  } finally {
    store.close();
  }
});

test('approval at retry exhaustion returns the explicit refusal with zero further work and preserved proof', async () => {
  const store = openStore();
  try {
    const cases: Array<[Format, Form]> = [['digital', FORMS[0]], ['digital', FORMS[3]], ['digital', FORMS[4]], ['classic', FORMS[1]]];
    for (const [format, form] of cases) {
      const id = `ord_exhaust_${format}_${form.label}`;
      await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { order?: OrderRecord } = {};
      const work = countingDeps({
        story: async (call) => {
          if (call === MAX_RETRIES) seen.order = await injectApproval(id, form);
          throw new Error('synthetic_provider_failure');
        },
      });
      const result = await triggerFulfillment(id, work.deps);
      assert.deepEqual(result, APPROVED_SKIP, `${format}/${form.label}`);
      assert.deepEqual(work.calls, { story: MAX_RETRIES, images: 0, pdf: 0, interior: 0, upload: 0 });
      const after = await getOrder(id);
      assert.ok(after && seen.order);
      assertRefusedRelease(after, seen.order, form, 'failed_manual_review');
      assert.equal(after.fulfillmentAttempts, MAX_RETRIES - 1, 'no terminal write onto the approved record');
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/pv_old.pdf`);
      assert.equal(after.proofVersion, 'pv_old');
    }
  } finally {
    store.close();
  }
});

test('RETRY_OUTCOME_UNCONFIRMED wording: a run started, its outcome is unconfirmed, and preparation reset status and error', async () => {
  const store = openStore();
  try {
    const id = 'ord_unconfirmed_wording';
    await persistOrder(baseOrder(id, 'digital'));
    const work = countingDeps({ story: async () => { await patchOrder(id, { fulfillmentMode: 'manual_hold' }); } });
    const result = await retryOrderFulfillment(id, work.deps);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 409);
      assert.match(result.error, /a fulfillment run started/);
      assert.match(result.error, /outcome is unconfirmed/);
      assert.match(result.error, /reset the prior fulfillment status/);
      assert.match(result.error, /cleared the prior failure diagnostic/);
      assert.match(result.error, /operator reconciliation is required/);
      assert.doesNotMatch(result.error, /no automatic recovery was attempted/i);
      assert.doesNotMatch(result.error, /no evidence was cleared/i);
    }
    assert.equal(work.calls.images, 0);
    const after = await getOrder(id);
    assert.ok(after?.fulfillmentKickoffId, 'the stale claim is left for reconciliation');
    assert.equal(after.fulfillmentMode, 'manual_hold');
  } finally {
    store.close();
  }
});

test('admin claim-boundary approval race surfaces a blocked ops hold derived from approval plus the prepared state', async () => {
  const store = openStore();
  const OPS_HOLD = { severity: 'blocked', reason: 'approved_proof_retry_refused', queue: 'ops_recovery', nextActionOwner: 'ops' };
  try {
    for (const form of [FORMS[0], FORMS[1], FORMS[4]]) {
      const id = `ord_claim_boundary_attention_${form.label}`;
      await persistOrder(baseOrder(id, 'digital'));
      // Replace 0 is the retry preparation; replace 1 is the kickoff claim.
      fileCasAdapter(store.dir, (index, file) => { if (index === 1) approveFileSync(file, form); });
      const work = countingDeps();
      const result = await retryOrderFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(result.ok, false, form.label);
      if (!result.ok) {
        assert.equal(result.status, 409);
        assert.match(result.error, /approved_proof_immutable/);
      }
      assert.equal(totalWork(work.calls), 0);
      const after = await getOrder(id);
      assert.ok(after && hasApprovalEvidence(after));
      assert.equal(after.fulfillmentStatus, 'not_started');
      assert.equal(after.fulfillmentLastError ?? null, null, 'no durable write was added at the claim boundary');
      assert.equal(after.fulfillmentKickoffId ?? null, null);
      assert.deepEqual(deriveOrderAttention(after), OPS_HOLD, form.label);
      assert.deepEqual(toAdminOrderListItem(after).attention, OPS_HOLD);
      assert.equal(toAdminOrderListItem(after).automaticRetryAvailable, false);
    }
  } finally {
    store.close();
  }
  const shipping = { line1: '1 Synthetic Way', city: 'Testville', state: 'CA', zip: '00000', country: 'US' };
  const controls: OrderRecord[] = [
    baseOrder('ord_ctrl_digital_complete', 'digital', { reviewStatus: 'approved', fulfillmentStatus: 'complete', fulfillmentLastError: null }),
    baseOrder('ord_ctrl_print_ready', 'classic', { reviewStatus: 'approved', fulfillmentStatus: 'proof_ready', fulfillmentLastError: null, shippingAddress: shipping }),
    baseOrder('ord_ctrl_print_approved', 'premium', { proofApprovedAt: T, fulfillmentStatus: 'proof_approved', fulfillmentLastError: null, shippingAddress: shipping }),
    baseOrder('ord_ctrl_legacy_unset', 'digital', { reviewStatus: 'approved', fulfillmentStatus: undefined, fulfillmentLastError: null }),
    baseOrder('ord_ctrl_manual_hold', 'digital', { reviewStatus: 'approved', fulfillmentStatus: 'not_started', fulfillmentMode: 'manual_hold', fulfillmentLastError: null }),
    baseOrder('ord_ctrl_unapproved_prepared', 'digital', { fulfillmentStatus: 'not_started', fulfillmentLastError: null }),
  ];
  for (const order of controls) {
    assert.notEqual(deriveOrderAttention(order).reason, 'approved_proof_retry_refused', order.id);
  }
});

// Rebase slice: approval racing the newer payment and print-submission fences.

const PRINT_FENCE: Hold = {
  label: 'print_fence',
  apply: (id) => patchOrder(id, {
    fulfillmentStatus: 'submitting_to_print',
    printSubmissionAttemptedAt: T,
    printSubmissionProofVersion: 'pv_old',
  }),
};
const SEQUENCES = ['approval_first', 'fence_first'] as const;

/** Commit approval and a fence through real order transactions, in either order. */
async function commitApprovalAndFence(
  id: string,
  form: Form,
  fence: Hold,
  sequence: (typeof SEQUENCES)[number],
): Promise<void> {
  if (sequence === 'approval_first') {
    await injectApproval(id, form);
    await fence.apply(id);
  } else {
    await fence.apply(id);
    await injectApproval(id, form);
  }
}

/** Any outbound HTTP (print vendor, email, payment) trips this wire. */
async function withoutDispatch(run: () => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  let dispatches = 0;
  globalThis.fetch = (async () => {
    dispatches += 1;
    throw new Error('synthetic_network_forbidden');
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(dispatches, 0, 'no outbound dispatch was attempted');
}

/** A later admin retry must neither succeed, work, nor touch the settled record. */
async function assertRetryStaysRefused(store: Store, id: string, raw: string, label: string): Promise<void> {
  const work = countingDeps();
  const retried = await retryOrderFulfillment(id, work.deps);
  assert.equal(retried.ok, false, `${label}: later retry refused`);
  assert.equal(totalWork(work.calls), 0, `${label}: later retry does no work`);
  assert.equal(store.raw(id), raw, `${label}: later retry writes nothing`);
}

test('kickoff claim CAS: approval plus a payment, policy or print fence refuses with no lease, work or write', async () => {
  const store = openStore();
  try {
    await withoutDispatch(async () => {
      for (const fence of [...HOLDS, PRINT_FENCE]) {
        const formats: Format[] = fence === PRINT_FENCE ? ['classic', 'premium'] : ['digital', 'classic'];
        for (const format of formats) {
          for (const sequence of SEQUENCES) {
            const label = `${fence.label}/${format}/${sequence}`;
            const id = `ord_claim_fence_${fence.label}_${format}_${sequence}`;
            await persistOrder(baseOrder(id, format, { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
            const seen: { raw?: string; fired?: boolean } = {};
            const cas = asyncFileCasAdapter(store.dir, async (next) => {
              if (seen.fired || !next.fulfillmentKickoffId) return;
              seen.fired = true;
              await commitApprovalAndFence(id, FORMS[0], fence, sequence);
              seen.raw = store.raw(id);
            });
            const work = countingDeps();
            const result = await triggerFulfillment(id, work.deps);
            __resetOrderStoreAdapterFactoryForTests();
            assert.ok(seen.raw, `${label}: both writers landed inside the claim CAS`);
            assert.ok(cas.results.includes('conflict'), `${label}: the stale claim lost a genuine CAS`);
            assert.notEqual(result.status, 'started', label);
            assert.equal(totalWork(work.calls), 0, label);
            assert.equal(store.raw(id), seen.raw, `${label}: record byte-identical`);
            const after = await getOrder(id);
            assert.ok(after && hasApprovalEvidence(after), label);
            assert.equal(after.fulfillmentKickoffId ?? null, null, `${label}: no lease`);
            await assertRetryStaysRefused(store, id, seen.raw, label);
          }
        }
      }
    });
  } finally {
    store.close();
  }
});

test('leased publication CAS: approval plus a payment or policy fence keeps the old proof and the authoritative record', async () => {
  const store = openStore();
  try {
    await withoutDispatch(async () => {
      for (const fence of HOLDS) {
        for (const format of ['digital', 'classic'] as const) {
          for (const sequence of SEQUENCES) {
            const label = `${fence.label}/${format}/${sequence}`;
            const id = `ord_publish_fence_${fence.label}_${format}_${sequence}`;
            const oldUrl = `https://example.invalid/${id}/proofs/pv_old.pdf`;
            await persistOrder(baseOrder(id, format, { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
            const seen: { raw?: string; fired?: boolean } = {};
            const cas = asyncFileCasAdapter(store.dir, async (next) => {
              if (seen.fired || next.storyArtifactUrl === oldUrl) return;
              seen.fired = true;
              await commitApprovalAndFence(id, FORMS[4], fence, sequence);
              seen.raw = store.raw(id);
            });
            const work = countingDeps();
            await triggerFulfillment(id, work.deps);
            __resetOrderStoreAdapterFactoryForTests();
            assert.ok(seen.raw, `${label}: both writers landed inside the publication CAS`);
            assert.ok(cas.results.includes('conflict'), `${label}: publication lost a genuine CAS`);
            assert.equal(work.calls.story, 1, `${label}: no further attempt`);
            assert.equal(work.calls.pdf, 1, `${label}: no second render`);
            assert.equal(store.raw(id), seen.raw, `${label}: record byte-identical`);
            const after = await getOrder(id);
            assert.ok(after && hasApprovalEvidence(after), label);
            assert.equal(after.storyArtifactUrl, oldUrl, label);
            assert.equal(after.proofVersion, 'pv_old', label);
            assert.ok(after.fulfillmentKickoffId, `${label}: kickoff evidence retained for reconciliation`);
            assert.equal(after.customerProofReleasedAt ?? null, null, `${label}: no delivery recorded`);
            await assertRetryStaysRefused(store, id, seen.raw, label);
          }
        }
      }
    });
  } finally {
    store.close();
  }
});

test('leased print run: approval plus an in-flight print submission stops work and preserves the submission evidence', async () => {
  const store = openStore();
  try {
    await withoutDispatch(async () => {
      for (const format of ['classic', 'premium'] as const) {
        for (const form of [FORMS[0], FORMS[1], FORMS[2], FORMS[4]]) {
          for (const sequence of SEQUENCES) {
            const label = `${format}/${form.label}/${sequence}`;
            const id = `ord_leased_print_${format}_${form.label}_${sequence}`;
            await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
            const seen: { order?: OrderRecord } = {};
            const work = countingDeps({
              story: async () => {
                await commitApprovalAndFence(id, form, PRINT_FENCE, sequence);
                seen.order = (await getOrder(id)) ?? undefined;
              },
            });
            const result = await triggerFulfillment(id, work.deps);
            assert.notEqual(result.status, 'started', label);
            assert.deepEqual(work.calls, { story: 1, images: 0, pdf: 0, interior: 0, upload: 0 }, label);
            const after = await getOrder(id);
            assert.ok(after && seen.order, label);
            assert.deepEqual(after, seen.order, `${label}: no lease cleanup during print submission`);
            assert.deepEqual(immutableView(after), immutableView(seen.order), `${label}: proof, approval and print evidence preserved`);
            assert.equal(after.fulfillmentStatus, 'submitting_to_print', `${label}: print lifecycle stays authoritative`);
            assert.equal(after.printSubmissionAttemptedAt, T, label);
            assert.equal(after.printSubmissionProofVersion, 'pv_old', label);
            assert.equal(after.printJobId ?? null, null, `${label}: no print job was created`);
            await assertRetryStaysRefused(store, id, store.raw(id), label);
          }
        }
      }
    });
  } finally {
    store.close();
  }
});

test('independent rebuild publication CAS: approval plus a payment or print fence never replaces the proof or clears the fence', async () => {
  const store = openStore();
  try {
    await withoutDispatch(async () => {
      const cases: Array<[Hold, Format]> = [
        [HOLDS[0], 'digital'],
        [HOLDS[1], 'classic'],
        [HOLDS[2], 'digital'],
        [HOLDS[2], 'classic'],
        [PRINT_FENCE, 'classic'],
        [PRINT_FENCE, 'premium'],
      ];
      for (const [fence, format] of cases) {
        for (const sequence of SEQUENCES) {
          const label = `${fence.label}/${format}/${sequence}`;
          const id = `ord_rebuild_fence_${fence.label}_${format}_${sequence}`;
          const oldUrl = `https://example.invalid/${id}/proofs/pv_old.pdf`;
          await persistOrder(baseOrder(id, format, STRIPE_IDS));
          const seen: { raw?: string; fired?: boolean } = {};
          const cas = asyncFileCasAdapter(store.dir, async (next) => {
            if (seen.fired || next.storyArtifactUrl === oldUrl) return;
            seen.fired = true;
            await commitApprovalAndFence(id, FORMS[1], fence, sequence);
            seen.raw = store.raw(id);
          });
          const work = countingDeps();
          const result = await rebuildProofFromPageArtifacts(id, work.deps);
          __resetOrderStoreAdapterFactoryForTests();
          assert.ok(seen.raw, `${label}: both writers landed inside the rebuild CAS: ${JSON.stringify(result)}`);
          assert.ok(cas.results.includes('conflict'), `${label}: rebuild lost a genuine CAS`);
          assert.equal(result.ok, false, label);
          assert.equal(work.calls.pdf, 1, `${label}: no second render`);
          assert.equal(store.raw(id), seen.raw, `${label}: approval, proof and fence byte-identical`);
          const after = await getOrder(id);
          assert.ok(after && hasApprovalEvidence(after), label);
          assert.equal(after.storyArtifactUrl, oldUrl, label);
          await assertRetryStaysRefused(store, id, seen.raw, label);
        }
      }
    });
  } finally {
    store.close();
  }
});
test('print attempt alone prevents a fresh claim', async () => {
 const store=openStore();try {
  const id='ord_attempt_without_approval';
  await persistOrder(baseOrder(id,'classic',{fulfillmentStatus:'not_started',printSubmissionAttemptedAt:T}));
  const raw=store.raw(id),work=countingDeps();
  assert.notEqual((await triggerFulfillment(id,work.deps)).status,'started');
  assert.equal(totalWork(work.calls),0);assert.equal(store.raw(id),raw);
 } finally {store.close();}
});

test('approval after a definitive delivery outcome and before its CAS releases only the matching lease', async () => {
  const store = openStore();
  try {
    await withoutDispatch(async () => {
      for (const format of ['digital', 'classic'] as const) {
        for (const form of FORMS) {
          const label = `${format}/${form.label}`;
          const id = `ord_after_delivery_${format}_${form.label}`;
          await persistOrder(baseOrder(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
          const seen: { order?: OrderRecord; fired?: boolean } = {};
          // The terminal delivery write exists only once the delivery call returned.
          const cas = asyncFileCasAdapter(store.dir, async (next) => {
            if (seen.fired || next.fulfillmentStatus !== 'delivery_email_failed' || next.fulfillmentKickoffId) return;
            seen.fired = true;
            seen.order = await injectApproval(id, form);
          });
          const work = countingDeps();
          const result = await triggerFulfillment(id, work.deps);
          __resetOrderStoreAdapterFactoryForTests();
          assert.ok(seen.order, `${label}: approval landed inside the delivery CAS`);
          assert.ok(seen.order.fulfillmentKickoffId, `${label}: lease was held when approval landed`);
          assert.ok(cas.results.includes('conflict'), `${label}: the delivery write lost a genuine CAS`);
          assert.deepEqual(result, { status: 'started' }, label);
          assert.equal(work.calls.story, 1, `${label}: no further attempt`);
          assert.equal(work.calls.pdf, 1, `${label}: no second render`);
          const after = await getOrder(id);
          assert.ok(after && hasApprovalEvidence(after), label);
          assert.equal(after.fulfillmentKickoffId ?? null, null, `${label}: lease no longer blocks a refund`);
          assert.equal(after.fulfillmentKickoffAt ?? null, null, label);
          assert.deepEqual(immutableView(after), immutableView(seen.order), `${label}: proof, pages, approval and audit preserved`);
          assert.equal(after.fulfillmentStatus, seen.order.fulfillmentStatus, `${label}: lifecycle untouched`);
          assert.equal(after.fulfillmentLastError ?? null, seen.order.fulfillmentLastError ?? null, `${label}: diagnostics untouched`);
        }
      }
    });
  } finally {
    store.close();
  }
});

test('delivery outcome CAS: a hold, print fence or replacement claim landing with approval is never written over', async () => {
  const store = openStore();
  const replacementClaim: Hold = {
    label: 'replacement_claim',
    apply: (id) => patchOrder(id, { fulfillmentKickoffId: 'synthetic-replacement-claim', fulfillmentKickoffAt: T }),
  };
  try {
    await withoutDispatch(async () => {
      for (const fence of [HOLDS[2], HOLDS[3], HOLDS[4], PRINT_FENCE, replacementClaim]) {
        const id = `ord_after_delivery_guard_${fence.label}`;
        await persistOrder(baseOrder(id, 'classic', { fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
        const seen: { raw?: string; fired?: boolean } = {};
        const cas = asyncFileCasAdapter(store.dir, async (next) => {
          if (seen.fired || next.fulfillmentStatus !== 'delivery_email_failed' || next.fulfillmentKickoffId) return;
          seen.fired = true;
          await commitApprovalAndFence(id, FORMS[0], fence, 'approval_first');
          seen.raw = store.raw(id);
        });
        const work = countingDeps();
        await triggerFulfillment(id, work.deps);
        __resetOrderStoreAdapterFactoryForTests();
        assert.ok(seen.raw, `${fence.label}: both writers landed inside the delivery CAS`);
        assert.ok(cas.results.includes('conflict'), `${fence.label}: the delivery write lost a genuine CAS`);
        assert.equal(work.calls.story, 1, `${fence.label}: no further attempt`);
        assert.equal(store.raw(id), seen.raw, `${fence.label}: record byte-identical`);
        const after = await getOrder(id);
        assert.ok(after?.fulfillmentKickoffId, `${fence.label}: claim evidence retained`);
      }
    });
  } finally {
    store.close();
  }
});

test('pending refund claim at start blocks work before approval', async () => {
  const store = openStore();
  try {
    for (const hold of [HOLDS[2]]) {
      const id = `ord_start_unapproved_${hold.label}`;
      await persistOrder(baseOrder(id, 'digital', { ...STRIPE_IDS, fulfillmentStatus: 'not_started', fulfillmentLastError: null }));
      const seen: { raw?: string; fired?: boolean } = {};
      const cas = asyncFileCasAdapter(store.dir, async (next) => {
        if (seen.fired || next.fulfillmentStatus !== 'generating_story') return;
        seen.fired = true;
        await hold.apply(id);
        seen.raw = store.raw(id);
      });
      const work = countingDeps();
      const result = await triggerFulfillment(id, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(seen.fired, true, `${hold.label}: refund claim landed inside the start CAS`);
      assert.ok(cas.results.includes('conflict'));
      assert.deepEqual(result, { status: 'skipped_already_running', fulfillmentStatus: 'not_started' }, hold.label);
      assert.equal(totalWork(work.calls), 0);
      assert.ok(seen.raw);
      assert.equal(store.raw(id), seen.raw, `${hold.label}: record byte-identical`);
    }
  } finally {
    store.close();
  }
});
