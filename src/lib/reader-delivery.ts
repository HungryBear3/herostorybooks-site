import type { OrderRecord } from './orders.ts';

const DAY = 86_400_000;
const MAX_DATE = 8_640_000_000_000_000;

function instant(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_DATE;
}

function isoInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return instant(parsed) && new Date(parsed).toISOString() === value ? parsed : null;
}

function liveSession(value: unknown): boolean {
  return typeof value === 'string' && /^cs_live_[A-Za-z0-9]+$/.test(value);
}

/**
 * Pure, read-only final-delivery resolver. `confirmed` is trusted operator
 * evidence, NEVER customer input: each timestamp attests final receipt of that
 * purchased format (physical covers ALL purchased copies), not dispatch/proof.
 *
 * Source audit: OrderRecord has no final-delivery timestamp. `complete` means
 * generation/email acceptance; admin ship/Lulu updates record shipment or a
 * status, not a delivered-at event. updatedAt is not an event timestamp.
 * The separate email ledger supports delivered events, but is not embedded in
 * OrderRecord, has no immutable final-artifact binding, and its summary folds
 * sent into delivered. No status/summary is promoted to final delivery here.
 * Until a bound authoritative source is added, missing events require explicit
 * owner confirmation; this function performs no ledger/store/provider reads.
 */
export function deliveryAt(
  order: OrderRecord,
  now: number,
  confirmed: { digital?: number; physical?: number } = {},
): number | null {
  if (!instant(now) || !order || order.paymentStatus !== 'paid'
    || !liveSession(order.stripeSessionId)
    || order.internalDisposition != null
    || order.refundedAt != null || order.stripeRefundId != null
    || order.refundClaimId != null || order.refundClaimAt != null
    || order.refundPaymentIntent != null
    || (order.stripeRefundedAmountCents != null && order.stripeRefundedAmountCents !== 0)
    || order.manualInterventionRequired === true || Boolean(order.qaBlockedReason)
    || order.fulfillmentStatus === 'failed_manual_review'
    || order.emailResendClaimId != null
    || order.auditEvents?.some(event => [
      'payment_settlement_conflict', 'payment_terminal_state_recorded',
      'print_upgrade_settlement_conflict', 'refund_issued', 'internal_disposition_marked',
    ].includes(event.type))) return null;

  const created = isoInstant(order.createdAt);
  const paid = order.paidAt == null ? created : isoInstant(order.paidAt);
  if (created === null || paid === null || paid < created || paid > now) return null;
  if (!['digital', 'classic', 'premium'].includes(order.bookFormat)) return null;

  // The checkout's print-tier summary includes Digital PDF. Public catalog copy
  // disagrees; use the stricter purchased-format interpretation, never infer
  // that a shipped print book also proves delivery of its included PDF.
  let needsPhysical = order.bookFormat !== 'digital';
  let physicalPaid = paid;
  if (order.printUpgradeStripeSessionId != null && !liveSession(order.printUpgradeStripeSessionId)) return null;
  if (order.printUpgradePaidAt != null
    || ['paid', 'proof_required', 'print_pending'].includes(order.printUpgradeStatus ?? '')) {
    const upgradePaid = isoInstant(order.printUpgradePaidAt);
    if (upgradePaid === null || upgradePaid < paid || upgradePaid > now
      || !['classic', 'premium'].includes(order.printUpgradeTargetFormat ?? '')) return null;
    needsPhysical = true;
    physicalPaid = Math.max(physicalPaid, upgradePaid);
  }
  if (order.printCopyPurchases != null) {
    if (!Array.isArray(order.printCopyPurchases)) return null;
    for (const purchase of order.printCopyPurchases) {
      const copyPaid = isoInstant(purchase?.paidAt);
      if (!purchase || purchase.version !== 1 || copyPaid === null
        || copyPaid < paid || copyPaid > now || !liveSession(purchase.stripeSessionId)
        || !['classic', 'premium'].includes(purchase.targetFormat)) return null;
      needsPhysical = true;
      physicalPaid = Math.max(physicalPaid, copyPaid);
    }
  }

  const digital = confirmed?.digital;
  if (!instant(digital) || digital < paid || digital > now) return null;
  if (!needsPhysical) return digital;
  const physical = confirmed?.physical;
  if (!instant(physical) || physical < physicalPaid || physical > now) return null;
  return Math.max(digital, physical);
}

/**
 * Scheduling only, not sending authority or a durable deduplication claim.
 * Invite after 3 days; one reminder 7 days after the actual invitation.
 * Stop after 30 days from final delivery. `anchor` is rollout time: deliveries
 * before it require explicit `recent` cohort approval, still within 30 days.
 * Caller supplies current contact permission, suppression and review state.
 */
export function followup(input: {
  delivery: number | null;
  now: number;
  anchor: number;
  recent: boolean;
  contact: boolean;
  suppressed: boolean;
  reviewed: boolean;
  invited: number | null;
  reminded: boolean;
}): 'invite' | 'reminder' | null {
  const { delivery, now, anchor, recent, contact, suppressed, reviewed, invited, reminded } = input;
  if (!instant(delivery) || !instant(now) || !instant(anchor)
    || anchor > now || delivery > now
    || contact !== true || suppressed !== false || reviewed !== false || reminded !== false
    || (delivery < anchor && recent !== true)
    || now - delivery < 3 * DAY || now - delivery >= 30 * DAY) return null;
  if (invited === null) return 'invite';
  if (!instant(invited) || invited < delivery + 3 * DAY || invited > now) return null;
  return now - invited >= 7 * DAY ? 'reminder' : null;
}
