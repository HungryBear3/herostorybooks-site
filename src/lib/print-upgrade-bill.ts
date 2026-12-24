/**
 * Customer bill for a print upgrade: provider quote + separate customer charge.
 *
 * Inactive, server-only and pure: no env reads, provider calls, I/O or clock.
 * Nothing imports this yet. Existing offers, quotes and checkout are untouched.
 *
 * - The provider quote is validated and copied, never edited or repriced.
 * - What the customer pays lives only in `charge`, computed by
 *   print-upgrade-pricing.ts. Offers without a policy stay at provider cost.
 * - Before checkout, recheckPrintUpgradeBill recomputes everything from the
 *   trusted current quote. Charge its return value, never the candidate.
 *
 * Pricing failures surface as PrintUpgradePricingError; everything else here
 * throws PrintUpgradeBillError. Neither message contains customer data.
 */
import type { PrintUpgradeQuoteV1 } from './orders.ts';
import {
  pricePrintUpgrade,
  recheckPrintUpgradePrice,
  type PrintUpgradeDigitalAccess,
  type PrintUpgradePriceBreakdown,
  type PrintUpgradePricingInput,
  type PrintUpgradePricingPolicy,
  type VerifiedPrintUpgradeRate,
} from './print-upgrade-pricing.ts';
import {
  PRINT_UPGRADE_QUOTE_TTL_MS,
  normalizePrintUpgradeShippingAddress,
} from './print-upgrade-quote.ts';

/** What the server independently expects the quote to be for. */
export interface PrintUpgradeBillBinding {
  readonly quoteId: string;
  readonly offerId: string;
  readonly targetFormat: PrintUpgradeQuoteV1['targetFormat'];
  readonly quantity: number;
  readonly pageCount: number;
  readonly shippingAddress: PrintUpgradeQuoteV1['shippingAddress'];
}

/** Every field must come from trusted server state, never from a request body. */
export interface PrintUpgradeBillInput {
  /** The current quote, freshly loaded from the order record. */
  readonly quote: PrintUpgradeQuoteV1;
  readonly expected: PrintUpgradeBillBinding;
  /** Omitted only for legacy offers, which stay at provider cost. */
  readonly policy?: PrintUpgradePricingPolicy;
  readonly digitalAccess: PrintUpgradeDigitalAccess;
  readonly verifiedRate?: VerifiedPrintUpgradeRate;
  readonly nowMs: number;
}

export interface PrintUpgradeBill {
  readonly version: 1;
  /** Frozen copy of the provider quote; amounts are the provider's own. */
  readonly quote: Readonly<PrintUpgradeQuoteV1>;
  /** The customer charge, kept apart from the provider quote. */
  readonly charge: PrintUpgradePriceBreakdown;
}

export type PrintUpgradeBillErrorCode =
  | 'invalid_input'
  | 'invalid_quote'
  | 'invalid_currency'
  | 'invalid_components'
  | 'invalid_destination'
  | 'invalid_quote_window'
  | 'quote_expired'
  | 'invalid_delivery_window'
  | 'delivery_window_missing'
  | 'offer_mismatch'
  | 'quote_id_mismatch'
  | 'target_mismatch'
  | 'quantity_mismatch'
  | 'page_count_mismatch'
  | 'destination_mismatch'
  | 'bill_mismatch';

export class PrintUpgradeBillError extends Error {
  readonly code: PrintUpgradeBillErrorCode;

  constructor(code: PrintUpgradeBillErrorCode) {
    super(`Print upgrade bill rejected: ${code}`);
    this.name = 'PrintUpgradeBillError';
    this.code = code;
  }
}

function fail(code: PrintUpgradeBillErrorCode): never {
  throw new PrintUpgradeBillError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function isId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}

function isInteger(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && !Object.is(value, -0)
    && (value as number) >= min && (value as number) <= max;
}

/** Exact structural equality for plain JSON records: no missing or extra keys. */
function sameData(actual: unknown, expected: unknown): boolean {
  if (!isRecord(expected)) return Object.is(actual, expected);
  if (!isRecord(actual)) return false;
  const keys = Object.keys(expected);
  return Object.keys(actual).length === keys.length && keys.every((key) =>
    Object.prototype.hasOwnProperty.call(actual, key) && sameData(actual[key], expected[key]));
}

function isCalendarDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Copies first, so validation and use always see the same values. */
function snapshotQuote(source: PrintUpgradeQuoteV1): Readonly<PrintUpgradeQuoteV1> {
  if (!isRecord(source)) fail('invalid_quote');
  if (!isRecord(source.shippingAddress)) fail('invalid_destination');
  const rawAddress = { ...source.shippingAddress };
  const normalized = normalizePrintUpgradeShippingAddress(rawAddress);
  if (normalized.ok === false) fail('invalid_destination');
  // The quote must already hold the exact address the provider priced.
  if (!sameData(rawAddress, normalized.address)) fail('invalid_destination');

  const quote: PrintUpgradeQuoteV1 = {
    version: source.version,
    quoteId: source.quoteId,
    quantity: source.quantity,
    offerId: source.offerId,
    targetFormat: source.targetFormat,
    provider: source.provider,
    podPackageId: source.podPackageId,
    shippingLevel: source.shippingLevel,
    pageCount: source.pageCount,
    currency: source.currency,
    printCents: source.printCents,
    shippingCents: source.shippingCents,
    fulfillmentCents: source.fulfillmentCents,
    taxCents: source.taxCents,
    totalCents: source.totalCents,
    estimatedDeliveryStart: source.estimatedDeliveryStart,
    estimatedDeliveryEnd: source.estimatedDeliveryEnd,
    shippingAddress: Object.freeze(normalized.address),
    issuedAt: source.issuedAt,
    expiresAt: source.expiresAt,
  };
  return Object.freeze(quote);
}

function validateQuote(quote: Readonly<PrintUpgradeQuoteV1>, nowMs: number): void {
  if (quote.version !== 1 || quote.provider !== 'lulu'
    || !isId(quote.quoteId) || !isId(quote.offerId)
    || !isId(quote.podPackageId) || !isId(quote.shippingLevel)
    || (quote.targetFormat !== 'classic' && quote.targetFormat !== 'premium')
    || !isInteger(quote.quantity, 1, 10) || !isInteger(quote.pageCount, 1)) fail('invalid_quote');
  if (quote.currency !== 'usd') fail('invalid_currency');

  const { printCents, shippingCents, fulfillmentCents, taxCents, totalCents } = quote;
  if (!isInteger(printCents, 1) || !isInteger(shippingCents, 0)
    || !isInteger(fulfillmentCents, 0) || !isInteger(taxCents, 0) || !isInteger(totalCents, 1)
    || printCents + shippingCents + fulfillmentCents + taxCents !== totalCents) fail('invalid_components');

  if (typeof quote.issuedAt !== 'string' || typeof quote.expiresAt !== 'string') fail('invalid_quote_window');
  const issuedMs = Date.parse(quote.issuedAt);
  const expiresMs = Date.parse(quote.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)
    || new Date(issuedMs).toISOString() !== quote.issuedAt || new Date(expiresMs).toISOString() !== quote.expiresAt
    || expiresMs <= issuedMs || expiresMs - issuedMs > PRINT_UPGRADE_QUOTE_TTL_MS
    || issuedMs > nowMs) fail('invalid_quote_window');
  if (nowMs >= expiresMs) fail('quote_expired');

  const { estimatedDeliveryStart: start, estimatedDeliveryEnd: end } = quote;
  if (start === null && end === null) return;
  // Delivery is a calendar day, not a UTC timestamp. Reject only if the
  // final day has elapsed even in the last time zone (UTC-12).
  const lastPossibleToday = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (start === null || end === null || !isCalendarDate(start) || !isCalendarDate(end) || start > end || end < lastPossibleToday) {
    fail('invalid_delivery_window');
  }
}

function assertBinding(quote: Readonly<PrintUpgradeQuoteV1>, expected: PrintUpgradeBillBinding): void {
  if (!isRecord(expected)) fail('invalid_input');
  if (quote.offerId !== expected.offerId) fail('offer_mismatch');
  if (quote.quoteId !== expected.quoteId) fail('quote_id_mismatch');
  if (quote.targetFormat !== expected.targetFormat) fail('target_mismatch');
  if (quote.quantity !== expected.quantity) fail('quantity_mismatch');
  if (quote.pageCount !== expected.pageCount) fail('page_count_mismatch');
  const destination = normalizePrintUpgradeShippingAddress(expected.shippingAddress);
  if (destination.ok === false || !sameData(quote.shippingAddress, destination.address)) {
    fail('destination_mismatch');
  }
}

function prepare(input: PrintUpgradeBillInput): {
  quote: Readonly<PrintUpgradeQuoteV1>;
  pricingInput: PrintUpgradePricingInput;
} {
  if (!isRecord(input) || !isInteger(input.nowMs, 0)) fail('invalid_input');
  const { expected, policy, digitalAccess, verifiedRate, nowMs } = input;
  const quote = snapshotQuote(input.quote);
  validateQuote(quote, nowMs);
  assertBinding(quote, expected);
  return {
    quote,
    pricingInput: {
      offerId: quote.offerId,
      policy,
      digitalAccess,
      providerTotalCents: quote.totalCents,
      verifiedRate,
      nowMs,
    },
  };
}

/**
 * Builds a bill for display. A null delivery window is allowed here, but the
 * bill cannot pass recheckPrintUpgradeBill until the quote has one.
 */
export function createPrintUpgradeBill(input: PrintUpgradeBillInput): PrintUpgradeBill {
  const { quote, pricingInput } = prepare(input);
  return Object.freeze({ version: 1 as const, quote, charge: pricePrintUpgrade(pricingInput) });
}

/**
 * Mandatory gate before checkout. Rebuilds the bill from the trusted current
 * quote and requires the candidate to match it exactly.
 */
export function recheckPrintUpgradeBill(candidate: unknown, trusted: PrintUpgradeBillInput): PrintUpgradeBill {
  const { quote, pricingInput } = prepare(trusted);
  if (quote.estimatedDeliveryStart === null || quote.estimatedDeliveryEnd === null) {
    fail('delivery_window_missing');
  }
  if (!isRecord(candidate) || Object.keys(candidate).length !== 3
    || candidate.version !== 1 || !sameData(candidate.quote, quote)) fail('bill_mismatch');
  const charge = recheckPrintUpgradePrice(candidate.charge, pricingInput);
  return Object.freeze({ version: 1 as const, quote, charge });
}
