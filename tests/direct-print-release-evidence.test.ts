/**
 * Direct print release: pre-existing evidence versus the current claim.
 *
 * Real approvePrintProof and the real private runPrintProduction over a temp
 * local order store. Races use a file-backed CAS adapter whose conflicts are
 * genuine version mismatches caused by real order transactions. Cover, upload
 * and print transports are inert fakes and every outbound fetch trips a wire.
 *
 * INSTRUMENTED DIRECT ENTRY: runPrintProduction is not exported. A test-local
 * load hook strips types natively from the canonical file and appends one
 * export statement. The body is not replaced, the module keeps its file URL
 * plus a test-only query (own cache entry), and all of its imports resolve to
 * the same shared modules used here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { approvePrintProof, proofSourceFingerprint, type FulfillmentDeps } from '../src/lib/fulfillment.ts';
import * as incident from '../src/lib/order-incident.ts';
import {
  __resetOrderStoreAdapterFactoryForTests,
  __setOrderStoreAdapterFactoryForTests,
  createOrderRecord,
  getOrder,
  persistOrder,
  recordStripeTerminalPaymentState,
  withOrderTransaction,
  type OrderRecord,
  type OrderStoreAdapter,
} from '../src/lib/orders.ts';
import { padPageSet } from './support/full-page-set.ts';

type Row = Record<string, unknown>;
type DirectRun = (order: OrderRecord, deps: FulfillmentDeps) => Promise<void>;

// Instrumented direct entry

interface LoadResult { format: string; source?: unknown; shortCircuit?: boolean }
const hooksApi = nodeModule as unknown as {
  registerHooks: (hooks: {
    load: (url: string, context: unknown, next: (url: string, context: unknown) => LoadResult) => LoadResult;
  }) => { deregister: () => void };
  stripTypeScriptTypes: (code: string) => string;
};
const FULFILLMENT_URL = new URL('../src/lib/fulfillment.ts', import.meta.url);
const DIRECT_URL = `${FULFILLMENT_URL.href}?direct-print-release-evidence`;
const hookHandle = hooksApi.registerHooks({
  load(url, context, next) {
    if (url !== DIRECT_URL) return next(url, context);
    const original = readFileSync(FULFILLMENT_URL, 'utf8');
    assert.equal(original.split('async function runPrintProduction(').length, 2, 'one canonical private body');
    return {
      format: 'module',
      shortCircuit: true,
      source: `${hooksApi.stripTypeScriptTypes(original)};export { runPrintProduction as directRunPrintProduction };`,
    };
  },
});
const instrumented = (await import(DIRECT_URL)) as { directRunPrintProduction: DirectRun };
hookHandle.deregister();
const runDirect = instrumented.directRunPrintProduction;

// Store, adapter and transports

const T = '2026-11-01T10:00:00.000Z';
const TOKEN = 'synthetic-approval-token';
const PRIVATE_DETAIL = 'PRIVATE-RAW-PROVIDER-DETAIL-94';
const AMBIGUITY_ERROR = `print_submission_ambiguous: ${PRIVATE_DETAIL}`;
const UNRECONCILED = 'print_submission_unreconciled';
const REFUND = 'refund_in_progress';
const SUBMITTED = 'print_already_submitted';
const ENV_KEYS = [
  'HSB_ORDER_STORE_DIR', 'BLOB_READ_WRITE_TOKEN', 'HSB_REQUIRE_DURABLE_PERSISTENCE', 'HSB_BLOB_NAMESPACE',
  'HSB_RESEND_API_KEY', 'RESEND_API_KEY', 'LULU_CLIENT_KEY', 'LULU_CLIENT_SECRET', 'VERCEL',
];

interface Store { dir: string; raw: (id: string) => string }

async function withStore(run: (store: Store) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-direct-print-'));
  const previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = dir;
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  __resetOrderStoreAdapterFactoryForTests();
  const originalFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = (async () => {
    outbound += 1;
    throw new Error('synthetic_network_forbidden');
  }) as typeof fetch;
  try {
    await run({ dir, raw: (id) => readFileSync(path.join(dir, `${id}.json`), 'utf8') });
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(outbound, 0, 'no outbound request was attempted');
  } finally {
    globalThis.fetch = originalFetch;
    __resetOrderStoreAdapterFactoryForTests();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Version is a content hash; the hook runs before the comparison. */
function casAdapter(dir: string, beforeReplace: (next: Row) => Promise<void>): string[] {
  const results: string[] = [];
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
      await beforeReplace(JSON.parse(body) as Row);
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
  return results;
}

/** Lets one real writer commit immediately before the first matching replace. */
function raceOnce(store: Store, id: string, reached: (next: Row) => boolean, arrive: () => Promise<unknown>) {
  const race = { fired: 0, held: '', results: [] as string[] };
  race.results = casAdapter(store.dir, async (next) => {
    if (race.fired || !reached(next)) return;
    race.fired += 1;
    await arrive();
    race.held = store.raw(id);
  });
  return race;
}

async function patchOrder(id: string, patch: Row): Promise<void> {
  await withOrderTransaction(id, (current) => ({
    commit: { ...current, ...patch } as OrderRecord,
    result: null,
  }));
}

function transports(hooks: { cover?: () => Promise<void>; print?: () => Promise<void> } = {}) {
  const calls = { cover: 0, build: 0, upload: 0, print: 0 };
  const submitted: OrderRecord[] = [];
  const deps: FulfillmentDeps = {
    calculateCoverDimensions: async () => {
      calls.cover += 1;
      await hooks.cover?.();
      return { widthPt: 1200, heightPt: 650 };
    },
    buildPrintCoverPdf: () => { calls.build += 1; return Buffer.from('synthetic cover'); },
    uploadArtifact: async (orderId, _buffer, filename) => {
      calls.upload += 1;
      return `https://example.invalid/${orderId}/${filename}`;
    },
    submitPrint: async (order) => {
      calls.print += 1;
      submitted.push(order);
      await hooks.print?.();
      return { jobId: 'synthetic-print-job' };
    },
    sleep: async () => {},
  };
  return { calls, submitted, deps };
}

const NO_EFFECT = { cover: 0, build: 0, upload: 0, print: 0 };
const COVER = { printCoverArtifactUrl: 'https://example.invalid/cover.pdf', printCoverMd5: 'synthetic-cover-md5' };

/** Meets every print prerequisite; the controls below prove it reaches print. */
function ready(id: string, overrides: Row = {}): OrderRecord {
  const order = {
    ...createOrderRecord(
      { childName: 'Synthetic Hero', bookFormat: 'classic', email: 'buyer@example.invalid' },
      { id, now: T, fulfillmentMode: 'auto' },
    ),
    paymentStatus: 'paid',
    paidAt: T,
    settledAmountCents: 3900,
    stripeSessionId: `synthetic_session_${id}`,
    stripePaymentIntentId: `synthetic_payment_${id}`,
    fulfillmentStatus: 'proof_ready',
    fulfillmentLastError: null,
    status: 'preview_ready',
    reviewStatus: 'approved',
    storyArtifactUrl: 'https://example.invalid/proof.pdf',
    printInteriorArtifactUrl: 'https://example.invalid/interior.pdf',
    printInteriorMd5: 'synthetic-interior-md5',
    printInteriorPageCount: 32,
    printInteriorProofVersion: 'pv_first',
    printTitle: 'Synthetic Story',
    proofApprovalToken: TOKEN,
    proofVersion: 'pv_first',
    proofReviewedAt: T,
    proofReviewedVersion: 'pv_first',
    pageArtifacts: padPageSet([]),
    shippingAddress: {
      line1: '1 Example Way', line2: null, city: 'Springfield', state: 'IL', zip: '62701', country: 'US',
      name: 'Synthetic Parent', phone: '+12175550123',
    },
  } as unknown as OrderRecord;
  return { ...order, proofSourceFingerprint: proofSourceFingerprint(order), ...overrides } as unknown as OrderRecord;
}

/** The same order holding the durable claim that approval commits. */
const claimed = (id: string, overrides: Row = {}) =>
  ready(id, { fulfillmentStatus: 'submitting_to_print', proofApprovedAt: T, ...overrides });

const isClaim = (next: Row) => next.fulfillmentStatus === 'submitting_to_print' && !next.printSubmissionAttemptedAt;
const isAttempt = (next: Row) => next.fulfillmentStatus === 'submitting_to_print'
  && Boolean(next.printSubmissionAttemptedAt) && !next.printJobId;

// Evidence

type Hold = [label: string, evidence: Row, code: string];
const HOLDS: Hold[] = [
  ['attempt', { printSubmissionAttemptedAt: T, printSubmissionProofVersion: 'pv_first' }, UNRECONCILED],
  ['attempt empty', { printSubmissionAttemptedAt: '' }, UNRECONCILED],
  ['attempt malformed', { printSubmissionAttemptedAt: 'not-a-date' }, UNRECONCILED],
  ['attempt proof version', { printSubmissionProofVersion: 'pv_attempted' }, UNRECONCILED],
  ['submitted marker', { printSubmittedAt: T }, UNRECONCILED],
  ['legacy error', { fulfillmentLastError: AMBIGUITY_ERROR }, UNRECONCILED],
  ['latch', { printLegacyAmbiguityObserved: true }, UNRECONCILED],
  ['latch malformed', { printLegacyAmbiguityObserved: 'yes' }, UNRECONCILED],
  ['status REJECTED', { printJobStatus: 'REJECTED' }, UNRECONCILED],
  ['status CANCELED', { printJobStatus: 'CANCELED' }, UNRECONCILED],
  ['status unrecognized', { printJobStatus: 'unknown-status' }, UNRECONCILED],
  ['status empty', { printJobStatus: '' }, UNRECONCILED],
  ['status object', { printJobStatus: { name: 'REJECTED' } }, UNRECONCILED],
  ['job empty', { printJobId: '' }, UNRECONCILED],
  ['job blank', { printJobId: '   ' }, UNRECONCILED],
  ['job zero', { printJobId: 0 }, UNRECONCILED],
  ['reconciliation evidence', { printJobReconciliation: { jobId: 'synthetic-print-job' } }, UNRECONCILED],
  ['tracking number', { trackingNumber: 'synthetic-tracking' }, UNRECONCILED],
  ['tracking url', { trackingUrl: 'https://example.invalid/track' }, UNRECONCILED],
  ['shipment', { shippedAt: T }, UNRECONCILED],
  ['shipment malformed', { shippedAt: 'not-a-date' }, UNRECONCILED],
  ['shipped email receipt', { shippedEmailSentAt: T }, UNRECONCILED],
  ['order in production', { status: 'print_in_production' }, SUBMITTED],
  ['refund claim', { refundClaimId: 'synthetic-refund-claim', refundClaimAt: T }, REFUND],
  ['refund claim empty', { refundClaimId: '' }, REFUND],
  ['refund claim time only', { refundClaimAt: T }, REFUND],
  ['refund payment intent only', { refundPaymentIntent: 'synthetic_payment' }, REFUND],
];
const JOB: Hold = ['bound job', { printJobId: 'synthetic-other-job' }, SUBMITTED];
const RACES = HOLDS.filter(([label]) => [
  'attempt', 'attempt empty', 'legacy error', 'latch', 'status REJECTED', 'status unrecognized', 'status empty',
  'tracking number', 'shipment', 'refund claim', 'refund claim time only',
].includes(label));

// Predicate

test('the evidence hold ignores the claim state that redispatchHold still refuses', () => {
  const lookup = (incident as unknown as Row).printReleaseEvidenceHold;
  assert.equal(typeof lookup, 'function');
  const evidenceHold = lookup as (order: OrderRecord) => string | null;
  assert.equal(evidenceHold(ready('ord_predicate')), null);
  assert.equal(evidenceHold(claimed('ord_predicate')), null);
  assert.equal(incident.redispatchHold(ready('ord_predicate')), null);
  assert.equal(incident.redispatchHold(claimed('ord_predicate')), UNRECONCILED);
  for (const [label, evidence, code] of [...HOLDS, JOB]) {
    const expected = code === REFUND ? REFUND : UNRECONCILED;
    assert.equal(evidenceHold(ready('ord_predicate', evidence)), expected, label);
    assert.equal(incident.redispatchHold(ready('ord_predicate', evidence)), expected, label);
  }
});

// Positive controls

test('control: the first valid approval dispatches once and a replay dispatches nothing', async () => {
  await withStore(async (store) => {
    // Explicit nulls and a false latch are not evidence.
    const cleared = {
      printJobId: null, printJobStatus: null, printSubmissionAttemptedAt: null, printSubmissionProofVersion: null,
      trackingNumber: null, shippedAt: null, refundClaimId: null, refundClaimAt: null,
      printLegacyAmbiguityObserved: false,
    };
    for (const [index, overrides] of [{}, cleared].entries()) {
      const id = `ord_control_${index}`;
      await persistOrder(ready(id, overrides));
      const work = transports();
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
      assert.deepEqual(work.calls, { cover: 1, build: 1, upload: 1, print: 1 });
      const after = await getOrder(id);
      assert.equal(after?.printJobId, 'synthetic-print-job');
      assert.equal(after?.fulfillmentStatus, 'complete');
      assert.equal(after?.status, 'print_in_production');
      assert.ok(after?.printSubmissionAttemptedAt);
      assert.equal(work.submitted[0].printSubmissionAttemptedAt, after?.printSubmissionAttemptedAt);
      const raw = store.raw(id);
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
      assert.equal(work.calls.print, 1);
      assert.equal(store.raw(id), raw, 'replay writes nothing');
    }
  });
});

test('control: the instrumented private body prints a clean claim once', async () => {
  await withStore(async () => {
    const id = 'ord_direct_control';
    await persistOrder(claimed(id));
    const work = transports();
    await runDirect((await getOrder(id))!, work.deps);
    assert.deepEqual(work.calls, { cover: 1, build: 1, upload: 1, print: 1 });
    assert.equal((await getOrder(id))?.printJobId, 'synthetic-print-job');
    await assert.rejects(runDirect((await getOrder(id))!, work.deps), { message: `Refusing print: ${SUBMITTED}` });
    assert.equal(work.calls.print, 1);
  });
});

test('control: committed claims, completed orders and bound jobs stay idempotent', async () => {
  await withStore(async (store) => {
    const cases: Row[] = [
      { fulfillmentStatus: 'submitting_to_print' },
      { fulfillmentStatus: 'submitting_to_print', fulfillmentLastError: AMBIGUITY_ERROR },
      { fulfillmentStatus: 'complete' },
      JOB[1],
    ];
    for (const [index, overrides] of cases.entries()) {
      const id = `ord_idempotent_${index}`;
      await persistOrder(ready(id, overrides));
      const raw = store.raw(id);
      const work = transports();
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), raw);
    }
  });
});

// Stored evidence

for (const [index, [label, evidence, code]] of HOLDS.entries()) {
  test(`approval refuses stored evidence with no effect: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_stored_${index}`;
      await persistOrder(ready(id, evidence));
      const raw = store.raw(id);
      const work = transports();
      assert.deepEqual(
        await approvePrintProof(id, 'wrong-token', work.deps),
        { ok: false, error: 'Invalid approval token' },
      );
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: false, error: code });
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), raw, 'record byte-identical');
    });
  });
}

for (const [index, [label, evidence, code]] of [...HOLDS, JOB].entries()) {
  test(`direct entry admission refuses evidence beside a claim: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_admission_${index}`;
      await persistOrder(claimed(id, evidence));
      const raw = store.raw(id);
      const work = transports();
      await assert.rejects(runDirect((await getOrder(id))!, work.deps), { message: `Refusing print: ${code}` });
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), raw);
    });
  });
}

// Races before the irreversible call

for (const [index, [label, evidence, code]] of RACES.entries()) {
  test(`approval CAS retry refuses raced evidence: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_claim_race_${index}`;
      await persistOrder(ready(id));
      const race = raceOnce(store, id, isClaim, () => patchOrder(id, evidence));
      const work = transports();
      const result = await approvePrintProof(id, TOKEN, work.deps);
      assert.equal(race.fired, 1);
      assert.deepEqual(result, { ok: false, error: code });
      assert.deepEqual(race.results, ['ok', 'conflict'], 'approval lost a genuine CAS and never wrote');
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), race.held);
    });
  });

  test(`direct entry authoritative reload refuses evidence missing from its snapshot: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_reload_${index}`;
      await persistOrder(claimed(id, COVER));
      const snapshot = (await getOrder(id))!;
      await patchOrder(id, evidence);
      const raw = store.raw(id);
      const work = transports();
      await assert.rejects(runDirect(snapshot, work.deps), { message: `Refusing print: ${code}` });
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), raw);
    });
  });

  test(`direct entry reload refuses evidence arriving during cover work: ${label}`, async () => {
    await withStore(async () => {
      const id = `ord_cover_race_${index}`;
      await persistOrder(claimed(id));
      const work = transports({ cover: () => patchOrder(id, evidence) });
      await assert.rejects(runDirect((await getOrder(id))!, work.deps), { message: `Refusing print: ${code}` });
      assert.equal(work.calls.cover, 1);
      assert.equal(work.calls.print, 0);
      const after = (await getOrder(id)) as unknown as Row;
      for (const [key, value] of Object.entries(evidence)) assert.deepEqual(after[key], value, key);
      if (!('printSubmissionAttemptedAt' in evidence)) assert.equal(after.printSubmissionAttemptedAt ?? null, null);
      assert.equal(after.fulfillmentStatus, 'submitting_to_print');
    });
  });

  test(`direct entry attempt CAS retry refuses raced evidence: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_attempt_race_${index}`;
      await persistOrder(claimed(id, COVER));
      const snapshot = (await getOrder(id))!;
      const race = raceOnce(store, id, isAttempt, () => patchOrder(id, evidence));
      const work = transports();
      await assert.rejects(runDirect(snapshot, work.deps), {
        message: 'Refusing print: submission_attempt_fence_failed',
      });
      assert.equal(race.fired, 1);
      assert.deepEqual(race.results, ['ok', 'conflict'], 'the attempt fence never wrote');
      assert.deepEqual(work.calls, NO_EFFECT);
      assert.equal(store.raw(id), race.held);
    });
  });
}

test('a job bound during the approval CAS is idempotent, not a second dispatch', async () => {
  await withStore(async (store) => {
    const id = 'ord_claim_race_job';
    await persistOrder(ready(id));
    const race = raceOnce(store, id, isClaim, () => patchOrder(id, JOB[1]));
    const work = transports();
    assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
    assert.equal(race.fired, 1);
    assert.deepEqual(work.calls, NO_EFFECT);
    assert.equal(store.raw(id), race.held);
  });
});

test('control: benign conflicts at the approval and attempt CAS still dispatch exactly once', async () => {
  await withStore(async (store) => {
    for (const [index, reached] of [isClaim, isAttempt].entries()) {
      const id = `ord_benign_${index}`;
      await persistOrder(ready(id, COVER));
      const race = raceOnce(store, id, reached, () => patchOrder(id, { queueStatusNote: 'synthetic note' }));
      const work = transports();
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(race.fired, 1);
      assert.equal(race.results.filter((entry) => entry === 'conflict').length, 1);
      assert.deepEqual(work.calls, { ...NO_EFFECT, print: 1 });
      const after = await getOrder(id);
      assert.equal(after?.printJobId, 'synthetic-print-job');
      assert.equal(after?.queueStatusNote, 'synthetic note');
    }
  });
});

// Failure settlement

/** Checks the settled record against the bytes the concurrent writer left. */
function assertSettled(store: Store, id: string, hold: Hold, heldRaw: string, result: unknown, detail: string): void {
  const [label, evidence, code] = hold;
  assert.ok(heldRaw, label);
  assert.deepEqual(
    result,
    { ok: false, error: code === REFUND ? 'print_submission_failed' : 'print_submission_ambiguous' },
    label,
  );
  if (code !== REFUND && !evidence.printSubmissionAttemptedAt) {
    assert.equal(store.raw(id), heldRaw, `${label}: raced record byte-identical, no invented attempt`);
    return;
  }
  const held = JSON.parse(heldRaw) as Row;
  const after = JSON.parse(store.raw(id)) as Row;
  if (code === REFUND) {
    assert.equal(after.fulfillmentStatus, 'failed_manual_review', label);
    assert.equal(after.fulfillmentLastError, `print_submission_failed_before_attempt: ${detail}`, label);
  } else {
    assert.equal(after.fulfillmentStatus, 'submitting_to_print', label);
    assert.equal(after.fulfillmentLastError, `print_submission_ambiguous: ${detail}`, label);
  }
  // Every other field, including the evidence, is what the other writer left.
  assert.deepEqual({
    ...after,
    fulfillmentStatus: held.fulfillmentStatus,
    fulfillmentLastError: held.fulfillmentLastError,
    updatedAt: held.updatedAt,
  }, held, label);
}

for (const [index, hold] of [...RACES, JOB].entries()) {
  const [label, evidence] = hold;

  test(`approval settles evidence raced into the attempt CAS honestly: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_settle_fence_${index}`;
      await persistOrder(ready(id, COVER));
      const race = raceOnce(store, id, isAttempt, () => patchOrder(id, evidence));
      const work = transports();
      const result = await approvePrintProof(id, TOKEN, work.deps);
      assert.equal(race.fired, 1);
      assert.deepEqual(work.calls, NO_EFFECT);
      assertSettled(store, id, hold, race.held, result, 'Refusing print: submission_attempt_fence_failed');
    });
  });

  test(`failure settlement sees evidence committed just before the error: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_settle_before_${index}`;
      await persistOrder(ready(id));
      let held = '';
      const work = transports({
        cover: async () => {
          await patchOrder(id, evidence);
          held = store.raw(id);
          throw new Error(PRIVATE_DETAIL);
        },
      });
      const result = await approvePrintProof(id, TOKEN, work.deps);
      assert.deepEqual(work.calls, { ...NO_EFFECT, cover: 1 });
      assertSettled(store, id, hold, held, result, 'print_error_detail_withheld');
    });
  });

  test(`failure settlement CAS retry re-reads evidence that arrived after its read: ${label}`, async () => {
    await withStore(async (store) => {
      const id = `ord_settle_race_${index}`;
      await persistOrder(ready(id));
      const race = raceOnce(
        store, id, (next) => next.fulfillmentStatus === 'failed_manual_review', () => patchOrder(id, evidence),
      );
      const work = transports({ cover: async () => { throw new Error(PRIVATE_DETAIL); } });
      const result = await approvePrintProof(id, TOKEN, work.deps);
      assert.equal(race.fired, 1, 'settlement first decided on a record without the evidence');
      assert.ok(race.results.includes('conflict'));
      assert.deepEqual(work.calls, { ...NO_EFFECT, cover: 1 });
      assertSettled(store, id, hold, race.held, result, 'print_error_detail_withheld');
    });
  });
}

test('failure settlement never overwrites a concurrent completion or a recorded refund', async () => {
  await withStore(async (store) => {
    const arrivals: Array<[string, (id: string) => Promise<unknown>, string]> = [
      ['completion', (id) => patchOrder(id, {
        printJobId: 'synthetic-other-job', fulfillmentStatus: 'complete', status: 'print_in_production',
      }), 'print_submission_ambiguous'],
      ['refund', (id) => recordStripeTerminalPaymentState(id, {
        stripeEventId: `synthetic_event_${id}`,
        eventType: 'charge.refunded',
        providerObjectId: `synthetic_object_${id}`,
        paymentIntentId: `synthetic_payment_${id}`,
        identitySource: 'payment_intent_index',
        refundKind: 'full',
        refundedAmountCents: 3900,
        occurredAt: T,
      }), 'print_submission_failed'],
    ];
    for (const [label, arrive, error] of arrivals) {
      const id = `ord_settle_${label}`;
      await persistOrder(ready(id));
      const race = raceOnce(
        store,
        id,
        (next) => String(next.fulfillmentLastError).startsWith('print_submission_failed_before_attempt'),
        () => arrive(id),
      );
      const work = transports({ cover: async () => { throw new Error(PRIVATE_DETAIL); } });
      const result = await approvePrintProof(id, TOKEN, work.deps);
      __resetOrderStoreAdapterFactoryForTests();
      assert.equal(race.fired, 1, label);
      assert.deepEqual(result, { ok: false, error }, label);
      assert.equal(work.calls.print, 0, label);
      assert.equal(store.raw(id), race.held, `${label}: byte-identical`);
    }
  });
});

test('control: a genuine pre-attempt failure stays a failure across a benign conflict', async () => {
  await withStore(async (store) => {
    const id = 'ord_settle_benign';
    await persistOrder(ready(id));
    const race = raceOnce(
      store,
      id,
      (next) => next.fulfillmentStatus === 'failed_manual_review',
      () => patchOrder(id, { queueStatusNote: 'synthetic note' }),
    );
    const work = transports({ cover: async () => { throw new Error(PRIVATE_DETAIL); } });
    const result = await approvePrintProof(id, TOKEN, work.deps);
    assert.equal(race.fired, 1);
    assert.deepEqual(result, { ok: false, error: 'print_submission_failed' });
    const after = await getOrder(id);
    assert.equal(after?.fulfillmentStatus, 'failed_manual_review');
    assert.equal(after?.fulfillmentLastError, 'print_submission_failed_before_attempt: print_error_detail_withheld');
    assert.equal(after?.queueStatusNote, 'synthetic note');
    assert.equal(after?.printSubmissionAttemptedAt ?? null, null);
    assert.equal(store.raw(id).includes(PRIVATE_DETAIL), false);
  });
});

test('an error after the attempt stays ambiguous and keeps a raced ambiguity record', async () => {
  await withStore(async (store) => {
    const arrivals: Row[] = [{ queueStatusNote: 'synthetic note' }, { fulfillmentLastError: AMBIGUITY_ERROR }];
    for (const [index, patch] of arrivals.entries()) {
      const id = `ord_after_attempt_${index}`;
      await persistOrder(ready(id, COVER));
      const race = raceOnce(
        store,
        id,
        (next) => String(next.fulfillmentLastError).startsWith('print_submission_ambiguous'),
        () => patchOrder(id, patch),
      );
      const work = transports({ print: async () => { throw new Error('synthetic lost response'); } });
      const result = await approvePrintProof(id, TOKEN, work.deps);
      assert.equal(race.fired, 1);
      assert.deepEqual(result, { ok: false, error: 'print_submission_ambiguous' });
      const after = await getOrder(id);
      assert.equal(after?.fulfillmentStatus, 'submitting_to_print');
      assert.equal(after?.printSubmissionAttemptedAt, work.submitted[0].printSubmissionAttemptedAt);
      if (index === 0) {
        assert.equal(after?.queueStatusNote, 'synthetic note');
        assert.equal(after?.fulfillmentLastError, 'print_submission_ambiguous: print_error_detail_withheld');
      } else {
        assert.equal(store.raw(id), race.held, 'raced ambiguity byte-identical');
      }
      assert.deepEqual(await approvePrintProof(id, TOKEN, work.deps), { ok: true });
      assert.equal(work.calls.print, 1, 'never submitted again');
      __resetOrderStoreAdapterFactoryForTests();
    }
  });
});
