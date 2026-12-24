/**
 * Opt-in customer bill path: offer policy -> quote bill -> lock -> settlement.
 * Synthetic fixtures only. No provider, payment, storage or network access.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { OrderRecord, PrintUpgradeLockV1, PrintUpgradeOfferV1, PrintUpgradeQuoteV1 } from '../src/lib/orders.ts';
import {
  attachPrintUpgradeBill,
  lockedPrintUpgradeTotalCents,
  pricePrintUpgradeCheckout,
  printUpgradeQuoteBill,
  type PrintUpgradeQuoteWithBill,
  type PrintUpgradeVerifiedRateLookup,
} from '../src/lib/print-upgrade-bill.ts';
import {
  PRINT_UPGRADE_STRIPE_KIND,
  buildPrintUpgradeCheckoutLineItems,
  printUpgradeCheckoutIdempotencyKey,
  printUpgradePricingMetadata,
  releasableOpenCheckout,
  settlementMismatch,
  type PrintUpgradeCheckoutSessionLike,
} from '../src/lib/print-upgrade-checkout.ts';
import { buildPrintUpgradeOfferEmail } from '../src/lib/print-upgrade-email.ts';
import {
  PrintUpgradePricingError,
  bindPrintUpgradeOfferPricing,
  type PrintUpgradeOfferPricingInput,
} from '../src/lib/print-upgrade-pricing.ts';

const ISSUED_AT = '2026-10-14T12:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);
const NOW_MS = ISSUED_MS + 10 * 60 * 1000;
const NOW = new Date(NOW_MS).toISOString();
const HOUR_MS = 60 * 60 * 1000;
const ORDER_ID = 'order_synthetic_1';
const OFFER_ID = 'puo_0123456789abcdef';
const QUOTE_ID = 'puq_0123456789abcdef';
const SESSION_ID = 'cs_test_synthetic1';
const SOURCE_SHA = 'b'.repeat(64);

// Synthetic terms, not any processor's actual rate.
const RATE = { rateId: 'rate_synthetic_v1', bps: 350, fixedCents: 30 };
const INCLUSIVE: PrintUpgradeOfferPricingInput = {
  version: 1,
  digitalAccess: 'purchased',
  policy: { kind: 'processing_inclusive_upgrade', rate: RATE },
};

const currentRate: PrintUpgradeVerifiedRateLookup = (terms) => ({
  ...terms,
  verifiedAtMs: ISSUED_MS - 60 * 1000,
  expiresAtMs: ISSUED_MS + 3 * HOUR_MS,
});

function makeOffer(
  pricing?: PrintUpgradeOfferPricingInput,
  purchaseKind: 'upgrade' | 'extra_copy' = 'upgrade',
): PrintUpgradeOfferV1 {
  return {
    version: 1,
    offerId: OFFER_ID,
    purchaseKind,
    tokenHash: 'a'.repeat(64),
    issuedAt: ISSUED_AT,
    expiresAt: new Date(ISSUED_MS + 24 * HOUR_MS).toISOString(),
    consumedAt: null,
    revokedAt: null,
    revokedReason: null,
    approvedSource: { sha256: SOURCE_SHA, pageCount: 26, label: null },
    approvedProofVersion: null,
    approvedProofAt: null,
    quotePageCounts: { classic: 32, premium: 26 },
    provider: 'lulu',
    ...(pricing ? { pricing: bindPrintUpgradeOfferPricing(pricing, OFFER_ID, purchaseKind) } : {}),
  } as unknown as PrintUpgradeOfferV1;
}

function makeQuote(): PrintUpgradeQuoteV1 {
  return {
    version: 1,
    quoteId: QUOTE_ID,
    quantity: 1,
    offerId: OFFER_ID,
    targetFormat: 'premium',
    provider: 'lulu',
    podPackageId: 'HC.TEST',
    shippingLevel: 'MAIL',
    pageCount: 26,
    currency: 'usd',
    printCents: 973,
    shippingCents: 449,
    fulfillmentCents: 150,
    taxCents: 161,
    totalCents: 1733,
    estimatedDeliveryStart: '2026-10-24',
    estimatedDeliveryEnd: '2026-10-31',
    shippingAddress: {
      name: 'Test Recipient', line1: '100 Example Street', line2: null,
      city: 'Sampletown', state: 'IL', zip: '60601', country: 'US',
    },
    issuedAt: ISSUED_AT,
    expiresAt: new Date(ISSUED_MS + HOUR_MS).toISOString(),
  } as unknown as PrintUpgradeQuoteV1;
}

/** An order with a bound open Session, round-tripped through JSON like storage. */
function makeOpenOrder(offer: PrintUpgradeOfferV1): OrderRecord {
  const quote = attachPrintUpgradeBill(offer, makeQuote(), currentRate, ISSUED_MS);
  const pricing = pricePrintUpgradeCheckout(offer, quote, currentRate, NOW_MS);
  const lock = {
    version: 1,
    quoteId: QUOTE_ID,
    purchaseKind: offer.purchaseKind ?? 'upgrade',
    quantity: 1,
    approvedSourceSha256: SOURCE_SHA,
    offerId: OFFER_ID,
    targetFormat: 'premium',
    totalCents: pricing ? pricing.bill.charge.customerTotalCents : quote.totalCents,
    currency: 'usd',
    status: 'open',
    stripeSessionId: SESSION_ID,
    checkoutUrl: 'https://checkout.example.test/session',
    idempotencyKey: printUpgradeCheckoutIdempotencyKey(ORDER_ID, QUOTE_ID),
    recipientName: 'Test Recipient',
    openedAt: NOW,
    expiresAt: new Date(NOW_MS + HOUR_MS).toISOString(),
    paidAt: null,
    stripePaymentIntentId: null,
    supersededStripeSessionIds: [],
    ...(pricing ? { customerPricing: pricing } : {}),
  };
  return JSON.parse(JSON.stringify({
    id: ORDER_ID,
    email: 'customer@example.test',
    childName: 'Sample',
    paymentStatus: 'paid',
    bookFormat: 'digital',
    printUpgradeStatus: 'checkout_open',
    printUpgradeStripeSessionId: SESSION_ID,
    printUpgradeOffer: offer,
    printUpgradeQuotes: [quote],
    printUpgradeLock: lock,
  })) as OrderRecord;
}

function makeSession(order: OrderRecord, overrides: Partial<PrintUpgradeCheckoutSessionLike> = {}): PrintUpgradeCheckoutSessionLike {
  const lock = order.printUpgradeLock as PrintUpgradeLockV1;
  return {
    id: SESSION_ID,
    mode: 'payment',
    payment_status: 'paid',
    currency: 'usd',
    client_reference_id: ORDER_ID,
    amount_subtotal: lock.totalCents,
    amount_total: lock.totalCents,
    metadata: {
      kind: PRINT_UPGRADE_STRIPE_KIND,
      orderId: ORDER_ID,
      offerId: OFFER_ID,
      quoteId: QUOTE_ID,
      targetFormat: 'premium',
      purchaseKind: lock.purchaseKind,
      quantity: '1',
      approvedSourceSha256: SOURCE_SHA,
      ...printUpgradePricingMetadata(lock),
    },
    ...overrides,
  };
}

function settle(order: OrderRecord, session: PrintUpgradeCheckoutSessionLike): string {
  const result = settlementMismatch(order, session, ORDER_ID, QUOTE_ID, 'premium');
  return 'reason' in result ? result.reason : 'ok';
}

test('legacy offers keep the unmodified quote, provider total and metadata', () => {
  const offer = makeOffer();
  const quote = makeQuote();
  assert.equal(attachPrintUpgradeBill(offer, quote, undefined, ISSUED_MS), quote);
  assert.equal(pricePrintUpgradeCheckout(offer, quote, undefined, NOW_MS), null);
  const order = makeOpenOrder(offer);
  const lock = order.printUpgradeLock as PrintUpgradeLockV1;
  assert.equal(lock.totalCents, 1733);
  assert.equal('customerPricing' in lock, false);
  assert.deepEqual(printUpgradePricingMetadata(lock), {});
  assert.equal(buildPrintUpgradeCheckoutLineItems(quote).length, 4);
  assert.equal(releasableOpenCheckout(order, offer, NOW_MS)?.totalCents, 1733);
  assert.equal(settle(order, makeSession(order)), 'ok');
});

test('an opted-in offer shows, locks and settles one customer total', () => {
  const offer = makeOffer(INCLUSIVE);
  const order = makeOpenOrder(offer);
  const quote = (order.printUpgradeQuotes ?? [])[0];
  const charge = printUpgradeQuoteBill(quote)?.charge;
  assert.ok(charge);
  assert.equal(quote.totalCents, 1733);
  assert.equal(charge.processingCents, 94);
  assert.equal(charge.customerTotalCents, 1827);

  const items = buildPrintUpgradeCheckoutLineItems(quote, charge);
  assert.equal(items.reduce((sum, item) => sum + item.price_data.unit_amount, 0), 1827);
  assert.deepEqual(
    items.filter((item) => item.price_data.product_data.name === 'Payment processing').map((item) => item.price_data.unit_amount),
    [94],
  );
  assert.equal(releasableOpenCheckout(order, offer, NOW_MS)?.totalCents, 1827);
  assert.equal(settle(order, makeSession(order)), 'ok');
});

test('extra copies stay at provider cost and refuse a processing policy', () => {
  assert.throws(() => makeOffer(INCLUSIVE, 'extra_copy'), PrintUpgradePricingError);
  const legacy = makeOpenOrder(makeOffer(undefined, 'extra_copy'));
  assert.equal(legacy.printUpgradeLock?.totalCents, 1733);
  const explicit = makeOpenOrder(makeOffer({
    version: 1, digitalAccess: 'purchased', policy: { kind: 'extra_copy_provider_cost' },
  }, 'extra_copy'));
  assert.equal(explicit.printUpgradeLock?.totalCents, 1733);
  assert.equal(settle(explicit, makeSession(explicit)), 'ok');
});

test('offer pricing is versioned and never defaulted', () => {
  const invalid = [
    { ...INCLUSIVE, version: 2 },
    { ...INCLUSIVE, digitalAccess: undefined },
    { ...INCLUSIVE, policy: { kind: 'processing_inclusive_upgrade' } },
    { ...INCLUSIVE, policy: { kind: 'processing_inclusive_upgrade', rate: { ...RATE, bps: undefined } } },
    { ...INCLUSIVE, policy: { kind: 'provider_cost', rate: RATE } },
    { ...INCLUSIVE, policy: { kind: 'unknown' } },
    null,
  ];
  for (const pricing of invalid) {
    assert.throws(
      () => bindPrintUpgradeOfferPricing(pricing as unknown as PrintUpgradeOfferPricingInput, OFFER_ID, 'upgrade'),
      PrintUpgradePricingError,
      JSON.stringify(pricing),
    );
  }
});

test('quoting and checkout fail closed without a current matching rate', () => {
  const offer = makeOffer(INCLUSIVE);
  const quote = attachPrintUpgradeBill(offer, makeQuote(), currentRate, ISSUED_MS);
  const lookups: Array<PrintUpgradeVerifiedRateLookup | undefined> = [
    undefined,
    () => undefined,
    (terms) => ({ ...terms, bps: terms.bps + 1, verifiedAtMs: ISSUED_MS - 1, expiresAtMs: ISSUED_MS + HOUR_MS }),
    (terms) => ({ ...terms, verifiedAtMs: ISSUED_MS - 2, expiresAtMs: ISSUED_MS - 1 }),
  ];
  for (const lookup of lookups) {
    assert.throws(() => attachPrintUpgradeBill(offer, makeQuote(), lookup, ISSUED_MS));
    assert.throws(() => pricePrintUpgradeCheckout(offer, quote, lookup, NOW_MS));
  }
});

test('checkout rejects a missing, altered, expired or unexpected bill', () => {
  const offer = makeOffer(INCLUSIVE);
  const quote: PrintUpgradeQuoteWithBill = attachPrintUpgradeBill(offer, makeQuote(), currentRate, ISSUED_MS);
  assert.throws(() => pricePrintUpgradeCheckout(offer, makeQuote(), currentRate, NOW_MS));
  assert.throws(() => pricePrintUpgradeCheckout(offer, { ...quote, printCents: 972, totalCents: 1732 }, currentRate, NOW_MS));
  assert.throws(() => pricePrintUpgradeCheckout(offer, { ...quote, podPackageId: 'SC.TEST' }, currentRate, NOW_MS));
  assert.throws(() => pricePrintUpgradeCheckout(offer, quote, currentRate, ISSUED_MS + HOUR_MS));
  assert.throws(() => pricePrintUpgradeCheckout(makeOffer(), quote, currentRate, NOW_MS));
  const bill = printUpgradeQuoteBill(quote);
  assert.ok(bill);
  const underpaid = { ...quote, customerBill: { ...bill, charge: { ...bill.charge, customerTotalCents: 1733, processingCents: 0 } } };
  assert.throws(() => pricePrintUpgradeCheckout(offer, underpaid, currentRate, NOW_MS));
});

test('settlement requires the exact customer amount and pricing metadata', () => {
  const order = makeOpenOrder(makeOffer(INCLUSIVE));
  for (const amount of [1733, 1826, 1828]) {
    assert.equal(settle(order, makeSession(order, { amount_subtotal: amount, amount_total: amount })), 'settlement_facts_mismatch');
  }
  const session = makeSession(order);
  for (const key of Object.keys(printUpgradePricingMetadata(order.printUpgradeLock as PrintUpgradeLockV1))) {
    assert.equal(settle(order, { ...session, metadata: { ...session.metadata, [key]: 'changed' } }), 'pricing_mismatch', key);
    const missing = { ...session.metadata };
    delete missing[key];
    assert.equal(settle(order, { ...session, metadata: missing }), 'pricing_mismatch', key);
  }
  const legacy = makeOpenOrder(makeOffer());
  const legacySession = makeSession(legacy);
  assert.equal(settle(legacy, { ...legacySession, metadata: { ...legacySession.metadata, pricingVersion: '1' } }), 'pricing_mismatch');
});

test('a changed offer, quote or lock cannot settle or release its URL', () => {
  const changes: Array<(order: Record<string, any>) => void> = [
    (order) => { order.printUpgradeOffer.pricing.policy.rate.bps = 360; },
    (order) => { order.printUpgradeOffer.pricing.digitalAccess = 'gifted'; },
    (order) => { delete order.printUpgradeOffer.pricing; },
    (order) => { delete order.printUpgradeQuotes[0].customerBill; },
    (order) => { order.printUpgradeQuotes[0].taxCents = 0; },
    (order) => { order.printUpgradeLock.totalCents = 1733; },
    (order) => { order.printUpgradeLock.customerPricing.bill.charge.customerTotalCents = 1733; },
    (order) => { order.printUpgradeLock.customerPricing.checkedAtMs += 1; },
    (order) => { delete order.printUpgradeLock.customerPricing; },
  ];
  changes.forEach((change, index) => {
    const order = makeOpenOrder(makeOffer(INCLUSIVE));
    const session = makeSession(order);
    change(order as unknown as Record<string, any>);
    assert.equal(settle(order, session), 'quote_lock_mismatch', `change ${index}`);
    assert.equal(releasableOpenCheckout(order, order.printUpgradeOffer as PrintUpgradeOfferV1, NOW_MS), null, `change ${index}`);
  });
});

test('a locked price is checked as of lock time, so late payment still settles', () => {
  const order = makeOpenOrder(makeOffer(INCLUSIVE));
  const lock = order.printUpgradeLock as PrintUpgradeLockV1;
  const offer = order.printUpgradeOffer as PrintUpgradeOfferV1;
  const quote = (order.printUpgradeQuotes ?? [])[0];
  assert.equal(lockedPrintUpgradeTotalCents(offer, quote, lock), 1827);
  // The quote window has passed, but the Session has not.
  assert.equal(releasableOpenCheckout(order, offer, ISSUED_MS + HOUR_MS + 1)?.totalCents, 1827);
});

test('the offer email claims print cost only when that is what is charged', () => {
  const input = { chooserUrl: 'https://example.test/upgrade', expiresAt: '2026-10-28T12:00:00.000Z', supportEmail: 'support@example.test' };
  const legacy = buildPrintUpgradeOfferEmail(makeOpenOrder(makeOffer()), input);
  assert.match(legacy.subject, /Pay only our print cost/);
  assert.match(legacy.text, /no markup/);
  assert.doesNotMatch(legacy.text, /payment processing/);
  const inclusive = buildPrintUpgradeOfferEmail(makeOpenOrder(makeOffer(INCLUSIVE)), input);
  for (const text of [inclusive.subject, inclusive.text, inclusive.html]) {
    assert.doesNotMatch(text, /no markup|at our cost|only our print cost|covers only/i);
  }
  assert.match(inclusive.text, /payment processing/);
});
