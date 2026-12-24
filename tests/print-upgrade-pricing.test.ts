import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PrintUpgradePricingError,
  pricePrintUpgrade,
  recheckPrintUpgradePrice,
} from '../src/lib/print-upgrade-pricing.ts';

const NOW = 1_800_000_000_000;
const TERMS = { offerId: 'offer_1', rateId: 'rate_1', bps: 290, fixedCents: 30 };

function upgrade(terms: any = {}, overrides: any = {}): any {
  const rate = { ...TERMS, ...terms };
  return {
    offerId: 'offer_1',
    policy: { kind: 'processing_inclusive_upgrade', rate },
    digitalAccess: 'purchased',
    providerTotalCents: 1000,
    verifiedRate: { ...rate, verifiedAtMs: NOW - 1000, expiresAtMs: NOW + 1000 },
    nowMs: NOW,
    ...overrides,
  };
}

function rejects(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof PrintUpgradePricingError);
    assert.equal(error.code, code);
    return true;
  });
}

test('returns a transparent processing-inclusive breakdown', () => {
  assert.deepEqual(pricePrintUpgrade(upgrade()), {
    offerId: 'offer_1',
    kind: 'processing_inclusive_upgrade',
    digitalAccess: 'purchased',
    providerTotalCents: 1000,
    processingCents: 61,
    customerTotalCents: 1061,
    rate: TERMS,
  });
});

test('gross-up covers cost and is minimal at boundaries', () => {
  const scale = BigInt(10000);
  for (const bps of [0, 1, 290, 5000, 9998, 9999]) {
    for (const fixedCents of [0, 1, 30]) {
      for (const providerTotalCents of [1, 2, 99, 1000, 9700, 123_456_789]) {
        const quote = pricePrintUpgrade(upgrade({ bps, fixedCents }, { providerTotalCents }));
        const total = BigInt(quote.customerTotalCents);
        const keep = scale - BigInt(bps);
        const needed = (BigInt(providerTotalCents) + BigInt(fixedCents)) * scale;
        assert.ok(total * keep >= needed);
        assert.ok((total - BigInt(1)) * keep < needed);
        assert.equal(quote.providerTotalCents + quote.processingCents, quote.customerTotalCents);
      }
    }
  }
});

test('exact division does not add a cent', () => {
  const quote = pricePrintUpgrade(upgrade({ fixedCents: 10 }, { providerTotalCents: 9700 }));
  assert.equal(quote.customerTotalCents, 10000);
});

test('legacy, provider-cost and extra-copy offers add no processing', () => {
  for (const policy of [undefined, { kind: 'provider_cost' }, { kind: 'extra_copy_provider_cost' }]) {
    // A verified rate being available must not affect these offers.
    const quote = pricePrintUpgrade(upgrade({}, { policy }));
    assert.equal(quote.kind, policy?.kind ?? 'provider_cost');
    assert.equal(quote.customerTotalCents, 1000);
    assert.equal(quote.processingCents, 0);
    assert.equal(quote.rate, null);
    assert.ok(Object.isFrozen(quote));
    assert.deepEqual(pricePrintUpgrade(upgrade({}, { policy, verifiedRate: undefined })), quote);
  }
});

test('gifted digital access pays the same print price', () => {
  const purchased = pricePrintUpgrade(upgrade());
  const gifted = pricePrintUpgrade(upgrade({}, { digitalAccess: 'gifted' }));
  assert.deepEqual(gifted, { ...purchased, digitalAccess: 'gifted' });
  assert.ok(gifted.customerTotalCents > 0);
});

test('rejects invalid provider totals for every pricing kind', () => {
  const invalid = [0, -0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1000', null, undefined];
  for (const providerTotalCents of invalid) {
    rejects(() => pricePrintUpgrade(upgrade({}, { providerTotalCents })), 'invalid_provider_total');
    rejects(() => pricePrintUpgrade(upgrade({}, { providerTotalCents, policy: undefined })), 'invalid_provider_total');
  }
});

test('rejects malformed input and policies', () => {
  rejects(() => pricePrintUpgrade(null as any), 'invalid_input');
  for (const overrides of [{ offerId: '' }, { offerId: ' offer_1' }, { digitalAccess: 'free' }, { nowMs: NaN }]) {
    rejects(() => pricePrintUpgrade(upgrade({}, overrides)), 'invalid_input');
  }
  const policies = [
    null,
    [],
    'provider_cost',
    {},
    { kind: 'unknown' },
    { kind: 'provider_cost', rate: TERMS },
    { kind: 'extra_copy_provider_cost', rate: TERMS },
    { kind: 'processing_inclusive_upgrade' },
    { kind: 'processing_inclusive_upgrade', rate: { ...TERMS, offerId: 'offer_2' } },
  ];
  for (const policy of policies) {
    rejects(() => pricePrintUpgrade(upgrade({}, { policy })), 'invalid_policy');
  }
});

test('rejects malformed rates in both the offer and the verified snapshot', () => {
  const invalid = [
    { rateId: '' },
    { bps: -1 }, { bps: 10000 }, { bps: 2.5 }, { bps: '290' }, { bps: undefined },
    { fixedCents: -1 }, { fixedCents: 0.5 }, { fixedCents: undefined },
  ];
  for (const terms of invalid) {
    rejects(() => pricePrintUpgrade(upgrade(terms)), 'invalid_policy');
    const input = upgrade();
    input.verifiedRate = { ...input.verifiedRate, ...terms };
    rejects(() => pricePrintUpgrade(input), 'rate_invalid');
  }
});

test('rejects absent, stale, misdated or changed verified rates', () => {
  const verifiedRate = upgrade().verifiedRate;
  const withRate = (changes: any) => upgrade({}, { verifiedRate: { ...verifiedRate, ...changes } });

  rejects(() => pricePrintUpgrade(upgrade({}, { verifiedRate: undefined })), 'rate_missing');
  rejects(() => pricePrintUpgrade(withRate({ expiresAtMs: NOW })), 'rate_stale');
  for (const changes of [
    { verifiedAtMs: NOW + 1 },
    { expiresAtMs: verifiedRate.verifiedAtMs },
    { verifiedAtMs: undefined },
    { expiresAtMs: undefined },
  ]) {
    rejects(() => pricePrintUpgrade(withRate(changes)), 'rate_invalid');
  }
  for (const changes of [{ offerId: 'offer_2' }, { rateId: 'rate_2' }, { bps: 291 }, { fixedCents: 31 }]) {
    rejects(() => pricePrintUpgrade(withRate(changes)), 'rate_changed');
  }
});

test('rejects gross-up overflow but permits an exact safe maximum', () => {
  const providerTotalCents = Number.MAX_SAFE_INTEGER;
  rejects(() => pricePrintUpgrade(upgrade({ bps: 1, fixedCents: 0 }, { providerTotalCents })), 'total_overflow');
  rejects(() => pricePrintUpgrade(upgrade({ bps: 0, fixedCents: 1 }, { providerTotalCents })), 'total_overflow');
  const quote = pricePrintUpgrade(upgrade({ bps: 0, fixedCents: 0 }, { providerTotalCents }));
  assert.equal(quote.customerTotalCents, providerTotalCents);
});

test('breakdown and rate snapshot are immutable and detached from input', () => {
  const input = upgrade();
  const quote = pricePrintUpgrade(input);
  input.policy.rate.bps = 0;
  input.verifiedRate.bps = 0;
  assert.deepEqual(quote.rate, TERMS);
  assert.ok(Object.isFrozen(quote));
  assert.ok(Object.isFrozen(quote.rate));
  assert.throws(() => { (quote as any).customerTotalCents = 1; }, TypeError);
  assert.throws(() => { (quote.rate as any).bps = 0; }, TypeError);
});

test('recheck accepts a stored quote and rejects tampering', () => {
  const input = upgrade();
  const quote = pricePrintUpgrade(input);
  const stored = JSON.parse(JSON.stringify(quote));
  assert.deepEqual(recheckPrintUpgradePrice(stored, input), quote);

  const tampered = [
    null,
    {},
    { ...stored, offerId: 'offer_2' },
    { ...stored, kind: 'provider_cost' },
    { ...stored, digitalAccess: 'gifted' },
    { ...stored, providerTotalCents: 999 },
    { ...stored, processingCents: 0 },
    { ...stored, customerTotalCents: 1060 },
    { ...stored, rate: null },
    { ...stored, rate: { ...stored.rate, bps: 0 } },
    { ...stored, extra: true },
  ];
  for (const candidate of tampered) {
    rejects(() => recheckPrintUpgradePrice(candidate, input), 'quote_mismatch');
  }
});

test('recheck fails on expiry and survives re-verification of unchanged terms', () => {
  const input = upgrade();
  const quote = pricePrintUpgrade(input);
  const later = NOW + 5000;
  rejects(() => recheckPrintUpgradePrice(quote, { ...input, nowMs: later }), 'rate_stale');
  const verifiedRate = { ...input.verifiedRate, verifiedAtMs: later, expiresAtMs: later + 1000 };
  assert.deepEqual(recheckPrintUpgradePrice(quote, { ...input, nowMs: later, verifiedRate }), quote);
});
