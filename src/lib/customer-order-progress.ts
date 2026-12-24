import type { OrderRecord } from './orders.ts';
import { printUpgradeOfferIneligibility } from './print-upgrade-offer.ts';
import { hasUnresolvedChangeRequests } from './customer-text-change-request.ts';

/** Closed, display-only projection. Never a capability or a release decision. */
export interface CustomerOrderProgress {
  stage: 'details' | 'waiting' | 'review' | 'revision' | 'approved' | 'delivery' | 'production' | 'shipped' | 'support';
  printUpgrade: 'separate_offer' | 'not_available';
}

export function customerOrderProgress(order: OrderRecord, proofFresh: boolean): CustomerOrderProgress {
  const printUpgrade = printUpgradeOfferIneligibility(order) === null ? 'separate_offer' : 'not_available';
  const result = (stage: CustomerOrderProgress['stage']): CustomerOrderProgress => ({ stage, printUpgrade });
  // Uncertainty takes precedence over success, including a print attempt with
  // no bound job. Do not infer financial or fulfillment outcomes from a URL.
  if (order.paymentStatus !== 'paid' || order.refundedAt || order.stripeRefundId || order.refundClaimId
    || order.internalDisposition || order.fulfillmentStatus === 'failed_manual_review'
    || order.fulfillmentStatus === 'delivery_email_failed'
    || (order.printSubmissionAttemptedAt && !order.printJobId)) return result('support');
  if (order.fulfillmentStatus != null && !['not_started', 'generating_story', 'generating_images', 'building_pdf', 'proof_ready', 'proof_approved', 'submitting_to_print', 'complete'].includes(order.fulfillmentStatus)) return result('support');
  if (order.status === 'shipped') return result('shipped');
  if (order.status === 'print_in_production') return result('production');
  if (order.bookFormat === 'digital' && order.fulfillmentStatus === 'complete') return result('delivery');
  if (order.reviewStatus === 'approved' || order.proofApprovedAt || order.printApprovedAt) return result('approved');
  if (hasUnresolvedChangeRequests(order.pageArtifacts ?? [])) return result('revision');
  if (proofFresh) return result('review');
  if (order.reviewStatus === 'customer_changes_requested' || order.pageArtifacts?.length) return result('waiting');
  // This is a prompt to check details, not a claim that stored media is still
  // retained, validated, or sufficient. Never expose any intake values.
  const hasReference = Boolean(order.primaryHeroIntakeMedia || order.guidedStillIntakeMedia?.length
    || order.photoBlobPath || order.photoBlobUrl || order.guidedReferencePhotos?.length
    || order.characterNotes?.trim() || order.appearanceOptions?.trim());
  return result(hasReference ? 'waiting' : 'details');
}
