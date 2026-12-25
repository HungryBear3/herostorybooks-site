import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';

import { getOptionalStripeSecretKey } from './stripe-env.ts';

import {
  appendAuditEvent,
  getOrder,
  prepareOrderForAdminFulfillmentRetry,
  updateFulfillmentState,
  updateOrderStatus,
  withOrderTransaction,
  type OrderRecord,
} from './orders.ts';
import {
  triggerFulfillment,
  approvePrintProof,
  APPROVED_AFTER_PUBLICATION,
  type FulfillmentDeps,
  type TriggerResult,
} from './fulfillment.ts';
import { APPROVED_PROOF_IMMUTABLE, hasApprovalEvidence } from './approved-proof-policy.ts';
import { hasMediaBackedCustomStorySource } from './story-generator.ts';
import {
  sendProofReadyEmail,
  sendLifecycleEmail,
  sendDigitalDeliveryEmail,
} from './order-email.ts';
import { prepareCustomerReviewLink } from './page-review.ts';
import { hasPrintAmbiguityError, isPrintSubmissionAmbiguous } from './order-incident.ts';

function absoluteReviewUrl(reviewPath: string): string {
  const base = (process.env.NEXT_PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${base}${reviewPath}`;
}

async function deliveryReviewUrl(order: OrderRecord): Promise<string | undefined> {
  if (!order.pageArtifacts?.length) return undefined;
  const prepared = await prepareCustomerReviewLink(order.id);
  if (!prepared.ok || !prepared.reviewPath) {
    throw new Error(prepared.error ?? 'review_link_unavailable');
  }
  return absoluteReviewUrl(prepared.reviewPath);
}

export type ActionResult =
  | { ok: true; detail?: string }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; error: string };

export type RetryResult = ActionResult;

/** Fixed, explicit refusals. Never reported as a completed retry. */
const APPROVED_RETRY_REFUSAL: ActionResult = {
  ok: false,
  status: 409,
  error: `Approved proof is immutable; automatic retry and regeneration are refused (${APPROVED_PROOF_IMMUTABLE})`,
};
const APPROVED_RETRY_RACE_REFUSAL: ActionResult = {
  ok: false,
  status: 409,
  error: `Proof was approved while the retry ran; regeneration stopped, nothing was published and the approved proof was preserved (${APPROVED_PROOF_IMMUTABLE})`,
};
const APPROVED_AFTER_PUBLICATION_REFUSAL: ActionResult = {
  ok: false,
  status: 409,
  error: `Proof was approved after the retry published a new proof revision and before its delivery email was attempted; the email was not sent, the published proof and the approval were left unchanged, and operator review is required (${APPROVED_PROOF_IMMUTABLE})`,
};
/** A started run that did not reach a settled, lease-free state. Never success. */
const RETRY_OUTCOME_UNCONFIRMED: ActionResult = {
  ok: false,
  status: 409,
  error: 'Fulfillment retry outcome is unconfirmed: a fulfillment run started but did not reach a settled state or its fulfillment claim is still held. Retry preparation had already reset the prior fulfillment status and cleared the prior failure diagnostic; operator reconciliation is required',
};
/** Statuses a run settles in. proof_approved is accepted so a later, unrelated approval cannot flip a settled run. */
const RETRY_SETTLED_STATUSES = new Set(['complete', 'proof_ready', 'delivery_email_failed', 'proof_approved']);

/** Every explicit skipped/refused trigger result maps to a fixed, truthful non-success. */
function nonStartedRetryResult(triggered: Exclude<TriggerResult, { status: 'started' }>): ActionResult {
  switch (triggered.status) {
    case 'not_found':
      return { ok: false, status: 404, error: 'Order not found' };
    case 'not_paid_yet':
      return { ok: false, status: 409, error: 'Fulfillment retry did not start: payment could not be confirmed as paid; nothing was regenerated' };
    case 'skipped_already_complete':
      if (triggered.fulfillmentStatus === APPROVED_PROOF_IMMUTABLE) return APPROVED_RETRY_RACE_REFUSAL;
      if (triggered.fulfillmentStatus === APPROVED_AFTER_PUBLICATION) return APPROVED_AFTER_PUBLICATION_REFUSAL;
      if (triggered.fulfillmentStatus === 'payment_not_paid') {
        return { ok: false, status: 409, error: 'Fulfillment retry did not start: payment is no longer confirmed; nothing was regenerated' };
      }
      return { ok: false, status: 409, error: 'Fulfillment retry did not start: fulfillment is already complete; nothing was regenerated' };
    case 'skipped_already_running':
      if (triggered.fulfillmentStatus === 'policy_not_auto') {
        return { ok: false, status: 409, error: 'Fulfillment retry did not start: the order is not eligible for automatic fulfillment; nothing was regenerated' };
      }
      if (triggered.fulfillmentStatus === 'media_story_manual_review_required') {
        return { ok: false, status: 409, error: 'Media-backed Custom Stories require manual fulfillment' };
      }
      return { ok: false, status: 409, error: 'Fulfillment retry did not start: another fulfillment run holds the claim or the order changed before start; this retry started no new work' };
  }
}

const PRINT_DELIVERY_EMAIL_RECONCILIATION =
  'Print proof artifacts exist but the proof email was not confirmed sent. No automated print email recovery exists for this state; operator reconciliation is required before any retry or customer contact';

type EmailResendKind = NonNullable<OrderRecord['emailResendClaimKind']>;

async function claimEmailResend(
  orderId: string,
  kind: EmailResendKind,
  eligible: (order: OrderRecord) => boolean,
): Promise<{ order: OrderRecord; claimId: string } | null> {
  const claimId = randomUUID();
  const order = await withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (!eligible(current) || current.emailResendClaimId || current.refundClaimId) return { abort: null };
      const updated: OrderRecord = {
        ...current,
        emailResendClaimId: claimId,
        emailResendClaimKind: kind,
        emailResendClaimArtifact: current.storyArtifactUrl ?? null,
        emailResendClaimAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
  return order ? { order, claimId } : null;
}

async function finalizeEmailResend(
  orderId: string,
  claimId: string,
  patch: Partial<OrderRecord> = {},
): Promise<OrderRecord | null> {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.emailResendClaimId !== claimId) return { abort: null };
      const updated: OrderRecord = {
        ...current,
        ...patch,
        emailResendClaimId: null,
        emailResendClaimKind: null,
        emailResendClaimArtifact: null,
        emailResendClaimAt: null,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

// ── Retry ─────────────────────────────────────────────────────────────────────

export async function retryOrderFulfillment(
  orderId: string,
  fulfillmentDeps: FulfillmentDeps = {},
): Promise<ActionResult> {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  if (order.paymentStatus !== 'paid') {
    return { ok: false, status: 400, error: 'Cannot retry: payment not confirmed' };
  }
  if (hasMediaBackedCustomStorySource(order)) {
    return {
      ok: false,
      status: 409,
      error: 'Media-backed Custom Stories require manual fulfillment',
    };
  }
  if (order.fulfillmentStatus === 'submitting_to_print' || order.printSubmissionAttemptedAt) {
    return {
      ok: false,
      status: 409,
      error: 'Print submission may already exist; reconcile the provider before any retry',
    };
  }

  // Email delivery is a customer-visible side effect and cannot be made atomic
  // with refund/disposition changes inside this generic retry action. Fail
  // closed and require the dedicated resend operation instead of sending from
  // a stale pre-read or silently regenerating already-correct artifacts.
  if (order.fulfillmentStatus === 'delivery_email_failed') {
    // resendDigitalDelivery is digital-only and resendProofEmail requires
    // proof_ready, so print orders in this state have no automated recovery.
    if (order.bookFormat === 'classic' || order.bookFormat === 'premium') {
      return { ok: false, status: 409, error: PRINT_DELIVERY_EMAIL_RECONCILIATION };
    }
    return {
      ok: false,
      status: 409,
      error: 'Artifacts already exist; use the dedicated email resend action after revalidating the order',
    };
  }

  // Approval evidence (any form, any format) makes the proof immutable. Refuse
  // before the retry-preparation write and before any expensive work.
  if (hasApprovalEvidence(order)) return APPROVED_RETRY_REFUSAL;

  const prepared = await prepareOrderForAdminFulfillmentRetry(
    orderId,
    (current) => !hasMediaBackedCustomStorySource(current) && !hasApprovalEvidence(current),
  );
  if (!prepared) {
    // The policy callback runs on the fresh transactional record, so an
    // approval committed after the pre-read is reported explicitly.
    const fresh = await getOrder(orderId);
    if (fresh && hasApprovalEvidence(fresh)) return APPROVED_RETRY_REFUSAL;
    return { ok: false, status: 409, error: 'Order is not eligible for an automatic retry' };
  }

  // Awaited so the admin retry actually waits for fulfillment to start.
  // On Vercel/serverless a fire-and-forget promise gets dropped when the
  // request returns, leaving the order stuck at not_started.
  let triggered: TriggerResult;
  try {
    triggered = await triggerFulfillment(orderId, fulfillmentDeps);
  } catch (err) {
    console.error(`[admin] retry trigger failed for ${orderId}:`, err);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 502, error: `Fulfillment retry failed: ${message.slice(0, 240)}` };
  }

  // Every explicit skipped/refused result maps to a fixed non-success; only a
  // started run can be reported as success, and only once it has settled.
  if (triggered.status !== 'started') return nonStartedRetryResult(triggered);

  const afterRetry = await getOrder(orderId);
  if (afterRetry?.fulfillmentStatus === 'failed_manual_review') {
    return {
      ok: false,
      status: 502,
      error: `Fulfillment retry failed: ${(afterRetry.fulfillmentLastError ?? 'manual review required').slice(0, 240)}`,
    };
  }
  // Conservative about a lost claim or policy change mid-run: a still-held
  // claim or an unsettled status is never success. Approval is deliberately not
  // consulted here, so an unrelated approval after a settled run cannot flip it.
  if (
    !afterRetry
    || afterRetry.fulfillmentKickoffId
    || !RETRY_SETTLED_STATUSES.has(afterRetry.fulfillmentStatus ?? 'not_started')
  ) {
    return RETRY_OUTCOME_UNCONFIRMED;
  }
  return { ok: true };
}

/**
 * Email-only recovery: resend the delivery / proof email for an order
 * whose artifacts are already persisted. Safe to call from the admin
 * dashboard or a runbook. Does not touch fulfillment state when the
 * order isn't in `delivery_email_failed` (caller should use the regular
 * `retryOrderFulfillment` or `resendProofEmail` paths in that case).
 */
export async function resendDigitalDelivery(orderId: string): Promise<ActionResult> {
  if (!await getOrder(orderId)) return { ok: false, status: 404, error: 'Order not found' };
  const claimed = await claimEmailResend(orderId, 'digital_delivery', (current) => (
    current.bookFormat === 'digital'
    && current.paymentStatus === 'paid'
    && !current.refundedAt
    && !current.stripeRefundId
    && current.internalDisposition == null
    && current.fulfillmentStatus === 'delivery_email_failed'
    && Boolean(current.storyArtifactUrl)
  ));
  if (!claimed) {
    return { ok: false, status: 409, error: 'Order is not eligible or an email/refund operation is already active' };
  }
  const { order, claimId } = claimed;
  try {
    const sendResult = await sendDigitalDeliveryEmail(order, {
      pdfUrl: order.storyArtifactUrl!,
      reviewUrl: await deliveryReviewUrl(order),
      idempotencyKeyBase: `digital-delivery-${order.id}-${order.proofVersion ?? 'legacy'}`,
    });
    if (sendResult.skipped) {
      await finalizeEmailResend(orderId, claimId, {
        fulfillmentLastError: `delivery_email_failed (manual resend): ${sendResult.reason}`,
      });
      return { ok: false, status: 503, error: `Delivery email not sent: ${sendResult.reason}` };
    }
    const completed = await finalizeEmailResend(orderId, claimId, {
      fulfillmentStatus: 'complete',
      fulfillmentLastError: null,
    });
    if (!completed) {
      return { ok: false, status: 409, error: 'Email sent, but resend claim was lost before finalization' };
    }
    return { ok: true, detail: 'Digital delivery email resent' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Preserve the claim and stable provider idempotency key: an exception may
    // be a lost response after Resend accepted the message.
    return {
      ok: false,
      status: 502,
      error: `Delivery email outcome requires reconciliation: ${message.slice(0, 220)}`,
    };
  }
}

// ── Ship / mark shipped ───────────────────────────────────────────────────────

export interface ShipInput {
  trackingNumber?: string;
  trackingUrl?: string;
  printJobStatus?: string;
  expectedPrintJobId?: string;
}

export async function markOrderShipped(
  orderId: string,
  input: ShipInput,
): Promise<ActionResult> {
  const initial = await getOrder(orderId);
  if (!initial) return { ok: false, status: 404, error: 'Order not found' };
  if (initial.bookFormat !== 'classic' && initial.bookFormat !== 'premium') {
    return { ok: false, status: 400, error: 'Only print orders can be marked shipped' };
  }
  if (initial.paymentStatus !== 'paid') {
    return { ok: false, status: 400, error: 'Payment not confirmed' };
  }
  if (initial.status === 'shipped' && initial.shippedEmailSentAt) {
    return { ok: true, detail: 'already_shipped_and_notified' };
  }

  const claimId = randomUUID();
  const tracking = (input.trackingNumber ?? '').trim();
  const trackingUrl = (input.trackingUrl ?? '').trim();
  const shipped = await withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      const isPrint = current.bookFormat === 'classic' || current.bookFormat === 'premium';
      if (
        !isPrint
        || current.paymentStatus !== 'paid'
        || current.refundedAt
        || current.stripeRefundId
        || current.refundClaimId
        || current.emailResendClaimId
        || !current.printJobId
        || (input.expectedPrintJobId != null && current.printJobId !== input.expectedPrintJobId)
        || (current.status !== 'print_in_production' && !(current.status === 'shipped' && !current.shippedEmailSentAt))
      ) return { abort: null };
      const now = new Date().toISOString();
      const updated: OrderRecord = {
        ...current,
        status: 'shipped',
        ...(tracking ? { trackingNumber: tracking } : {}),
        ...(trackingUrl ? { trackingUrl } : {}),
        ...(input.printJobStatus ? { printJobStatus: input.printJobStatus } : {}),
        shippedAt: now,
        emailResendClaimId: claimId,
        emailResendClaimKind: 'shipped',
        emailResendClaimArtifact: current.printJobId,
        emailResendClaimAt: now,
        updatedAt: now,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
  if (!shipped) {
    return { ok: false, status: 409, error: 'Shipping requires a paid in-production print job with no active refund/email operation' };
  }

  try {
    const result = await sendLifecycleEmail(shipped, {
      trackingNumber: shipped.trackingNumber ?? undefined,
      trackingUrl: shipped.trackingUrl ?? undefined,
      idempotencyKeyBase: `shipped-${shipped.id}-${shipped.printJobId}`,
    });
    if (result.skipped) {
      await finalizeEmailResend(orderId, claimId);
      return { ok: false, status: 503, error: `Shipped email not sent: ${result.reason}` };
    }
    await finalizeEmailResend(orderId, claimId, { shippedEmailSentAt: new Date().toISOString() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Keep the durable claim because Resend may have accepted the message.
    return { ok: false, status: 502, error: `Shipped email outcome requires reconciliation: ${message.slice(0, 220)}` };
  }

  return { ok: true };
}

// ── Resend proof email ────────────────────────────────────────────────────────

export async function resendProofEmail(
  orderId: string,
  baseUrl: string,
): Promise<ActionResult> {
  if (!await getOrder(orderId)) return { ok: false, status: 404, error: 'Order not found' };
  const claimed = await claimEmailResend(orderId, 'proof_ready', (current) => (
    (current.bookFormat === 'classic' || current.bookFormat === 'premium')
    && current.paymentStatus === 'paid'
    && !current.refundedAt
    && !current.stripeRefundId
    && current.internalDisposition == null
    && current.fulfillmentStatus === 'proof_ready'
    && Boolean(current.storyArtifactUrl)
    && Boolean(current.proofApprovalToken)
  ));
  if (!claimed) {
    return { ok: false, status: 409, error: 'Proof is not eligible or an email/refund operation is already active' };
  }
  const { order, claimId } = claimed;
  const reviewUrl = `${baseUrl.replace(/\/$/, '')}/review/${order.id}?token=${order.proofApprovalToken}`;
  try {
    const sendResult = await sendProofReadyEmail(order, {
      proofUrl: order.storyArtifactUrl!,
      reviewUrl,
      idempotencyKeyBase: `proof-ready-${order.id}-${order.proofVersion ?? 'legacy'}`,
    });
    if (sendResult.skipped) {
      await finalizeEmailResend(orderId, claimId, {
        fulfillmentLastError: `proof_email_failed (manual resend): ${sendResult.reason}`,
      });
      return { ok: false, status: 503, error: `Proof email not sent: ${sendResult.reason}` };
    }
    const finalized = await finalizeEmailResend(orderId, claimId);
    if (!finalized) {
      return { ok: false, status: 409, error: 'Email sent, but resend claim was lost before finalization' };
    }
    return { ok: true, detail: 'Proof email resent' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Preserve the claim and stable provider idempotency key for reconciliation.
    return { ok: false, status: 502, error: `Proof email outcome requires reconciliation: ${message.slice(0, 220)}` };
  }
}

// ── Manual proof approval (ops override) ──────────────────────────────────────

export async function manuallyApproveProof(orderId: string): Promise<ActionResult> {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  if (order.fulfillmentStatus !== 'proof_ready') {
    return { ok: false, status: 409, error: `Proof is in state ${order.fulfillmentStatus}` };
  }
  if (!order.proofApprovalToken) {
    return { ok: false, status: 409, error: 'No approval token on order' };
  }

  // Reuse the same code path as the customer approval — pass the stored token.
  const result = await approvePrintProof(order.id, order.proofApprovalToken);
  if (!result.ok) {
    return { ok: false, status: 409, error: result.error ?? 'Approval failed' };
  }
  return { ok: true, detail: 'Proof manually approved' };
}

// ── Pre-print Stripe refund ──────────────────────────────────────────────────

export interface RefundDeps {
  /** Inject for tests so we can assert the Stripe call shape without
   *  hitting the real API. Returning `null` from `getStripe` forces the
   *  503 manual-refund path. */
  getStripe?: () => StripeRefundClient | null;
  now?: () => string;
}

export interface StripeRefundClient {
  retrieveSession: (sessionId: string) => Promise<{ payment_intent: string | null }>;
  createRefund: (paymentIntent: string, reason: string, idempotencyKey: string) => Promise<{ id: string }>;
}

function defaultStripeRefundClient(): StripeRefundClient | null {
  const key = getOptionalStripeSecretKey();
  if (!key) return null;
  const stripe = new Stripe(key);
  return {
    async retrieveSession(sessionId) {
      const s = await stripe.checkout.sessions.retrieve(sessionId);
      const intent =
        typeof s.payment_intent === 'string'
          ? s.payment_intent
          : s.payment_intent?.id ?? null;
      return { payment_intent: intent };
    },
    async createRefund(paymentIntent, _reason, idempotencyKey) {
      const r = await stripe.refunds.create(
        { payment_intent: paymentIntent },
        { idempotencyKey },
      );
      return { id: r.id };
    },
  };
}

/**
 * Pre-print refund (Plan §8). Refuses unless the order is paid AND not
 * yet shipped/in-print AND not already refunded. Calls Stripe directly
 * — no fake "refund recorded" path: if Stripe is not configured the
 * action returns 503 without touching state, so the operator sees the
 * exact blocker. On success, persists `paymentStatus='refunded'`,
 * `refundedAt`, `stripeRefundId`, and an audit event; flips
 * `fulfillmentStatus` to `failed_manual_review` so downstream paths
 * cannot accidentally print a refunded order.
 */
export async function refundOrder(
  orderId: string,
  reason: string,
  deps: RefundDeps = {},
): Promise<ActionResult> {
  const initial = await getOrder(orderId);
  if (!initial) return { ok: false, status: 404, error: 'Order not found' };

  const refusal = preprintRefundRefusalReason(initial);
  if (refusal) {
    await appendAuditEvent(initial.id, {
      type: 'refund_refused',
      reason: refusal,
      meta: {
        paymentStatus: initial.paymentStatus,
        fulfillmentStatus: initial.fulfillmentStatus ?? null,
        status: initial.status,
      },
    });
    return { ok: false, status: 409, error: refusal };
  }

  if (!initial.stripeSessionId) {
    return {
      ok: false,
      status: 409,
      error: 'Order has no stripeSessionId — cannot run a real refund',
    };
  }

  const stripe = (deps.getStripe ?? defaultStripeRefundClient)();
  if (!stripe) {
    return {
      ok: false,
      status: 503,
      error: 'STRIPE_SECRET_KEY is not configured — refund cannot run',
    };
  }

  const trimmedReason = (reason || 'customer_request').trim().slice(0, 240);
  const now = deps.now ? deps.now() : new Date().toISOString();
  let paymentIntent: string;
  try {
    const session = await stripe.retrieveSession(initial.stripeSessionId);
    if (!session.payment_intent) {
      return {
        ok: false,
        status: 502,
        error: 'Stripe session has no payment_intent — refund cannot run',
      };
    }
    paymentIntent = session.payment_intent;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 502, error: `Stripe session lookup failed: ${message.slice(0, 200)}` };
  }

  const claimId = randomUUID();
  const claimed = await withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (
        preprintRefundRefusalReason(current)
        || current.emailResendClaimId
        || current.refundClaimId
        || current.stripeSessionId !== initial.stripeSessionId
      ) return { abort: null };
      const updated: OrderRecord = {
        ...current,
        refundClaimId: claimId,
        // Preserve legacy evidence before the provider call or any raced diagnostic overwrite.
        ...(hasPrintAmbiguityError(current) ? { printLegacyAmbiguityObserved: true } : {}),
        refundClaimAt: now,
        refundPaymentIntent: paymentIntent,
        refundReason: trimmedReason,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
  if (!claimed) {
    return { ok: false, status: 409, error: 'Refund is no longer eligible or another email/refund operation is active' };
  }

  let refundId: string;
  try {
    const refund = await stripe.createRefund(
      paymentIntent,
      trimmedReason,
      `admin-refund-${orderId}-${claimId}`,
    );
    refundId = refund.id;
  } catch (err) {
    // Keep the durable claim: the provider may have completed despite a lost
    // response. Operations must reconcile this exact idempotency key before retry.
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 502,
      error: `Stripe refund outcome requires reconciliation: ${message.slice(0, 180)}`,
    };
  }

  const persisted = await withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (
        current.refundClaimId !== claimId
        || current.refundPaymentIntent !== paymentIntent
        || preprintRefundRefusalReason(current)
      ) {
        return { abort: null };
      }
      const updated: OrderRecord = {
        ...current,
        paymentStatus: 'refunded',
        // Re-read evidence inside finalization: it may have arrived after the claim.
        ...(hasPrintAmbiguityError(current) ? { printLegacyAmbiguityObserved: true } : {}),
        refundedAt: now,
        refundReason: trimmedReason,
        stripeRefundId: refundId,
        refundClaimId: null,
        refundClaimAt: null,
        refundPaymentIntent: null,
        fulfillmentStatus: 'failed_manual_review',
        fulfillmentLastError: isPrintSubmissionAmbiguous(current)
          ? 'refunded_print_reconciliation_required'
          : `refunded_pre_print: ${trimmedReason}`,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
  if (!persisted) {
    return { ok: false, status: 409, error: 'Refund issued, but durable order finalization requires reconciliation' };
  }

  await appendAuditEvent(orderId, {
    type: 'refund_issued',
    reason: trimmedReason,
    meta: { stripeRefundId: refundId },
  });

  return { ok: true, detail: `Refund issued: ${refundId}` };
}

/** Pure predicate. Returns null when refund is allowed, or a short
 *  reason code when it must be refused. Exported for tests + UI gating. */
export function preprintRefundRefusalReason(order: OrderRecord): string | null {
  if (order.paymentStatus === 'refunded' || order.refundedAt) {
    return 'already_refunded';
  }
  if (order.paymentStatus !== 'paid') {
    return 'not_paid';
  }
  // Automatic refunds cover the initial payment only. Offer/checkout fields
  // rotate, so they cannot establish that an older print payment disappeared.
  // Keep settled and ambiguous/in-flight additional payments on the existing
  // manual-reconciliation path. This predicate runs again inside the durable
  // refund claim and before finalization, not just on the initial read.
  const purchases = order.printCopyPurchases;
  const audit = order.auditEvents;
  if (
    ('legacyPrintUpgradeSettlement' in order && order.legacyPrintUpgradeSettlement != null)
    || order.printUpgradePaidAt != null
    || ('printUpgradePaymentIntentId' in order && order.printUpgradePaymentIntentId != null)
    || order.printUpgradeStatus === 'paid'
    || order.printUpgradeStatus === 'checkout_open'
    || order.printUpgradeLock != null
    || (purchases != null && (!Array.isArray(purchases) || purchases.length > 0))
    || (audit != null && (
      !Array.isArray(audit)
      || audit.some((event) => !event || typeof event !== 'object' || (
        event.type === 'print_upgrade_paid'
        || event.type === 'print_upgrade_at_cost_paid'
        || event.type === 'print_upgrade_settlement_conflict'
      ))
    ))
  ) {
    return 'multi_payment_refund_required';
  }
  if (order.status === 'shipped') return 'already_shipped';
  if (order.status === 'print_in_production') return 'already_in_print';
  if (order.fulfillmentKickoffId) return 'fulfillment_active';
  if (
    order.fulfillmentStatus === 'generating_story'
    || order.fulfillmentStatus === 'generating_images'
    || order.fulfillmentStatus === 'building_pdf'
    || order.fulfillmentStatus === 'submitting_to_print'
    || order.fulfillmentStatus === 'complete'
  ) {
    return 'already_finalized';
  }
  return null;
}

// ── Lulu status sync ──────────────────────────────────────────────────────────

export interface LuluWebhookPayload {
  data?: {
    id?: number | string;
    status?: { name?: string } | string;
    line_items?: Array<{
      tracking_id?: string | null;
      tracking_urls?: string[] | null;
      external_id?: string | null;
    }>;
    external_id?: string | null;
  };
  topic?: string;
}

function extractLuluStatus(payload: LuluWebhookPayload): string | null {
  const status = payload.data?.status;
  if (!status) return null;
  if (typeof status === 'string') return status.toUpperCase();
  return (status.name ?? '').toUpperCase() || null;
}

function extractTracking(payload: LuluWebhookPayload): { trackingNumber?: string; trackingUrl?: string } {
  const items = payload.data?.line_items ?? [];
  for (const item of items) {
    const num = item.tracking_id;
    const urls = item.tracking_urls;
    if (num || (urls && urls.length > 0)) {
      return {
        ...(num ? { trackingNumber: num } : {}),
        ...(urls && urls[0] ? { trackingUrl: urls[0] } : {}),
      };
    }
  }
  return {};
}

/**
 * Apply an incoming Lulu webhook to the matching order.
 * Resolves the order by external_id (preferred) or by matching printJobId.
 */
export async function applyLuluStatusUpdate(
  payload: LuluWebhookPayload,
  resolveOrderByJobId?: (jobId: string) => Promise<string | null>,
): Promise<ActionResult> {
  const externalId = payload.data?.external_id ?? payload.data?.line_items?.[0]?.external_id;
  const jobId = payload.data?.id != null ? String(payload.data.id) : null;

  let orderId = (externalId ?? '').trim() || null;
  if (!orderId && jobId && resolveOrderByJobId) {
    orderId = await resolveOrderByJobId(jobId);
  }
  if (!orderId) {
    if (jobId) {
      return { ok: false, status: 409, error: 'Lulu print job is not durably bound yet; retry required' };
    }
    return { ok: false, status: 404, error: 'Could not resolve order from Lulu payload' };
  }

  const order = await getOrder(orderId);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  if (!jobId || !order.printJobId || order.printJobId !== jobId) {
    return { ok: false, status: 409, error: 'Lulu job identity does not match the persisted print job' };
  }

  const status = extractLuluStatus(payload);
  const tracking = extractTracking(payload);

  const patch: Parameters<typeof updateFulfillmentState>[1] = {
    ...(status ? { printJobStatus: status } : {}),
    ...(tracking.trackingNumber ? { trackingNumber: tracking.trackingNumber } : {}),
    ...(tracking.trackingUrl ? { trackingUrl: tracking.trackingUrl } : {}),
  };

  // Map Lulu status → order.status
  if (status === 'IN_PRODUCTION' || status === 'PRODUCTION_READY' || status === 'PRODUCTION_DELAYED') {
    patch.status = 'print_in_production';
  } else if (status === 'SHIPPED') {
    patch.status = 'shipped';
    patch.shippedAt = new Date().toISOString();
  } else if (status === 'REJECTED' || status === 'CANCELED') {
    patch.fulfillmentStatus = 'failed_manual_review';
    patch.fulfillmentLastError = `Lulu returned ${status}`;
  }

  if (status === 'SHIPPED') {
    return markOrderShipped(orderId, {
      ...tracking,
      printJobStatus: status,
      expectedPrintJobId: jobId,
    });
  }

  const applied = await withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (
        current.printJobId !== jobId
        || current.paymentStatus !== 'paid'
        || current.refundedAt
        || current.stripeRefundId
        || current.refundClaimId
        || current.internalDisposition != null
      ) return { abort: null };
      // Provider events can arrive out of order. Once shipped, no older Lulu
      // production/rejection event may regress customer or fulfillment state.
      if (current.status === 'shipped') return { abort: current };
      const updated: OrderRecord = {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
  if (!applied) {
    return { ok: false, status: 409, error: 'Lulu transition blocked by an active refund operation' };
  }

  return { ok: true, detail: status ?? 'updated' };
}
