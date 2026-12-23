import {
  getBookFormatMeta,
  isPrintFormat,
  ORDER_TRANSACTION_MAX_ATTEMPTS,
  OrderVersionConflictError,
  commitOrderConditional,
  readOrderVersioned,
  type OrderTransactionOutcome,
  withOrderTransaction,
  type BookFormat,
  type OrderRecord,
  type ShippingAddress,
} from './orders.ts';

/**
 * Guarded transaction whose ABORTS are always decided on an authoritative read.
 *
 * `withOrderTransaction` may serve its first attempt from this process's
 * recent-commit cache. That is safe for a commit, because the store's CAS
 * rejects a superseded version, but an abort never reaches the CAS: a stale
 * entry could release a URL or authorize a provider retry after another
 * instance changed the order. So a first-attempt abort is discarded and the
 * whole decision is recomputed from the store. Aborts still write nothing.
 */
export async function withAuthoritativeAborts<T>(
  orderId: string,
  decide: (order: OrderRecord) => OrderTransactionOutcome<T>,
  opts: { notFound: () => T },
): Promise<T> {
  for (let attempt = 1; attempt <= ORDER_TRANSACTION_MAX_ATTEMPTS; attempt += 1) {
    const mayBeCached = attempt === 1;
    const current = await readOrderVersioned(orderId, { preferRecentCommit: mayBeCached });
    if (!current) return opts.notFound();
    const outcome = decide(current.order);
    if ('abort' in outcome) {
      if (mayBeCached) continue;
      return outcome.abort;
    }
    const committed = await commitOrderConditional(outcome.commit, current.version);
    if (committed.ok) return outcome.result;
  }
  throw new OrderVersionConflictError(orderId, ORDER_TRANSACTION_MAX_ATTEMPTS);
}
export type PrintUpgradeProvider = 'rpi' | 'lulu' | string;

export type CalculatePrintUpgradeResult =
  | {
      ok: true;
      sourceFormat: BookFormat;
      targetFormat: BookFormat;
      amountCents: number;
      description: string;
    }
  | { ok: false; status: number; error: string };

export interface RecordPrintUpgradePaymentInput {
  stripeSessionId: string;
  /** The retail delta (Session subtotal), excluding shipping and tax. */
  amountCents: number;
  targetFormat: BookFormat;
  printProvider?: PrintUpgradeProvider | null;
  shippingAddress?: ShippingAddress;
  paidAt?: string;
  /** Separately charged components; absent means none was charged. */
  shippingCents?: number;
  taxCents?: number;
  /** Defaults to `amountCents`; must equal delta + shipping + tax. */
  totalCents?: number;
  /** False when Stripe supplied no `total_details` and total equals subtotal. */
  componentsItemized?: boolean;
  paymentIntentId?: string | null;
}

/**
 * Internal, write-once receipt of one settled legacy retail-delta upgrade. It
 * sits beside the order: the original format, price, delivery expectation,
 * shipping address, payment and proof fields are never rewritten by it.
 * Contains the upgrade's delivery contact; never copy it to a customer DTO,
 * log line or audit meta.
 */
export interface LegacyPrintUpgradeSettlementV1 {
  version: 1;
  model: 'retail_delta';
  stripeSessionId: string;
  paymentIntentId: string | null;
  sourceFormat: BookFormat;
  targetFormat: BookFormat;
  currency: 'usd';
  targetListPriceCents: number;
  originalSettledAmountCents: number;
  deltaCents: number;
  shippingCents: number;
  taxCents: number;
  totalCents: number;
  componentsItemized: boolean;
  shippingAddress: ShippingAddress | null;
  paidAt: string;
  printProvider: PrintUpgradeProvider;
  proofVersion: string | null;
  proofApprovedAt: string | null;
  proofReviewedVersion: string | null;
  printStatus: 'awaiting_files';
  printJobId: null;
}

/** Typed here because the `orders.ts` source is byte-frozen by its guards. */
export type OrderWithLegacyPrintUpgrade = OrderRecord & {
  legacyPrintUpgradeSettlement?: LegacyPrintUpgradeSettlementV1 | null;
};

export type RecordPrintUpgradePaymentResult =
  | { outcome: 'paid'; order: OrderRecord }
  | { outcome: 'replay'; order: OrderRecord }
  | { outcome: 'refused'; reason: string };

/** The subset of a signed Checkout Session the legacy settlement reads. */
export interface LegacyPrintUpgradeSessionLike {
  id: string;
  mode?: string | null;
  payment_status?: string | null;
  currency?: string | null;
  client_reference_id?: string | null;
  metadata?: Record<string, string> | null;
  amount_subtotal?: number | null;
  amount_total?: number | null;
  total_details?: {
    amount_discount?: number | null;
    amount_shipping?: number | null;
    amount_tax?: number | null;
  } | null;
  payment_intent?: string | { id?: string | null } | null;
}

export interface LegacyPrintUpgradeFacts {
  amountCents: number;
  shippingCents: number;
  taxCents: number;
  totalCents: number;
  componentsItemized: boolean;
  paymentIntentId: string | null;
}

function isCents(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Pure: the exact money facts of a paid, undiscounted USD Session for this
 * order, or null when any is missing, malformed or does not add up. The delta
 * itself is checked against the order inside the settlement transaction.
 */
export function readLegacyPrintUpgradeSettlementFacts(
  session: LegacyPrintUpgradeSessionLike,
  orderId: string,
): LegacyPrintUpgradeFacts | null {
  if (
    session.mode !== 'payment'
    || session.payment_status !== 'paid'
    || session.currency?.toLowerCase() !== 'usd'
    || session.client_reference_id !== orderId
    || session.metadata?.orderId !== orderId
  ) return null;
  const amountCents = session.amount_subtotal;
  const totalCents = session.amount_total;
  if (!isCents(amountCents) || !isCents(totalCents)) return null;
  const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const paymentIntentId = typeof intent === 'string' && intent ? intent : null;

  const details = session.total_details;
  if (details == null) {
    // Nothing itemized: only a total that is exactly the subtotal is provable.
    return totalCents === amountCents
      ? { amountCents, shippingCents: 0, taxCents: 0, totalCents, componentsItemized: false, paymentIntentId }
      : null;
  }
  // Stripe reports a null shipping amount when no shipping rate applied.
  const shippingCents = details.amount_shipping ?? 0;
  const taxCents = details.amount_tax;
  if (details.amount_discount !== 0 || !isCents(shippingCents) || !isCents(taxCents)) return null;
  if (amountCents + shippingCents + taxCents !== totalCents) return null;
  return { amountCents, shippingCents, taxCents, totalCents, componentsItemized: true, paymentIntentId };
}

function legacyReceiptOf(order: OrderRecord): LegacyPrintUpgradeSettlementV1 | null {
  return (order as OrderWithLegacyPrintUpgrade).legacyPrintUpgradeSettlement ?? null;
}

/** Durable evidence of a settled upgrade, independent of the mutable status. */
export function hasSettledPrintUpgrade(order: OrderRecord): boolean {
  return legacyReceiptOf(order) !== null
    || (order.auditEvents ?? []).some((event) => event.type === 'print_upgrade_paid')
    || (order.printCopyPurchases ?? []).some((purchase) => purchase.kind === 'upgrade');
}

export interface RecordPrintUpgradeSettlementConflictInput {
  stripeSessionId: string;
  targetFormat: BookFormat;
  amountSubtotalCents: number | null;
  amountTotalCents: number | null;
  reason: string;
}

export function parsePrintUpgradeTargetFormat(value: unknown): BookFormat | null {
  if (value === 'classic' || value === 'premium') return value;
  return null;
}

export function calculatePrintUpgrade(
  order: OrderRecord,
  targetFormat: BookFormat,
): CalculatePrintUpgradeResult {
  if (!isPrintFormat(targetFormat)) {
    return { ok: false, status: 400, error: 'target_must_be_print_format' };
  }
  if (order.paymentStatus !== 'paid') {
    return { ok: false, status: 409, error: 'original_order_not_paid' };
  }
  if (isPrintFormat(order.bookFormat)) {
    return { ok: false, status: 409, error: 'already_print_order' };
  }
  if (order.printUpgradeStatus === 'paid' || hasSettledPrintUpgrade(order)) {
    return { ok: false, status: 409, error: 'print_upgrade_already_paid' };
  }
  if (order.printJobId) {
    return { ok: false, status: 409, error: 'print_job_already_exists' };
  }

  const source = getBookFormatMeta(order.bookFormat);
  const target = getBookFormatMeta(targetFormat);
  if (!isCents(order.settledAmountCents)) {
    return { ok: false, status: 409, error: 'original_settled_amount_unknown' };
  }
  const amountCents = target.priceCents - order.settledAmountCents;

  if (amountCents <= 0) {
    return { ok: false, status: 400, error: 'target_not_higher_value' };
  }

  return {
    ok: true,
    sourceFormat: order.bookFormat,
    targetFormat,
    amountCents,
    description: `${source.label} → ${target.label} print upgrade`,
  };
}

type SettledSessionFacts = Pick<LegacyPrintUpgradeFacts, 'amountCents' | 'shippingCents' | 'taxCents' | 'totalCents' | 'paymentIntentId'>
  & { stripeSessionId: string; targetFormat: BookFormat };

/**
 * Was this exact Session already settled here? Read from the write-once
 * receipt first, then the audit event and summary that pre-receipt records
 * carry, so a later offer resetting the summary cannot hide the settlement.
 */
function settledSessionState(order: OrderRecord, facts: SettledSessionFacts): 'none' | 'replay' | 'contradiction' {
  const receipt = legacyReceiptOf(order);
  if (receipt && receipt.stripeSessionId === facts.stripeSessionId) {
    const same = receipt.targetFormat === facts.targetFormat
      && receipt.deltaCents === facts.amountCents
      && receipt.shippingCents === facts.shippingCents
      && receipt.taxCents === facts.taxCents
      && receipt.totalCents === facts.totalCents
      && (!receipt.paymentIntentId || !facts.paymentIntentId || receipt.paymentIntentId === facts.paymentIntentId);
    return same ? 'replay' : 'contradiction';
  }
  const paidEvent = (order.auditEvents ?? []).find((event) =>
    event.type === 'print_upgrade_paid' && event.meta?.stripeSessionId === facts.stripeSessionId);
  if (paidEvent) {
    // Events written before the receipt existed carry one amount: delta = total.
    const total = paidEvent.meta?.totalCents ?? paidEvent.meta?.amountCents;
    return paidEvent.meta?.targetFormat === facts.targetFormat
      && paidEvent.meta?.amountCents === facts.amountCents
      && total === facts.totalCents
      ? 'replay' : 'contradiction';
  }
  if (order.printUpgradeStatus === 'paid' && order.printUpgradeStripeSessionId === facts.stripeSessionId) {
    return order.printUpgradeTargetFormat === facts.targetFormat && order.printUpgradeAmountCents === facts.amountCents
      ? 'replay' : 'contradiction';
  }
  return 'none';
}

/**
 * Settle one legacy retail-delta upgrade. Every decision runs inside the order
 * transaction. A refusal writes nothing and is returned, so the caller can
 * record a durable conflict; only persistence failures throw. Records payment
 * only: no fulfillment, email, print file or provider call.
 */
export async function recordPrintUpgradePaymentResult(
  orderId: string,
  input: RecordPrintUpgradePaymentInput,
): Promise<RecordPrintUpgradePaymentResult | null> {
  const paidAt = input.paidAt ?? new Date().toISOString();
  const shippingCents = input.shippingCents ?? 0;
  const taxCents = input.taxCents ?? 0;
  const totalCents = input.totalCents ?? input.amountCents;
  const paymentIntentId = input.paymentIntentId ?? null;
  const printProvider = input.printProvider ?? 'rpi';
  const refuse = (reason: string) => ({ abort: { outcome: 'refused' as const, reason } });

  return withAuthoritativeAborts<RecordPrintUpgradePaymentResult | null>(
    orderId,
    (current) => {
      const prior = settledSessionState(current, {
        stripeSessionId: input.stripeSessionId,
        targetFormat: input.targetFormat,
        amountCents: input.amountCents,
        shippingCents,
        taxCents,
        totalCents,
        paymentIntentId,
      });
      if (prior === 'replay') return { abort: { outcome: 'replay' as const, order: current } };
      if (prior === 'contradiction') return refuse('settled_session_facts_contradiction');

      if (
        !isCents(input.amountCents) || !isCents(shippingCents) || !isCents(taxCents) || !isCents(totalCents)
        || input.amountCents + shippingCents + taxCents !== totalCents
      ) return refuse('settlement_facts_mismatch');
      // An at-cost Session settles only through its own price-locked path.
      if (current.printUpgradeLock?.stripeSessionId === input.stripeSessionId) return refuse('at_cost_session_binding');
      if (current.refundedAt || current.stripeRefundId || current.refundClaimId) return refuse('order_refunded');
      if (current.internalDisposition) return refuse('internal_disposition');
      if (paymentIntentId && paymentIntentId === current.stripePaymentIntentId) return refuse('payment_intent_binding_mismatch');

      const upgrade = calculatePrintUpgrade(current, input.targetFormat);
      if (upgrade.ok === false) return refuse(upgrade.error);
      if (
        current.printUpgradeStatus !== 'checkout_open'
        || current.printUpgradeStripeSessionId !== input.stripeSessionId
        || current.printUpgradeTargetFormat !== input.targetFormat
        || current.printUpgradeAmountCents !== input.amountCents
        || upgrade.amountCents !== input.amountCents
      ) return refuse('durable_upgrade_contract_mismatch');

      const targetListPriceCents = getBookFormatMeta(input.targetFormat).priceCents;
      // calculatePrintUpgrade proved this is a known, non-negative integer.
      const originalSettledAmountCents = current.settledAmountCents as number;
      const receipt: LegacyPrintUpgradeSettlementV1 = {
        version: 1,
        model: 'retail_delta',
        stripeSessionId: input.stripeSessionId,
        paymentIntentId,
        sourceFormat: upgrade.sourceFormat,
        targetFormat: upgrade.targetFormat,
        currency: 'usd',
        targetListPriceCents,
        originalSettledAmountCents,
        deltaCents: input.amountCents,
        shippingCents,
        taxCents,
        totalCents,
        componentsItemized: input.componentsItemized ?? false,
        shippingAddress: input.shippingAddress ?? null,
        paidAt,
        printProvider,
        proofVersion: current.proofVersion ?? null,
        proofApprovedAt: current.proofApprovedAt ?? null,
        proofReviewedVersion: current.proofReviewedVersion ?? null,
        printStatus: 'awaiting_files',
        printJobId: null,
      };
      // The original format, label, price, delivery expectation, address and
      // proof belong to the signed intake contract and stay exactly as sold.
      const updated: OrderWithLegacyPrintUpgrade = {
        ...current,
        legacyPrintUpgradeSettlement: receipt,
        printUpgradeStatus: 'paid',
        printUpgradeSourceFormat: upgrade.sourceFormat,
        printUpgradeTargetFormat: input.targetFormat,
        printUpgradeAmountCents: input.amountCents,
        printUpgradeStripeSessionId: input.stripeSessionId,
        printUpgradePaidAt: paidAt,
        printUpgradePrintProvider: printProvider,
        auditEvents: [
          ...(current.auditEvents ?? []),
          {
            at: paidAt,
            type: 'print_upgrade_paid',
            meta: {
              sourceFormat: upgrade.sourceFormat,
              targetFormat: upgrade.targetFormat,
              amountCents: input.amountCents,
              shippingCents,
              taxCents,
              totalCents,
              targetListPriceCents,
              originalSettledAmountCents,
              stripeSessionId: input.stripeSessionId,
              paymentIntentId,
              printProvider,
            },
          },
        ],
        updatedAt: paidAt,
      };
      return { commit: updated, result: { outcome: 'paid' as const, order: updated } };
    },
    { notFound: () => null },
  );
}

/** Order-returning form: a replay returns the stored order; a refusal throws. */
export async function recordPrintUpgradePayment(
  orderId: string,
  input: RecordPrintUpgradePaymentInput,
): Promise<OrderRecord | null> {
  const result = await recordPrintUpgradePaymentResult(orderId, input);
  if (!result) return null;
  if (result.outcome === 'refused') throw new Error(`print upgrade refused for ${orderId}: ${result.reason}`);
  return result.order;
}

/** Durable, idempotent non-PII recovery anchor for an unapplied signed settlement. */
export async function recordPrintUpgradeSettlementConflict(
  orderId: string,
  input: RecordPrintUpgradeSettlementConflictInput,
): Promise<OrderRecord | null> {
  const now = new Date().toISOString();
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      const alreadyRecorded = (current.auditEvents ?? []).some((event) =>
        event.type === 'print_upgrade_settlement_conflict'
        && event.meta?.stripeSessionId === input.stripeSessionId,
      );
      if (alreadyRecorded) return { abort: current };
      const updated: OrderRecord = {
        ...current,
        auditEvents: [
          ...(current.auditEvents ?? []),
          {
            at: now,
            type: 'print_upgrade_settlement_conflict',
            meta: {
              stripeSessionId: input.stripeSessionId,
              targetFormat: input.targetFormat,
              amountSubtotalCents: input.amountSubtotalCents,
              amountTotalCents: input.amountTotalCents,
              reason: input.reason,
            },
          },
        ],
        updatedAt: now,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}
