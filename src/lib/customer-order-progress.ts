import type { OrderRecord } from './orders.ts';
import { printUpgradeOfferIneligibility } from './print-upgrade-offer.ts';
import { hasUnresolvedChangeRequests } from './customer-text-change-request.ts';
import { hasApprovalEvidence } from './approved-proof-policy.ts';
import { hasSettledPrintUpgrade } from './print-upgrades.ts';

/** Closed, display-only projection. Never a capability or a release decision. */
export interface CustomerOrderProgress {
  stage: 'details' | 'waiting' | 'review' | 'revision' | 'approved' | 'delivery' | 'production' | 'shipped' | 'support';
  printUpgrade: 'separate_offer' | 'not_available' | 'already_paid';
}

export function customerOrderProgress(order: OrderRecord, proofFresh: boolean): CustomerOrderProgress {
  const ineligibility = printUpgradeOfferIneligibility(order);
  const paymentUncertain = order.paymentStatus !== 'paid' || order.refundedAt || order.stripeRefundId
    || order.refundClaimId || order.internalDisposition;
  const upgradePaid = order.printUpgradeStatus === 'paid' || hasSettledPrintUpgrade(order);
  const printUpgrade = !paymentUncertain && upgradePaid ? 'already_paid'
    : ineligibility === null ? 'separate_offer' : 'not_available';
  const result = (stage: CustomerOrderProgress['stage']): CustomerOrderProgress => ({ stage, printUpgrade });
  // Uncertainty takes precedence over success, including a print attempt with
  // no bound job. Do not infer financial or fulfillment outcomes from a URL.
  if (order.paymentStatus !== 'paid' || order.refundedAt || order.stripeRefundId || order.refundClaimId
    || order.internalDisposition || order.fulfillmentStatus === 'failed_manual_review'
    || order.fulfillmentStatus === 'delivery_email_failed'
    || (order.printSubmissionAttemptedAt && !order.printJobId)) return result('support');
  if (order.fulfillmentStatus != null && !['not_started', 'generating_story', 'generating_images', 'building_pdf', 'proof_ready', 'proof_approved', 'submitting_to_print', 'complete'].includes(order.fulfillmentStatus)) return result('support');
  if (!['order_received', 'preview_ready', 'print_in_production', 'shipped'].includes(order.status)
    || (order.reviewStatus != null && !['not_started', 'in_review', 'customer_changes_requested', 'approved'].includes(order.reviewStatus))) return result('support');
  const approved = hasApprovalEvidence(order);
  const unresolved = hasUnresolvedChangeRequests(order.pageArtifacts ?? []);
  const printStage = order.status === 'shipped' || order.status === 'print_in_production';
  // Approval is immutable in the mutation policy. Contradictory legacy data
  // needs reconciliation, not an invitation to reopen or approve a new proof.
  if ((approved && (unresolved || order.reviewStatus === 'customer_changes_requested' || order.reviewStatus === 'in_review'))
    || ((printStage || order.fulfillmentStatus === 'complete') && (unresolved || order.reviewStatus === 'customer_changes_requested'))
    || (order.fulfillmentStatus === 'submitting_to_print' && !order.printJobId)) return result('support');
  if (printStage) {
    const printOrder = order.bookFormat === 'classic' || order.bookFormat === 'premium'
      || (order.bookFormat === 'digital' && hasSettledPrintUpgrade(order));
    if (!printOrder || !order.printJobId) return result('support');
    return result(order.status === 'shipped' ? 'shipped' : 'production');
  }
  if (order.bookFormat === 'digital' && order.fulfillmentStatus === 'complete') return result('delivery');
  if (approved) return result('approved');
  if (unresolved) return result('revision');
  if (proofFresh) return result('review');
  if (order.reviewStatus === 'customer_changes_requested' || order.pageArtifacts?.length) return result('waiting');
  // This is a prompt to check details, not a claim that stored media is still
  // retained, validated, or sufficient. Never expose any intake values.
  const hasReference = Boolean(order.primaryHeroIntakeMedia || order.guidedStillIntakeMedia?.length
    || order.photoBlobPath || order.photoBlobUrl || order.guidedReferencePhotos?.length
    || order.characterNotes?.trim() || order.appearanceOptions?.trim());
  return result(hasReference ? 'waiting' : 'details');
}
