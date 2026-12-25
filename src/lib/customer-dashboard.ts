/**
 * Customer dashboard foundation: DEFAULT OFF.
 *
 * One read-only decision: may this browser see a fixed payment-confirmed summary
 * for this order? It issues, extends and revokes nothing. Every refusal is the
 * same generic 404, so a caller cannot tell why it was refused.
 *
 * There is no environment or URL switch. The caller must pass `enabled: true`
 * and an explicit reader. See docs/customer-dashboard-foundation.md.
 */
import type { OrderRecord } from './orders.ts';
import { getReviewSessionTokenFromCookie, hasReviewCapability } from './review-capability.ts';

export interface CustomerDashboardSummary {
  status: 'payment_confirmed';
  message: string;
}

export interface CustomerDashboardOptions {
  /** Must be exactly `true`. Any other value refuses before anything is read. */
  enabled: boolean;
  readOrder: (orderId: string) => Promise<OrderRecord | null>;
  now?: () => Date;
}

/** The whole success payload. Nothing from the record is ever copied into it. */
const PAYMENT_CONFIRMED: Readonly<CustomerDashboardSummary> = Object.freeze({
  status: 'payment_confirmed',
  message: 'Your payment is confirmed. No further order details are shown here.',
});

const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Top-level record fields that put an order outside the settled paid case. */
const HELD_FIELD = /refund|dispute|chargeback|disposition/i;

/** Status words that end or contest an order. */
const HELD_STATUS = /fail|cancel|refund|dispute|chargeback|void|expired|archiv/i;

function privateJson(body: object, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function refuse(): Response {
  return privateJson({ error: 'Not found' }, 404);
}

/** An invalid Date compares false against any expiry, so it must never reach
 *  the capability check. */
function readClock(now: () => Date): Date | null {
  const value: unknown = now();
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== '' && value !== 0;
}

function isSettledPaidOrder(order: OrderRecord): boolean {
  if (order.paymentStatus !== 'paid') return false;
  const status: unknown = order.status;
  if (typeof status !== 'string' || !status || HELD_STATUS.test(status)) return false;
  if (isSet(order.fulfillmentStatus) && HELD_STATUS.test(String(order.fulfillmentStatus))) return false;
  return !Object.entries(order).some(([field, value]) => HELD_FIELD.test(field) && isSet(value));
}

/** Only finite hashed capabilities count. The shared helper also accepts raw
 *  legacy proof tokens, which carry no expiry and grant nothing here. */
function hasDashboardCapability(order: OrderRecord, token: string, now: Date): boolean {
  if (typeof order.proofApprovalTokenHash !== 'string' || !order.proofApprovalTokenHash) return false;
  if (typeof order.proofApprovalTokenExpiresAt !== 'string') return false;
  return hasReviewCapability(order, token, now);
}

export async function handleCustomerDashboardRequest(
  request: Request,
  orderId: string,
  options: CustomerDashboardOptions,
): Promise<Response> {
  if (options.enabled !== true) return refuse();
  try {
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) return refuse();

    // Cookie only. The request URL is never consulted.
    const token = getReviewSessionTokenFromCookie(request.headers.get('cookie'), orderId);
    if (!token) return refuse();

    const clock = options.now ?? (() => new Date());
    if (!readClock(clock)) return refuse();

    const order = await options.readOrder(orderId);
    if (!order || order.id !== orderId) return refuse();

    // Sampled again so a capability that expires during the read is refused.
    const decidedAt = readClock(clock);
    if (!decidedAt || !hasDashboardCapability(order, token, decidedAt)) return refuse();
    if (!isSettledPaidOrder(order)) return refuse();

    return privateJson(PAYMENT_CONFIRMED, 200);
  } catch {
    // Raw errors can carry order or storage details, so they are not logged.
    return refuse();
  }
}
