# Customer dashboard foundation

**Status: code only, default off.** There is no working customer dashboard. No
page, link or email points here, and the route refuses every request.

## What exists

- `src/lib/customer-dashboard.ts`: a read-only service that returns either one
  fixed payment-confirmed summary or one generic 404.
- `src/app/api/order/[orderId]/dashboard/route.ts`: a GET route whose switch is
  the source constant `CUSTOMER_DASHBOARD_ENABLED = false`. No environment
  variable, header or URL can change it. While off, it does not inspect the
  request or load the order store.
- `tests/customer-dashboard.test.ts`: synthetic tests, run with
  `node --experimental-strip-types --test tests/customer-dashboard.test.ts`.

Existing proof links, the status page, review sessions, token issuance, emails
and auth are unchanged.

## Rules when the service is explicitly enabled

A summary is returned only if all of these hold:

1. The order ID is 1 to 128 letters, digits, `_` or `-`, starting with a letter
   or digit.
2. The existing order-specific review-session cookie is present. A `token` in
   the URL is ignored.
3. The clock is valid and the stored record ID matches the requested ID.
4. The existing `hasReviewCapability` helper accepts the cookie against a stored
   **hashed** capability with an unexpired date. Raw legacy tokens are refused
   here and keep working where they work today.
5. The order is paid, with no refund, dispute or disposition field set and no
   terminal status word.

The success body has two fixed fields, `status` and `message`. It says nothing
about proof approval, printing, shipment, delivery, queue position or dates.
Every response is private, no-store, noindex and no-referrer. Nothing is written,
issued, sent or logged.

## Known limits

- **Reach.** The review-session route sets this cookie only once private review
  artifacts are attached. Customers without a cookie, including those earlier in
  the process, could not use this route even if it were enabled.
- **Session length.** That cookie lasts at most 12 hours, or until the capability
  expires if sooner. This slice does not renew it.
- **Field matching is broad.** Any populated top-level field whose name contains
  refund, dispute, chargeback or disposition causes a refusal. A harmless field
  with such a name would too.
- **Status words are matched by pattern.** Check them against the full
  `OrderStatus` and `FulfillmentStatus` definitions before activation.
- **Timing.** Refusals have identical bodies and headers, but those that read the
  store may take longer than those that do not.
- **Production reader.** The route is wired to `readOrderVersioned`, but the
  synthetic tests do not exercise that path.

## Holds before activation

Each needs an adopted decision:

- **Access lifecycle:** who gets access, for how long, and how it is renewed,
  revoked or recovered.
- **Legacy links:** whether raw-token holders are migrated, and how.
- **Refunds:** what customers see after a full, partial or pending refund.
- **Downloads:** whether the dashboard offers files, and under what conditions.
- **Capability scope:** whether a proof-review capability should grant dashboard
  access at all, or whether the dashboard needs its own.

## Next slice

Adopt the access lifecycle and capability scope first. Then, in a separate
reviewed change, check the status vocabulary, test the production reader against
a non-customer store, and build the page. Flipping the constant should be its own
final change.
