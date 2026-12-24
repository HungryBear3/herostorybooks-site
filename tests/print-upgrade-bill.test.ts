/**
 * Print upgrade bill: validated provider quote plus a separate customer charge.
 * All fixtures are synthetic. No provider, payment, storage or network access.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { PrintUpgradeQuoteV1 } from '../src/lib/orders.ts';
import {
  PrintUpgradeBillError,
  createPrintUpgradeBill,
  recheckPrintUpgradeBill,
  type PrintUpgradeBillErrorCode,
  type PrintUpgradeBillInput,
} from '../src/lib/print-upgrade-bill.ts';
import {
  PrintUpgradePricingError,
  type PrintUpgradePricingErrorCode,
} from '../src/lib/print-upgrade-pricing.ts';
import { PRINT_UPGRADE_QUOTE_TTL_MS, luluCostCalculationToQuote } from '../src/lib/print-upgrade-quote.ts';

const ISSUED_AT = '2026-10-14T12:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);
const EXPIRES_MS = ISSUED_MS + PRINT_UPGRADE_QUOTE_TTL_MS;
const NOW_MS = ISSUED_MS + 10 * 60 * 1000;
const OFFER_ID = 'offer_synthetic_0001';
const QUOTE_ID = 'puq_0123456789abcdef';

const ADDRESS = {
  name: 'Test Recipient',
  line1: '100 Example Street',
  line2: null,
  city: 'Sampletown',
  state: 'IL',
  zip: '60601',
  country: 'US',
};

// Synthetic terms, not any processor's actual rate.
const TERMS = { offerId: OFFER_ID, rateId: 'rate_synthetic_v1', bps: 350, fixedCents: 30 };
const VERIFIED_RATE = {
  ...TERMS,
  verifiedAtMs: ISSUED_MS - 60 * 1000,
  expiresAtMs: ISSUED_MS + 3 * 60 * 60 * 1000,
};

/** Components run through the real parser: 973 + 449 + 150 + 161 = 1733. */
function makeQuote(overrides: Record<string, unknown> = {}): PrintUpgradeQuoteV1 {
  const costs = luluCostCalculationToQuote({
    currency: 'USD',
    line_item_costs: [{ quantity: 1, total_cost_excl_tax: '9.73', total_tax: '1.00', total_cost_incl_tax: '10.73' }],
    shipping_cost: { total_cost_excl_tax: '4.49', total_tax: '0.46', total_cost_incl_tax: '4.95' },
    fulfillment_cost: { total_cost_excl_tax: '1.50', total_cost_incl_tax: '1.65' },
    total_cost_incl_tax: '17.33',
  }, { podPackageId: 'HC.TEST', shippingLevel: 'MAIL' });
  return {
    version: 1,
    quoteId: QUOTE_ID,
    quantity: 1,
    offerId: OFFER_ID,
    targetFormat: 'premium',
    pageCount: 26,
    ...costs,
    estimatedDeliveryStart: '2026-10-24',
    estimatedDeliveryEnd: '2026-10-31',
    shippingAddress: { ...ADDRESS },
    issuedAt: ISSUED_AT,
    expiresAt: new Date(EXPIRES_MS).toISOString(),
    ...overrides,
  } as unknown as PrintUpgradeQuoteV1;
}

function makeInput(overrides: Partial<PrintUpgradeBillInput> = {}): PrintUpgradeBillInput {
  return {
    quote: makeQuote(),
    expected: {
      quoteId: QUOTE_ID,
      offerId: OFFER_ID,
      targetFormat: 'premium',
      quantity: 1,
      pageCount: 26,
      shippingAddress: { ...ADDRESS },
    },
    policy: { kind: 'processing_inclusive_upgrade', rate: { ...TERMS } },
    digitalAccess: 'purchased',
    verifiedRate: { ...VERIFIED_RATE },
    nowMs: NOW_MS,
    ...overrides,
  };
}

function withExpected(overrides: Partial<PrintUpgradeBillInput['expected']>): PrintUpgradeBillInput {
  const input = makeInput();
  return { ...input, expected: { ...input.expected, ...overrides } };
}

function rejectsBill(code: PrintUpgradeBillErrorCode, run: () => unknown, label: string = code) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof PrintUpgradeBillError, `${label}: ${String(error)}`);
    assert.equal(error.code, code, label);
    return true;
  });
}

function rejectsPrice(code: PrintUpgradePricingErrorCode, run: () => unknown, label: string = code) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof PrintUpgradePricingError, `${label}: ${String(error)}`);
    assert.equal(error.code, code, label);
    return true;
  });
}

test('bill: gifted and purchased access pay the same, with the provider quote unchanged', () => {
  for (const digitalAccess of ['purchased', 'gifted'] as const) {
    const input = makeInput({ digitalAccess });
    const before = structuredClone(input.quote);
    const bill = createPrintUpgradeBill(input);
    assert.deepEqual(bill.quote, before);
    assert.deepEqual(input.quote, before);
    assert.equal(bill.quote.totalCents, 1733);
    assert.equal(bill.charge.providerTotalCents, 1733);
    assert.equal(bill.charge.processingCents, 94);
    assert.equal(bill.charge.customerTotalCents, 1827);
    assert.equal(bill.charge.digitalAccess, digitalAccess);
    assert.deepEqual(recheckPrintUpgradeBill(JSON.parse(JSON.stringify(bill)), input), bill);
  }
});

test('bill: legacy, provider-cost and extra-copy offers charge exactly the provider total', () => {
  const policies: PrintUpgradeBillInput['policy'][] = [
    undefined,
    { kind: 'provider_cost' },
    { kind: 'extra_copy_provider_cost' },
  ];
  for (const policy of policies) {
    const input = makeInput({ policy, verifiedRate: undefined });
    const bill = createPrintUpgradeBill(input);
    assert.equal(bill.charge.customerTotalCents, 1733);
    assert.equal(bill.charge.processingCents, 0);
    assert.equal(bill.charge.rate, null);
    assert.deepEqual(recheckPrintUpgradeBill(bill, input), bill);
  }
});

test('bill: quote expiry and issue window are enforced, including at recheck', () => {
  const bill = createPrintUpgradeBill(makeInput());
  assert.deepEqual(recheckPrintUpgradeBill(bill, makeInput({ nowMs: EXPIRES_MS - 1 })), bill);
  rejectsBill('quote_expired', () => recheckPrintUpgradeBill(bill, makeInput({ nowMs: EXPIRES_MS })));
  rejectsBill('quote_expired', () => createPrintUpgradeBill(makeInput({ nowMs: EXPIRES_MS + 1 })));
  rejectsBill('invalid_quote_window', () => createPrintUpgradeBill(makeInput({ nowMs: ISSUED_MS - 1 })));
  for (const overrides of [
    { expiresAt: 'not a date' },
    { expiresAt: null },
    { issuedAt: undefined },
    { expiresAt: ISSUED_AT },
    { expiresAt: new Date(EXPIRES_MS + 1).toISOString() },
  ]) {
    rejectsBill('invalid_quote_window', () => createPrintUpgradeBill(makeInput({ quote: makeQuote(overrides) })), JSON.stringify(overrides));
  }
  for (const nowMs of [Number.NaN, -1, 1.5]) {
    rejectsBill('invalid_input', () => createPrintUpgradeBill(makeInput({ nowMs })));
  }
});

test('bill: every component must be present, integral, non-negative and add up', () => {
  for (const key of ['printCents', 'shippingCents', 'fulfillmentCents', 'taxCents', 'totalCents']) {
    for (const value of [undefined, null, '100', -1, -0, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      rejectsBill('invalid_components', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ [key]: value }) })), `${key}=${String(value)}`);
    }
  }
  rejectsBill('invalid_components', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ totalCents: 1732 }) })));
  rejectsBill('invalid_components', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ taxCents: 0 }) })));
  rejectsBill('invalid_components', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ printCents: 0, totalCents: 760 }) })));
});

test('bill: malformed quotes and non-USD currency are rejected', () => {
  for (const currency of ['eur', 'USD', undefined]) {
    rejectsBill('invalid_currency', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ currency }) })));
  }
  for (const overrides of [
    { version: 2 },
    { provider: 'other' },
    { quoteId: '' },
    { offerId: ' padded ' },
    { podPackageId: '' },
    { shippingLevel: undefined },
    { targetFormat: 'digital' },
    { quantity: 0 },
    { quantity: 11 },
    { pageCount: 0 },
  ]) {
    rejectsBill('invalid_quote', () => createPrintUpgradeBill(makeInput({ quote: makeQuote(overrides) })), JSON.stringify(overrides));
  }
  rejectsBill('invalid_quote', () => createPrintUpgradeBill(makeInput({ quote: null as unknown as PrintUpgradeQuoteV1 })));
  for (const shippingAddress of [null, { ...ADDRESS, country: 'CA' }, { ...ADDRESS, state: 'il' }, { ...ADDRESS, extra: 'x' }]) {
    rejectsBill('invalid_destination', () => createPrintUpgradeBill(makeInput({ quote: makeQuote({ shippingAddress }) })), JSON.stringify(shippingAddress));
  }
});

test('bill: offer, quote, target, quantity, page count and destination are bound', () => {
  rejectsBill('offer_mismatch', () => createPrintUpgradeBill(withExpected({ offerId: 'offer_other' })));
  rejectsBill('quote_id_mismatch', () => createPrintUpgradeBill(withExpected({ quoteId: 'puq_fedcba9876543210' })));
  rejectsBill('target_mismatch', () => createPrintUpgradeBill(withExpected({ targetFormat: 'classic' })));
  rejectsBill('quantity_mismatch', () => createPrintUpgradeBill(withExpected({ quantity: 2 })));
  rejectsBill('page_count_mismatch', () => createPrintUpgradeBill(withExpected({ pageCount: 32 })));
  for (const change of [
    { name: 'Another Recipient' },
    { line1: '101 Example Street' },
    { line2: 'Unit 2' },
    { city: 'Otherville' },
    { state: 'WI' },
    { zip: '60602' },
    { country: 'CA' },
  ]) {
    rejectsBill('destination_mismatch', () => createPrintUpgradeBill(withExpected({ shippingAddress: { ...ADDRESS, ...change } })), JSON.stringify(change));
  }
});

test('bill: rate terms must belong to the offer and match a fresh verified rate', () => {
  const bill = createPrintUpgradeBill(makeInput());
  rejectsPrice('rate_missing', () => recheckPrintUpgradeBill(bill, makeInput({ verifiedRate: undefined })));
  rejectsPrice('rate_changed', () => recheckPrintUpgradeBill(bill, makeInput({ verifiedRate: { ...VERIFIED_RATE, bps: 360 } })));
  rejectsPrice('rate_stale', () => recheckPrintUpgradeBill(bill, makeInput({ verifiedRate: { ...VERIFIED_RATE, expiresAtMs: NOW_MS } })));
  rejectsPrice('invalid_policy', () => createPrintUpgradeBill(makeInput({
    policy: { kind: 'processing_inclusive_upgrade', rate: { ...TERMS, offerId: 'offer_other' } },
  })));
});

test('bill: later input mutation cannot reach the bill, and the bill is frozen', () => {
  const input = makeInput();
  const bill = createPrintUpgradeBill(input);
  const before = structuredClone(bill);
  input.quote.totalCents = 1;
  input.quote.shippingAddress.line1 = '999 Changed Street';
  assert.deepEqual(bill, before);
  for (const value of [bill, bill.quote, bill.quote.shippingAddress, bill.charge]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => { (bill.quote as PrintUpgradeQuoteV1).totalCents = 1; }, TypeError);
});

test('recheck: an underpaying or altered charge is rejected', () => {
  const input = makeInput();
  const bill = createPrintUpgradeBill(input);
  for (const change of [
    { customerTotalCents: 1826 },
    { customerTotalCents: 1733, processingCents: 0 },
    { customerTotalCents: 1828 },
    { providerTotalCents: 1 },
    { rate: null },
    { digitalAccess: 'gifted' },
    { extra: true },
  ]) {
    rejectsPrice('quote_mismatch', () => recheckPrintUpgradeBill({ ...bill, charge: { ...bill.charge, ...change } }, input), JSON.stringify(change));
  }
  rejectsPrice('quote_mismatch', () => recheckPrintUpgradeBill({ ...bill, charge: null }, input));
});

test('recheck: an altered candidate or a changed current quote is rejected', () => {
  const input = makeInput();
  const bill = createPrintUpgradeBill(input);
  for (const candidate of [
    null,
    {},
    { ...bill, version: 2 },
    { ...bill, extra: true },
    { ...bill, quote: { ...bill.quote, printCents: 972, totalCents: 1732 } },
    { ...bill, quote: { ...bill.quote, podPackageId: 'SC.TEST' } },
    { ...bill, quote: { ...bill.quote, shippingAddress: { ...ADDRESS, zip: '60602' } } },
  ]) {
    rejectsBill('bill_mismatch', () => recheckPrintUpgradeBill(candidate, input));
  }
  const repriced = makeQuote({ printCents: 1073, totalCents: 1833 });
  rejectsBill('bill_mismatch', () => recheckPrintUpgradeBill(bill, makeInput({ quote: repriced })));
});

test('rejects alternate date spellings, elapsed delivery and non-data records', () => {
  for (const quote of [makeQuote({ issuedAt: 'Wed, 14 Oct 2026 12:00:00 GMT' }), makeQuote({ expiresAt: '2026-10-14 13:00:00 UTC' })]) {
    rejectsBill('invalid_quote_window', () => createPrintUpgradeBill(makeInput({ quote })));
  }
  const past = makeQuote({ estimatedDeliveryStart: '2026-10-01', estimatedDeliveryEnd: '2026-10-13' });
  rejectsBill('invalid_delivery_window', () => createPrintUpgradeBill(makeInput({ quote: past })));
  class NonData {}
  const instance = Object.assign(new NonData(), makeQuote());
  rejectsBill('invalid_quote', () => createPrintUpgradeBill(makeInput({ quote: instance })));
});

test('recheck: a missing delivery window can be displayed but never paid', () => {
  const input = makeInput({ quote: makeQuote({ estimatedDeliveryStart: null, estimatedDeliveryEnd: null }) });
  const bill = createPrintUpgradeBill(input);
  assert.equal(bill.charge.customerTotalCents, 1827);
  rejectsBill('delivery_window_missing', () => recheckPrintUpgradeBill(bill, input));
  for (const overrides of [
    { estimatedDeliveryStart: null },
    { estimatedDeliveryEnd: undefined },
    { estimatedDeliveryStart: '2026-02-31' },
    { estimatedDeliveryStart: '2026-11-01' },
  ]) {
    rejectsBill('invalid_delivery_window', () => createPrintUpgradeBill(makeInput({ quote: makeQuote(overrides) })), JSON.stringify(overrides));
  }
});
