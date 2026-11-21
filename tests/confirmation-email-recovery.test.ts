/*
 * Confirmation-email reliability.
 *
 * Incident: a real order was durably marked paid, the webhook returned 200, and
 * neither deferred scheduler (`setImmediate` / `after()`) ever entered the send
 * path. No Resend message existed and `confirmationEmailSentAt` plus every
 * resend-claim field was null. Nothing in the repo would ever have retried it.
 *
 * These tests pin the durable recovery path: authoritative enumeration, exact
 * eligibility, a crash-safe claim with a bounded reclaim window, and a
 * deterministic provider identity so every retry converges on one confirmation.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  __resetOrderStoreAdapterFactoryForTests,
  createOrderRecord,
  getOrderAuthoritative,
  persistOrder,
  readOrderVersionedInNamespace,
  withOrderTransaction,
  withOrderTransactionInNamespace,
  type OrderRecord,
} from '../src/lib/orders.ts';
import {
  CONFIRMATION_EMAIL_CLAIM_STALE_MS,
  claimConfirmationEmail,
  deliverOrderConfirmationEmail,
  evaluateConfirmationEmailClaimability,
  recordConfirmationEmailReceipt,
  releaseConfirmationEmailClaim,
  type OrderTransactImpl,
} from '../src/lib/confirmation-email-delivery.ts';
import {
  CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT,
  CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT_MS,
  CONFIRMATION_EMAIL_SWEEP_MAX_DELIVERIES,
  buildDefaultConfirmationEmailSweepDeps,
  evaluateConfirmationEmailSweepEligibility,
  runConfirmationEmailSweep,
  type ConfirmationEmailSweepDeps,
} from '../src/lib/confirmation-email-sweep.ts';
import {
  GET as getConfirmationEmailSweepRoute,
  __resetConfirmationEmailSweepRouteDepsForTests,
  __setConfirmationEmailSweepRouteDepsForTests,
} from '../src/app/api/cron/confirmation-email-sweep/route.ts';
import {
  buildOrderConfirmationIdempotencyKey,
  sendOrderConfirmationEmail,
} from '../src/lib/order-email.ts';

const NOW_MS = Date.parse('2026-09-21T18:00:00.000Z');
const ACTIVATION_MS = CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT_MS;
const BUYER_EMAIL = 'buyer@example.com';
const CHILD_NAME = 'Luna';

function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

const LOCAL_STORE_PREFIX = path.join(os.tmpdir(), 'hsb-confirmation-email-');

/** The fresh mkdtemp root of the localStore currently running, and only that. */
let OWNED_LOCAL_STORE_ROOT: string | null = null;

function localStore<T>(fn: () => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(LOCAL_STORE_PREFIX);
  return withEnv(
    {
      HSB_REQUIRE_DURABLE_PERSISTENCE: 'false',
      BLOB_READ_WRITE_TOKEN: undefined,
      HSB_ORDER_STORE_DIR: dir,
      VERCEL: undefined,
      NODE_ENV: 'development',
    },
    async () => {
      const outer = OWNED_LOCAL_STORE_ROOT;
      OWNED_LOCAL_STORE_ROOT = dir;
      try {
        return await fn();
      } finally {
        OWNED_LOCAL_STORE_ROOT = outer;
      }
    },
  ).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** True when a record carries any confirmation history R7 forbids on a create. */
function carriesConfirmationHistory(order: OrderRecord): boolean {
  const record = order as unknown as Record<string, unknown>;
  const present = (key: string) => record[key] !== undefined && record[key] !== null;
  return [
    'confirmationEmailState',
    'confirmationEmailSentAt',
    'confirmationEmailAcceptedAt',
    'confirmationEmailProviderMessageId',
    'confirmationEmailFirstDispatchIntentAt',
    'confirmationEmailFrom',
    'confirmationEmailIdempotencyKey',
    'confirmationEmailRequestBinding',
    'confirmationEmailDispatchLedger',
  ].some(present)
    || (Array.isArray(record.auditEvents)
      && (record.auditEvents as Array<{ type?: unknown }>).some((event) => typeof event?.type === 'string' && event.type.startsWith('confirmation_')));
}

/**
 * SYNTHETIC HISTORICAL fixture. History foundation R7 correctly refuses to
 * CREATE a record that already carries confirmation history, but these tests
 * exercise readers of records that exist with history (pre-foundation or
 * earlier lifecycle writes). Such a record is seeded as raw stored bytes in the
 * active owned local store — never through a writer, never as a bypass for a
 * write under test. Guards:
 *  - only inside the localStore that created this exact fresh mkdtemp root,
 *    with that root as the active store dir, no blob token and no durable mode;
 *  - only for a record that really carries history (empty history must use
 *    the real persistOrder);
 *  - path derived like the local adapter: pathname `orders/<id>.json`
 *    (under the captured namespace) maps to `<root>/<basename>`; no escape;
 *  - create-only ('wx'), exact readback, and the authoritative reader must
 *    return the complete record before any handler runs.
 */
async function seedSyntheticHistoricalOrder(order: OrderRecord): Promise<void> {
  const root = OWNED_LOCAL_STORE_ROOT;
  assert.ok(root !== null, 'historical seeding only inside an active localStore');
  assert.ok(root.startsWith(LOCAL_STORE_PREFIX), 'the root is this file\'s fresh mkdtemp root');
  assert.equal(process.env.HSB_ORDER_STORE_DIR, root, 'the active store dir is the owned root');
  assert.equal(process.env.BLOB_READ_WRITE_TOKEN, undefined, 'no blob store');
  assert.equal(process.env.HSB_REQUIRE_DURABLE_PERSISTENCE, 'false');
  assert.ok(carriesConfirmationHistory(order), `${order.id}: empty-history records must use the real persistOrder`);
  assert.match(order.id, /^ord_[a-z0-9_]+$/, 'a synthetic order id with no path characters');
  const namespace = process.env.HSB_BLOB_NAMESPACE ?? '';
  assert.match(namespace, /^[a-z0-9-]*$/, 'a valid captured namespace');
  const pathname = `${namespace ? `${namespace}/` : ''}orders/${order.id}.json`;
  const basename = pathname.slice(pathname.lastIndexOf('/') + 1);
  assert.equal(basename, `${order.id}.json`);
  const file = path.join(root, basename);
  assert.equal(path.dirname(file), root, 'no path escape');
  // A real pre-existing historical record has no in-process recent-commit
  // entry. The real writer evicts the id's entry when it creates a record;
  // a raw seed cannot, so start from the fresh-process cache state with the
  // module's existing reset export (this file installs no adapter override).
  __resetOrderStoreAdapterFactoryForTests();
  // Exactly the bytes the real writer would serialize for this record.
  const body = JSON.stringify(order, null, 2);
  writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' });
  assert.equal(readFileSync(file, 'utf8'), body, 'exact raw readback');
  const authoritative = await getOrderAuthoritative(order.id);
  assert.ok(authoritative !== null, `${order.id}: the authoritative reader must see the seeded record`);
  assert.equal(JSON.stringify(authoritative, null, 2), body, `${order.id}: authoritative readback is the complete record`);
  assert.equal(process.env.HSB_BLOB_NAMESPACE ?? '', namespace, 'namespace unchanged');
}

/** Seed one PA-2/PA-3 record: real persistOrder for empty history, the historical fixture otherwise. */
async function seedForDisposition(order: OrderRecord): Promise<void> {
  if (carriesConfirmationHistory(order)) await seedSyntheticHistoricalOrder(order);
  else await persistOrder(order);
}

function makePaidOrder(
  id: string,
  overrides: Partial<OrderRecord> = {},
  nowMs = NOW_MS,
): OrderRecord {
  return {
    ...createOrderRecord(
      { childName: CHILD_NAME, bookFormat: 'digital', email: BUYER_EMAIL },
      { id, now: new Date(nowMs - 60 * 60 * 1000).toISOString() },
    ),
    paymentStatus: 'paid' as const,
    paidAt: new Date(nowMs - 30 * 60 * 1000).toISOString(),
    stripeSessionId: `cs_test_${id}`,
    ...overrides,
  } as OrderRecord;
}

function acceptedSend(id = 'msg_accepted') {
  return async () => ({ skipped: false as const, id });
}

/** Renders whatever a log sink was handed, including the parts of an Error that
 *  `JSON.stringify` would silently drop. */
function renderLogArg(value: unknown): string {
  if (value instanceof Error) return `${value.name}|${value.message}|${value.stack ?? ''}`;
  if (typeof value === 'object' && value !== null) {
    return `${JSON.stringify(value)}|${Object.values(value).map(String).join('|')}`;
  }
  return String(value);
}

test.afterEach(() => {
  __resetConfirmationEmailSweepRouteDepsForTests();
});

// ── The incident ────────────────────────────────────────────────────────────

test('the sweep delivers and records a paid order whose confirmation email was never scheduled', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_incident'));
    const sent: string[] = [];

    const result = await runConfirmationEmailSweep({
      listOrders: async () => {
        const order = await getOrderAuthoritative('ord_incident');
        return order ? [order] : [];
      },
      deliver: (orderId) => deliverOrderConfirmationEmail(orderId, {
        send: async (order) => { sent.push(order.id); return { skipped: false as const, id: 'msg_incident' }; },
        now: () => NOW_MS,
      }),
      now: () => NOW_MS,
      graceMs: 15 * 60 * 1000,
      claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
      activationPaidAtMs: ACTIVATION_MS,
      log: () => {},
      errorLog: () => {},
    });

    assert.deepEqual(sent, ['ord_incident']);
    assert.equal(result.ok, true);
    assert.equal(result.eligible, 1);
    assert.equal(result.sent, 1);

    const stored = await getOrderAuthoritative('ord_incident');
    assert.ok(stored?.confirmationEmailSentAt, 'the durable receipt must be recorded');
    assert.equal(stored?.emailResendClaimId ?? null, null, 'the claim must be released');
    assert.equal(stored?.emailResendClaimKind ?? null, null);
    assert.equal(stored?.emailResendClaimAt ?? null, null);
  });
});

test('a second sweep pass over an already-confirmed order sends nothing', async () => {
  await localStore(async () => {
    await seedSyntheticHistoricalOrder(makePaidOrder('ord_already', {
      confirmationEmailSentAt: '2026-09-21T17:00:00.000Z',
    }));
    let sends = 0;

    const outcome = await deliverOrderConfirmationEmail('ord_already', {
      send: async () => { sends += 1; return { skipped: false as const, id: 'must-not-send' }; },
      now: () => NOW_MS,
    });

    assert.equal(sends, 0);
    assert.deepEqual(outcome, { status: 'blocked', reason: 'already_sent' });
  });
});

// ── Exact, fail-closed eligibility ──────────────────────────────────────────

test('sweep eligibility admits only paid, unrefunded, unconfirmed, unclaimed orders past the grace window', () => {
  const cfg = {
    nowMs: NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
  };

  assert.equal(
    evaluateConfirmationEmailSweepEligibility(makePaidOrder('eligible'), cfg).eligible,
    true,
  );

  const ineligible: Array<[string, OrderRecord]> = [
    ['pending', makePaidOrder('pending', { paymentStatus: 'pending' })],
    ['failed', makePaidOrder('failed', { paymentStatus: 'failed' })],
    ['refunded-status', makePaidOrder('refunded_status', { paymentStatus: 'refunded' })],
    ['refunded-at', makePaidOrder('refunded_at', { refundedAt: '2026-09-21T17:50:00.000Z' })],
    ['stripe-refund', makePaidOrder('stripe_refund', { stripeRefundId: 're_123' })],
    ['refund-claim', makePaidOrder('refund_claim', { refundClaimId: 'rc_123' })],
    ['already-sent', makePaidOrder('already_sent', { confirmationEmailSentAt: '2026-09-21T17:00:00.000Z' })],
    ['missing-paidat', makePaidOrder('missing_paidat', { paidAt: null })],
    ['invalid-paidat', makePaidOrder('invalid_paidat', { paidAt: 'not-a-date' })],
    ['future-paidat', makePaidOrder('future_paidat', { paidAt: new Date(NOW_MS + 60_000).toISOString() })],
    ['below-grace', makePaidOrder('below_grace', { paidAt: new Date(NOW_MS - 60_000).toISOString() })],
    ['fresh-claim', makePaidOrder('fresh_claim', {
      emailResendClaimId: 'claim-live',
      emailResendClaimKind: 'order_confirmation',
      emailResendClaimAt: new Date(NOW_MS - 60_000).toISOString(),
    })],
    ['other-kind-claim', makePaidOrder('other_kind', {
      emailResendClaimId: 'claim-proof',
      emailResendClaimKind: 'proof_ready',
      emailResendClaimAt: new Date(NOW_MS - 10 * 60 * 60 * 1000).toISOString(),
    })],
    ['unbounded-claim', makePaidOrder('unbounded_claim', {
      emailResendClaimId: 'claim-no-timestamp',
      emailResendClaimKind: 'order_confirmation',
      emailResendClaimAt: null,
    })],
    ['unparsable-claim-at', makePaidOrder('unparsable_claim', {
      emailResendClaimId: 'claim-bad-timestamp',
      emailResendClaimKind: 'order_confirmation',
      emailResendClaimAt: 'not-a-date',
    })],
  ];

  for (const [label, order] of ineligible) {
    assert.equal(
      evaluateConfirmationEmailSweepEligibility(order, cfg).eligible,
      false,
      `expected ${label} to be ineligible`,
    );
  }

  assert.equal(
    evaluateConfirmationEmailSweepEligibility(makePaidOrder('stale_claim', {
      emailResendClaimId: 'claim-stale',
      emailResendClaimKind: 'order_confirmation',
      emailResendClaimAt: new Date(NOW_MS - CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000).toISOString(),
    }), cfg).eligible,
    true,
    'an own-kind claim past the bounded window is reclaimable',
  );
});

// ── The fixed activation floor ──────────────────────────────────────────────

test('the activation floor is a fixed instant, not a moving max-age', () => {
  // A moving window would abandon a future incident once it aged out. This is
  // the instant the recovery path went in; everything paid before it is the
  // operator's business, not this sweep's.
  assert.equal(CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT, '2026-09-21T12:48:51.665Z');
  assert.equal(ACTIVATION_MS, Date.parse('2026-09-21T12:48:51.665Z'));
  assert.equal(buildDefaultConfirmationEmailSweepDeps().activationPaidAtMs, ACTIVATION_MS);
});

test('the activation floor admits the boundary instant and refuses everything before it', () => {
  const graceMs = 15 * 60 * 1000;
  const verdictFor = (paidAtMs: number, nowMs: number) => evaluateConfirmationEmailSweepEligibility(
    makePaidOrder('ord_boundary', { paidAt: new Date(paidAtMs).toISOString() }),
    { nowMs, graceMs, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS, activationPaidAtMs: ACTIVATION_MS },
  );
  const wellAfter = ACTIVATION_MS + 24 * 60 * 60 * 1000;

  const justBefore = verdictFor(ACTIVATION_MS - 1, wellAfter);
  assert.equal(justBefore.eligible, false);
  assert.equal(justBefore.eligible === false && justBefore.reason, 'before_activation');
  assert.equal(verdictFor(ACTIVATION_MS, wellAfter).eligible, true, 'the boundary instant itself is in scope');
  assert.equal(verdictFor(ACTIVATION_MS + 1, wellAfter).eligible, true);

  // Grace still applies at and after the floor.
  assert.equal(verdictFor(ACTIVATION_MS, ACTIVATION_MS + graceMs - 1).eligible, false);
  assert.equal(verdictFor(ACTIVATION_MS, ACTIVATION_MS + graceMs).eligible, true);

  // No amount of elapsed time ever brings a historical order into scope.
  const historical = Date.parse('2026-05-01T00:00:00.000Z');
  assert.equal(verdictFor(historical, wellAfter).eligible, false);
  assert.equal(verdictFor(historical, wellAfter + 365 * 24 * 60 * 60 * 1000).eligible, false);
});

test('a sweep run never delivers to an order paid before the activation floor', async () => {
  let delivered = 0;
  const result = await runConfirmationEmailSweep({
    listOrders: async () => [
      makePaidOrder('ord_historical', { paidAt: new Date(ACTIVATION_MS - 1).toISOString() }),
    ],
    deliver: async () => { delivered += 1; return { status: 'sent' }; },
    now: () => NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: () => {},
    errorLog: () => {},
  });

  assert.equal(delivered, 0);
  assert.equal(result.eligible, 0);
  assert.equal(result.sent, 0);
  assert.equal(result.scanned, 1);
});

test('the delivery claim re-checks eligibility against the authoritative record, not the enumerated snapshot', async () => {
  await localStore(async () => {
    // The sweep saw an eligible order; by the time delivery runs it is refunded.
    await persistOrder(makePaidOrder('ord_raced_refund', {
      refundedAt: '2026-09-21T17:59:00.000Z',
    }));
    let sends = 0;

    const outcome = await deliverOrderConfirmationEmail('ord_raced_refund', {
      send: async () => { sends += 1; return { skipped: false as const, id: 'must-not-send' }; },
      now: () => NOW_MS,
    });

    assert.equal(sends, 0);
    assert.deepEqual(outcome, { status: 'blocked', reason: 'refunded' });
  });
});

test('delivery for an order that is not in the durable store fails closed', async () => {
  await localStore(async () => {
    let sends = 0;
    const outcome = await deliverOrderConfirmationEmail('ord_missing', {
      send: async () => { sends += 1; return { skipped: false as const, id: 'must-not-send' }; },
      now: () => NOW_MS,
    });
    assert.equal(sends, 0);
    assert.deepEqual(outcome, { status: 'blocked', reason: 'order_not_found' });
  });
});

// ── Claim semantics: crash-safe, bounded, never steals a live claim ──────────

test('a transient send failure releases the claim so the next sweep pass can retry', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_transient'));

    const failed = await deliverOrderConfirmationEmail('ord_transient', {
      send: async () => { throw new Error('resend 503'); },
      now: () => NOW_MS,
    });
    assert.equal(failed.status, 'failed');

    const stranded = await getOrderAuthoritative('ord_transient');
    assert.equal(stranded?.emailResendClaimId ?? null, null, 'a failed send must not strand the claim');
    assert.equal(stranded?.confirmationEmailSentAt ?? null, null);

    const retried = await deliverOrderConfirmationEmail('ord_transient', {
      send: acceptedSend('msg_retry'),
      now: () => NOW_MS,
    });
    assert.deepEqual(retried, { status: 'sent' });
    const recovered = await getOrderAuthoritative('ord_transient');
    assert.ok(recovered?.confirmationEmailSentAt);
  });
});

test('a skipped send releases the claim and does not record a receipt', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_skipped'));

    const outcome = await deliverOrderConfirmationEmail('ord_skipped', {
      send: async () => ({ skipped: true as const, reason: 'missing_resend_api_key' }),
      now: () => NOW_MS,
    });

    assert.deepEqual(outcome, { status: 'skipped', reason: 'missing_resend_api_key' });
    const stored = await getOrderAuthoritative('ord_skipped');
    assert.equal(stored?.emailResendClaimId ?? null, null);
    assert.equal(stored?.confirmationEmailSentAt ?? null, null);
  });
});

test('a claim abandoned by a crashed worker is reclaimed only after the bounded window', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_crashed'));

    // Worker A claims, then the process dies before sending.
    const claimed = await claimConfirmationEmail('ord_crashed', 'claim-a', { now: () => NOW_MS });
    assert.equal(claimed.ok, true);

    let sends = 0;
    const tooEarly = await deliverOrderConfirmationEmail('ord_crashed', {
      send: async () => { sends += 1; return { skipped: false as const, id: 'must-not-send' }; },
      now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000,
    });
    assert.deepEqual(tooEarly, { status: 'blocked', reason: 'claim_active' });
    assert.equal(sends, 0);
    assert.equal((await getOrderAuthoritative('ord_crashed'))?.emailResendClaimId, 'claim-a');

    const afterWindow = await deliverOrderConfirmationEmail('ord_crashed', {
      send: acceptedSend('msg_reclaimed'),
      now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS + 1_000,
    });
    assert.deepEqual(afterWindow, { status: 'sent' });
    const stored = await getOrderAuthoritative('ord_crashed');
    assert.ok(stored?.confirmationEmailSentAt);
    assert.equal(stored?.emailResendClaimId ?? null, null);
  });
});

test('a claim held by another email flow is never reclaimed by the confirmation sweep', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_other_kind', {
      emailResendClaimId: 'claim-proof-ready',
      emailResendClaimKind: 'proof_ready',
      emailResendClaimAt: new Date(NOW_MS - 10 * 60 * 60 * 1000).toISOString(),
    }));
    let sends = 0;

    const outcome = await deliverOrderConfirmationEmail('ord_other_kind', {
      send: async () => { sends += 1; return { skipped: false as const, id: 'must-not-send' }; },
      now: () => NOW_MS,
    });

    assert.equal(sends, 0);
    assert.deepEqual(outcome, { status: 'blocked', reason: 'claim_other_kind' });
    assert.equal((await getOrderAuthoritative('ord_other_kind'))?.emailResendClaimId, 'claim-proof-ready');
  });
});

test('release and receipt never touch a claim owned by a different worker', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_foreign_claim'));
    const claimed = await claimConfirmationEmail('ord_foreign_claim', 'claim-live', { now: () => NOW_MS });
    assert.equal(claimed.ok, true);

    assert.equal(await releaseConfirmationEmailClaim('ord_foreign_claim', 'claim-other'), false);
    assert.equal(await recordConfirmationEmailReceipt('ord_foreign_claim', 'claim-other'), false);

    const stored = await getOrderAuthoritative('ord_foreign_claim');
    assert.equal(stored?.emailResendClaimId, 'claim-live');
    assert.equal(stored?.confirmationEmailSentAt ?? null, null);

    assert.equal(await releaseConfirmationEmailClaim('ord_foreign_claim', 'claim-live'), true);
    assert.equal((await getOrderAuthoritative('ord_foreign_claim'))?.emailResendClaimId ?? null, null);
  });
});

test('claimability is a pure, fail-closed predicate over the authoritative record', () => {
  const cfg = { nowMs: NOW_MS, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS };
  assert.equal(evaluateConfirmationEmailClaimability(makePaidOrder('ok'), cfg), null);
  assert.equal(
    evaluateConfirmationEmailClaimability(makePaidOrder('p', { paymentStatus: 'pending' }), cfg),
    'not_paid',
  );
  assert.equal(
    evaluateConfirmationEmailClaimability(makePaidOrder('r', { stripeRefundId: 're_1' }), cfg),
    'refunded',
  );
  assert.equal(
    evaluateConfirmationEmailClaimability(
      makePaidOrder('s', { confirmationEmailSentAt: '2026-09-21T10:00:00.000Z' }),
      cfg,
    ),
    'already_sent',
  );
});

// ── Convergence: one provider identity, one receipt ──────────────────────────

test('concurrent deliveries for one order converge to a single send and a single receipt', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_concurrent'));
    let sends = 0;
    let releaseSend!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSend = resolve; });

    const send = async () => {
      sends += 1;
      await gate;
      return { skipped: false as const, id: 'msg_concurrent' };
    };

    const first = deliverOrderConfirmationEmail('ord_concurrent', { send, now: () => NOW_MS });
    const second = deliverOrderConfirmationEmail('ord_concurrent', { send, now: () => NOW_MS });
    await new Promise((resolve) => setImmediate(resolve));
    releaseSend();

    const outcomes = await Promise.all([first, second]);
    const statuses = outcomes.map((outcome) => outcome.status).sort();

    assert.equal(sends, 1, 'exactly one provider acceptance');
    assert.deepEqual(statuses, ['blocked', 'sent']);
    const stored = await getOrderAuthoritative('ord_concurrent');
    assert.ok(stored?.confirmationEmailSentAt);
    assert.equal(stored?.emailResendClaimId ?? null, null);
  });
});

test('a receipt write lost after provider acceptance retries under the same idempotency identity', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_ambiguous'));
    const keys: string[] = [];

    // Worker A: Resend accepted the message, then the process died before the
    // receipt write. The claim is left behind with nothing to show for it.
    const claimed = await claimConfirmationEmail('ord_ambiguous', 'claim-lost', { now: () => NOW_MS });
    assert.equal(claimed.ok, true);
    if (claimed.ok) keys.push(buildOrderConfirmationIdempotencyKey(claimed.order));

    const recovered = await deliverOrderConfirmationEmail('ord_ambiguous', {
      send: async (order) => {
        keys.push(buildOrderConfirmationIdempotencyKey(order));
        return { skipped: false as const, id: 'msg_ambiguous' };
      },
      now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS + 1_000,
    });

    assert.deepEqual(recovered, { status: 'sent' });
    assert.deepEqual(keys[0], keys[1], 'the retry must reuse the first attempt\'s provider identity');
    const stored = await getOrderAuthoritative('ord_ambiguous');
    assert.ok(stored?.confirmationEmailSentAt);
    assert.equal(stored?.emailResendClaimId ?? null, null);
  });
});

test('a receipt write that lost its claim to another worker is not reported as sent', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_claim_stolen'));

    const outcome = await deliverOrderConfirmationEmail('ord_claim_stolen', {
      send: async () => {
        // A replacement claim lands while this send is in flight.
        await withOrderTransaction('ord_claim_stolen', (latest) => {
          const replacement: OrderRecord = {
            ...latest,
            emailResendClaimId: 'claim-replacement',
            emailResendClaimKind: 'order_confirmation',
            emailResendClaimAt: new Date(NOW_MS).toISOString(),
          };
          return { commit: replacement, result: replacement };
        });
        return { skipped: false as const, id: 'msg_fenced' };
      },
      now: () => NOW_MS,
    });

    assert.deepEqual(outcome, { status: 'receipt_unrecorded', reason: 'claim_lost' });
    const stored = await getOrderAuthoritative('ord_claim_stolen');
    assert.equal(stored?.emailResendClaimId, 'claim-replacement', 'the live claim is untouched');
    assert.equal(stored?.confirmationEmailSentAt ?? null, null);
  });
});

test('the sweep counts an unrecorded receipt as a visible failure, never as sent', async () => {
  const lines: string[] = [];
  const result = await runConfirmationEmailSweep({
    listOrders: async () => [makePaidOrder('ord_unrecorded')],
    deliver: async () => ({ status: 'receipt_unrecorded', reason: 'write_failed' }),
    now: () => NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: (line) => lines.push(line),
    errorLog: (line) => lines.push(line),
    maxDeliveries: 5,
  });

  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.ok, false, 'an unrecorded receipt must make the sweep fail visibly');
  assert.ok(lines.some((line) => line.includes('ord_unrecorded')));
});

test('a provider failure carrying customer PII never reaches either log sink argument', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_pii_error'));
    const sink: unknown[] = [];

    const outcome = await deliverOrderConfirmationEmail('ord_pii_error', {
      send: async () => {
        throw new Error(`Resend rejected ${BUYER_EMAIL} for child ${CHILD_NAME}`);
      },
      now: () => NOW_MS,
      log: (...args: unknown[]) => { sink.push(...args); },
      errorLog: (...args: unknown[]) => { sink.push(...args); },
    });

    assert.equal(outcome.status, 'failed');
    assert.ok(
      sink.every((arg) => typeof arg === 'string'),
      'the confirmation log boundary must hand its sinks strings only — never a raw error object',
    );
    const haystack = `${sink.map(renderLogArg).join('\n')}\n${JSON.stringify(outcome)}`;
    assert.doesNotMatch(haystack, /buyer@example\.com/);
    assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
    assert.doesNotMatch(haystack, /@/);
    assert.match(haystack, /ord_pii_error/, 'the opaque order handle is still logged');
  });
});

test('a sweep delivery that throws with PII in its message is logged by classification only', async () => {
  const sink: unknown[] = [];
  const result = await runConfirmationEmailSweep({
    listOrders: async () => [makePaidOrder('ord_pii_throw')],
    deliver: async () => { throw new Error(`upstream said ${BUYER_EMAIL} / ${CHILD_NAME}`); },
    now: () => NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: (...args: unknown[]) => { sink.push(...args); },
    errorLog: (...args: unknown[]) => { sink.push(...args); },
    maxDeliveries: 5,
  });

  assert.equal(result.failed, 1);
  assert.ok(sink.every((arg) => typeof arg === 'string'), 'the sweep must not hand a raw error to its sink');
  const haystack = `${sink.map(renderLogArg).join('\n')}\n${JSON.stringify(result)}`;
  assert.doesNotMatch(haystack, /buyer@example\.com/);
  assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
  assert.doesNotMatch(haystack, /@/);
});

test('a receipt write that throws releases our own claim so the retry is immediate', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_receipt_release'));
    const keys: string[] = [];
    let transactions = 0;

    // Claim commits; the receipt commit throws; the release that follows works.
    const transact: OrderTransactImpl = (orderId, mutate, opts) => {
      transactions += 1;
      if (transactions === 2) return Promise.reject(new Error('durable store unavailable'));
      return withOrderTransaction(orderId, mutate, opts);
    };

    const outcome = await deliverOrderConfirmationEmail('ord_receipt_release', {
      send: async (order) => {
        keys.push(buildOrderConfirmationIdempotencyKey(order));
        return { skipped: false as const, id: 'msg_release' };
      },
      transact,
      now: () => NOW_MS,
    });

    assert.deepEqual(outcome, { status: 'receipt_unrecorded', reason: 'write_failed' });
    const afterFailure = await getOrderAuthoritative('ord_receipt_release');
    assert.equal(afterFailure?.emailResendClaimId ?? null, null, 'our own claim must be released');
    assert.equal(afterFailure?.confirmationEmailSentAt ?? null, null, 'no receipt may be invented');

    // No stale window needed: the retry runs at the same instant and converges
    // on the identity the provider already accepted.
    const retried = await deliverOrderConfirmationEmail('ord_receipt_release', {
      send: async (order) => {
        keys.push(buildOrderConfirmationIdempotencyKey(order));
        return { skipped: false as const, id: 'msg_release' };
      },
      now: () => NOW_MS,
    });
    assert.deepEqual(retried, { status: 'sent' });
    assert.deepEqual(keys[0], keys[1]);
    assert.ok((await getOrderAuthoritative('ord_receipt_release'))?.confirmationEmailSentAt);
  });
});

test('a failed release after a failed receipt write retains the claim for the bounded window without leaking PII', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_release_fails'));
    const sink: unknown[] = [];
    let transactions = 0;

    // Receipt write AND the best-effort release both fail, quoting the buyer.
    const transact: OrderTransactImpl = (orderId, mutate, opts) => {
      transactions += 1;
      if (transactions === 2 || transactions === 3) {
        return Promise.reject(new Error(`store rejected ${BUYER_EMAIL} for ${CHILD_NAME}`));
      }
      return withOrderTransaction(orderId, mutate, opts);
    };

    const outcome = await deliverOrderConfirmationEmail('ord_release_fails', {
      send: acceptedSend('msg_retained'),
      transact,
      newClaimId: () => 'claim-retained',
      now: () => NOW_MS,
      log: (...args: unknown[]) => { sink.push(...args); },
      errorLog: (...args: unknown[]) => { sink.push(...args); },
    });

    assert.deepEqual(outcome, { status: 'receipt_unrecorded', reason: 'write_failed' });
    const retained = await getOrderAuthoritative('ord_release_fails');
    assert.equal(retained?.emailResendClaimId, 'claim-retained', 'the stale window is the fallback');
    assert.equal(retained?.confirmationEmailSentAt ?? null, null);

    assert.ok(sink.every((arg) => typeof arg === 'string'), 'no raw error may reach a log sink');
    const haystack = `${sink.map(renderLogArg).join('\n')}\n${JSON.stringify(outcome)}`;
    assert.doesNotMatch(haystack, /buyer@example\.com/);
    assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
    assert.doesNotMatch(haystack, /@/);

    // The bounded window is what recovers it.
    const early = await deliverOrderConfirmationEmail('ord_release_fails', {
      send: acceptedSend('must-not-send'),
      now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000,
    });
    assert.deepEqual(early, { status: 'blocked', reason: 'claim_active' });

    const reclaimed = await deliverOrderConfirmationEmail('ord_release_fails', {
      send: acceptedSend('msg_retained'),
      now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS + 1_000,
    });
    assert.deepEqual(reclaimed, { status: 'sent' });
  });
});

test('an arbitrary provider skip reason is narrowed to a fixed literal at the log boundary', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_skip_reason'));
    const sink: unknown[] = [];

    const outcome = await deliverOrderConfirmationEmail('ord_skip_reason', {
      send: async () => ({ skipped: true as const, reason: `no route for ${BUYER_EMAIL} (${CHILD_NAME})` }),
      now: () => NOW_MS,
      log: (...args: unknown[]) => { sink.push(...args); },
      errorLog: (...args: unknown[]) => { sink.push(...args); },
    });

    assert.deepEqual(outcome, { status: 'skipped', reason: 'unknown_skip_reason' });
    const haystack = `${sink.map(renderLogArg).join('\n')}\n${JSON.stringify(outcome)}`;
    assert.doesNotMatch(haystack, /buyer@example\.com/);
    assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
    assert.doesNotMatch(haystack, /@/);
    assert.equal((await getOrderAuthoritative('ord_skip_reason'))?.emailResendClaimId ?? null, null);
  });
});

test('the confirmation idempotency key is deterministic per order and carries no customer identifiers', async () => {
  const order = makePaidOrder('ord_keys');
  const key = buildOrderConfirmationIdempotencyKey(order);
  assert.equal(key, 'order-confirmation-ord_keys-primary-v1');

  // Neither the customer nor the sender configuration may move the identity.
  assert.equal(
    buildOrderConfirmationIdempotencyKey({
      ...order,
      email: 'someone-else@example.com',
      childName: 'Different',
      updatedAt: '2027-01-01T00:00:00.000Z',
    }),
    key,
    'the identity is order-scoped, not attempt-scoped',
  );
  assert.equal(
    await withEnv(
      { HSB_EMAIL_FROM: SENDER_ROTATED, HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK },
      () => buildOrderConfirmationIdempotencyKey(order),
    ),
    key,
  );
});

test('the confirmation path is off the shared sender fallback, and only the confirmation path', () => {
  const source = readFileSync(new URL('../src/lib/order-email.ts', import.meta.url), 'utf8');
  // Just this one function body — the declarations after it are the other
  // lifecycle senders, which deliberately still fall back.
  const start = source.indexOf('export async function sendOrderConfirmationEmail');
  assert.notEqual(start, -1, 'sendOrderConfirmationEmail must still exist');
  const end = source.indexOf('\nexport ', start + 1);
  assert.notEqual(end, -1, 'expected another export after the confirmation sender');
  const confirmation = source.slice(start, end);

  assert.doesNotMatch(
    confirmation,
    /sendWithFallback/,
    'a fallback changes `from`, and Resend refuses a changed body under an already-seen key',
  );
  assert.match(
    confirmation,
    /order\.confirmationEmailFrom/,
    'the send must read the frozen sender off the record',
  );
  assert.match(
    confirmation,
    /order\.confirmationEmailIdempotencyKey/,
    'and the frozen key off the record',
  );
  assert.doesNotMatch(
    confirmation,
    /getOrderSenderEmail\(\)|getFallbackSenderEmail\(\)/,
    'the confirmation send may never resolve a sender from the current environment',
  );

  // Scope containment: the other lifecycle senders keep their own two keys and
  // their existing verified-sender fallback.
  assert.match(source, /primaryIdempotencyKey: `\$\{options\.idempotencyKeyBase\}-primary`/);
  assert.match(source, /fallbackIdempotencyKey: `\$\{options\.idempotencyKeyBase\}-fallback`/);
  assert.ok(
    source.split('sendWithFallback(').length - 1 >= 4,
    'the other lifecycle emails must still route through sendWithFallback',
  );
});

// ── The persisted provider identity ─────────────────────────────────────────
//
// Resend rejects reuse of an idempotency key whose request body has changed, so
// the sender and the key are one indivisible identity. Sharing a key across a
// sender fallback makes the fallback permanently unusable; splitting the key by
// sender makes a configuration change a second way to accept the same email.
// The only safe answer is to choose the identity once, persist it durably
// beside the claim, and never move it automatically.

const SENDER_PRIMARY = 'Hero Story Books <support@herostorybooks.com>';
const SENDER_ROTATED = 'Hero Story Books <hello@herostorybooks.com>';
const SENDER_FALLBACK = 'Hero Story Books <onboarding@resend.dev>';

interface StubbedResendCall {
  body: Record<string, unknown>;
  idempotencyKey: string | null;
}

/** Drives the real Resend client over a stubbed transport so the request the
 *  provider would actually receive — `from` and `Idempotency-Key` — is
 *  observable, and so a second attempt is countable. */
function stubResendTransport(responses: Array<{ status: number; body: unknown }>) {
  const calls: StubbedResendCall[] = [];
  const original = globalThis.fetch;
  let index = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    let body: Record<string, unknown> = {};
    try {
      body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    calls.push({ body, idempotencyKey: headers.get('Idempotency-Key') });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** Claim once under a known sender configuration, then hand back the durable
 *  record so a later attempt can be driven against a different configuration. */
async function claimUnderSender(orderId: string, sender: string, claimId = 'claim-initial') {
  await persistOrder(makePaidOrder(orderId));
  const claimed = await withEnv(
    { HSB_EMAIL_FROM: sender, HSB_EMAIL_FROM_FALLBACK: undefined, EMAIL_FROM: undefined },
    () => claimConfirmationEmail(orderId, claimId, { now: () => NOW_MS }),
  );
  assert.equal(claimed.ok, true, 'the fixture claim must succeed');
  const stored = await getOrderAuthoritative(orderId);
  assert.ok(stored);
  return stored;
}

test('the initial confirmation claim durably persists exactly one sender and one provider key', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_identity_init'));

    const claimed = await withEnv(
      {
        HSB_EMAIL_FROM: SENDER_PRIMARY,
        HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
        EMAIL_FROM: undefined,
      },
      () => claimConfirmationEmail('ord_identity_init', 'claim-init', { now: () => NOW_MS }),
    );

    assert.equal(claimed.ok, true);
    if (!claimed.ok) return;
    assert.equal(
      claimed.order.confirmationEmailFrom,
      SENDER_PRIMARY,
      'the claim must freeze the PRIMARY configured sender — never the fallback',
    );
    assert.equal(
      claimed.order.confirmationEmailIdempotencyKey,
      'order-confirmation-ord_identity_init-primary-v1',
      'the key must be deterministic per order',
    );

    const stored = await getOrderAuthoritative('ord_identity_init');
    assert.equal(stored?.confirmationEmailFrom, SENDER_PRIMARY, 'the choice must be durable, not in-memory');
    assert.equal(stored?.confirmationEmailIdempotencyKey, 'order-confirmation-ord_identity_init-primary-v1');
  });
});

test('a retry after the configured sender changes reuses the originally persisted identity', async () => {
  await localStore(async () => {
    const claimedRecord = await claimUnderSender('ord_identity_retry', SENDER_PRIMARY, 'claim-dead');
    const originalFrom = claimedRecord.confirmationEmailFrom;
    const originalKey = claimedRecord.confirmationEmailIdempotencyKey;

    // The first worker died holding the claim. Meanwhile an operator rotated
    // HSB_EMAIL_FROM and added a fallback.
    const seen: Array<{ from?: string | null; key?: string | null }> = [];
    const outcome = await withEnv(
      {
        HSB_EMAIL_FROM: SENDER_ROTATED,
        HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
        EMAIL_FROM: undefined,
      },
      () => deliverOrderConfirmationEmail('ord_identity_retry', {
        send: async (order) => {
          seen.push({
            from: order.confirmationEmailFrom,
            key: order.confirmationEmailIdempotencyKey,
          });
          return { skipped: false as const, id: 'msg_identity_retry' };
        },
        newClaimId: () => 'claim-takeover',
        now: () => NOW_MS + CONFIRMATION_EMAIL_CLAIM_STALE_MS + 1_000,
      }),
    );

    assert.deepEqual(outcome, { status: 'sent' });
    assert.deepEqual(
      seen,
      [{ from: SENDER_PRIMARY, key: 'order-confirmation-ord_identity_retry-primary-v1' }],
      'the retry must present the identity the first attempt may already have used',
    );

    const stored = await getOrderAuthoritative('ord_identity_retry');
    assert.equal(stored?.confirmationEmailFrom, originalFrom, 'a stale-claim takeover must preserve the sender');
    assert.equal(stored?.confirmationEmailIdempotencyKey, originalKey, 'and the key');
  });
});

test('provider ambiguity plus a sender configuration change cannot open a second identity', async () => {
  await localStore(async () => {
    await persistOrder(makePaidOrder('ord_identity_ambiguous'));
    const presented: Array<string> = [];
    let transactions = 0;

    // Attempt 1 under the original sender: Resend accepts, the receipt write
    // fails, and the order is handed back with nothing durable to show for it.
    const transact: OrderTransactImpl = (orderId, mutate, opts) => {
      transactions += 1;
      if (transactions === 2) return Promise.reject(new Error('durable store unavailable'));
      return withOrderTransaction(orderId, mutate, opts);
    };

    const first = await withEnv(
      { HSB_EMAIL_FROM: SENDER_PRIMARY, HSB_EMAIL_FROM_FALLBACK: undefined, EMAIL_FROM: undefined },
      () => deliverOrderConfirmationEmail('ord_identity_ambiguous', {
        send: async (order) => {
          presented.push(`${order.confirmationEmailFrom}|${order.confirmationEmailIdempotencyKey}`);
          return { skipped: false as const, id: 'msg_ambiguous_identity' };
        },
        transact,
        now: () => NOW_MS,
      }),
    );
    assert.deepEqual(first, { status: 'receipt_unrecorded', reason: 'write_failed' });

    // Attempt 2 after the operator changed both env senders.
    const second = await withEnv(
      {
        HSB_EMAIL_FROM: SENDER_ROTATED,
        HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
        EMAIL_FROM: undefined,
      },
      () => deliverOrderConfirmationEmail('ord_identity_ambiguous', {
        send: async (order) => {
          presented.push(`${order.confirmationEmailFrom}|${order.confirmationEmailIdempotencyKey}`);
          return { skipped: false as const, id: 'msg_ambiguous_identity' };
        },
        now: () => NOW_MS,
      }),
    );
    assert.deepEqual(second, { status: 'sent' });

    assert.equal(presented.length, 2, 'both attempts reached the provider');
    assert.equal(
      new Set(presented).size,
      1,
      'two identities across an ambiguous acceptance is a duplicate confirmation in the buyer inbox',
    );
    assert.equal(presented[0], `${SENDER_PRIMARY}|order-confirmation-ord_identity_ambiguous-primary-v1`);
  });
});

test('a rejected sender is never rewritten automatically — the identity survives the failure', async () => {
  await localStore(async () => {
    const claimedRecord = await claimUnderSender('ord_identity_rejected', SENDER_PRIMARY, 'claim-reject');
    assert.equal(claimedRecord.confirmationEmailFrom, SENDER_PRIMARY);
    await releaseConfirmationEmailClaim('ord_identity_rejected', 'claim-reject', { now: () => NOW_MS });

    const failed = await withEnv(
      {
        HSB_EMAIL_FROM: SENDER_ROTATED,
        HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
        EMAIL_FROM: undefined,
      },
      () => deliverOrderConfirmationEmail('ord_identity_rejected', {
        send: async () => { throw new Error('sender not on a verified domain'); },
        now: () => NOW_MS,
        errorLog: () => {},
      }),
    );
    assert.equal(failed.status, 'failed');

    const stored = await getOrderAuthoritative('ord_identity_rejected');
    assert.equal(stored?.confirmationEmailFrom, claimedRecord.confirmationEmailFrom);
    assert.equal(stored?.confirmationEmailIdempotencyKey, claimedRecord.confirmationEmailIdempotencyKey);
    assert.equal(stored?.emailResendClaimId ?? null, null, 'the claim is still released for the next attempt');
    assert.equal(stored?.confirmationEmailSentAt ?? null, null);
  });
});

test('the confirmation send makes exactly one provider attempt and never falls back to another sender', async () => {
  await localStore(async () => {
    const order = await claimUnderSender('ord_identity_onecall', SENDER_PRIMARY, 'claim-onecall');

    const transport = stubResendTransport([{
      status: 403,
      body: {
        statusCode: 403,
        name: 'validation_error',
        message: 'The herostorybooks.com domain is not verified.',
      },
    }]);
    try {
      await withEnv(
        {
          HSB_RESEND_API_KEY: 're_test_stub',
          RESEND_API_KEY: undefined,
          // A fallback IS configured and the primary IS rejected as unverified:
          // the other lifecycle emails would retry under it. This one must not.
          HSB_EMAIL_FROM: SENDER_ROTATED,
          HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
          EMAIL_FROM: undefined,
        },
        () => assert.rejects(() => sendOrderConfirmationEmail(order)),
      );
    } finally {
      transport.restore();
    }

    assert.equal(transport.calls.length, 1, 'a sender fallback under a reused key is a permanent provider rejection');
    assert.equal(transport.calls[0]?.body.from, SENDER_PRIMARY, 'the persisted sender, not the configured one');
    assert.equal(transport.calls[0]?.idempotencyKey, order.confirmationEmailIdempotencyKey);
  });
});

test('the confirmation send presents the persisted identity verbatim on the accepted path', async () => {
  await localStore(async () => {
    const order = await claimUnderSender('ord_identity_accepted', SENDER_PRIMARY, 'claim-accepted');

    const transport = stubResendTransport([{ status: 200, body: { id: 'msg_provider_accepted' } }]);
    let result: Awaited<ReturnType<typeof sendOrderConfirmationEmail>>;
    try {
      result = await withEnv(
        {
          HSB_RESEND_API_KEY: 're_test_stub',
          RESEND_API_KEY: undefined,
          HSB_EMAIL_FROM: SENDER_ROTATED,
          HSB_EMAIL_FROM_FALLBACK: SENDER_FALLBACK,
          EMAIL_FROM: undefined,
        },
        () => sendOrderConfirmationEmail(order),
      );
    } finally {
      transport.restore();
    }

    assert.deepEqual(result, { skipped: false, id: 'msg_provider_accepted' });
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0]?.body.from, SENDER_PRIMARY);
    assert.equal(
      transport.calls[0]?.idempotencyKey,
      'order-confirmation-ord_identity_accepted-primary-v1',
      'the key travels with the sender that was frozen alongside it',
    );
  });
});

test('the confirmation send refuses to invent an identity for an unclaimed record', async () => {
  await localStore(async () => {
    const unclaimed = makePaidOrder('ord_identity_missing');
    const transport = stubResendTransport([{ status: 200, body: { id: 'must-not-send' } }]);
    try {
      await withEnv(
        {
          HSB_RESEND_API_KEY: 're_test_stub',
          RESEND_API_KEY: undefined,
          HSB_EMAIL_FROM: SENDER_PRIMARY,
          EMAIL_FROM: undefined,
        },
        () => assert.rejects(
          () => sendOrderConfirmationEmail(unclaimed),
          (error: Error) => {
            assert.equal(error.name, 'ConfirmationEmailIdentityError');
            return true;
          },
        ),
      );
    } finally {
      transport.restore();
    }
    assert.equal(transport.calls.length, 0, 'no identity means no provider call');
  });
});

test('a confirmation provider rejection never carries the recipient into its error', async () => {
  await localStore(async () => {
    const order = await claimUnderSender('ord_identity_pii', SENDER_PRIMARY, 'claim-pii');

    const transport = stubResendTransport([{
      status: 422,
      body: {
        statusCode: 422,
        name: 'validation_error',
        message: `Recipient ${BUYER_EMAIL} rejected while sending to ${CHILD_NAME}`,
      },
    }]);
    try {
      await withEnv(
        { HSB_RESEND_API_KEY: 're_test_stub', RESEND_API_KEY: undefined, EMAIL_FROM: undefined },
        () => assert.rejects(
          () => sendOrderConfirmationEmail(order),
          (error: Error) => {
            const haystack = renderLogArg(error);
            assert.doesNotMatch(haystack, /buyer@example\.com/);
            assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
            assert.doesNotMatch(haystack, /@/, 'no address of any kind may ride out on this path');
            assert.match(haystack, /422/, 'the bounded status code is still actionable');
            return true;
          },
        ),
      );
    } finally {
      transport.restore();
    }
  });
});

// ── Sweep behaviour ─────────────────────────────────────────────────────────

test('the sweep isolates per-order failures, bounds its work, and reports outcomes', async () => {
  const orders = [
    makePaidOrder('ord_a'),
    makePaidOrder('ord_b'),
    makePaidOrder('ord_c'),
    makePaidOrder('ord_confirmed', { confirmationEmailSentAt: '2026-09-21T10:00:00.000Z' }),
  ];
  const errors: string[] = [];
  const attempted: string[] = [];

  const deps: ConfirmationEmailSweepDeps = {
    listOrders: async () => orders,
    deliver: async (orderId) => {
      attempted.push(orderId);
      if (orderId === 'ord_b') throw new Error('boom');
      return { status: 'sent' };
    },
    now: () => NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: () => {},
    errorLog: (line) => errors.push(line),
    maxDeliveries: 2,
  };

  const result = await runConfirmationEmailSweep(deps);

  assert.equal(result.scanned, 4);
  assert.equal(result.eligible, 2, 'work is bounded per invocation');
  assert.deepEqual(attempted, ['ord_a', 'ord_b']);
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.ok, false);
  assert.equal(errors.length, 1);
});

test('sweep logs and results carry opaque handles only — never customer PII', async () => {
  const lines: string[] = [];
  const result = await runConfirmationEmailSweep({
    listOrders: async () => [
      makePaidOrder('ord_pii'),
      makePaidOrder('ord_pii_fail'),
    ],
    deliver: async (orderId) => {
      if (orderId === 'ord_pii_fail') throw new Error(`send failed for ${BUYER_EMAIL}`);
      return { status: 'sent' };
    },
    now: () => NOW_MS,
    graceMs: 15 * 60 * 1000,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: (line) => lines.push(line),
    errorLog: (line) => lines.push(line),
    maxDeliveries: 5,
  });

  const haystack = `${lines.join('\n')}\n${JSON.stringify(result)}`;
  assert.doesNotMatch(haystack, /buyer@example\.com/);
  assert.doesNotMatch(haystack, new RegExp(CHILD_NAME));
  assert.doesNotMatch(haystack, /@/, 'no email-shaped token may reach the log sink');
  assert.match(haystack, /ord_pii/);
});

// ── The scheduled entry point ───────────────────────────────────────────────

test('the sweep cron route fails closed when CRON_SECRET is unset', async () => {
  let calls = 0;
  __setConfirmationEmailSweepRouteDepsForTests({
    runSweep: async () => { calls += 1; throw new Error('must not run'); },
  });

  const response = await withEnv({ CRON_SECRET: undefined }, () => getConfirmationEmailSweepRoute(
    new Request('https://example.test/api/cron/confirmation-email-sweep'),
  ));

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false });
  assert.equal(calls, 0);
});

test('the sweep cron route rejects a wrong bearer secret without running', async () => {
  let calls = 0;
  __setConfirmationEmailSweepRouteDepsForTests({
    runSweep: async () => { calls += 1; throw new Error('must not run'); },
  });

  const response = await withEnv({ CRON_SECRET: 'right-secret' }, () => getConfirmationEmailSweepRoute(
    new Request('https://example.test/api/cron/confirmation-email-sweep', {
      headers: { authorization: 'Bearer wrong-secret' },
    }),
  ));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false });
  assert.equal(calls, 0);
});

test('an authorized sweep invocation reports an opaque result', async () => {
  __setConfirmationEmailSweepRouteDepsForTests({
    runSweep: async () => ({
      ok: true, scanned: 3, eligible: 1, sent: 1, skipped: 0, blocked: 0, failed: 0,
      snapshotted: 0, held: 0, deferred: 0,
    }),
  });

  const response = await withEnv({ CRON_SECRET: 'right-secret' }, () => getConfirmationEmailSweepRoute(
    new Request('https://example.test/api/cron/confirmation-email-sweep', {
      headers: { authorization: 'Bearer right-secret' },
    }),
  ));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, scanned: 3, eligible: 1, sent: 1, skipped: 0, blocked: 0, failed: 0,
  });
});

test('the confirmation sweep is actually scheduled and does not stack on the fulfillment tick', () => {
  const config = JSON.parse(
    readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'),
  ) as { crons?: Array<{ path?: string; schedule?: string }> };

  const entry = (config.crons ?? []).find(
    (cron) => cron.path === '/api/cron/confirmation-email-sweep',
  );
  assert.ok(entry, 'an unscheduled recovery sweep recovers nothing');

  const fields = (entry.schedule ?? '').trim().split(/\s+/);
  assert.equal(fields.length, 5, `expected a 5-field cron expression, got ${entry.schedule}`);
  for (const minute of (fields[0] ?? '').split(',')) {
    assert.match(minute, /^\d{1,2}$/, 'the minutes must be fixed values');
    assert.notEqual(Number(minute) % 10, 0, 'do not stack on a fulfillment-sweep tick');
  }
});

// ── L-4 Slice A2 — the rollback hold ────────────────────────────────────────
//
// The durable-confirmation design records a hold on the order record when a
// dispatch outcome is unknown. A hold is only durable if the path that predates
// it understands it: if the envelope work is ever rolled back by turning its
// flag off, the claimability fence is the one thing still standing between a
// held record and a second confirmation. So this block is unconditional — it is
// not behind any flag, and it must survive every flag being absent or false.

const HELD_STATES = [
  'DISPATCH_INTENT_RECORDED',
  'RECONCILIATION_REQUIRED',
  'RECONCILED_ACCEPTED',
  'OWNER_AUTHORIZED_RESEND_SENT',
] as const;

/** Every flag name the later slices may introduce, pinned off and absent. */
const FUTURE_FLAGS = [
  'HSB_CONFIRMATION_ENVELOPE_ENABLED',
  'HSB_CONFIRMATION_DISPATCH_ENABLED',
  'HSB_CONFIRMATION_KICKOFF_PAUSED',
] as const;

function heldOrder(state: (typeof HELD_STATES)[number], overrides: Partial<OrderRecord> = {}): OrderRecord {
  return makePaidOrder(`ord_held_${state.toLowerCase()}`, {
    confirmationEmailState: state,
    confirmationEmailFirstDispatchIntentAt: '2026-09-21T17:00:00.000Z',
    confirmationEmailFrom: SENDER_PRIMARY,
    confirmationEmailIdempotencyKey: 'order-confirmation-ord_held-primary-v1',
    ...overrides,
  });
}

test('A2: every held state is refused by claimability with all new flags absent', async () => {
  await withEnv(Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, undefined])), () => {
    for (const state of HELD_STATES) {
      assert.equal(
        evaluateConfirmationEmailClaimability(heldOrder(state), {
          nowMs: NOW_MS,
          claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
        }),
        'held_for_reconciliation',
        `${state} must be refused with no flag present at all`,
      );
    }
  });
});

test('A2: the hold survives every future flag being explicitly false', async () => {
  await withEnv(Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, 'false'])), () => {
    for (const state of HELD_STATES) {
      assert.equal(
        evaluateConfirmationEmailClaimability(heldOrder(state), {
          nowMs: NOW_MS,
          claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
        }),
        'held_for_reconciliation',
        `${state} must be refused with the rollback flag off`,
      );
    }
  });
});

test('A2: the hold is evaluated before ordinary stale-claim recovery', () => {
  // A claim abandoned well past the stale window is exactly the case the
  // recovery path exists to reclaim. Past dispatch intent it must not be.
  const stale = heldOrder('DISPATCH_INTENT_RECORDED', {
    emailResendClaimId: 'claim_abandoned',
    emailResendClaimKind: 'order_confirmation',
    emailResendClaimAt: new Date(NOW_MS - CONFIRMATION_EMAIL_CLAIM_STALE_MS * 10).toISOString(),
  });
  assert.equal(
    evaluateConfirmationEmailClaimability(stale, {
      nowMs: NOW_MS,
      claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    }),
    'held_for_reconciliation',
  );
});

test('A2/A3-4 R2: states outside the hold set keep their disposition; frozen-envelope states wait for frozen dispatch', () => {
  const cfg = { nowMs: NOW_MS, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS };
  // A3-4 R2 AM-R1 (fence F1). Both states hold a frozen envelope that only the
  // frozen dispatcher (A3-5) may send. Neither is a hold — the reason proves it —
  // and neither may be claimed by the legacy path any longer.
  for (const state of ['SNAPSHOTTED', 'PROVABLY_PRE_DISPATCH_FAILED']) {
    const verdict = evaluateConfirmationEmailClaimability(
      makePaidOrder('ord_open', { confirmationEmailState: state } as Partial<OrderRecord>),
      cfg,
    );
    assert.equal(verdict, 'awaiting_frozen_dispatch', `${state} waits for the frozen dispatcher`);
    assert.notEqual(verdict, 'held_for_reconciliation', `${state} is not a hold`);
  }
  // A3-3 Requirement R2 (architecture §3.9, finding F-8). This assertion
  // encoded the defect R2 exists to remove: `ACCEPTED` is deliberately not a
  // member of the held set, so before R2 the receipt check was the ONLY thing
  // between an `ACCEPTED` record with no `confirmationEmailSentAt` — reachable
  // through a partial or hand-edited record — and a second confirmation in the
  // buyer's inbox.
  //
  // The A2 property this test exists for is unchanged: `ACCEPTED` is still not a
  // hold, and the reason proves it — `already_sent`, not
  // `held_for_reconciliation`. Only this one state's verdict moves, from
  // claimable to refused.
  assert.equal(
    evaluateConfirmationEmailClaimability(
      makePaidOrder('ord_accepted', { confirmationEmailState: 'ACCEPTED' } as Partial<OrderRecord>),
      cfg,
    ),
    'already_sent',
    'R2: ACCEPTED is refused on the state itself, ahead of the receipt check',
  );
  assert.equal(evaluateConfirmationEmailClaimability(makePaidOrder('ord_plain'), cfg), null);
});

test('A2: a record with no confirmation state at all is untouched by the hold', () => {
  const cfg = { nowMs: NOW_MS, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS };
  for (const state of [null, undefined, '', 'reconciliation_required', 'nonsense']) {
    assert.equal(
      evaluateConfirmationEmailClaimability(
        makePaidOrder('ord_stateless', { confirmationEmailState: state } as Partial<OrderRecord>),
        cfg,
      ),
      null,
      `state=${String(state)} must not be read as a hold`,
    );
  }
});

test('A2: the existing fences still win, so no current disposition changed', () => {
  const cfg = { nowMs: NOW_MS, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS };
  assert.equal(
    evaluateConfirmationEmailClaimability(
      heldOrder('RECONCILIATION_REQUIRED', { paymentStatus: 'pending' }),
      cfg,
    ),
    'not_paid',
  );
  assert.equal(
    evaluateConfirmationEmailClaimability(
      heldOrder('RECONCILIATION_REQUIRED', { refundedAt: '2026-09-22T00:00:00.000Z' }),
      cfg,
    ),
    'refunded',
    'the refund fence must keep reporting itself',
  );
  assert.equal(
    evaluateConfirmationEmailClaimability(
      heldOrder('RECONCILED_ACCEPTED', { confirmationEmailSentAt: '2026-09-22T00:00:00.000Z' }),
      cfg,
    ),
    'already_sent',
  );
});

test('A2: delivery on a held record is blocked and issues no provider call', async () => {
  await localStore(async () => {
    for (const state of HELD_STATES) {
      const order = heldOrder(state);
      await seedSyntheticHistoricalOrder(order);
      let sends = 0;

      const outcome = await deliverOrderConfirmationEmail(order.id, {
        send: async () => {
          sends += 1;
          throw new Error('a held record must never reach the provider');
        },
        now: () => NOW_MS,
      });

      assert.deepEqual(outcome, { status: 'blocked', reason: 'held_for_reconciliation' });
      assert.equal(sends, 0, `${state} reached the provider`);
    }
  });
});

test('A2: a held record is left byte-identical by a blocked delivery', async () => {
  await localStore(async () => {
    const order = heldOrder('RECONCILIATION_REQUIRED');
    await seedSyntheticHistoricalOrder(order);
    const before = JSON.stringify(await getOrderAuthoritative(order.id));

    await deliverOrderConfirmationEmail(order.id, {
      send: async () => { throw new Error('unreachable'); },
      now: () => NOW_MS,
    });

    assert.equal(JSON.stringify(await getOrderAuthoritative(order.id)), before, 'the hold must not mutate');
  });
});

test('A2: 1000 sweep ticks over a full hold queue issue zero provider calls', async () => {
  await localStore(async () => {
    const held = HELD_STATES.map((state) => heldOrder(state));
    for (const order of held) await seedSyntheticHistoricalOrder(order);
    let sends = 0;

    for (let tick = 0; tick < 1000; tick += 1) {
      const summary = await runConfirmationEmailSweep({
        listOrders: async () => {
          const loaded = await Promise.all(held.map((order) => getOrderAuthoritative(order.id)));
          return loaded.filter((order): order is OrderRecord => order !== null);
        },
        deliver: (orderId) => deliverOrderConfirmationEmail(orderId, {
          send: async () => {
            sends += 1;
            throw new Error('a swept hold must never reach the provider');
          },
          now: () => NOW_MS,
        }),
        now: () => NOW_MS,
        graceMs: 0,
        claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
        activationPaidAtMs: ACTIVATION_MS,
        log: () => {},
        errorLog: () => {},
        maxDeliveries: CONFIRMATION_EMAIL_SWEEP_MAX_DELIVERIES,
      });
      assert.equal(summary.eligible, 0, `tick ${tick} found a held record eligible`);
      assert.equal(summary.sent, 0, `tick ${tick} sent a held record`);
    }

    assert.equal(sends, 0);
    for (const order of held) {
      const latest = await getOrderAuthoritative(order.id);
      assert.equal(latest?.confirmationEmailSentAt ?? null, null);
      assert.equal(latest?.emailResendClaimId ?? null, null, 'a hold is never even claimed');
    }
  });
});

test('A2: the sweep reports the hold as its own ineligibility reason', () => {
  for (const state of HELD_STATES) {
    assert.deepEqual(
      evaluateConfirmationEmailSweepEligibility(heldOrder(state), {
        nowMs: NOW_MS,
        graceMs: 0,
        claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
        activationPaidAtMs: ACTIVATION_MS,
      }),
      { eligible: false, reason: 'held_for_reconciliation' },
    );
  }
});

test('A2: the hold reads the shared state model, so the fence cannot drift from it', () => {
  const source = readFileSync(new URL('../src/lib/confirmation-email-delivery.ts', import.meta.url), 'utf8');
  assert.match(
    source,
    /isConfirmationEmailHeldState/,
    'the held set must come from the transition model, not a second hand-kept list',
  );
  const evaluate = source.slice(source.indexOf('export function evaluateConfirmationEmailClaimability'));
  const body = evaluate.slice(0, evaluate.indexOf('\nexport '));
  // Comments explain the rule; only executable text can make it conditional.
  const code = body.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /process\.env|getEnv|isEnabled|Flag\b/, 'the hold may not be conditional');
  assert.doesNotMatch(code, /if \([^)]*&&[^)]*\) return 'held_for_reconciliation'/, 'no extra guard');
  assert.ok(
    code.indexOf('held_for_reconciliation') < code.indexOf('emailResendClaimId'),
    'the hold must be evaluated before ordinary stale-claim recovery',
  );
});

// ── A3-4 R2 AM-R2: writer-off parity (PA-1 … PA-4) ──────────────────────────
//
// With the writer flag absent the snapshot producer is unreachable: delivery,
// kickoff and sweep take the pre-existing ambient path, byte-identical, and the
// one documented delta is fence F1 (`SNAPSHOTTED` and PPDF wait for the frozen
// dispatcher). The PA-2 goldens below were recorded on the A3-4 R2 base tree
// (source + accepted A3-2.1 + accepted NBT-R1) and are asserted verbatim.

const WRITER_FLAG = 'HSB_CONFIRMATION_ENVELOPE_WRITER';

function recordingTransport() {
  let calls = 0;
  return {
    send: async () => { calls += 1; return { skipped: false as const, id: 'msg_synthetic' }; },
    calls: () => calls,
  };
}

function throwingTransport() {
  let calls = 0;
  return {
    send: async (): Promise<never> => { calls += 1; throw new Error('TransportTouched'); },
    calls: () => calls,
  };
}

const recordDigest = (order: OrderRecord | null) =>
  createHash('sha256').update(JSON.stringify(order)).digest('hex').slice(0, 16);

test('PA-1: with the writer absent the incident sweep is unchanged under a recording transport', async () => {
  assert.equal(process.env[WRITER_FLAG], undefined, 'this suite runs with the writer flag absent');
  await withEnv({ [WRITER_FLAG]: undefined }, () => localStore(async () => {
    await persistOrder(makePaidOrder('ord_incident_pa1'));
    const transport = recordingTransport();
    const result = await runConfirmationEmailSweep({
      listOrders: async () => {
        const order = await getOrderAuthoritative('ord_incident_pa1');
        return order ? [order] : [];
      },
      deliver: (orderId) => deliverOrderConfirmationEmail(orderId, { send: transport.send, now: () => NOW_MS }),
      now: () => NOW_MS,
      graceMs: 15 * 60 * 1000,
      claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
      activationPaidAtMs: ACTIVATION_MS,
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(transport.calls(), 1);
    assert.equal(result.ok, true);
    assert.equal(result.eligible, 1);
    assert.equal(result.sent, 1);
    const stored = await getOrderAuthoritative('ord_incident_pa1');
    assert.ok(stored?.confirmationEmailSentAt);
    assert.equal(stored?.emailResendClaimId ?? null, null);
  }));
});

const PA2_CASES: Array<[string, Partial<OrderRecord>]> = [
  ['stateless', {}],
  ['held', { confirmationEmailState: 'RECONCILIATION_REQUIRED', confirmationEmailHoldReason: 'legacy_unresolved' } as Partial<OrderRecord>],
  ['accepted', { confirmationEmailState: 'ACCEPTED' } as Partial<OrderRecord>],
  ['unrecognized', { confirmationEmailState: 'nonsense' } as unknown as Partial<OrderRecord>],
  ['refunded', { refundedAt: '2026-09-21T17:50:00.000Z' }],
  ['unpaid', { paymentStatus: 'pending' }],
  ['claimed', {
    emailResendClaimId: 'claim-live',
    emailResendClaimKind: 'order_confirmation',
    emailResendClaimAt: new Date(NOW_MS - 60_000).toISOString(),
  }],
  ['stale-claimed', {
    emailResendClaimId: 'claim-stale',
    emailResendClaimKind: 'order_confirmation',
    emailResendClaimAt: new Date(NOW_MS - CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000).toISOString(),
  }],
];

/** Recorded on the base tree: outcome, transport calls, log lines, record digest. */
const PA2_GOLDEN: Record<string, { outcome: unknown; calls: number; logs: string[]; errors: string[]; record: string }> = {
  'stateless': {
    outcome: { status: 'sent' },
    calls: 1,
    logs: ['[confirmation-email] delivered orderId=ord_pa2_stateless providerMessageId=msg_synthetic'],
    errors: [],
    record: '059c07c406f76f03',
  },
  'held': {
    outcome: { status: 'blocked', reason: 'held_for_reconciliation' },
    calls: 0,
    logs: [],
    errors: [],
    record: 'f13356b9dffb25a1',
  },
  'accepted': {
    outcome: { status: 'blocked', reason: 'already_sent' },
    calls: 0,
    logs: [],
    errors: [],
    record: '7c60dbb8dcd8908b',
  },
  'unrecognized': {
    outcome: { status: 'sent' },
    calls: 1,
    logs: ['[confirmation-email] delivered orderId=ord_pa2_unrecognized providerMessageId=msg_synthetic'],
    errors: [],
    record: 'f426034bd82f386b',
  },
  'refunded': {
    outcome: { status: 'blocked', reason: 'refunded' },
    calls: 0,
    logs: [],
    errors: [],
    record: '70270f662a579575',
  },
  'unpaid': {
    outcome: { status: 'blocked', reason: 'not_paid' },
    calls: 0,
    logs: [],
    errors: [],
    record: 'bed7401d92eabc29',
  },
  'claimed': {
    outcome: { status: 'blocked', reason: 'claim_active' },
    calls: 0,
    logs: [],
    errors: [],
    record: '7940156f5cc26d47',
  },
  'stale-claimed': {
    outcome: { status: 'sent' },
    calls: 1,
    logs: ['[confirmation-email] delivered orderId=ord_pa2_stale_claimed providerMessageId=msg_synthetic'],
    errors: [],
    record: '630208be2f0ea511',
  },
};

test('PA-2: with the writer absent every pre-existing disposition is byte-identical to the base golden', async () => {
  await withEnv({ [WRITER_FLAG]: undefined }, () => localStore(async () => {
    const observed: typeof PA2_GOLDEN = {};
    for (const [label, overrides] of PA2_CASES) {
      const id = `ord_pa2_${label.replace(/-/g, '_')}`;
      await seedForDisposition(makePaidOrder(id, overrides));
      const transport = recordingTransport();
      const logs: string[] = [];
      const errors: string[] = [];
      const outcome = await deliverOrderConfirmationEmail(id, {
        send: transport.send,
        now: () => NOW_MS,
        newClaimId: () => 'claim-pa2',
        log: (line) => { logs.push(line); },
        errorLog: (line) => { errors.push(line); },
      });
      observed[label] = { outcome, calls: transport.calls(), logs, errors, record: recordDigest(await getOrderAuthoritative(id)) };
    }
    assert.deepEqual(observed, PA2_GOLDEN);
  }));
});

test('PA-3: with the writer absent SNAPSHOTTED and PPDF wait for the frozen dispatcher and never reach transport', async () => {
  await withEnv({ [WRITER_FLAG]: undefined }, () => localStore(async () => {
    for (const state of ['SNAPSHOTTED', 'PROVABLY_PRE_DISPATCH_FAILED']) {
      const id = `ord_pa3_${state.toLowerCase()}`;
      await seedSyntheticHistoricalOrder(makePaidOrder(id, { confirmationEmailState: state } as Partial<OrderRecord>));
      const before = JSON.stringify(await getOrderAuthoritative(id));
      const transport = throwingTransport();
      const errors: string[] = [];
      const outcome = await deliverOrderConfirmationEmail(id, {
        send: transport.send,
        now: () => NOW_MS,
        errorLog: (line) => { errors.push(line); },
      });
      assert.deepEqual(outcome, { status: 'blocked', reason: 'awaiting_frozen_dispatch' }, state);
      assert.equal(transport.calls(), 0, `${state} reached the transport`);
      assert.deepEqual(errors, []);
      assert.equal(JSON.stringify(await getOrderAuthoritative(id)), before, `${state} was mutated`);
    }
  }));
});

test('PA-4: with the writer absent no envelope key other than the flag is read', async () => {
  await withEnv({ [WRITER_FLAG]: undefined }, () => localStore(async () => {
    await persistOrder(makePaidOrder('ord_pa4'));
    const ambient = process.env;
    const reads: string[] = [];
    process.env = new Proxy({ ...ambient }, {
      get(target, key, receiver) {
        if (typeof key === 'string') reads.push(key);
        return Reflect.get(target, key, receiver);
      },
      has(target, key) {
        if (typeof key === 'string') reads.push(key);
        return Reflect.has(target, key);
      },
    }) as NodeJS.ProcessEnv;
    let outcome: unknown;
    try {
      outcome = await deliverOrderConfirmationEmail('ord_pa4', {
        send: recordingTransport().send,
        now: () => NOW_MS,
        log: () => {},
        errorLog: () => {},
      });
    } finally {
      process.env = ambient;
    }
    assert.deepEqual(outcome, { status: 'sent' });
    const envelopeKeys = [...new Set(reads.filter((key) => key.startsWith('HSB_CONFIRMATION_ENVELOPE_')))];
    assert.deepEqual(envelopeKeys.filter((key) => key !== WRITER_FLAG), []);
  }));
});

// ── A3-5: frozen-dispatch parity (RP-1 … RP-4) ──────────────────────────────
//
// The frozen dispatcher arms only on top of an armed writer, with the dispatch
// flag exactly `true` in the writer's supplied environment and a transport
// injected. Every other combination is the A3-4 tree, byte for byte: the PA-2
// goldens above are re-asserted under the dispatch flag and an injected
// transport, and a frozen record keeps waiting.

const DISPATCH_FLAG = 'HSB_CONFIRMATION_FROZEN_DISPATCH';

/** A transport that cannot be touched quietly. */
function untouchableFrozenTransport() {
  let calls = 0;
  let readies = 0;
  return {
    transport: {
      ready: () => { readies += 1; return true; },
      send: async (): Promise<never> => { calls += 1; throw new Error('TransportTouched: frozen dispatch reached'); },
    },
    calls: () => calls,
    readies: () => readies,
  };
}

test('RP-1 / RP-2: with the writer absent, the dispatch flag and an injected transport change nothing (PA-2 goldens)', async () => {
  for (const flag of ['true', '1', 'TRUE', undefined]) {
    await withEnv({ [WRITER_FLAG]: undefined, [DISPATCH_FLAG]: flag }, () => localStore(async () => {
      const frozen = untouchableFrozenTransport();
      const observed: typeof PA2_GOLDEN = {};
      for (const [label, overrides] of PA2_CASES) {
        const id = `ord_pa2_${label.replace(/-/g, '_')}`;
        await seedForDisposition(makePaidOrder(id, overrides));
        const transport = recordingTransport();
        const logs: string[] = [];
        const errors: string[] = [];
        const outcome = await deliverOrderConfirmationEmail(id, {
          send: transport.send,
          now: () => NOW_MS,
          newClaimId: () => 'claim-pa2',
          log: (line) => { logs.push(line); },
          errorLog: (line) => { errors.push(line); },
          frozenDispatch: { transport: frozen.transport },
        });
        observed[label] = { outcome, calls: transport.calls(), logs, errors, record: recordDigest(await getOrderAuthoritative(id)) };
      }
      assert.deepEqual(observed, PA2_GOLDEN, `dispatch flag ${String(flag)}`);
      assert.equal(frozen.calls(), 0);
      assert.equal(frozen.readies(), 0, 'the dispatcher must not even be consulted with the writer off');
    }));
  }
});

test('RP-2: with the writer absent the dispatch flag is never read', async () => {
  await withEnv({ [WRITER_FLAG]: undefined, [DISPATCH_FLAG]: 'true' }, () => localStore(async () => {
    await persistOrder(makePaidOrder('ord_rp2_reads'));
    const ambient = process.env;
    const reads: string[] = [];
    process.env = new Proxy({ ...ambient }, {
      get(target, key, receiver) {
        if (typeof key === 'string') reads.push(key);
        return Reflect.get(target, key, receiver);
      },
    }) as NodeJS.ProcessEnv;
    try {
      await deliverOrderConfirmationEmail('ord_rp2_reads', {
        send: recordingTransport().send,
        now: () => NOW_MS,
        log: () => {},
        errorLog: () => {},
        frozenDispatch: { transport: untouchableFrozenTransport().transport },
      });
    } finally {
      process.env = ambient;
    }
    assert.equal(reads.includes(DISPATCH_FLAG), false);
  }));
});

/** The raw NBT pair over a map; the flat namespace. */
function rpOrderIo(seed: OrderRecord[]) {
  const cells = new Map<string, string>();
  for (const order of seed) cells.set(`orders/${order.id}.json`, JSON.stringify(order));
  const provenance = (recordPath: string, outcome: string, commits: number) => ({
    namespace: '', recordPath, readPaths: [recordPath], commitPaths: Array.from({ length: commits }, () => recordPath), attempts: 1, outcome,
  });
  return {
    io: {
      read: async (_binding: unknown, orderId: string) => {
        const recordPath = `orders/${orderId}.json`;
        const body = cells.get(recordPath);
        return body === undefined
          ? { found: null, provenance: provenance(recordPath, 'not_found', 0) }
          : { found: { order: JSON.parse(body) as OrderRecord, version: 'v' }, provenance: provenance(recordPath, 'read', 0) };
      },
      transact: async (_binding: unknown, orderId: string, mutate: (order: OrderRecord) => unknown, opts: { notFound: () => unknown; beforeCommit?: () => boolean }) => {
        const recordPath = `orders/${orderId}.json`;
        const body = cells.get(recordPath);
        if (body === undefined) return { status: 'not_found', result: opts.notFound(), provenance: provenance(recordPath, 'not_found', 0) };
        const outcome = mutate(JSON.parse(body) as OrderRecord) as { abort?: unknown; commit?: OrderRecord; result?: unknown };
        if ('abort' in outcome) return { status: 'aborted', result: outcome.abort, provenance: provenance(recordPath, 'aborted', 0) };
        if (opts.beforeCommit && opts.beforeCommit() !== true) return { status: 'commit_refused', provenance: provenance(recordPath, 'commit_refused', 0) };
        cells.set(recordPath, JSON.stringify(outcome.commit));
        return { status: 'committed', result: outcome.result, provenance: provenance(recordPath, 'committed', 1) };
      },
    },
    body: (orderId: string) => cells.get(`orders/${orderId}.json`),
  };
}

function rpStoreIo() {
  let calls = 0;
  const refuse = async (): Promise<never> => { calls += 1; throw new Error('SyntheticUnscriptedCall'); };
  return { io: { put: refuse, get: refuse, del: refuse }, calls: () => calls };
}

function rpWriterEnv(dispatch: string | undefined): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    [WRITER_FLAG]: 'true',
    HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: '2026-09-22T00:00:00.000Z',
    HSB_CONFIRMATION_ENVELOPE_BLOB_TOKEN: 'vercel_blob_rw_SYNTHETICenvStore01_SYNTHETICsecret000001',
  };
  if (dispatch !== undefined) env[DISPATCH_FLAG] = dispatch;
  return env as NodeJS.ProcessEnv;
}

const RP_FROZEN_STATES = ['SNAPSHOTTED', 'PROVABLY_PRE_DISPATCH_FAILED'] as const;

test('RP-1 / RP-2: with the writer armed, a frozen record keeps waiting unless the flag is exactly true AND a transport is injected', async () => {
  await withEnv({ [WRITER_FLAG]: undefined, [DISPATCH_FLAG]: undefined, HSB_BLOB_NAMESPACE: undefined, VERCEL: undefined, VERCEL_ENV: undefined, BLOB_READ_WRITE_TOKEN: undefined }, async () => {
    const variants: Array<[string, string | undefined, (valid: ReturnType<typeof untouchableFrozenTransport>['transport']) => unknown]> = [
      ['flag absent', undefined, (valid) => ({ transport: valid })],
      ['flag 1', '1', (valid) => ({ transport: valid })],
      ['flag TRUE', 'TRUE', (valid) => ({ transport: valid })],
      ['flag " true"', ' true', (valid) => ({ transport: valid })],
      ['no transport', 'true', () => undefined],
      ['empty deps', 'true', () => ({})],
      ['ready missing', 'true', (valid) => ({ transport: { send: valid.send } })],
      ['send missing', 'true', (valid) => ({ transport: { ready: valid.ready } })],
      ['send not a function', 'true', (valid) => ({ transport: { ready: valid.ready, send: 'yes' } })],
    ];
    for (const state of RP_FROZEN_STATES) {
      for (const [label, flag, frozenDispatchOf] of variants) {
        // A record the dispatcher would act on: it carries a (synthetic) ref,
        // so an armed dispatcher would read the store and touch the record.
        const order = makePaidOrder(`ord_rp_${label.replace(/\W+/g, '_')}`, {
          confirmationEmailState: state,
          confirmationEmailEnvelopeRef: { envelopeVersion: 1, purgedAt: null },
        } as unknown as Partial<OrderRecord>);
        const orderIo = rpOrderIo([order]);
        const store = rpStoreIo();
        const frozen = untouchableFrozenTransport();
        const frozenDispatch = frozenDispatchOf(frozen.transport);
        const before = orderIo.body(order.id);
        const legacy = throwingTransport();
        const errors: string[] = [];
        const outcome = await deliverOrderConfirmationEmail(order.id, {
          send: legacy.send,
          now: () => NOW_MS,
          log: () => {},
          errorLog: (line) => { errors.push(line); },
          envelopeWriter: { env: rpWriterEnv(flag), storeIo: store.io, orderIo: orderIo.io } as never,
          ...(frozenDispatch === undefined ? {} : { frozenDispatch: frozenDispatch as never }),
        });
        assert.deepEqual(outcome, { status: 'blocked', reason: 'awaiting_frozen_dispatch' }, `${state} / ${label}`);
        assert.equal(legacy.calls(), 0);
        assert.equal(frozen.readies(), 0, `${state} / ${label}: the dispatcher was consulted`);
        assert.equal(frozen.calls(), 0);
        assert.equal(store.calls(), 0, `${state} / ${label}: the envelope store was touched`);
        assert.deepEqual(errors, []);
        assert.equal(orderIo.body(order.id), before, `${state} / ${label}: the record moved`);
      }
    }
  });
});

test('RP-2: a disarmed writer (no store adapters) never arms the dispatcher', async () => {
  await withEnv({ [WRITER_FLAG]: undefined, [DISPATCH_FLAG]: undefined, HSB_BLOB_NAMESPACE: undefined, VERCEL: undefined, VERCEL_ENV: undefined, BLOB_READ_WRITE_TOKEN: undefined }, async () => {
    const frozen = untouchableFrozenTransport();
    for (const state of RP_FROZEN_STATES) {
      const order = makePaidOrder(`ord_rp_disarmed_${state.toLowerCase()}`, { confirmationEmailState: state } as Partial<OrderRecord>);
      const orderIo = rpOrderIo([order]);
      const outcome = await deliverOrderConfirmationEmail(order.id, {
        send: throwingTransport().send,
        now: () => NOW_MS,
        log: () => {},
        errorLog: () => {},
        envelopeWriter: { env: rpWriterEnv('true'), orderIo: orderIo.io } as never,
        frozenDispatch: { transport: frozen.transport },
      });
      assert.deepEqual(outcome, { status: 'blocked', reason: 'awaiting_frozen_dispatch' });
    }
    assert.equal(frozen.calls(), 0);
    assert.equal(frozen.readies(), 0);
  });
});

test('RP-3: the sweep leaves frozen records ineligible by default and admits them only on opt-in', () => {
  const cfg = { nowMs: NOW_MS, graceMs: 0, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS, activationPaidAtMs: ACTIVATION_MS };
  for (const state of RP_FROZEN_STATES) {
    const order = makePaidOrder(`ord_rp3_${state.toLowerCase()}`, { confirmationEmailState: state } as Partial<OrderRecord>);
    assert.deepEqual(evaluateConfirmationEmailSweepEligibility(order, cfg), { eligible: false, reason: 'awaiting_frozen_dispatch' });
    assert.deepEqual(
      evaluateConfirmationEmailSweepEligibility(order, { ...cfg, admitAwaitingFrozenDispatch: false }),
      { eligible: false, reason: 'awaiting_frozen_dispatch' },
    );
    assert.deepEqual(
      evaluateConfirmationEmailSweepEligibility(order, { ...cfg, admitAwaitingFrozenDispatch: true }),
      { eligible: true, ageMs: NOW_MS - Date.parse(order.paidAt!) },
    );
    // The opt-in admits a frozen record past the shared fence, not past the
    // sweep's own paidAt rules.
    assert.deepEqual(
      evaluateConfirmationEmailSweepEligibility(order, { ...cfg, graceMs: 60 * 60 * 1000, admitAwaitingFrozenDispatch: true }),
      { eligible: false, reason: 'below_grace' },
    );
    // And it admits nothing else.
    for (const [overrides, reason] of [
      [{ confirmationEmailState: 'RECONCILIATION_REQUIRED' }, 'held_for_reconciliation'],
      [{ confirmationEmailState: 'DISPATCH_INTENT_RECORDED' }, 'held_for_reconciliation'],
      [{ confirmationEmailState: 'ACCEPTED' }, 'already_sent'],
      [{ refundedAt: '2026-09-21T17:50:00.000Z' }, 'refunded'],
    ] as const) {
      assert.deepEqual(
        evaluateConfirmationEmailSweepEligibility(makePaidOrder('ord_rp3_other', overrides as Partial<OrderRecord>), { ...cfg, admitAwaitingFrozenDispatch: true }),
        { eligible: false, reason },
      );
    }
  }
  assert.equal('admitAwaitingFrozenDispatch' in buildDefaultConfirmationEmailSweepDeps(), false, 'the default sweep never opts in');
});

test('RP-3: an opted-in sweep counts frozen dispatch outcomes as sent, held and deferred', async () => {
  const ids = ['ord_rp3_sent', 'ord_rp3_held', 'ord_rp3_deferred'];
  const orders = ids.map((id) => makePaidOrder(id, { confirmationEmailState: 'SNAPSHOTTED' } as Partial<OrderRecord>));
  const outcomes: Record<string, unknown> = {
    ord_rp3_sent: { status: 'sent' },
    ord_rp3_held: { status: 'held', reason: 'ambiguous_dispatch' },
    ord_rp3_deferred: { status: 'snapshot_deferred', reason: 'transport_not_ready' },
  };
  const run = (admit: boolean | undefined) => runConfirmationEmailSweep({
    listOrders: async () => orders,
    deliver: async (orderId) => outcomes[orderId] as never,
    now: () => NOW_MS,
    graceMs: 0,
    claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS,
    activationPaidAtMs: ACTIVATION_MS,
    log: () => {},
    errorLog: () => {},
    ...(admit === undefined ? {} : { admitAwaitingFrozenDispatch: admit }),
  });
  assert.deepEqual(await run(undefined), { ok: true, scanned: 3, eligible: 0, sent: 0, skipped: 0, blocked: 0, failed: 0, snapshotted: 0, held: 0, deferred: 0 });
  assert.deepEqual(await run(true), { ok: false, scanned: 3, eligible: 3, sent: 1, skipped: 0, blocked: 0, failed: 0, snapshotted: 0, held: 1, deferred: 1 });
});

// ── r4 S6/S7: the default intent-fenced route and binding-only PPDF ────────
//
// The fence is armed only by the exact config resolver (flag `true` + a valid
// epoch + a resolvable namespace). The epoch here is the floor, so these
// post-floor orders classify LEGACY_NEVER_DISPATCHED unless they carry legacy
// identity. No Resend key is present, so the real transport proves the request
// never reached the SDK.

const FENCE_ENV: Record<string, string | undefined> = {
  HSB_CONFIRMATION_INTENT_FENCE: 'true',
  HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT,
  HSB_CONFIRMATION_ENVELOPE_WRITER: undefined,
  HSB_CONFIRMATION_RECONCILIATION: undefined,
  HSB_BLOB_NAMESPACE: undefined,
  VERCEL_ENV: undefined,
  HSB_RESEND_API_KEY: undefined,
  RESEND_API_KEY: undefined,
};

test('r4 P-01/P-19 default route, fence armed: intent lands before the one transport call; a missing key is proven pre-submit (PPDF)', async () => {
  await withEnv(FENCE_ENV, () => localStore(async () => {
    await persistOrder(makePaidOrder('ord_r4_fence'));
    let legacySends = 0;
    const outcome = await deliverOrderConfirmationEmail('ord_r4_fence', {
      send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
      now: () => NOW_MS,
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(legacySends, 0, 'the legacy sender is never reached with the fence armed');
    assert.deepEqual(outcome, { status: 'failed', reason: 'send_error', errorClass: 'missing_resend_api_key' });
    const stored = await getOrderAuthoritative('ord_r4_fence');
    assert.equal(stored?.confirmationEmailState, 'PROVABLY_PRE_DISPATCH_FAILED');
    assert.equal(stored?.emailResendClaimId ?? null, null, 'own claim released');
    assert.equal(stored?.confirmationEmailFirstDispatchIntentAt, new Date(NOW_MS).toISOString());
    const binding = stored?.confirmationEmailRequestBinding as Record<string, unknown>;
    assert.deepEqual(Object.keys(binding).sort(), ['accountLabel', 'canonicalBytes', 'canonicalDigest', 'from', 'idempotencyKey', 'namespace', 'recipientDigest', 'schemaVersion', 'templateVersion']);
    assert.ok(Number.isSafeInteger(binding.canonicalBytes) && (binding.canonicalBytes as number) > 0);
    assert.equal(binding.idempotencyKey, 'order-confirmation-ord_r4_fence-primary-v1');
    assert.equal(binding.recipientDigest, createHash('sha256').update(BUYER_EMAIL).digest('hex'));
    const ledger = (stored?.confirmationEmailDispatchLedger ?? []) as Array<Record<string, unknown>>;
    assert.deepEqual(ledger.map((fact) => fact.kind), ['intent', 'settled']);
    assert.equal(ledger[0].path, 'fenced');
    assert.equal(ledger[0].canonicalDigest, binding.canonicalDigest);
    assert.equal(ledger[1].transport, 'not_submitted');
    assert.ok(!JSON.stringify(stored).includes('We received'), 'no request bytes on the record');
  }));
});

test('r4 P-25 default route, fence armed: a stale accepted-but-unrecorded legacy claim is held legacy_unresolved, never re-sent', async () => {
  await withEnv(FENCE_ENV, () => localStore(async () => {
    await seedSyntheticHistoricalOrder(makePaidOrder('ord_r4_legacy', {
      confirmationEmailFrom: SENDER_PRIMARY,
      confirmationEmailIdempotencyKey: 'order-confirmation-ord_r4_legacy-primary-v1',
      emailResendClaimId: 'claim-old',
      emailResendClaimKind: 'order_confirmation',
      emailResendClaimAt: new Date(NOW_MS - CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000).toISOString(),
    }));
    let legacySends = 0;
    const outcome = await deliverOrderConfirmationEmail('ord_r4_legacy', {
      send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
      now: () => NOW_MS,
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(legacySends, 0, 'BL-04 stale takeover must not run with the fence armed');
    assert.deepEqual(outcome, { status: 'held', reason: 'legacy_unresolved' });
    const stored = await getOrderAuthoritative('ord_r4_legacy');
    assert.equal(stored?.confirmationEmailState, 'RECONCILIATION_REQUIRED');
    assert.equal(stored?.confirmationEmailHoldReason, 'legacy_unresolved');
    assert.equal(stored?.emailResendClaimId, 'claim-old', 'the legacy claim is kept as evidence');
    assert.equal(stored?.emailResendClaimKind, 'order_confirmation');
    assert.equal(stored?.emailResendClaimAt, new Date(NOW_MS - CONFIRMATION_EMAIL_CLAIM_STALE_MS - 1_000).toISOString());
    assert.equal(stored?.confirmationEmailSentAt ?? null, null);
    // ET-02: the first touch is audited; a ledger incident is no substitute.
    const held = (stored?.auditEvents ?? []).filter((event) => event.type === 'confirmation_held');
    assert.equal(held.length, 1, 'exactly one confirmation_held audit event');
    assert.equal((held[0].meta as Record<string, unknown> | undefined)?.basis, 'legacy_first_touch');
    assert.equal(held[0].reason, 'legacy_unresolved');
    assert.equal(stored?.confirmationEmailAttemptId ?? null, null, 'no attempt was opened');
    assert.equal(stored?.confirmationEmailFirstDispatchIntentAt ?? null, null, 'no intent was recorded');
  }));
});

/** A raw NBT pair over the real store that drifts the ambient namespace right
 *  after the intent commit lands, so CK-T refuses; `failSettle` makes the
 *  following settlement commit throw. */
function driftingRawOrderIo(failSettle: boolean) {
  const seen = { commits: 0 };
  const io = {
    read: readOrderVersionedInNamespace,
    transact: async (...args: Parameters<typeof withOrderTransactionInNamespace>) => {
      seen.commits += 1;
      if (seen.commits === 2 && failSettle) throw new Error('durable store unavailable');
      const result = await withOrderTransactionInNamespace(...args);
      if (seen.commits === 1) process.env.HSB_BLOB_NAMESPACE = 'ns-drifted';
      return result;
    },
  };
  return { io, seen };
}

for (const failSettle of [false, true]) {
  test(`r4 ET-05 default route: CK-T refusal ${failSettle ? 'with a failing settlement CAS stays unsettled' : 'settles refused_before_transport only'} — DIR and claim unchanged, zero SDK`, async () => {
    await withEnv(FENCE_ENV, () => localStore(async () => {
      const id = failSettle ? 'ord_r4_ckt_fail' : 'ord_r4_ckt';
      await persistOrder(makePaidOrder(id));
      const raw = driftingRawOrderIo(failSettle);
      let sdkClients = 0;
      let legacySends = 0;
      const outcome = await deliverOrderConfirmationEmail(id, {
        send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
        now: () => NOW_MS,
        log: () => {},
        errorLog: () => {},
        intentFence: {
          orderIo: raw.io as never,
          transportDeps: { createClient: () => { sdkClients += 1; throw new Error('the SDK must not be reached'); } },
        },
      });
      delete process.env.HSB_BLOB_NAMESPACE;
      assert.deepEqual(outcome, { status: 'snapshot_deferred', reason: 'namespace_drift' });
      assert.equal(sdkClients, 0, 'zero SDK clients');
      assert.equal(legacySends, 0, 'zero legacy sends');
      assert.equal(raw.seen.commits, 2, 'the intent commit, then one settlement attempt');
      const stored = await getOrderAuthoritative(id);
      assert.equal(stored?.confirmationEmailState, 'DISPATCH_INTENT_RECORDED', 'no PPDF transition');
      assert.equal(typeof stored?.emailResendClaimId, 'string', 'the claim is not released');
      assert.equal(stored?.emailResendClaimKind, 'order_confirmation');
      assert.equal(stored?.emailResendClaimAt, new Date(NOW_MS).toISOString());
      assert.equal((stored?.confirmationEmailAttempts ?? []).length, 0, 'no attempt ring entry');
      const ledger = (stored?.confirmationEmailDispatchLedger ?? []) as Array<Record<string, unknown>>;
      if (failSettle) {
        assert.deepEqual(ledger.map((fact) => fact.kind), ['intent'], 'a failed settlement leaves the submitter unsettled');
      } else {
        assert.deepEqual(ledger.map((fact) => fact.kind), ['intent', 'settled']);
        assert.deepEqual(ledger[1], {
          kind: 'settled', attemptId: ledger[0].attemptId, at: new Date(NOW_MS).toISOString(), transport: 'refused_before_transport',
        });
      }
    }));
  });
}

test('r4 P-47: the sweep admits a binding-only PPDF record only when admitBindingOnlyPpdf is set', () => {
  const cfg = { nowMs: NOW_MS, graceMs: 0, claimStaleMs: CONFIRMATION_EMAIL_CLAIM_STALE_MS, activationPaidAtMs: ACTIVATION_MS };
  const binding = {
    schemaVersion: 1, canonicalDigest: 'c'.repeat(64), canonicalBytes: 1200, templateVersion: 'hsb-order-confirmation-v1',
    accountLabel: 'hsb-resend-primary-v1', namespace: '', idempotencyKey: 'order-confirmation-ord_r4_ppdf-primary-v1',
    from: SENDER_PRIMARY, recipientDigest: 'd'.repeat(64),
  };
  const ledger = [
    { kind: 'intent', attemptId: 'a1', claimId: 'c1', at: '2026-09-21T17:40:00.000Z', canonicalDigest: 'c'.repeat(64), path: 'fenced' },
    { kind: 'settled', attemptId: 'a1', at: '2026-09-21T17:40:00.000Z', transport: 'not_submitted' },
  ];
  const ppdf = makePaidOrder('ord_r4_ppdf', {
    confirmationEmailState: 'PROVABLY_PRE_DISPATCH_FAILED',
    confirmationEmailRequestBinding: binding,
    confirmationEmailDispatchLedger: ledger,
    confirmationEmailFrom: SENDER_PRIMARY,
    confirmationEmailIdempotencyKey: binding.idempotencyKey,
    confirmationEmailFirstDispatchIntentAt: '2026-09-21T17:40:00.000Z',
  } as Partial<OrderRecord>);
  const admit = { ...cfg, admitBindingOnlyPpdf: true } as Parameters<typeof evaluateConfirmationEmailSweepEligibility>[1];
  assert.deepEqual(evaluateConfirmationEmailSweepEligibility(ppdf, cfg), { eligible: false, reason: 'awaiting_frozen_dispatch' });
  assert.deepEqual(evaluateConfirmationEmailSweepEligibility(ppdf, admit), { eligible: true, ageMs: NOW_MS - Date.parse(ppdf.paidAt!) });
  for (const [label, overrides] of [
    ['envelope ref', { confirmationEmailEnvelopeRef: { envelopeVersion: 1 } }],
    ['any claim', { emailResendClaimId: 'c', emailResendClaimKind: 'order_confirmation', emailResendClaimAt: '2026-09-21T10:00:00.000Z' }],
    ['unsettled submitter', { confirmationEmailDispatchLedger: ledger.slice(0, 1) }],
    ['no binding', { confirmationEmailRequestBinding: null }],
    ['refunded', { refundedAt: '2026-09-21T17:50:00.000Z' }],
  ] as const) {
    assert.equal(evaluateConfirmationEmailSweepEligibility({ ...ppdf, ...overrides } as unknown as OrderRecord, admit).eligible, false, label);
  }
});

// ── EMAIL-P09: live-clock transport budget at the fenced (binding) entrypoint ─

/** The real NBT over the real local store; the live clock moves right after
 *  the intent CAS lands (the committed-intent → pre-transport barrier). */
function fencedBarrierIo(onIntent: () => Promise<void> | void) {
  const seen = { reads: 0, transacts: 0 };
  const io = {
    read: async (...args: Parameters<typeof readOrderVersionedInNamespace>) => {
      seen.reads += 1;
      return readOrderVersionedInNamespace(...args);
    },
    transact: async (...args: Parameters<typeof withOrderTransactionInNamespace>) => {
      seen.transacts += 1;
      const result = await withOrderTransactionInNamespace(...args);
      if (seen.transacts === 1 && result.status === 'committed') await onIntent();
      return result;
    },
  };
  return { io, seen };
}

function fakeSdk(messageId: string) {
  const sends: Array<{ payload: unknown; options: unknown }> = [];
  let clients = 0;
  const createClient = () => {
    clients += 1;
    return {
      emails: {
        send: async (payload: unknown, options: unknown) => {
          sends.push({ payload, options });
          return { data: { id: messageId }, error: null };
        },
      },
    } as never;
  };
  return { createClient, sends, clients: () => clients };
}

const P09_FENCED_ROWS: Array<[string, number, boolean]> = [
  ['original +91s, beyond the 90s intent deadline, is refused', 91_000, false],
  ['exact +30s threshold (90s deadline - 60s budget) is refused', 30_000, false],
  ['+29s, one second of budget slack, reaches the fake SDK and is accepted', 29_000, true],
];

for (const [label, deltaMs, positive] of P09_FENCED_ROWS) {
  test(`EMAIL-P09 fenced dispatch: ${label}`, async (t) => {
    await withEnv({ ...FENCE_ENV, HSB_RESEND_API_KEY: 're_SYNTHETIC_not_a_key' }, () => localStore(async () => {
      const id = `ord_p09_fenced_${deltaMs}`;
      await persistOrder(makePaidOrder(id));
      let clock = NOW_MS;
      // Fixture correction: the intent deadline is observed on the record AT the
      // committed-intent barrier (an accepted receipt later clears it by design).
      let atIntent: OrderRecord | null = null;
      const raw = fencedBarrierIo(async () => {
        atIntent = await getOrderAuthoritative(id);
        clock = NOW_MS + deltaMs;
      });
      const sdk = fakeSdk('msg-p09-fenced');
      let legacySends = 0;
      const realNow = Date.now;
      Date.now = () => clock;
      let outcome: Awaited<ReturnType<typeof deliverOrderConfirmationEmail>>;
      try {
        outcome = await deliverOrderConfirmationEmail(id, {
          send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
          now: () => clock,
          log: () => {},
          errorLog: () => {},
          intentFence: { orderIo: raw.io as never, transportDeps: { createClient: sdk.createClient } },
        });
      } finally {
        Date.now = realNow;
      }
      assert.equal(legacySends, 0);
      assert.equal(raw.seen.reads, 1, 'one bound read');
      const stored = await getOrderAuthoritative(id);
      const intentRecord = atIntent as unknown as OrderRecord | null;
      assert.ok(intentRecord, 'the intent commit landed and was observed at the barrier');
      assert.equal(intentRecord?.confirmationEmailState, 'DISPATCH_INTENT_RECORDED');
      assert.equal(intentRecord?.confirmationEmailDispatchDeadlineAt, new Date(NOW_MS + 90_000).toISOString(), '90s intent deadline');
      const ledger = (stored?.confirmationEmailDispatchLedger ?? []) as Array<Record<string, unknown>>;
      if (positive) {
        assert.deepEqual(outcome, { status: 'sent' });
        assert.equal(sdk.sends.length, 1, 'the fake SDK was reached once');
        assert.deepEqual(sdk.sends[0].options, { idempotencyKey: `order-confirmation-${id}-primary-v1` });
        assert.equal(stored?.confirmationEmailState, 'ACCEPTED');
        assert.equal(stored?.confirmationEmailProviderMessageId, 'msg-p09-fenced');
        assert.deepEqual(ledger.map((fact) => fact.kind), ['intent', 'settled', 'acceptance']);
      } else {
        assert.equal(sdk.clients(), 0, 'zero SDK clients past the budget');
        assert.equal(sdk.sends.length, 0);
        assert.deepEqual(outcome, { status: 'snapshot_deferred', reason: 'transport_budget_elapsed' });
        assert.equal(raw.seen.transacts, 2, 'the intent commit, then one settlement');
        assert.equal(stored?.confirmationEmailDispatchDeadlineAt, new Date(NOW_MS + 90_000).toISOString(), 'the intent deadline stays');
        assert.equal(stored?.confirmationEmailState, 'DISPATCH_INTENT_RECORDED', 'no state change');
        assert.equal(typeof stored?.emailResendClaimId, 'string', 'the claim is not released');
        assert.equal(stored?.emailResendClaimKind, 'order_confirmation');
        assert.equal(stored?.emailResendClaimAt, new Date(NOW_MS).toISOString());
        assert.equal((stored?.confirmationEmailAttempts ?? []).length, 0);
        assert.equal(stored?.confirmationEmailSentAt ?? null, null);
        assert.deepEqual(ledger.map((fact) => fact.kind), ['intent', 'settled']);
        assert.equal(ledger[1].attemptId, ledger[0].attemptId);
        assert.equal(ledger[1].transport, 'refused_before_transport');
      }
      t.diagnostic(`EMAIL-FACTS ${JSON.stringify({
        row: 'P09-fenced', deltaMs, outcome: outcome.status, state: stored?.confirmationEmailState ?? null,
        ledger: ledger.map((fact) => (fact.kind === 'settled' ? `settled:${String(fact.transport)}` : String(fact.kind))),
        sdkClients: sdk.clients(), sdkSends: sdk.sends.length, legacySends, transacts: raw.seen.transacts,
        claimRetained: typeof stored?.emailResendClaimId === 'string',
      })}`);
    }));
  });
}

// ── EMAIL-P45: an exhausted binding-only PPDF budget is a durable, audited hold ─

test('EMAIL-P45 binding-only PPDF with 4 settled intents: held attempt_budget_exhausted with a confirmation_held audit, ledger unchanged, no transport', async (t) => {
  await withEnv(FENCE_ENV, () => localStore(async () => {
    const id = 'ord_p45_exhausted';
    const key = `order-confirmation-${id}-primary-v1`;
    const binding = {
      schemaVersion: 1, canonicalDigest: 'c'.repeat(64), canonicalBytes: 1200, templateVersion: 'hsb-order-confirmation-v1',
      accountLabel: 'hsb-resend-primary-v1', namespace: '', idempotencyKey: key, from: SENDER_PRIMARY, recipientDigest: 'd'.repeat(64),
    };
    const ledger: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 4; i += 1) {
      const at = `2026-09-21T17:0${i}:00.000Z`;
      ledger.push({ kind: 'intent', attemptId: `p45-a${i}`, claimId: `p45-c${i}`, at, canonicalDigest: 'c'.repeat(64), path: 'fenced' });
      ledger.push({ kind: 'settled', attemptId: `p45-a${i}`, at, transport: 'not_submitted' });
    }
    await seedSyntheticHistoricalOrder(makePaidOrder(id, {
      confirmationEmailState: 'PROVABLY_PRE_DISPATCH_FAILED',
      confirmationEmailRequestBinding: binding,
      confirmationEmailDispatchLedger: ledger,
      confirmationEmailFrom: SENDER_PRIMARY,
      confirmationEmailIdempotencyKey: key,
      confirmationEmailFirstDispatchIntentAt: '2026-09-21T17:01:00.000Z',
    } as Partial<OrderRecord>));
    const before = await getOrderAuthoritative(id);
    const sdk = fakeSdk('must-not-send');
    let legacySends = 0;
    const outcome = await deliverOrderConfirmationEmail(id, {
      send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
      now: () => NOW_MS,
      log: () => {},
      errorLog: () => {},
      intentFence: { transportDeps: { createClient: sdk.createClient } },
    });
    assert.deepEqual(outcome, { status: 'held', reason: 'attempt_budget_exhausted' });
    assert.equal(legacySends, 0);
    assert.equal(sdk.clients(), 0, 'no transport');
    const stored = await getOrderAuthoritative(id);
    assert.equal(stored?.confirmationEmailState, 'RECONCILIATION_REQUIRED');
    assert.equal(stored?.confirmationEmailHoldReason, 'attempt_budget_exhausted');
    assert.deepEqual(stored?.confirmationEmailDispatchLedger, before?.confirmationEmailDispatchLedger, 'ledger unchanged');
    assert.deepEqual(stored?.confirmationEmailRequestBinding, before?.confirmationEmailRequestBinding);
    assert.equal(stored?.confirmationEmailFirstDispatchIntentAt, '2026-09-21T17:01:00.000Z');
    assert.equal(stored?.emailResendClaimId ?? null, null);
    const held = (stored?.auditEvents ?? []).filter((event) => event.type === 'confirmation_held');
    assert.equal(held.length, 1, 'exactly one durable confirmation_held audit event');
    assert.equal(held[0].reason, 'attempt_budget_exhausted');
    assert.equal((held[0].meta as Record<string, unknown> | undefined)?.basis, 'attempt_budget_exhausted');
    t.diagnostic(`EMAIL-FACTS ${JSON.stringify({
      row: 'P45', outcome: outcome.status, state: stored?.confirmationEmailState ?? null, hold: stored?.confirmationEmailHoldReason ?? null,
      auditBasis: (held[0].meta as Record<string, unknown> | undefined)?.basis ?? null, ledgerFacts: (stored?.confirmationEmailDispatchLedger ?? []).length,
      ledgerUnchanged: JSON.stringify(stored?.confirmationEmailDispatchLedger) === JSON.stringify(before?.confirmationEmailDispatchLedger),
      sdkClients: sdk.clients(), legacySends,
    })}`);
  }));
});

// ── EMAIL-P29 / EMAIL-C4: requested-true fence with an invalid configuration ─

const C4_ROWS: Array<[string, Record<string, string | undefined>, string]> = [
  ['EMAIL-P29 namespace invalid', { HSB_BLOB_NAMESPACE: 'two/segments' }, 'namespace_invalid'],
  ['EMAIL-C4 epoch missing', { HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: undefined }, 'epoch_missing'],
  ['EMAIL-C4 epoch malformed', { HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: '2026-10-01T00:00:00Z' }, 'epoch_invalid'],
  ['EMAIL-C4 epoch before floor', { HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: '2026-09-21T12:48:51.664Z' }, 'epoch_before_floor'],
];

function c4FenceEnv(flag: string | undefined, overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    HSB_CONFIRMATION_INTENT_FENCE: flag,
    HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT,
    ...overrides,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env as NodeJS.ProcessEnv;
}

const C4_AMBIENT = { [WRITER_FLAG]: undefined, HSB_CONFIRMATION_INTENT_FENCE: undefined, HSB_BLOB_NAMESPACE: undefined, VERCEL: undefined, VERCEL_ENV: undefined, HSB_RESEND_API_KEY: undefined, RESEND_API_KEY: undefined };

/** Every order read / CAS / store / SDK seam a delivery could touch, counted. */
function c4Spies(order: OrderRecord) {
  const counts = { getOrder: 0, transact: 0, send: 0, rawRead: 0, rawTransact: 0, sdk: 0 };
  const cells = new Map<string, string>([[order.id, JSON.stringify(order)]]);
  const transact = (async (orderId: string, mutate: (o: OrderRecord) => { abort?: unknown; commit?: OrderRecord; result?: unknown }, opts: { notFound: () => unknown }) => {
    counts.transact += 1;
    if (!cells.has(orderId)) return opts.notFound();
    const decided = mutate(JSON.parse(cells.get(orderId)!) as OrderRecord);
    if ('abort' in decided) return decided.abort;
    cells.set(orderId, JSON.stringify(decided.commit));
    return decided.result;
  }) as unknown as OrderTransactImpl;
  return {
    counts,
    body: () => cells.get(order.id),
    deps: (env: NodeJS.ProcessEnv) => ({
      getOrder: async (orderId: string) => { counts.getOrder += 1; return cells.has(orderId) ? JSON.parse(cells.get(orderId)!) as OrderRecord : null; },
      transact,
      send: async () => { counts.send += 1; return { skipped: false as const, id: 'msg_c4_legacy' }; },
      now: () => NOW_MS,
      newClaimId: () => 'claim-c4',
      log: () => {},
      errorLog: () => {},
      intentFence: {
        env,
        orderIo: {
          read: async () => { counts.rawRead += 1; throw new Error('the fence order I/O must not be read'); },
          transact: async () => { counts.rawTransact += 1; throw new Error('the fence order I/O must not commit'); },
        } as never,
        transportDeps: { createClient: () => { counts.sdk += 1; throw new Error('the SDK must not be reached'); } },
      },
    }),
  };
}

for (const [label, overrides, reason] of C4_ROWS) {
  test(`${label}: fence requested exactly 'true' closes as snapshot_deferred ${reason} before any read, CAS, store or send — never the legacy fallback`, async (t) => {
    await withEnv(C4_AMBIENT, async () => {
      const order = makePaidOrder(`ord_c4_${reason}`);
      const spies = c4Spies(order);
      const before = spies.body();
      const outcome = await deliverOrderConfirmationEmail(order.id, spies.deps(c4FenceEnv('true', overrides)));
      assert.deepEqual(outcome, { status: 'snapshot_deferred', reason });
      assert.deepEqual(spies.counts, { getOrder: 0, transact: 0, send: 0, rawRead: 0, rawTransact: 0, sdk: 0 });
      assert.equal(spies.body(), before, 'the record is untouched');
      t.diagnostic(`EMAIL-FACTS ${JSON.stringify({ row: label.split(' ')[0], outcome, counters: spies.counts, unmutated: spies.body() === before })}`);
    });
  });
}

test('EMAIL-C4 genuine OFF: a fence flag that is not exactly true keeps the legacy path, even beside an invalid epoch and namespace', async () => {
  await withEnv(C4_AMBIENT, async () => {
    for (const flag of [undefined, 'false', 'TRUE', '1', ' true']) {
      const order = makePaidOrder(`ord_c4_off_${String(flag).replace(/\W+/g, '_')}`);
      const spies = c4Spies(order);
      const outcome = await deliverOrderConfirmationEmail(
        order.id,
        spies.deps(c4FenceEnv(flag, { HSB_CONFIRMATION_ENVELOPE_WRITER_EPOCH: 'garbage', HSB_BLOB_NAMESPACE: 'two/segments' })),
      );
      assert.deepEqual(outcome, { status: 'sent' }, String(flag));
      assert.equal(spies.counts.send, 1, `${String(flag)}: one legacy send`);
      assert.equal(spies.counts.rawRead + spies.counts.rawTransact + spies.counts.sdk, 0, `${String(flag)}: the fence is not reached`);
      assert.ok(JSON.parse(spies.body()!).confirmationEmailSentAt, 'the legacy receipt landed');
    }
  });
});

test('EMAIL-C4 valid retained fence: flag true with a valid epoch and namespace still takes the fenced route', async () => {
  await withEnv(C4_AMBIENT, async () => {
    const order = makePaidOrder('ord_c4_valid');
    const orderIo = rpOrderIo([order]);
    let legacySends = 0;
    let sdk = 0;
    const outcome = await deliverOrderConfirmationEmail(order.id, {
      send: async () => { legacySends += 1; return { skipped: false as const, id: 'legacy-must-not-send' }; },
      now: () => NOW_MS,
      log: () => {},
      errorLog: () => {},
      intentFence: {
        env: c4FenceEnv('true', {}),
        orderIo: orderIo.io as never,
        transportDeps: { createClient: () => { sdk += 1; throw new Error('no key, so no client'); } },
      },
    });
    assert.deepEqual(outcome, { status: 'failed', reason: 'send_error', errorClass: 'missing_resend_api_key' });
    assert.equal(legacySends, 0);
    assert.equal(sdk, 0);
    assert.equal(JSON.parse(orderIo.body(order.id)!).confirmationEmailState, 'PROVABLY_PRE_DISPATCH_FAILED');
  });
});

test('RP-4 (RL-3): the legacy receipt-failure release still fires with the dispatch flag on and a transport injected', async () => {
  await withEnv({ [WRITER_FLAG]: undefined, [DISPATCH_FLAG]: 'true' }, () => localStore(async () => {
    await persistOrder(makePaidOrder('ord_rp4_release'));
    let transactions = 0;
    const transact: OrderTransactImpl = (orderId, mutate, opts) => {
      transactions += 1;
      if (transactions === 2) return Promise.reject(new Error('durable store unavailable'));
      return withOrderTransaction(orderId, mutate, opts);
    };
    const frozen = untouchableFrozenTransport();
    const outcome = await deliverOrderConfirmationEmail('ord_rp4_release', {
      send: acceptedSend('msg_rp4'),
      transact,
      now: () => NOW_MS,
      log: () => {},
      errorLog: () => {},
      frozenDispatch: { transport: frozen.transport },
    });
    assert.deepEqual(outcome, { status: 'receipt_unrecorded', reason: 'write_failed' });
    assert.equal(transactions, 3, 'claim, failed receipt, then the release');
    const stored = await getOrderAuthoritative('ord_rp4_release');
    assert.equal(stored?.emailResendClaimId ?? null, null, 'the legacy release must still land');
    assert.equal(frozen.calls(), 0);
  }));
});
