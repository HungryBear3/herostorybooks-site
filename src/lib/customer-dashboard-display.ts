/**
 * Display mapping for the dormant customer dashboard status card.
 *
 * This is presentation, not access authority. It turns an untrusted value into
 * one of three fixed views and never copies any input text into a view.
 *
 * The only positive evidence is the exact two-field summary the service returns
 * after it has authorized a request, wrapped by the caller in an explicit ready
 * state. The summary is not authentication and not an order status. Anything
 * else becomes the generic unavailable view.
 * See docs/customer-dashboard-status-ui.md.
 */
import type { CustomerDashboardSummary } from './customer-dashboard.ts';

export type CustomerDashboardState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'ready'; readonly summary: Readonly<CustomerDashboardSummary> };

export type CustomerDashboardStateKind = CustomerDashboardState['kind'];

/** 'Not confirmed here' is neutral: it does not say whether something happened. */
export type CustomerDashboardConfirmationStatus = 'Confirmed' | 'Not confirmed here';

export interface CustomerDashboardConfirmation {
  readonly id: 'payment' | 'proof' | 'printer' | 'shipping' | 'received';
  readonly label: string;
  readonly status: CustomerDashboardConfirmationStatus;
}

export interface CustomerDashboardView {
  readonly kind: CustomerDashboardStateKind;
  readonly heading: string;
  readonly message: string;
  /** Independent facts, not stages. Empty unless the view is ready. */
  readonly confirmations: readonly CustomerDashboardConfirmation[];
}

/** Must match the service payload exactly. If the service wording changes, this
 *  fails closed until it is reviewed; the tests compare it to the real service. */
const EXACT_SUMMARY: Readonly<CustomerDashboardSummary> = Object.freeze({
  status: 'payment_confirmed',
  message: 'Your payment is confirmed. No further order details are shown here.',
});

function confirmation(
  id: CustomerDashboardConfirmation['id'],
  label: string,
  status: CustomerDashboardConfirmationStatus,
): CustomerDashboardConfirmation {
  return Object.freeze({ id, label, status });
}

const LOADING_VIEW: CustomerDashboardView = Object.freeze({
  kind: 'loading',
  heading: 'Your order',
  message: 'Loading order information.',
  confirmations: Object.freeze([]),
});

const UNAVAILABLE_VIEW: CustomerDashboardView = Object.freeze({
  kind: 'unavailable',
  heading: 'Your order',
  message: 'Order information is not available here.',
  confirmations: Object.freeze([]),
});

const READY_VIEW: CustomerDashboardView = Object.freeze({
  kind: 'ready',
  heading: 'Your order',
  message: EXACT_SUMMARY.message,
  confirmations: Object.freeze([
    confirmation('payment', 'Payment', 'Confirmed'),
    confirmation('proof', 'Proof approval', 'Not confirmed here'),
    confirmation('printer', 'Printer acceptance', 'Not confirmed here'),
    confirmation('shipping', 'Shipping', 'Not confirmed here'),
    confirmation('received', 'Book received', 'Not confirmed here'),
  ]),
});

/**
 * Reads a plain object that has exactly the named own fields, or returns null.
 * Values come from property descriptors, so accessors are refused without being
 * run. A hostile proxy can still throw; the caller handles that.
 */
function readExactFields(input: unknown, names: readonly string[]): Map<string, unknown> | null {
  if (typeof input !== 'object' || input === null) return null;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(input).length !== names.length) return null;

  const values = new Map<string, unknown>();
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(input, name);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null;
    values.set(name, descriptor.value);
  }
  return values;
}

function isExactSummary(input: unknown): boolean {
  const fields = readExactFields(input, ['status', 'message']);
  return fields !== null
    && fields.get('status') === EXACT_SUMMARY.status
    && fields.get('message') === EXACT_SUMMARY.message;
}

/** Accepts anything and always returns one of the three fixed views. */
export function mapCustomerDashboardDisplay(input: unknown): CustomerDashboardView {
  try {
    const bare = readExactFields(input, ['kind']);
    if (bare) return bare.get('kind') === 'loading' ? LOADING_VIEW : UNAVAILABLE_VIEW;

    const ready = readExactFields(input, ['kind', 'summary']);
    if (ready && ready.get('kind') === 'ready' && isExactSummary(ready.get('summary'))) {
      return READY_VIEW;
    }
    return UNAVAILABLE_VIEW;
  } catch {
    // The thrown value may carry input text, so it is neither shown nor logged.
    return UNAVAILABLE_VIEW;
  }
}

const LOADING_FIXTURE: CustomerDashboardState = Object.freeze({ kind: 'loading' });
const UNAVAILABLE_FIXTURE: CustomerDashboardState = Object.freeze({ kind: 'unavailable' });
const READY_FIXTURE: CustomerDashboardState = Object.freeze({ kind: 'ready', summary: EXACT_SUMMARY });

/** Fictional states for tests and design review. They describe no real order and
 *  must never stand in for a service response. */
export const CUSTOMER_DASHBOARD_FICTIONAL_STATES: Readonly<
  Record<CustomerDashboardStateKind, CustomerDashboardState>
> = Object.freeze({
  loading: LOADING_FIXTURE,
  unavailable: UNAVAILABLE_FIXTURE,
  ready: READY_FIXTURE,
});
