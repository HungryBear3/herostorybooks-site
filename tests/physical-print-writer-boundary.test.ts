/**
 * Physical print evidence at the writer and dispatch boundaries.
 *
 * Real entrypoints only: the Stripe terminal-state writer, the retry-preparation
 * writer, triggerFulfillment, approvePrintProof, the sweep and the admin DTO,
 * over a temp local order store. Races use a synthetic file-backed CAS adapter
 * whose conflicts are genuine version mismatches caused by real order
 * transactions. Generation, rendering, upload and print are injected fakes, and
 * every outbound fetch trips a wire. All fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { toAdminOrderListItem } from '../src/lib/admin-order-dto.ts';
import { automaticRetryRefusal, isAutomaticRetryAvailable } from '../src/lib/approved-proof-policy.ts';
import {
  approvePrintProof,
  MAX_RETRIES,
  proofSourceFingerprint,
  triggerFulfillment,
  type FulfillmentDeps,
  type TriggerResult,
} from '../src/lib/fulfillment.ts';
import { evaluateFulfillmentSweepEligibility, runFulfillmentSweep } from '../src/lib/fulfillment-sweep.ts';
import { classifyOrderIncident, isPrintSubmissionAmbiguous } from '../src/lib/order-incident.ts';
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
import { padPageSet } from './support/full-page-set.ts';

type Row = Record<string, unknown>;
type Format = 'digital' | 'classic';
type Reversal = 'full' | 'partial' | 'dispute';

const FLAG = 'printLegacyAmbiguityObserved';
const T = '2026-11-01T10:00:00.000Z';
const REVERSED_AT = '2026-11-01T12:00:00.000Z';
const NOW_MS = Date.parse('2026-11-01T18:00:00.000Z');
const PRIVATE_DETAIL = 'PRIVATE-RAW-PROVIDER-DETAIL-93';
const AMBIGUITY_ERROR = `print_submission_ambiguous: ${PRIVATE_DETAIL}`;
const FORMATS: Format[] = ['digital', 'classic'];
const ENV_KEYS = [
  'HSB_ORDER_STORE_DIR',
  'BLOB_READ_WRITE_TOKEN',
  'HSB_REQUIRE_DURABLE_PERSISTENCE',
  'HSB_BLOB_NAMESPACE',
  'HSB_RESEND_API_KEY',
  'RESEND_API_KEY',
  'VERCEL',
];

interface Store { dir: string; raw: (id: string) => string }

/**
 * `emailKey` configures a synthetic mail key so that a mail attempt would reach
 * the fetch tripwire instead of being skipped for missing configuration.
 */
async function withStore(
  run: (store: Store) => Promise<void>,
  options: { emailKey?: boolean } = {},
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-print-writer-'));
  const previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = dir;
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  if (options.emailKey) {
    process.env.HSB_RESEND_API_KEY = 'synthetic-email-key';
    process.env.RESEND_API_KEY = 'synthetic-email-key';
  }
  __resetOrderStoreAdapterFactoryForTests();
  const originalFetch = globalThis.fetch;
  let dispatches = 0;
  globalThis.fetch = (async () => {
    dispatches += 1;
    throw new Error('synthetic_network_forbidden');
  }) as typeof fetch;
  try {
    await run({ dir, raw: (id) => readFileSync(path.join(dir, `${id}.json`), 'utf8') });
    // Let any unawaited alert reach the tripwire before it is read.
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dispatches, 0, 'no outbound request was attempted');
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

/** A paid, unapproved order that is eligible for an operator retry. */
function retryable(id: string, format: Format = 'digital', overrides: Row = {}): OrderRecord {
  return {
    ...createOrderRecord(
      { childName: 'Synthetic Hero', bookFormat: format, email: 'buyer@example.invalid' },
      { id, now: T, fulfillmentMode: 'auto' },
    ),
    paymentStatus: 'paid',
    paidAt: T,
    settledAmountCents: 3900,
    stripeSessionId: `synthetic_session_${id}`,
    stripePaymentIntentId: `synthetic_payment_${id}`,
    fulfillmentStatus: 'failed_manual_review',
    fulfillmentLastError: 'synthetic_prior_failure',
    reviewStatus: 'in_review',
    auditEvents: [{ at: T, type: 'proof_generated', meta: { pageCount: 24 } }],
    ...overrides,
  } as unknown as OrderRecord;
}

/** The same order as an automatic kickoff or sweep would find it. */
const startable = (id: string, format: Format = 'digital', overrides: Row = {}) =>
  retryable(id, format, { fulfillmentStatus: 'not_started', fulfillmentLastError: null, ...overrides });

async function patchOrder(id: string, patch: Row): Promise<void> {
  await withOrderTransaction(id, (current) => ({
    commit: { ...current, ...patch } as OrderRecord,
    result: null,
  }));
}

/** Each entry is sufficient on its own; none relies on another marker. */
const HOLDS: Array<[string, Row]> = [
  ...['CREATED', 'IN_PRODUCTION', 'REJECTED', 'CANCELED', 'ERROR', 'SHIPPED', 'DELIVERED', 'QUEUED', 'unknown-status']
    .map((status): [string, Row] => [`status ${status}`, { printJobStatus: status }]),
  ['status empty', { printJobStatus: '' }],
  ['status number', { printJobStatus: 42 }],
  ['status false', { printJobStatus: false }],
  ['status object', { printJobStatus: { name: 'REJECTED' } }],
  ['job id', { printJobId: 'synthetic-print-job' }],
  ['job id empty', { printJobId: '' }],
  ['job id blank', { printJobId: '   ' }],
  ['job id zero', { printJobId: 0 }],
  ['attempt', { printSubmissionAttemptedAt: T }],
  ['attempt empty', { printSubmissionAttemptedAt: '' }],
  ['attempt malformed', { printSubmissionAttemptedAt: 'not-a-date' }],
  ['attempt proof version', { printSubmissionProofVersion: 'pv_attempted' }],
  ['submitted marker', { printSubmittedAt: T }],
  ['reconciliation evidence', { printJobReconciliation: { jobId: 'synthetic-print-job' } }],
  ['tracking number', { trackingNumber: 'synthetic-tracking' }],
  ['tracking url', { trackingUrl: 'https://example.invalid/track' }],
  ['shipment malformed', { shippedAt: 'not-a-date' }],
  ['shipment', { shippedAt: T }],
  ['shipped email receipt', { shippedEmailSentAt: T }],
  ['ambiguity error', { fulfillmentLastError: AMBIGUITY_ERROR }],
  ['ambiguity flag', { [FLAG]: true }],
  ['ambiguity flag malformed', { [FLAG]: 'yes' }],
  ['order in production', { status: 'print_in_production' }],
  ['order shipped', { status: 'shipped' }],
  ['submitting', { fulfillmentStatus: 'submitting_to_print' }],
  ['refund claim', { refundClaimId: 'synthetic-refund-claim', refundClaimAt: T }],
  ['refund claim empty', { refundClaimId: '' }],
  ['refund claim time only', { refundClaimAt: T }],
];

/** Representative evidence for the slower race tests. */
const RACE_HOLDS = HOLDS.filter(([label]) => [
  'status REJECTED', 'status unknown-status', 'job id', 'attempt', 'ambiguity error', 'ambiguity flag', 'refund claim',
].includes(label));

const STORY = {
  title: 'Synthetic Story',
  characterDescription: 'Synthetic character',
  pages: Array.from({ length: 24 }, (_, i) => ({
    pageNum: i + 1,
    sceneTitle: `Scene ${i + 1}`,
    story: `Story ${i + 1}`,
    imagePrompt: `Prompt ${i + 1}`,
    textLayout: { zone: 'bottom_band' as const, colorMode: 'dark' as const, panelStyle: 'translucent_cream' as const },
  })),
};

interface Hooks {
  story?: (call: number) => void | Promise<void>;
  upload?: (call: number) => void | Promise<void>;
  sleep?: (call: number) => void | Promise<void>;
}

function worker(hooks: Hooks = {}) {
  const calls = { story: 0, images: 0, pdf: 0, interior: 0, upload: 0, print: 0 };
  const sleeps: number[] = [];
  const deps: FulfillmentDeps = {
    generateStory: async () => { calls.story += 1; await hooks.story?.(calls.story); return STORY; },
    generateImages: async (prompts) => {
      calls.images += 1;
      return prompts.map((_, i) => `https://example.invalid/generated-${i}.png`);
    },
    buildPdf: async () => { calls.pdf += 1; return Buffer.from('synthetic proof'); },
    buildPrintInteriorPdf: async () => { calls.interior += 1; return Buffer.from('synthetic interior'); },
    uploadArtifact: async (orderId, _buffer, filename) => {
      calls.upload += 1;
      await hooks.upload?.(calls.upload);
      return `https://example.invalid/${orderId}/${filename}`;
    },
    submitPrint: async () => { calls.print += 1; return { jobId: 'synthetic-print-job' }; },
    sleep: async (ms) => { sleeps.push(ms); await hooks.sleep?.(sleeps.length); },
    getBaseUrl: () => 'https://hsb.test',
  };
  return { calls, sleeps, deps };
}

const NO_WORK = { story: 0, images: 0, pdf: 0, interior: 0, upload: 0, print: 0 };

/**
 * File-backed CAS over the same files getOrder reads. The version is a content
 * hash, and the hook runs before the comparison so a real concurrent writer can
 * commit first and make this replace lose.
 */
function casAdapter(dir: string, beforeReplace: (next: OrderRecord) => Promise<void>) {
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
  return results;
}

async function reverse(order: OrderRecord, reversal: Reversal, eventId = `synthetic_event_${order.id}`) {
  const dispute = reversal === 'dispute';
  return recordStripeTerminalPaymentState(order.id, {
    stripeEventId: eventId,
    eventType: dispute ? 'charge.dispute.created' : 'charge.refunded',
    providerObjectId: `synthetic_object_${order.id}`,
    paymentIntentId: order.stripePaymentIntentId,
    identitySource: 'payment_intent_index',
    refundKind: reversal === 'dispute' ? null : reversal,
    refundedAmountCents: dispute ? null : reversal === 'partial' ? 100 : 3900,
    reversalId: dispute ? null : `synthetic_reversal_${order.id}`,
    occurredAt: REVERSED_AT,
  });
}

// Terminal payment writer

for (const reversal of ['full', 'partial', 'dispute'] as const) {
  for (const disposed of [false, true]) {
    test(`terminal writer latches legacy ambiguity: ${reversal}${disposed ? ' with disposition' : ''}`, async () => {
      await withStore(async (store) => {
        const id = `ord_latch_${reversal}_${disposed ? 'disposed' : 'open'}`;
        await persistOrder(retryable(id, 'classic', {
          fulfillmentLastError: AMBIGUITY_ERROR,
          fulfillmentKickoffAt: T,
          ...(disposed ? { internalDisposition: 'abandoned_internal_test' } : {}),
        }));
        const before = await getOrder(id);
        assert.ok(before);
        const incidentBefore = classifyOrderIncident(before, { nowMs: NOW_MS });
        assert.equal(incidentBefore?.incidentClass, 'print_submission_ambiguous');

        assert.equal((await reverse(before, reversal))?.outcome, 'converged');
        const raw = store.raw(id);
        const durable = JSON.parse(raw) as Row;
        const after = await getOrder(id);
        assert.ok(after);
        assert.deepEqual(after, durable, 'reload equals the durable record');

        // Financial receipt semantics.
        const reason = {
          full: 'stripe_charge_refunded', partial: 'stripe_partial_refund', dispute: 'stripe_dispute_created',
        }[reversal];
        assert.equal(after.paymentStatus, reversal === 'partial' ? 'partially_refunded' : 'refunded');
        assert.equal(after.refundedAt, reversal === 'partial' ? null : REVERSED_AT);
        assert.equal(after.refundReason, reason);
        assert.equal(after.stripeRefundedAmountCents, { full: 3900, partial: 100, dispute: 0 }[reversal]);
        assert.equal(
          after.stripeRefundId,
          reversal === 'dispute' ? `synthetic_object_${id}` : `synthetic_reversal_${id}`,
        );
        assert.equal(after.settledAmountCents, 3900);
        assert.equal(after.fulfillmentStatus, 'failed_manual_review');
        assert.equal(after.fulfillmentLastError, `${reason}: synthetic_object_${id}`);
        assert.equal(after.auditEvents?.length, 2);
        assert.equal(after.auditEvents?.[1].type, 'payment_terminal_state_recorded');
        assert.equal(
          after.auditEvents?.[1].meta?.refundedAmountCents,
          { full: 3900, partial: 100, dispute: null }[reversal],
        );

        // Physical evidence: a bare boolean, with no invented history.
        assert.equal(durable[FLAG], true, 'the ambiguity must be latched durably');
        assert.equal(raw.includes(PRIVATE_DETAIL), false, 'raw provider detail is not copied');
        assert.equal(after.printSubmissionAttemptedAt ?? null, null);
        assert.equal(after.printSubmissionProofVersion ?? null, null);
        assert.equal(after.internalDisposition ?? null, before.internalDisposition ?? null);
        assert.equal(isPrintSubmissionAmbiguous(after), true);
        const incidentAfter = classifyOrderIncident(after, { nowMs: NOW_MS });
        assert.equal(incidentAfter?.dedupKey, incidentBefore?.dedupKey, 'incident identity is stable');
        assert.equal(incidentAfter?.retryable, false);
        const row = toAdminOrderListItem(after);
        assert.equal(row.automaticRetryAvailable, false);
        assert.equal(row.attention.reason, 'print_submission_ambiguous');
        assert.deepEqual(row.physicalPrint, {
          submission: 'unresolved',
          attemptRecorded: false,
          jobKnown: false,
          shipmentRecorded: false,
          providerState: 'absent',
          providerStateBound: false,
          reconciliationRequired: true,
        });
        assert.equal(JSON.stringify([row, incidentAfter]).includes(PRIVATE_DETAIL), false);

        // Replay writes nothing; a later distinct event keeps the latch.
        assert.equal((await reverse(after, reversal))?.outcome, 'already_terminal');
        assert.equal(store.raw(id), raw, 'replay is byte-identical');
        await reverse(after, 'dispute', `synthetic_later_event_${id}`);
        const later = JSON.parse(store.raw(id)) as Row;
        assert.equal((later.auditEvents as unknown[]).length, 3);
        assert.equal(later[FLAG], true, 'an existing latch persists');
        assert.equal(isPrintSubmissionAmbiguous(later as unknown as OrderRecord), true);
      });
    });
  }
}

test('terminal writer latches legacy ambiguity on a delayed payment failure', async () => {
  await withStore(async (store) => {
    const id = 'ord_latch_async';
    await persistOrder(retryable(id, 'classic', {
      paymentStatus: 'pending', paidAt: null, fulfillmentLastError: AMBIGUITY_ERROR,
    }));
    const result = await recordStripeTerminalPaymentState(id, {
      stripeEventId: 'synthetic_event_async',
      eventType: 'checkout.session.async_payment_failed',
      providerObjectId: 'synthetic_object_async',
      stripeSessionId: `synthetic_session_${id}`,
      occurredAt: REVERSED_AT,
    });
    assert.equal(result?.outcome, 'converged');
    const durable = JSON.parse(store.raw(id)) as Row;
    assert.equal(durable.paymentStatus, 'failed');
    assert.equal(durable.fulfillmentLastError, 'stripe_async_payment_failed');
    assert.equal(durable[FLAG], true);
  });
});

test('terminal writer does not invent ambiguity for an unrelated error', async () => {
  await withStore(async (store) => {
    const id = 'ord_latch_control';
    const order = retryable(id, 'classic', {
      fulfillmentLastError: 'print_submission_failed_before_attempt: print_error_detail_withheld',
    });
    await persistOrder(order);
    assert.equal((await reverse(order, 'full'))?.outcome, 'converged');
    const durable = JSON.parse(store.raw(id)) as Row;
    assert.equal(Object.hasOwn(durable, FLAG), false);
    assert.equal(isPrintSubmissionAmbiguous(durable as unknown as OrderRecord), false);
  });
});

// Shared policy, DTO and sweep predicate

test('every physical or refund marker alone denies retry in the policy, the DTO and the sweep', () => {
  const cfg = { nowMs: NOW_MS, graceMs: 15 * 60 * 1000 };
  for (const format of FORMATS) {
    assert.equal(automaticRetryRefusal(retryable('ord_policy_control', format)), null);
    assert.equal(toAdminOrderListItem(retryable('ord_policy_control', format)).automaticRetryAvailable, true);
    assert.equal(evaluateFulfillmentSweepEligibility(startable('ord_policy_control', format), cfg).eligible, true);
    // Explicit nulls and a false latch are not evidence.
    const cleared = {
      printJobId: null, printJobStatus: null, printSubmissionAttemptedAt: null, printSubmissionProofVersion: null,
      shippedAt: null, trackingNumber: null, refundClaimId: null, refundClaimAt: null, [FLAG]: false,
    };
    assert.equal(isAutomaticRetryAvailable(retryable('ord_policy_cleared', format, cleared)), true);
    assert.equal(evaluateFulfillmentSweepEligibility(startable('ord_policy_cleared', format, cleared), cfg).eligible, true);

    for (const [label, evidence] of HOLDS) {
      const held = retryable('ord_policy_held', format, evidence);
      assert.notEqual(automaticRetryRefusal(held), null, `${format}/${label}: policy`);
      assert.equal(isAutomaticRetryAvailable(held), false, `${format}/${label}: affordance`);
      assert.equal(toAdminOrderListItem(held).automaticRetryAvailable, false, `${format}/${label}: DTO`);
      assert.equal(
        evaluateFulfillmentSweepEligibility(startable('ord_policy_held', format, evidence), cfg).eligible,
        false,
        `${format}/${label}: sweep`,
      );
    }
  }
});

// Retry-preparation writer

test('retry preparation refuses held records before consulting any caller policy', async () => {
  await withStore(async (store) => {
    const cases: Array<[string, Row]> = [
      ...HOLDS,
      ['approved', { reviewStatus: 'approved' }],
      ['proof approved', { proofApprovedAt: T }],
      ['refunded', { paymentStatus: 'refunded', refundedAt: T }],
      ['refund receipt', { stripeRefundId: 'synthetic_refund' }],
      ['disposition', { internalDisposition: 'abandoned_internal_test' }],
      ['claimed', { fulfillmentKickoffId: 'synthetic-claim', fulfillmentKickoffAt: T }],
    ];
    for (const [index, [label, evidence]] of cases.entries()) {
      const id = `ord_prepare_${index}`;
      await persistOrder(retryable(id, index % 2 ? 'classic' : 'digital', evidence));
      const raw = store.raw(id);
      let calls = 0;
      const permissive = () => { calls += 1; return true; };
      const erasing = (order: OrderRecord) => {
        calls += 1;
        const target = order as unknown as Row;
        for (const key of Object.keys(evidence)) target[key] = null;
        target.paymentStatus = 'paid';
        target.status = 'order_received';
        target.fulfillmentStatus = 'failed_manual_review';
        return true;
      };
      assert.equal(await prepareOrderForAdminFulfillmentRetry(id, permissive), null, `${label}: permissive`);
      assert.equal(await prepareOrderForAdminFulfillmentRetry(id, erasing), null, `${label}: erasing`);
      assert.equal(await prepareOrderForAdminFulfillmentRetry(id), null, `${label}: no policy`);
      assert.equal(calls, 0, `${label}: the caller policy is never consulted`);
      assert.equal(store.raw(id), raw, `${label}: record byte-identical`);
    }
  });
});

test('retry preparation commits eligible records and isolates them from caller mutation', async () => {
  await withStore(async (store) => {
    for (const format of FORMATS) {
      const id = `ord_prepare_eligible_${format}`;
      await persistOrder(retryable(id, format));
      const raw = store.raw(id);
      const before = JSON.parse(raw) as Row;
      const vandalise = (order: OrderRecord) => {
        order.childName = 'Mutated';
        order.settledAmountCents = 1;
        order.auditEvents?.splice(0);
        (order as unknown as Row).printJobId = 'mutated-job';
      };

      assert.equal(await prepareOrderForAdminFulfillmentRetry(id), null, 'an absent policy fails closed');
      assert.equal(
        await prepareOrderForAdminFulfillmentRetry(id, (order) => { vandalise(order); return false; }),
        null,
      );
      assert.equal(store.raw(id), raw, 'refused preparation writes nothing');

      let calls = 0;
      const prepared = await prepareOrderForAdminFulfillmentRetry(id, (order) => {
        calls += 1;
        assert.equal(order.childName, 'Synthetic Hero', 'the policy sees the current record');
        vandalise(order);
        return true;
      });
      assert.ok(prepared, `${format}: eligible control is prepared`);
      assert.equal(calls, 1);
      const durable = JSON.parse(store.raw(id)) as Row;
      assert.deepEqual(durable, {
        ...before,
        fulfillmentMode: 'auto',
        fulfillmentStatus: 'not_started',
        fulfillmentKickoffAt: null,
        fulfillmentKickoffId: null,
        fulfillmentAttempts: 0,
        fulfillmentLastError: null,
        updatedAt: durable.updatedAt,
      }, `${format}: only preparation fields change`);
      assert.deepEqual(await getOrder(id), durable);
    }
  });
});

test('retry preparation re-evaluates holds on the fresh record after a real version conflict', async () => {
  await withStore(async (store) => {
    const cases: Array<[string, Row]> = [...RACE_HOLDS, ['approval', { reviewStatus: 'approved' }]];
    for (const [index, [label, evidence]] of cases.entries()) {
      const id = `ord_prepare_race_${index}`;
      await persistOrder(retryable(id));
      let fired = false;
      let heldRaw = '';
      const results = casAdapter(store.dir, async () => {
        if (fired) return;
        fired = true;
        await patchOrder(id, evidence);
        heldRaw = store.raw(id);
      });
      let calls = 0;
      const prepared = await prepareOrderForAdminFulfillmentRetry(id, () => { calls += 1; return true; });
      __resetOrderStoreAdapterFactoryForTests();
      assert.deepEqual(results, ['ok', 'conflict'], `${label}: preparation lost a genuine CAS and never wrote`);
      assert.equal(prepared, null, label);
      assert.equal(calls, 1, `${label}: policy not consulted again on the held record`);
      assert.equal(store.raw(id), heldRaw, `${label}: evidence byte-identical`);
    }

    const id = 'ord_prepare_race_control';
    await persistOrder(retryable(id));
    let fired = false;
    const results = casAdapter(store.dir, async () => {
      if (fired) return;
      fired = true;
      await patchOrder(id, { queueStatusNote: 'synthetic note' });
    });
    let calls = 0;
    const prepared = await prepareOrderForAdminFulfillmentRetry(id, () => { calls += 1; return true; });
    __resetOrderStoreAdapterFactoryForTests();
    assert.deepEqual(results, ['ok', 'conflict', 'ok']);
    assert.equal(calls, 2, 'a benign conflict re-evaluates the policy');
    assert.equal(prepared?.fulfillmentStatus, 'not_started');
    assert.equal(prepared?.queueStatusNote, 'synthetic note');
  });
});

// Kickoff claim and start

test('kickoff refuses every held record without a lease, work or write', async () => {
  await withStore(async (store) => {
    for (const [index, [label, evidence]] of HOLDS.entries()) {
      const id = `ord_kickoff_${index}`;
      await persistOrder(startable(id, index % 2 ? 'classic' : 'digital', evidence));
      const raw = store.raw(id);
      const work = worker();
      const result = await triggerFulfillment(id, work.deps);
      assert.notEqual(result.status, 'started', label);
      assert.deepEqual(work.calls, NO_WORK, label);
      assert.equal(store.raw(id), raw, `${label}: record byte-identical`);
    }
  }, { emailKey: true });
});

test('evidence landing inside the claim or start CAS stops the run before any work', async () => {
  await withStore(async (store) => {
    for (const boundary of ['claim', 'start'] as const) {
      for (const [index, [label, evidence]] of RACE_HOLDS.entries()) {
        const where = `${boundary}/${label}`;
        const id = `ord_${boundary}_race_${index}`;
        await persistOrder(startable(id));
        let fired = false;
        let heldRaw = '';
        const results = casAdapter(store.dir, async (next) => {
          const reached = boundary === 'claim'
            ? Boolean(next.fulfillmentKickoffId)
            : next.fulfillmentStatus === 'generating_story';
          if (fired || !reached) return;
          fired = true;
          await patchOrder(id, evidence);
          heldRaw = store.raw(id);
        });
        const work = worker();
        const result = await triggerFulfillment(id, work.deps);
        __resetOrderStoreAdapterFactoryForTests();
        assert.equal(results.at(-1), 'conflict', `${where}: the boundary lost a genuine CAS and never wrote`);
        assert.notEqual(result.status, 'started', where);
        assert.deepEqual(work.calls, NO_WORK, where);
        assert.equal(store.raw(id), heldRaw, `${where}: record byte-identical`);
        const after = await getOrder(id);
        assert.equal(Boolean(after?.fulfillmentKickoffId), boundary === 'start', `${where}: claim evidence`);
      }
    }
  }, { emailKey: true });
});

// Retry backoff

test('evidence or a refund arriving during backoff prevents the second generation attempt', async () => {
  await withStore(async (store) => {
    const arrivals: Array<[string, (order: OrderRecord) => Promise<unknown>]> = [
      ...RACE_HOLDS.map(([label, evidence]): [string, (order: OrderRecord) => Promise<unknown>] =>
        [label, (order) => patchOrder(order.id, evidence)]),
      ['full refund', (order) => reverse(order, 'full')],
      ['partial refund', (order) => reverse(order, 'partial')],
      ['dispute', (order) => reverse(order, 'dispute')],
    ];
    for (const format of FORMATS) {
      for (const [index, [label, arrive]] of arrivals.entries()) {
        const where = `${format}/${label}`;
        const id = `ord_backoff_${format}_${index}`;
        const order = startable(id, format);
        await persistOrder(order);
        let heldRaw = '';
        const work = worker({
          story: (call) => { if (call === 1) throw new Error('synthetic_provider_failure'); },
          sleep: async (call) => {
            if (call !== 1) return;
            await arrive(order);
            heldRaw = store.raw(id);
          },
        });
        await triggerFulfillment(id, work.deps);
        assert.deepEqual(work.sleeps, [5000], `${where}: the first backoff was reached`);
        assert.deepEqual(work.calls, { ...NO_WORK, story: 1 }, `${where}: no second attempt`);
        assert.ok(heldRaw);
        assert.equal(store.raw(id), heldRaw, `${where}: record byte-identical`);
        assert.ok((await getOrder(id))?.fulfillmentKickoffId, `${where}: claim evidence retained`);
      }
    }
  }, { emailKey: true });
});

test('control: without a hold the second attempt runs once and publishes', async () => {
  await withStore(async () => {
    for (const format of FORMATS) {
      const id = `ord_backoff_control_${format}`;
      await persistOrder(startable(id, format));
      const work = worker({
        story: (call) => { if (call === 1) throw new Error('synthetic_provider_failure'); },
        sleep: () => patchOrder(id, { queueStatusNote: 'synthetic note' }),
      });
      const result = await triggerFulfillment(id, work.deps);
      assert.deepEqual(result, { status: 'started' });
      const print = format === 'classic';
      assert.deepEqual(work.calls, {
        story: 2, images: 1, pdf: 1, interior: print ? 1 : 0, upload: print ? 2 : 1, print: 0,
      }, format);
      const after = await getOrder(id);
      assert.ok(after?.proofVersion);
      assert.equal(after.storyArtifactUrl, `https://example.invalid/${id}/proofs/${after.proofVersion}.pdf`);
      assert.equal(after.queueStatusNote, 'synthetic note');
      assert.equal(after.fulfillmentKickoffId ?? null, null);
    }
  });
});

// Settlement

test('evidence arriving in the final attempt is not overwritten by a generic failure', async () => {
  await withStore(async (store) => {
    for (const [index, [label, evidence]] of RACE_HOLDS.entries()) {
      const id = `ord_exhaust_${index}`;
      await persistOrder(startable(id));
      let heldRaw = '';
      const work = worker({
        story: async (call) => {
          if (call === MAX_RETRIES) {
            await patchOrder(id, evidence);
            heldRaw = store.raw(id);
          }
          throw new Error('synthetic_provider_failure');
        },
      });
      await triggerFulfillment(id, work.deps);
      assert.deepEqual(work.calls, { ...NO_WORK, story: MAX_RETRIES }, label);
      assert.ok(heldRaw);
      assert.equal(store.raw(id), heldRaw, `${label}: state, claim and evidence byte-identical`);
    }
  }, { emailKey: true });
});

test('evidence arriving after the last upload blocks publication, retry and email', async () => {
  await withStore(async (store) => {
    for (const format of FORMATS) {
      const lastUpload = format === 'digital' ? 1 : 2;
      for (const [index, [label, evidence]] of RACE_HOLDS.entries()) {
        const where = `${format}/${label}`;
        const id = `ord_publish_${format}_${index}`;
        await persistOrder(startable(id, format));
        let heldRaw = '';
        const work = worker({
          upload: async (call) => {
            if (call !== lastUpload) return;
            await patchOrder(id, evidence);
            heldRaw = store.raw(id);
          },
        });
        await triggerFulfillment(id, work.deps);
        assert.equal(work.calls.story, 1, `${where}: no retry`);
        assert.equal(work.calls.upload, lastUpload, where);
        assert.equal(work.calls.print, 0, where);
        assert.ok(heldRaw);
        assert.equal(store.raw(id), heldRaw, `${where}: record byte-identical`);
        assert.equal((await getOrder(id))?.storyArtifactUrl ?? null, null, `${where}: nothing published`);
      }
    }
  }, { emailKey: true });
});

test('control: a first print submission still posts once, binds its job and is then held', async () => {
  await withStore(async (store) => {
    const id = 'ord_first_print';
    const order = retryable(id, 'classic', {
      fulfillmentStatus: 'proof_ready',
      fulfillmentLastError: null,
      status: 'preview_ready',
      storyArtifactUrl: 'https://example.invalid/proof.pdf',
      printInteriorArtifactUrl: 'https://example.invalid/interior.pdf',
      printInteriorMd5: 'synthetic-interior-md5',
      printInteriorPageCount: 32,
      printInteriorProofVersion: 'pv_first',
      printTitle: 'Synthetic Story',
      proofApprovalToken: 'synthetic-approval-token',
      shippingAddress: {
        line1: '1 Example Way', line2: null, city: 'Springfield', state: 'IL', zip: '62701', country: 'US',
        name: 'Synthetic Parent', phone: '+12175550123',
      },
      reviewStatus: 'approved',
      pageArtifacts: padPageSet([]),
      proofVersion: 'pv_first',
      proofReviewedAt: T,
      proofReviewedVersion: 'pv_first',
    });
    await persistOrder({ ...order, proofSourceFingerprint: proofSourceFingerprint(order) });
    const work = worker();
    const approved = await approvePrintProof(id, 'synthetic-approval-token', {
      ...work.deps,
      calculateCoverDimensions: async () => ({ widthPt: 1200, heightPt: 650 }),
      buildPrintCoverPdf: () => Buffer.from('synthetic cover'),
    });
    assert.equal(approved.ok, true, approved.error);
    assert.equal(work.calls.print, 1);
    const after = await getOrder(id);
    assert.equal(after?.printJobId, 'synthetic-print-job');
    assert.equal(after?.status, 'print_in_production');
    assert.equal(after?.fulfillmentStatus, 'complete');
    assert.ok(after?.printSubmissionAttemptedAt);

    const raw = store.raw(id);
    let calls = 0;
    assert.equal(await prepareOrderForAdminFulfillmentRetry(id, () => { calls += 1; return true; }), null);
    assert.equal(calls, 0);
    assert.equal(store.raw(id), raw);
  });
});

// Sweep budget

test('a held older order never consumes the single sweep start', async () => {
  for (const [label, evidence] of HOLDS) {
    const held = startable('ord_sweep_held', 'digital', { paidAt: '2026-11-01T09:00:00.000Z', ...evidence });
    const control = startable('ord_sweep_control');
    const dispatched: string[] = [];
    const result = await runFulfillmentSweep({
      listOrders: async () => [held, control],
      triggerFulfillment: async (orderId): Promise<TriggerResult> => {
        dispatched.push(orderId);
        return { status: 'started' };
      },
      now: () => NOW_MS,
      graceMs: 15 * 60 * 1000,
      log: () => {},
      errorLog: () => {},
      maxStarts: 1,
    });
    assert.deepEqual(dispatched, [control.id], label);
    assert.deepEqual(result, { ok: true, scanned: 2, eligible: 1, started: 1, skipped: 0, failed: 0 }, label);
  }
});

test('the sweep reaches the later eligible order through the real kickoff exactly once', async () => {
  await withStore(async (store) => {
    for (const [index, [label, evidence]] of RACE_HOLDS.entries()) {
      const held = startable(`ord_sweep_real_held_${index}`, 'digital', evidence);
      const control = startable(`ord_sweep_real_control_${index}`);
      await persistOrder(held);
      await persistOrder(control);
      const heldRaw = store.raw(held.id);
      const work = worker();
      const listed = [await getOrder(held.id), await getOrder(control.id)] as OrderRecord[];
      const result = await runFulfillmentSweep({
        listOrders: async () => listed,
        triggerFulfillment: (orderId) => triggerFulfillment(orderId, work.deps),
        now: () => NOW_MS,
        graceMs: 15 * 60 * 1000,
        log: () => {},
        errorLog: () => {},
        maxStarts: 1,
      });
      assert.equal(result.started, 1, label);
      assert.equal(work.calls.story, 1, `${label}: one generation`);
      assert.equal(work.calls.print, 0, label);
      assert.equal(store.raw(held.id), heldRaw, `${label}: held record byte-identical`);
      assert.ok((await getOrder(control.id))?.storyArtifactUrl, `${label}: control was published`);
    }
  });
});
