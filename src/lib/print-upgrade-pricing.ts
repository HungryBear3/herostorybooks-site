/**
 * Processing-inclusive pricing for FUTURE opt-in print upgrades.
 *
 * Inactive, server-only, pure math: no env reads, no provider calls, no I/O,
 * no clock. Applies only to offers carrying an explicit pricing policy, which
 * no production caller issues yet. It does not touch existing quotes,
 * payments or paid remedies.
 *
 * - Offers without a policy (legacy), provider_cost offers and extra copies
 *   charge exactly the provider total, with no processing added.
 * - processing_inclusive_upgrade grosses up the provider total using rate terms
 *   bound to the offer and matched against a fresh, server-verified snapshot.
 * - The provider total already includes print, shipping, fulfillment and tax.
 * - The rate is never card-specific and never defaulted.
 */

export type PrintUpgradePricingKind =
  | 'provider_cost'
  | 'extra_copy_provider_cost'
  | 'processing_inclusive_upgrade';

export type PrintUpgradeDigitalAccess = 'purchased' | 'gifted';

export interface PrintUpgradeRateTerms {
  readonly offerId: string;
  readonly rateId: string;
  readonly bps: number;
  readonly fixedCents: number;
}

/** Must come from trusted server code, never from a request body. */
export interface VerifiedPrintUpgradeRate extends PrintUpgradeRateTerms {
  readonly verifiedAtMs: number;
  readonly expiresAtMs: number;
}

export type PrintUpgradePricingPolicy =
  | { readonly kind: 'provider_cost' | 'extra_copy_provider_cost' }
  | { readonly kind: 'processing_inclusive_upgrade'; readonly rate: PrintUpgradeRateTerms };

export interface PrintUpgradePricingInput {
  readonly offerId: string;
  /** Omitted only on legacy offers, which stay at provider cost. */
  readonly policy?: PrintUpgradePricingPolicy;
  /** Recorded for transparency; gifted access never changes the print price. */
  readonly digitalAccess: PrintUpgradeDigitalAccess;
  readonly providerTotalCents: number;
  /** Required for processing_inclusive_upgrade; unused otherwise. */
  readonly verifiedRate?: VerifiedPrintUpgradeRate;
  readonly nowMs: number;
}

export interface PrintUpgradePriceBreakdown {
  readonly offerId: string;
  readonly kind: PrintUpgradePricingKind;
  readonly digitalAccess: PrintUpgradeDigitalAccess;
  readonly providerTotalCents: number;
  readonly processingCents: number;
  readonly customerTotalCents: number;
  readonly rate: PrintUpgradeRateTerms | null;
}

export type PrintUpgradePricingErrorCode =
  | 'invalid_input'
  | 'invalid_policy'
  | 'invalid_provider_total'
  | 'rate_missing'
  | 'rate_invalid'
  | 'rate_stale'
  | 'rate_changed'
  | 'total_overflow'
  | 'quote_mismatch';

export class PrintUpgradePricingError extends Error {
  readonly code: PrintUpgradePricingErrorCode;

  constructor(code: PrintUpgradePricingErrorCode) {
    super(`Print upgrade pricing rejected: ${code}`);
    this.name = 'PrintUpgradePricingError';
    this.code = code;
  }
}

function fail(code: PrintUpgradePricingErrorCode): never {
  throw new PrintUpgradePricingError(code);
}

function isRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function isInteger(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && !Object.is(value, -0)
    && (value as number) >= min && (value as number) <= max;
}

/** Validates and copies terms so later caller mutation cannot reach a quote. */
function readTerms(source: PrintUpgradeRateTerms, code: PrintUpgradePricingErrorCode): PrintUpgradeRateTerms {
  if (!isRecord(source)) fail(code);
  const { offerId, rateId, bps, fixedCents } = source;
  if (!isId(offerId) || !isId(rateId) || !isInteger(bps, 0, 9999) || !isInteger(fixedCents, 0)) fail(code);
  return Object.freeze({ offerId, rateId, bps, fixedCents });
}

function matches(actual: unknown, expected: object): boolean {
  if (!isRecord(actual)) return false;
  const candidate = actual as Record<string, unknown>;
  const entries = Object.entries(expected);
  return Object.keys(candidate).length === entries.length && entries.every(([key, value]) =>
    isRecord(value) ? matches(candidate[key], value) : Object.is(candidate[key], value));
}

/** Server-owned pricing stored on an offer. Offers without it are legacy. */
export interface PrintUpgradeOfferPricingV1 {
  readonly version: 1;
  readonly policy: PrintUpgradePricingPolicy;
  readonly digitalAccess: PrintUpgradeDigitalAccess;
}

/** Trusted server input; the offer id is added when the offer is minted. */
export interface PrintUpgradeOfferPricingInput {
  readonly version: 1;
  readonly digitalAccess: PrintUpgradeDigitalAccess;
  readonly policy:
    | { readonly kind: 'provider_cost' | 'extra_copy_provider_cost' }
    | { readonly kind: 'processing_inclusive_upgrade'; readonly rate: Omit<PrintUpgradeRateTerms, 'offerId'> };
}

/** Validates and copies stored offer pricing. Extra copies are always at provider cost. */
export function readPrintUpgradeOfferPricing(
  source: PrintUpgradeOfferPricingV1,
  offerId: string,
  purchaseKind: 'upgrade' | 'extra_copy',
): PrintUpgradeOfferPricingV1 {
  if (!isRecord(source)) fail('invalid_policy');
  const { version, policy, digitalAccess } = source;
  if (version !== 1 || !isRecord(policy)
    || (digitalAccess !== 'purchased' && digitalAccess !== 'gifted')) fail('invalid_policy');
  if (policy.kind === 'processing_inclusive_upgrade') {
    if (purchaseKind !== 'upgrade') fail('invalid_policy');
    const rate = readTerms(policy.rate, 'invalid_policy');
    if (rate.offerId !== offerId) fail('invalid_policy');
    return Object.freeze({ version: 1 as const, policy: Object.freeze({ kind: policy.kind, rate }), digitalAccess });
  }
  const allowedKind = purchaseKind === 'extra_copy' ? 'extra_copy_provider_cost' : 'provider_cost';
  if (policy.kind !== allowedKind || 'rate' in policy) fail('invalid_policy');
  return Object.freeze({ version: 1 as const, policy: Object.freeze({ kind: policy.kind }), digitalAccess });
}

export function bindPrintUpgradeOfferPricing(
  input: PrintUpgradeOfferPricingInput,
  offerId: string,
  purchaseKind: 'upgrade' | 'extra_copy',
): PrintUpgradeOfferPricingV1 {
  if (!isRecord(input) || !isRecord(input.policy)) fail('invalid_policy');
  const { version, policy, digitalAccess } = input;
  const bound: PrintUpgradePricingPolicy = policy.kind === 'processing_inclusive_upgrade'
    ? { kind: policy.kind, rate: { ...policy.rate, offerId } }
    : policy;
  return readPrintUpgradeOfferPricing({ version, policy: bound, digitalAccess }, offerId, purchaseKind);
}

/** Smallest integer total T where T * (10000 - bps) >= (provider + fixed) * 10000. */
function grossUp(providerTotalCents: number, bps: number, fixedCents: number): number {
  const scale = BigInt(10000);
  const numerator = (BigInt(providerTotalCents) + BigInt(fixedCents)) * scale;
  const denominator = scale - BigInt(bps);
  const total = (numerator + denominator - BigInt(1)) / denominator;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) fail('total_overflow');
  return Number(total);
}

/** Validate current evidence before provider work as well as final pricing. */
export function readBoundRate(
  offerId: string,
  bound: PrintUpgradeRateTerms,
  verified: VerifiedPrintUpgradeRate | undefined,
  nowMs: number,
): PrintUpgradeRateTerms {
  const terms = readTerms(bound, 'invalid_policy');
  if (terms.offerId !== offerId) fail('invalid_policy');
  if (verified === undefined || verified === null) fail('rate_missing');
  const current = readTerms(verified, 'rate_invalid');
  const { verifiedAtMs, expiresAtMs } = verified;
  if (!isInteger(verifiedAtMs, 0) || !isInteger(expiresAtMs, 0)
    || expiresAtMs <= verifiedAtMs || verifiedAtMs > nowMs) fail('rate_invalid');
  if (nowMs >= expiresAtMs) fail('rate_stale');
  if (!matches(current, terms)) fail('rate_changed');
  return terms;
}

export function pricePrintUpgrade(input: PrintUpgradePricingInput): PrintUpgradePriceBreakdown {
  if (!isRecord(input)) fail('invalid_input');
  const { offerId, policy, digitalAccess, providerTotalCents, verifiedRate, nowMs } = input;
  if (!isId(offerId) || !isInteger(nowMs, 0)
    || (digitalAccess !== 'purchased' && digitalAccess !== 'gifted')) fail('invalid_input');
  if (!isInteger(providerTotalCents, 1)) fail('invalid_provider_total');
  if (policy !== undefined && !isRecord(policy)) fail('invalid_policy');

  const kind: PrintUpgradePricingKind = policy === undefined ? 'provider_cost' : policy.kind;
  let rate: PrintUpgradeRateTerms | null = null;
  let customerTotalCents = providerTotalCents;

  if (kind === 'processing_inclusive_upgrade') {
    const bound = (policy as { rate: PrintUpgradeRateTerms }).rate;
    rate = readBoundRate(offerId, bound, verifiedRate, nowMs);
    customerTotalCents = grossUp(providerTotalCents, rate.bps, rate.fixedCents);
  } else if (kind !== 'provider_cost' && kind !== 'extra_copy_provider_cost') {
    fail('invalid_policy');
  } else if (policy !== undefined && 'rate' in policy) {
    // A provider-cost offer carrying a rate is ambiguous, so refuse to price it.
    fail('invalid_policy');
  }

  return Object.freeze({
    offerId,
    kind,
    digitalAccess,
    providerTotalCents,
    processingCents: customerTotalCents - providerTotalCents,
    customerTotalCents,
    rate,
  });
}

/**
 * Recomputes from trusted inputs and requires an exact match with the quote.
 * Returns the fresh breakdown; callers should charge that, not the candidate.
 */
export function recheckPrintUpgradePrice(
  candidate: unknown,
  trustedInput: PrintUpgradePricingInput,
): PrintUpgradePriceBreakdown {
  const expected = pricePrintUpgrade(trustedInput);
  if (!matches(candidate, expected)) fail('quote_mismatch');
  return expected;
}
