import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import {
  isPrintFormat,
  rollbackOrderMediaUploads,
  uploadOrderPhoto,
  uploadOrderDocument,
  uploadOrderSupportingPhoto,
  uploadOrderVoice,
} from '@/lib/orders';
import { markRecoveryLeadConverted } from '@/lib/recovery';
import { getRequiredStripeSecretKey } from '@/lib/stripe-env';
import { checkoutAnalyticsStripeMetadata } from '@/lib/checkout-analytics-context';
import { type DirectCheckoutSessionRequest } from '@/lib/checkout-direct-order';
import { createVercelIntakeStore } from '@/lib/checkout-intake';
import { handleCheckoutOrderPost } from '@/lib/checkout-order-route-handler';

function getStripe() {
  return new Stripe(getRequiredStripeSecretKey());
}

/**
 * The whole handler is `handleCheckoutOrderPost`, in lib, because this file
 * cannot be imported under `node:test` (next/server + Stripe) and an
 * un-executable handler cannot be shown to REACH anything. A mutation that made
 * the legacy resume/recovery call unreachable once survived every test in the
 * suite. Everything below is adapters: the response constructor, the provider,
 * the Blob-backed media writes, the intake store, and the recovery-lead write.
 */
export async function POST(request: Request) {
  return handleCheckoutOrderPost<NextResponse>(request, {
    json: (body, httpStatus) => NextResponse.json(body, { status: httpStatus }),
    createCheckoutSession: createDirectCheckoutSession,
    retrieveCheckoutSession: retrieveDirectCheckoutSession,
    openShippingStripe: openBoundShippingStripe,
    createIntakeStore: () => createVercelIntakeStore(),
    uploadOrderPhoto: (orderId, file, leaseId) => uploadOrderPhoto(orderId, file, leaseId),
    uploadOrderSupportingPhoto: (orderId, index, file, leaseId) =>
      uploadOrderSupportingPhoto(orderId, index, file, leaseId),
    uploadOrderVoice: (orderId, file, leaseId) => uploadOrderVoice(orderId, file, leaseId),
    uploadOrderDocument: (orderId, file, leaseId) => uploadOrderDocument(orderId, file, leaseId),
    rollbackOrderMediaUploads: (orderId, pathnames, leaseId) =>
      rollbackOrderMediaUploads(orderId, pathnames, leaseId),
    markRecoveryLeadConverted: (email, orderId) => markRecoveryLeadConverted(email, orderId),
    logError: (message, detail) => console.error(message, detail ?? ''),
  });
}

async function retrieveDirectCheckoutSession(sessionId: string) {
  return getStripe().checkout.sessions.retrieve(sessionId);
}

/** One client for one captured key: the account read and every expedited Session call share it. */
function openBoundShippingStripe(secretKey: string) {
  const stripe = new Stripe(secretKey);
  return {
    retrieveAccount: () => stripe.accounts.retrieveCurrent(),
    createCheckoutSession: (request: DirectCheckoutSessionRequest) => createDirectCheckoutSession(request, stripe),
    retrieveCheckoutSession: (sessionId: string) => stripe.checkout.sessions.retrieve(sessionId),
  };
}

async function createDirectCheckoutSession(request: DirectCheckoutSessionRequest, shippingStripe?: InstanceType<typeof Stripe>) {
  const { order, stripeProductId, baseUrl, gaClientId, analytics, idempotencyKey } = request;
  // The success URL lands in browser history, referrer headers, and anything
  // that records page location. It carries opaque reconciliation ids only —
  // the thank-you page reads the name, format, and email off the order record.
  if (request.expeditedParams) {
    if (!shippingStripe) throw new Error('shipping_stripe_unqualified');
    return shippingStripe.checkout.sessions.create({
      ...request.expeditedParams,
      metadata: {
        ...(gaClientId ? { gaClientId } : {}),
        ...(order.checkoutTracking?.cohort ? { cohort: order.checkoutTracking.cohort } : {}),
        ...(order.checkoutTracking?.invite ? { invite: order.checkoutTracking.invite } : {}),
        ...checkoutAnalyticsStripeMetadata({ attribution: order.checkoutAttribution, analytics }),
        // Immutable order/shipping authority wins over analytics projections.
        ...(request.expeditedParams.metadata as Record<string, string>),
      },
    } as unknown as Parameters<ReturnType<typeof getStripe>['checkout']['sessions']['create']>[0], { idempotencyKey });
  }
  const successParams = new URLSearchParams({ orderId: order.id });
  return getStripe().checkout.sessions.create({
    mode: 'payment',
    allow_promotion_codes: true,
    customer_email: order.email,
    client_reference_id: order.id,
    metadata: {
      orderId: order.id,
      ...(gaClientId ? { gaClientId } : {}),
      ...(order.checkoutTracking?.cohort ? { cohort: order.checkoutTracking.cohort } : {}),
      ...(order.checkoutTracking?.invite ? { invite: order.checkoutTracking.invite } : {}),
      // Bounded attribution + GA session only; re-validated by the webhook.
      ...checkoutAnalyticsStripeMetadata({ attribution: order.checkoutAttribution, analytics }),
    },
    payment_intent_data: { metadata: { orderId: order.id } },
    line_items: [{
      price_data: {
        currency: 'usd',
        unit_amount: order.priceCents,
        product: stripeProductId,
      },
      quantity: 1,
    }],
    // Printed books: Stripe collects the US shipping address AND a required
    // delivery phone (the print provider needs both). Digital collects neither.
    ...(isPrintFormat(order.bookFormat)
      ? {
          shipping_address_collection: { allowed_countries: ['US'] as const },
          phone_number_collection: { enabled: true },
        }
      : {}),
    success_url: `${baseUrl}/thank-you?${successParams.toString()}&sessionId={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/checkout`,
  }, { idempotencyKey });
}
