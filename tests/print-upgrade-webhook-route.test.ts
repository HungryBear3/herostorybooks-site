/**
 * The at-cost print upgrade through the REAL signed Stripe webhook route.
 *
 * Only a correctly signed `checkout.session.completed` whose metadata names
 * the bound Session, quote and format, for exactly the locked amount, settles
 * the upgrade. A replay is acknowledged without change; a tampered amount is
 * recorded as a conflict and acknowledged without applying; an unsigned body
 * is rejected; a `checkout.session.expired` reopens the offer. The webhook
 * never starts fulfillment, never emails, never touches a print provider —
 * every network call is intercepted and nothing leaves the host.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Stripe from 'stripe';
import { printReviewHolds } from '../src/lib/print-review-hold.ts';

import { POST } from '../src/app/api/webhooks/stripe/route.ts';
import { finalizationFingerprint } from '../src/lib/checkout-intake.ts';
import {
  __resetOrderStoreAdapterFactoryForTests,
  __setOrderStoreAdapterFactoryForTests,
  checkoutIntakeOrderContractDigest,
  createOrderRecord,
  getOrder,
  persistOrder,
  type OrderRecord,
} from '../src/lib/orders.ts';
import { prepareCustomerPrintUpgradeOffer } from '../src/lib/print-upgrade-offer.ts';
import { quotePrintUpgradeAtCost, type PrintCostQuoteProvider } from '../src/lib/print-upgrade-quote.ts';
import { PRINT_UPGRADE_STRIPE_KIND, openPrintUpgradeCheckout } from '../src/lib/print-upgrade-checkout.ts';

const WEBHOOK_SECRET = 'whsec_hsb_print_upgrade_local_test';
const STRIPE_KEY = 'sk_test_hsb_print_upgrade_local_test';
const APPROVED_SHA = '97312217e67bdc8845f5c03cd0d06533a1fe9a84bd030ce8fb25460e79f2ba38';
const NOW = '2026-10-14T12:00:00.000Z';
const ORDER_ID = 'ord_webhook_upgrade_1';
const ADDRESS = { name: 'Alexy Kaplun', line1: '1234 N Broadway', line2: null, city: 'Chicago', state: 'IL', zip: '60640', country: 'US' };

const MANAGED_ENV = [
  'HSB_ORDER_STORE_DIR', 'HSB_PAYMENT_RECOVERY_STORE_DIR', 'HSB_REQUIRE_DURABLE_PERSISTENCE',
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'VERCEL_ENV', 'VERCEL', 'BLOB_READ_WRITE_TOKEN',
  'GA4_MEASUREMENT_ID', 'GA4_API_SECRET', 'NEXT_PUBLIC_GA_MEASUREMENT_ID',
  'RESEND_API_KEY', 'HSB_RESEND_API_KEY', 'HSB_CONTROL_PLANE_SHADOW', 'LULU_CLIENT_KEY', 'LULU_CLIENT_SECRET',
] as const;

function setupStore() {
  const saved = new Map(MANAGED_ENV.map((key) => [key, process.env[key]]));
  const root = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-webhook-'));
  for (const key of MANAGED_ENV) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = path.join(root, 'orders');
  process.env.HSB_PAYMENT_RECOVERY_STORE_DIR = path.join(root, 'recovery');
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  process.env.STRIPE_SECRET_KEY = STRIPE_KEY;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  return () => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const provider: PrintCostQuoteProvider = {
  async quote(request) {
    const row = request.targetFormat === 'premium'
      ? { printCents: 1973, shippingCents: 449, fulfillmentCents: 150, taxCents: 260 }
      : { printCents: 812, shippingCents: 449, fulfillmentCents: 150, taxCents: 140 };
    return { provider: 'lulu', podPackageId: `${request.targetFormat}.PKG`, shippingLevel: 'MAIL', currency: 'usd', ...row, totalCents: row.printCents + row.shippingCents + row.fulfillmentCents + row.taxCents, estimatedDeliveryStart: '2026-10-20', estimatedDeliveryEnd: '2026-10-30' };
  },
};

async function seedOpenCheckout() {
  const order: OrderRecord = {
    ...createOrderRecord(
      { childName: 'ZQX-CHILD-7731', bookFormat: 'digital', email: 'zqx.parent.7731@example.invalid' },
      { id: ORDER_ID, now: '2026-09-01T12:00:00Z' },
    ),
    paymentStatus: 'paid',
    paidAt: '2026-09-01T12:05:00Z',
    settledAmountCents: 1900,
    stripeSessionId: 'cs_test_original_digital',
    fulfillmentMode: 'manual_hold',
    fulfillmentStatus: 'not_started',
  };
  await persistOrder(order);
  const prepared = await prepareCustomerPrintUpgradeOffer(ORDER_ID, { approvedSourceSha256: APPROVED_SHA, approvedSourcePageCount: 25, now: NOW });
  assert.ok(prepared.ok);
  const quoted = await quotePrintUpgradeAtCost(ORDER_ID, { token: prepared.token, shippingAddress: ADDRESS }, { provider, now: NOW });
  assert.ok(quoted.ok);
  const premium = quoted.quotes.find((q) => q.targetFormat === 'premium')!;
  const opened = await openPrintUpgradeCheckout(ORDER_ID, { token: prepared.token, quoteId: premium.quoteId }, {
    createCheckoutSession: async () => ({ id: 'cs_test_upgrade_webhook_1', url: 'https://checkout.stripe.test/x' }),
    baseUrl: 'https://hsb.test',
    now: NOW,
  });
  assert.ok(opened.ok);
  return { token: prepared.token, premium };
}

function completedEvent(quoteId: string, sessionOverrides: Record<string, unknown> = {}, metadataOverrides: Record<string, string> = {}) {
  return {
    id: 'evt_print_upgrade_1',
    object: 'event',
    type: 'checkout.session.completed',
    created: 1_800_000_000,
    data: {
      object: {
        id: 'cs_test_upgrade_webhook_1',
        object: 'checkout.session',
        client_reference_id: ORDER_ID,
        metadata: { kind: PRINT_UPGRADE_STRIPE_KIND, orderId: ORDER_ID, quoteId, targetFormat: 'premium', ...metadataOverrides },
        payment_intent: 'pi_test_upgrade_webhook_1',
        amount_total: 2832,
        amount_subtotal: 2832,
        currency: 'usd',
        mode: 'payment',
        payment_status: 'paid',
        ...sessionOverrides,
      },
    },
  };
}

function signed(event: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const signature = new Stripe(STRIPE_KEY).webhooks.generateTestHeaderString({ payload, secret });
  return new Request('http://127.0.0.1/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
}

async function runWebhook(request: Request): Promise<{ response: Response; lines: string[] }> {
  const lines: string[] = [];
  const sinks = ['error', 'warn', 'log', 'info'] as const;
  const originals = sinks.map((sink) => console[sink]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('this test must make no network call'); }) as typeof fetch;
  for (const sink of sinks) {
    console[sink] = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  }
  try {
    const response = await POST(request);
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { response, lines };
  } finally {
    globalThis.fetch = realFetch;
    sinks.forEach((sink, i) => { console[sink] = originals[i]; });
  }
}

test('signed completed Session settles the at-cost upgrade exactly once; replay is acknowledged without change', async () => {
  const cleanup = setupStore();
  try {
    const { premium } = await seedOpenCheckout();
    const first = await runWebhook(signed(completedEvent(premium.quoteId)));
    assert.equal(first.response.status, 200);
    assert.deepEqual(await first.response.json(), { received: true, printUpgradeAtCost: 'paid' });
    const stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.printUpgradeStatus, 'paid');
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.printUpgradeTargetFormat, 'premium');
    assert.equal(stored.printUpgradeAmountCents, 2832);
    assert.equal(stored.printUpgradeOffer?.consumedAt != null, true);
    assert.equal(stored.fulfillmentStatus, 'not_started');
    assert.equal(stored.printJobId ?? null, null);
    assert.equal(stored.paymentStatus, 'paid');
    assert.equal(stored.settledAmountCents, 1900);
    assert.ok(!first.lines.some((l) => /kickoff|fulfillment|confirmation-email|lulu/i.test(l)), first.lines.join('\n'));
    assert.ok(!first.lines.some((l) => /zqx\.parent|ZQX-CHILD|Broadway|60640/.test(l)), 'no PII in logs');

    const replay = await runWebhook(signed(completedEvent(premium.quoteId)));
    assert.equal(replay.response.status, 200);
    assert.deepEqual(await replay.response.json(), { received: true, printUpgradeAtCost: 'replay' });
    const after = (await getOrder(ORDER_ID))!;
    assert.equal(after.printUpgradePaidAt, stored.printUpgradePaidAt);
    assert.equal((after.auditEvents ?? []).filter((e) => e.type === 'print_upgrade_at_cost_paid').length, 1);
  } finally {
    cleanup();
  }
});

test('a tampered amount or wrong signature never settles', async () => {
  const cleanup = setupStore();
  try {
    const { premium } = await seedOpenCheckout();
    const unsigned = await runWebhook(signed(completedEvent(premium.quoteId), 'whsec_wrong'));
    assert.equal(unsigned.response.status, 400);

    const tampered = await runWebhook(signed(completedEvent(premium.quoteId, { amount_total: 1000, amount_subtotal: 1000 })));
    assert.equal(tampered.response.status, 200);
    assert.deepEqual(await tampered.response.json(), { received: true, printUpgradeAtCost: 'conflict_recorded' });
    const stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.printUpgradeStatus, 'checkout_open');
    assert.equal((stored.auditEvents ?? []).filter((e) => e.type === 'print_upgrade_settlement_conflict').length, 1);

    const badMeta = await runWebhook(signed(completedEvent(premium.quoteId, {}, { quoteId: '' })));
    assert.equal(badMeta.response.status, 409);
    assert.equal((await getOrder(ORDER_ID))!.bookFormat, 'digital');
  } finally {
    cleanup();
  }
});

test('a legacy retail-delta print_upgrade Session is still routed to the legacy branch, not the at-cost settlement', async () => {
  const cleanup = setupStore();
  try {
    const { premium } = await seedOpenCheckout();
    const legacy = await runWebhook(signed(completedEvent(premium.quoteId, {}, { kind: 'print_upgrade' })));
    assert.equal(legacy.response.status, 200);
    const body = await legacy.response.json() as Record<string, unknown>;
    assert.equal('printUpgradeAtCost' in body, false);
    const stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.printUpgradeStatus, 'checkout_open');
  } finally {
    cleanup();
  }
});

const LEGACY_SESSION = 'cs_test_legacy_upgrade_1';

/** A paid digital order with a signed intake contract and an open legacy retail-delta Session. */
async function seedLegacyCheckout(overrides: Partial<OrderRecord> = {}): Promise<OrderRecord> {
  const intakeId = `intake_${'1'.repeat(32)}`;
  const order: OrderRecord = {
    ...createOrderRecord(
      { childName: 'ZQX-CHILD-7731', bookFormat: 'digital', email: 'zqx.parent.7731@example.invalid' },
      { id: ORDER_ID, now: '2026-09-01T12:00:00Z' },
    ),
    paymentStatus: 'paid',
    paidAt: '2026-09-01T12:05:00Z',
    settledAmountCents: 1900,
    stripeSessionId: 'cs_test_original_digital',
    stripePaymentIntentId: 'pi_test_original_digital',
    fulfillmentMode: 'manual_hold',
    fulfillmentStatus: 'not_started',
    shippingAddress: { line1: '1 Original Way', line2: null, city: 'Chicago', state: 'IL', zip: '60601', country: 'US' },
    printUpgradeStatus: 'checkout_open',
    printUpgradeStripeSessionId: LEGACY_SESSION,
    printUpgradeTargetFormat: 'premium',
    printUpgradeAmountCents: 4500,
    checkoutIntake: { intakeId, fingerprint: finalizationFingerprint(intakeId, []), orderContractDigest: '0'.repeat(64), selection: [] },
    checkoutIntakeMediaRetention: { status: 'active', activatedAt: '2026-09-01T12:00:00.000Z' },
    ...overrides,
  };
  order.checkoutIntake!.orderContractDigest = checkoutIntakeOrderContractDigest(order)!;
  await persistOrder(order);
  return (await getOrder(ORDER_ID))!;
}

function legacyEvent(sessionOverrides: Record<string, unknown> = {}) {
  return completedEvent('unused', {
    id: LEGACY_SESSION,
    payment_intent: 'pi_test_legacy_upgrade_1',
    amount_subtotal: 4500,
    amount_total: 5300,
    total_details: { amount_discount: 0, amount_shipping: 500, amount_tax: 300 },
    customer_details: { phone: '+13125550100' },
    collected_information: {
      shipping_details: {
        name: 'Alexy Kaplun',
        address: { line1: '1234 N Broadway', line2: null, city: 'Chicago', state: 'IL', postal_code: '60640', country: 'US' },
      },
    },
    ...sessionOverrides,
  }, { kind: 'print_upgrade' });
}

function legacyReceiptOf(order: OrderRecord): Record<string, unknown> | null {
  return ((order as unknown as Record<string, unknown>).legacyPrintUpgradeSettlement ?? null) as Record<string, unknown> | null;
}

function conflictsOf(order: OrderRecord) {
  return (order.auditEvents ?? []).filter((event) => event.type === 'print_upgrade_settlement_conflict');
}

test('legacy print_upgrade: settles an intake-bound order onto a separate receipt, and replays safely after a later offer', async () => {
  const cleanup = setupStore();
  try {
    const before = await seedLegacyCheckout();
    const first = await runWebhook(signed(legacyEvent()));
    assert.equal(first.response.status, 200, first.lines.join('\n'));
    assert.deepEqual(await first.response.json(), { received: true, printUpgradeRecorded: true });

    const stored = (await getOrder(ORDER_ID))!;
    for (const field of [
      'bookFormat', 'formatLabel', 'priceCents', 'deliveryExpectation', 'settledAmountCents', 'stripeSessionId',
      'stripePaymentIntentId', 'paymentStatus', 'paidAt', 'shippingAddress', 'checkoutIntake', 'fulfillmentStatus',
      'proofVersion', 'proofApprovedAt', 'proofReviewedVersion', 'proofSourceFingerprint', 'printJobId',
    ] as const) assert.deepEqual(stored[field], before[field], field);
    assert.equal(checkoutIntakeOrderContractDigest(stored), checkoutIntakeOrderContractDigest(before));
    assert.equal(stored.printUpgradeStatus, 'paid');
    const receipt = legacyReceiptOf(stored);
    assert.deepEqual(printReviewHolds(stored), ['Legacy upgrade · '+(stored.printUpgradeTargetFormat === 'premium' ? 'Hardcover' : 'Softcover')]);
    assert.ok(receipt);
    assert.deepEqual(
      [receipt.deltaCents, receipt.shippingCents, receipt.taxCents, receipt.totalCents, receipt.originalSettledAmountCents],
      [4500, 500, 300, 5300, 1900],
    );
    assert.equal(receipt.paymentIntentId, 'pi_test_legacy_upgrade_1');
    assert.deepEqual(receipt.shippingAddress, { ...ADDRESS, phone: '+13125550100' });
    assert.equal(/Broadway|3125550100/.test(JSON.stringify(stored.auditEvents)), false, 'no contact in the audit trail');
    assert.ok(!first.lines.some((line) => /kickoff|confirmation-email|lulu/i.test(line)), first.lines.join('\n'));
    assert.ok(!first.lines.some((line) => /zqx\.parent|ZQX-CHILD|Broadway|60640|3125550100/.test(line)), 'no PII in logs');

    // A later extra-copy offer resets the mutable summary; the receipt still proves the replay.
    const offer = await prepareCustomerPrintUpgradeOffer(ORDER_ID, {
      purchaseKind: 'extra_copy', approvedSourceSha256: APPROVED_SHA, approvedSourcePageCount: 25,
    });
    assert.equal(offer.ok, true);
    const moved = (await getOrder(ORDER_ID))!;
    assert.equal(moved.printUpgradeStatus, 'offered');
    const replay = await runWebhook(signed({ ...legacyEvent(), id: 'evt_legacy_replay' }));
    assert.equal(replay.response.status, 200);
    assert.deepEqual(await replay.response.json(), { received: true, printUpgradeRecorded: true, replay: true });
    assert.deepEqual(await getOrder(ORDER_ID), moved, 'replay writes nothing');

    // The same Session with a different PaymentIntent contradicts the receipt.
    const contradiction = await runWebhook(signed(legacyEvent({ payment_intent: 'pi_test_someone_else' })));
    assert.equal(contradiction.response.status, 200);
    assert.deepEqual(await contradiction.response.json(), { received: true, printUpgradeRecoveryRecorded: true });
    const contested = (await getOrder(ORDER_ID))!;
    assert.deepEqual(legacyReceiptOf(contested), receipt, 'the receipt is write-once');
    assert.equal(conflictsOf(contested).length, 1);
    assert.equal(conflictsOf(contested)[0].meta?.reason, 'settled_session_facts_contradiction');
  } finally {
    cleanup();
  }
});

test('legacy print_upgrade: every refusal is a durable conflict before the 200, and applies nothing', async () => {
  const cases: Array<[string, Partial<OrderRecord>, Record<string, unknown>]> = [
    ['discounted', {}, { amount_total: 4000, total_details: { amount_discount: 500, amount_shipping: 0, amount_tax: 0 } }],
    ['discount hidden by shipping', {}, { amount_total: 4500, total_details: { amount_discount: 500, amount_shipping: 500, amount_tax: 0 } }],
    ['total does not add up', {}, { amount_total: 5301 }],
    ['wrong delta', {}, { amount_subtotal: 4400, amount_total: 5200 }],
    ['malformed tax', {}, { total_details: { amount_discount: 0, amount_shipping: 500, amount_tax: '300' } }],
    ['unpaid', {}, { payment_status: 'unpaid' }],
    ['wrong currency', {}, { currency: 'eur' }],
    ['reference mismatch', {}, { client_reference_id: 'ord_someone_else' }],
    ['different session', {}, { id: 'cs_test_legacy_other' }],
    ['original payment intent reused', {}, { payment_intent: 'pi_test_original_digital' }],
    ['refund claim in progress', { refundClaimId: 'claim_1' }, {}],
    ['internal disposition', { internalDisposition: 'abandoned_internal_test' }, {}],
  ];
  for (const [label, orderOverrides, sessionOverrides] of cases) {
    const cleanup = setupStore();
    try {
      const before = await seedLegacyCheckout(orderOverrides);
      const result = await runWebhook(signed(legacyEvent(sessionOverrides)));
      assert.equal(result.response.status, 200, `${label}: ${result.lines.join('\n')}`);
      assert.deepEqual(await result.response.json(), { received: true, printUpgradeRecoveryRecorded: true }, label);
      const stored = (await getOrder(ORDER_ID))!;
      assert.equal(conflictsOf(stored).length, 1, label);
      assert.equal(legacyReceiptOf(stored), null, label);
    assert.deepEqual(printReviewHolds(stored), []);
      assert.deepEqual(
        { ...stored, auditEvents: null, updatedAt: null },
        { ...before, auditEvents: null, updatedAt: null },
        `${label}: only the conflict is written`,
      );
    } finally {
      cleanup();
    }
  }
});

test('legacy print_upgrade: a conflict that cannot be persisted is never acknowledged', async () => {
  const cleanup = setupStore();
  try {
    const before = await seedLegacyCheckout();
    let writes = 0;
    __setOrderStoreAdapterFactoryForTests(() => ({
      kind: 'synthetic-write-outage',
      async readVersioned() { return { body: JSON.stringify(before), version: 'v1' }; },
      async createIfAbsent() { throw new Error('synthetic store outage'); },
      async replaceIfVersion() { writes += 1; throw new Error('synthetic store outage'); },
    }));
    const result = await runWebhook(signed(legacyEvent({ amount_total: 5301 })));
    assert.equal(result.response.status, 500);
    assert.equal(writes, 1, 'the conflict write was attempted');
    assert.deepEqual(await getOrder(ORDER_ID), before);
  } finally {
    __resetOrderStoreAdapterFactoryForTests();
    cleanup();
  }
});

test('checkout.session.expired for the bound Session reopens the offer; other expiries are ignored', async () => {
  const cleanup = setupStore();
  try {
    await seedOpenCheckout();
    const expired = await runWebhook(signed({
      id: 'evt_print_upgrade_expired',
      object: 'event',
      type: 'checkout.session.expired',
      created: 1_800_000_100,
      data: { object: { id: 'cs_test_upgrade_webhook_1', object: 'checkout.session', metadata: { kind: PRINT_UPGRADE_STRIPE_KIND, orderId: ORDER_ID } } },
    }));
    assert.equal(expired.response.status, 200);
    assert.deepEqual(await expired.response.json(), { received: true, printUpgradeAtCost: 'expired' });
    const stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.printUpgradeStatus, 'offered');
    assert.equal(stored.printUpgradeLock?.status, 'expired');

    const other = await runWebhook(signed({
      id: 'evt_other_expired',
      object: 'event',
      type: 'checkout.session.expired',
      created: 1_800_000_200,
      data: { object: { id: 'cs_test_original_digital', object: 'checkout.session', metadata: { orderId: ORDER_ID } } },
    }));
    assert.equal(other.response.status, 200);
    assert.deepEqual(await other.response.json(), { received: true });
  } finally {
    cleanup();
  }
});

test('delayed payment: a completed-but-unpaid Session is refused and recorded, an async success event settles nothing, and the eventual paid completion still settles exactly once', async () => {
  const cleanup = setupStore();
  try {
    const { premium } = await seedOpenCheckout();

    const unpaid = await runWebhook(signed(completedEvent(premium.quoteId, { payment_status: 'unpaid' })));
    assert.equal(unpaid.response.status, 200);
    assert.deepEqual(await unpaid.response.json(), { received: true, printUpgradeAtCost: 'conflict_recorded' });
    let stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.printUpgradeStatus, 'checkout_open');
    assert.equal(stored.printUpgradeLock?.status, 'open');
    assert.equal(stored.printUpgradeOffer?.consumedAt ?? null, null);
    assert.equal((stored.printCopyPurchases ?? []).length, 0);
    assert.ok(!unpaid.lines.some((l) => /kickoff|fulfillment|confirmation-email|lulu/i.test(l)), unpaid.lines.join('\n'));

    // Checkout is pinned to card, so Stripe cannot send this for the at-cost
    // kind; if it ever did, it is acknowledged and settles nothing.
    const asyncSuccess = await runWebhook(signed({ ...completedEvent(premium.quoteId), id: 'evt_async_success', type: 'checkout.session.async_payment_succeeded' }));
    assert.equal(asyncSuccess.response.status, 200);
    assert.deepEqual(await asyncSuccess.response.json(), { received: true });
    stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.printUpgradeStatus, 'checkout_open');
    assert.equal((stored.printCopyPurchases ?? []).length, 0);

    const paid = await runWebhook(signed({ ...completedEvent(premium.quoteId), id: 'evt_paid_completion' }));
    assert.equal(paid.response.status, 200);
    assert.deepEqual(await paid.response.json(), { received: true, printUpgradeAtCost: 'paid' });
    stored = (await getOrder(ORDER_ID))!;
    assert.equal(stored.printUpgradeStatus, 'paid');
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.printUpgradeTargetFormat, 'premium');
    assert.equal((stored.printCopyPurchases ?? []).length, 1);
    assert.deepEqual(printReviewHolds(stored), ['Print copy · Hardcover']);
    const purchase = stored.printCopyPurchases![0];
    assert.deepEqual(printReviewHolds({...stored, printCopyPurchases: [{...purchase, printStatus:'submitted'}]}), []);
    assert.deepEqual(printReviewHolds({...stored, paymentStatus:'refunded'}), ['Print copy · Hardcover']);
    assert.equal((stored.auditEvents ?? []).filter((e) => e.type === 'print_upgrade_at_cost_paid').length, 1);
    assert.equal((stored.auditEvents ?? []).filter((e) => e.type === 'print_upgrade_settlement_conflict').length, 1);
  } finally {
    cleanup();
  }
});

test('webhook source: the at-cost branch delegates to the lib settlement and never reaches fulfillment, email or print', () => {
  const src = readFileSync('src/app/api/webhooks/stripe/route.ts', 'utf8');
  const start = src.indexOf('PRINT_UPGRADE_STRIPE_KIND');
  assert.ok(start > 0, 'route references PRINT_UPGRADE_STRIPE_KIND');
  const branchStart = src.indexOf(`kind === PRINT_UPGRADE_STRIPE_KIND`);
  assert.ok(branchStart > 0, 'route branches on the at-cost kind');
  const branch = src.slice(branchStart, src.indexOf("kind === 'print_upgrade'", branchStart));
  assert.ok(branch.length > 0, 'at-cost branch precedes the legacy branch');
  assert.match(branch, /settlePrintUpgradeAtCostSession/);
  assert.doesNotMatch(branch, /scheduleFulfillmentKickoff|scheduleOrderConfirmationEmail|recordPrintUpgradePayment|calculatePrintUpgrade|updateOrderPayment|settleOrderPayment|submitPrintJob/);
});
