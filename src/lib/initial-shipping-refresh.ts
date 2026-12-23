/** Shared server/browser contract for the one refusal that lets a buyer refresh a late shipping quote.
 * The server sends it only after durably clearing the unlocked late quote, and only when the submitted checkout
 * attempt has no recorded order or earlier claim. It makes no statement about charges.
 */
export const SHIPPING_REFRESH_CODE = 'shipping_quote_refresh_required';
export const SHIPPING_REFRESH_STATUS = 409;
export const SHIPPING_REFRESH_MESSAGE =
  'Your shipping quote is too old to use. Get a new shipping quote or confirm Standard shipping, then continue to payment.';
