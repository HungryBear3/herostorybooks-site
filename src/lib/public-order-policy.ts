/**
 * Printed-order refund rules and cancellation-request procedure: the single
 * canonical public disclosure.
 *
 * Consumed verbatim by the homepage FAQ (src/lib/public-faqs.ts, and through
 * it the FAQPage JSON-LD) and by the public catalog (src/lib/public-catalog.ts,
 * and through it /api/public/v1/catalog and /llms.txt).
 *
 * Refund rules and cancellation requests are deliberately separate:
 *   - the pre-approval refund sentence is the preserved existing public
 *     FAQ/catalog protection (it does NOT appear in the Terms); the
 *     post-approval remedy restates the Terms verbatim; both are unchanged;
 *   - the cancellation section restates the exact Terms sentence, the shared
 *     approval-is-not-submission fact, and a procedural support path.
 * Asking support whether a book can still be stopped is a request only. This
 * module grants no cancellation right, no post-approval refund, and no new
 * entitlement. Pure string constants only.
 */
import { HOME_PRINT_MANUAL_HOLD } from './home-order-facts.ts';
import { PRODUCTION_ORIGIN } from './site-url.ts';

export const PUBLIC_SUPPORT_EMAIL = 'support@herostorybooks.com';

export const PUBLIC_TERMS_URL = `${PRODUCTION_ORIGIN}/terms`;

/**
 * Preserved existing public FAQ/catalog wording, unchanged. NOT present in the
 * Terms (src/app/terms/page.tsx), which remain untouched.
 */
export const PRINTED_PRE_APPROVAL_REFUND =
  'Printed books are refundable up until you approve the proof for print.';

/** Terms, verbatim (src/app/terms/page.tsx). */
export const PRINTED_POST_APPROVAL_REMEDY =
  'After proof approval, we can only replace books with printing defects or fulfillment errors.';

/**
 * Terms, verbatim (src/app/terms/page.tsx). It limits cancellation once a
 * book is submitted; it is NOT a promise that cancellation succeeds before.
 */
export const TERMS_PRINT_SUBMISSION_CANCELLATION =
  'Because each book is personalized, approved printed orders generally cannot be canceled once submitted to print fulfillment.';

export const PRINTED_CANCELLATION_REQUEST = `If you need to stop a printed order, contact ${PUBLIC_SUPPORT_EMAIL} promptly, even after approval, to ask whether it can still be stopped before it is actually submitted to print.`;

export const PRINTED_CANCELLATION_NO_PROMISE =
  'Contacting support is a request, not a guaranteed cancellation, and it does not change the refund rules above.';

export const PRINTED_REFUND_RULES = `${PRINTED_PRE_APPROVAL_REFUND} ${PRINTED_POST_APPROVAL_REMEDY}`;

export const PRINTED_CANCELLATION_REQUESTS = [
  HOME_PRINT_MANUAL_HOLD,
  TERMS_PRINT_SUBMISSION_CANCELLATION,
  PRINTED_CANCELLATION_REQUEST,
  PRINTED_CANCELLATION_NO_PROMISE,
  `Requests are handled under our Terms of Service (${PUBLIC_TERMS_URL}).`,
].join(' ');

/** Full canonical disclosure: FAQ printed answer === catalog policies.refundPrinted. */
export const PRINTED_ORDER_POLICY = `Refunds: ${PRINTED_REFUND_RULES} Cancellation requests: ${PRINTED_CANCELLATION_REQUESTS}`;
