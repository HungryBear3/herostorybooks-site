/**
 * Approved-proof immutability policy (pure).
 *
 * One predicate decides whether an order carries approval evidence. The
 * fulfillment kickoff claim, start boundary, leased writes and final proof
 * publication, the independent page-review/build/rebuild publication paths,
 * the admin retry action, the sweep and the admin list affordance all ask it.
 * Nothing in the codebase moves an approved book back to unapproved, so once
 * any evidence form is present automatic regeneration is refused for every
 * format, digital and print alike.
 *
 * PURE: type-only imports, no I/O, no environment, no node builtins. This
 * module is reachable from order-stage.ts, which the admin client imports.
 */
import type { OrderRecord } from './orders.ts';

/** Fixed refusal code shared by every immutable boundary. */
export const APPROVED_PROOF_IMMUTABLE = 'approved_proof_immutable' as const;

export type ApprovalEvidence =
  | 'review_status_approved'
  | 'proof_approved_at'
  | 'print_approved_at'
  | 'lifecycle_proof_approved'
  | 'audit_whole_book_approved';

type ApprovalFields = Pick<
  OrderRecord,
  'reviewStatus' | 'proofApprovedAt' | 'printApprovedAt' | 'fulfillmentStatus' | 'auditEvents'
>;

/** The first approval evidence form found, or null. Never throws on malformed audit data. */
export function approvalEvidence(order: ApprovalFields): ApprovalEvidence | null {
  if (order.reviewStatus === 'approved') return 'review_status_approved';
  if (order.proofApprovedAt) return 'proof_approved_at';
  if (order.printApprovedAt) return 'print_approved_at';
  if (order.fulfillmentStatus === 'proof_approved') return 'lifecycle_proof_approved';
  const audit = order.auditEvents;
  if (
    Array.isArray(audit)
    && audit.some((event) => event != null && typeof event === 'object' && event.type === 'whole_book_approved')
  ) {
    return 'audit_whole_book_approved';
  }
  return null;
}

export function hasApprovalEvidence(order: ApprovalFields): boolean {
  return approvalEvidence(order) !== null;
}

/** Mirrors FULFILLMENT_KICKOFF_TTL_MS in fulfillment.ts. */
export const FULFILLMENT_CLAIM_LEASE_MS = 6 * 60 * 1000;

export type FulfillmentClaimState = 'none' | 'active' | 'held';

/**
 * 'held' covers an expired, unparseable or future lease. TTL is not evidence
 * that the owning work did not happen, so it is never treated as free.
 */
export function fulfillmentClaimState(
  order: Pick<OrderRecord, 'fulfillmentKickoffId' | 'fulfillmentKickoffAt'>,
  nowMs: number,
): FulfillmentClaimState {
  if (!order.fulfillmentKickoffId) return 'none';
  const claimedAtMs = Date.parse(order.fulfillmentKickoffAt ?? '');
  if (!Number.isFinite(claimedAtMs) || !Number.isFinite(nowMs) || claimedAtMs > nowMs) return 'held';
  return nowMs - claimedAtMs < FULFILLMENT_CLAIM_LEASE_MS ? 'active' : 'held';
}

export type AutomaticRetryRefusal =
  | 'not_paid'
  | 'refund_in_progress'
  | 'internal_disposition'
  | typeof APPROVED_PROOF_IMMUTABLE
  | 'print_submission_unreconciled'
  | 'fulfillment_claim_held'
  | 'not_retryable_status';

/** Why automatic regeneration is not admissible, or null when it is. */
export function automaticRetryRefusal(order: OrderRecord): AutomaticRetryRefusal | null {
  if (order.paymentStatus !== 'paid' || order.refundedAt || order.stripeRefundId) return 'not_paid';
  if (order.refundClaimId) return 'refund_in_progress';
  if (order.internalDisposition != null) return 'internal_disposition';
  if (hasApprovalEvidence(order)) return APPROVED_PROOF_IMMUTABLE;
  if (
    order.fulfillmentStatus === 'submitting_to_print'
    || order.printSubmissionAttemptedAt
    || order.printJobId
    || order.status === 'print_in_production'
    || order.status === 'shipped'
  ) return 'print_submission_unreconciled';
  if (order.fulfillmentKickoffId) return 'fulfillment_claim_held';
  const status = order.fulfillmentStatus ?? 'not_started';
  if (status !== 'not_started' && status !== 'failed_manual_review') return 'not_retryable_status';
  return null;
}

/** The admin list Retry affordance. The server action re-checks regardless. */
export function isAutomaticRetryAvailable(order: OrderRecord): boolean {
  return order.fulfillmentStatus === 'failed_manual_review' && automaticRetryRefusal(order) === null;
}

/**
 * A run refused by approval evidence. Either the lease was released with the
 * fixed code, or approval landed after retry preparation and before the kickoff
 * claim, leaving the explicitly prepared auto/not_started state with no lease
 * and no error. Pure and derived: no durable write is needed.
 */
export function isApprovedRetryRefusedHold(order: OrderRecord): boolean {
  if (!hasApprovalEvidence(order) || order.fulfillmentKickoffId) return false;
  if (order.fulfillmentLastError === APPROVED_PROOF_IMMUTABLE) return true;
  return order.fulfillmentStatus === 'not_started'
    && order.fulfillmentMode === 'auto'
    && !order.fulfillmentLastError;
}
