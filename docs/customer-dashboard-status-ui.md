# Customer dashboard status UI

**Status: code only, dormant.** No page mounts this component, nothing requests
data for it, and the dashboard route is still off. Customers cannot see it.
Read `docs/customer-dashboard-foundation.md` first.

## What exists

- `src/lib/customer-dashboard-display.ts`: turns an untrusted value into one of
  three fixed views, and exports fictional states for tests and design review.
- `src/components/customer-dashboard/CustomerDashboardStatus.ts`: a read-only
  card with inline styles. It uses `createElement`, not JSX, so Node can run it
  with stripped types and no build.
- `tests/customer-dashboard-status.test.ts`: renders the real component with
  `react-dom/server` and runs fictional orders through the unchanged service.

## What it shows

| State | Result |
|---|---|
| `{ kind: 'loading' }` | A fixed loading sentence |
| `{ kind: 'unavailable' }` | A fixed, generic unavailable sentence |
| `{ kind: 'ready', summary }` | The payment sentence and five separate confirmations |
| Anything else | The same as unavailable |

In the ready state, payment reads “Confirmed”. Proof approval, printer
acceptance, shipping and book received each read “Not confirmed here”. That
phrase means only that this page has no confirmation to show. It does not mean
pending, not shipped or not cancelled.

The lines are an unordered list because one does not prove another. Status is
always written in words, never shown by color alone.

## Rules

1. **This is not access control.** The service decides who may see a summary. The
   caller may build a ready state only from that service's success response.
2. **The match is exact.** Payment is confirmed only for a plain object with
   exactly the service's `status` and `message` values and no other property.
   A summary passed without the ready wrapper is refused.
3. **Input is never displayed.** All visible text is fixed in source. Accessors
   are not run, and errors are neither shown nor logged.
4. **Order records are not evidence.** `OrderStatus`, dates, print jobs and
   tracking fields are never read here.
5. **There is nothing to act on.** The card has no links, buttons, images, timing
   promises or contact details.

The service message is deliberately repeated in the display module. If the
service wording changes, the card falls back to unavailable and the tests fail
until both are reviewed together.

## Current order statuses

The test matrix covers all four values: `order_received`, `preview_ready`,
`print_in_production` and `shipped`. Each is run with every payment status. Only
`paid` returns the summary, and the markup is identical for all four statuses,
even when the record has approval, print and tracking fields set.

The matrix uses `satisfies Record<OrderStatus, ExpectedOutcome>`, so adding a
status fails the typecheck until someone decides its outcome. The test runner
strips types and will not catch that by itself.

`FulfillmentStatus` is not covered. The foundation document already requires a
review of that vocabulary before activation.

## Design reference: used and left out

Used from the draft: the confirmation list in place of a progress bar, a serif
heading, and a paper card on a cream background. Forest green replaces the
draft's navy and gold.

Left out deliberately:

| Left out | Why |
|---|---|
| Proof ready, corrected proof, approved and changes requested | The summary says nothing about proofs or versions |
| Being made, production problem, printer accepted and submission unclear | The summary has no production or printer evidence |
| Shipped, tracking, delivered and received | The summary has no carrier or customer evidence |
| Payment pending or failed, refund hold and refunded | The service returns the same refusal for all of them |
| Expired link, not found and email problems | Telling them apart would reveal why access was refused |
| Missing photo, missing address, offline and gift options | They need data or features outside this slice |
| Printed-copy offers, payments and prices | Separate purchases with no evidence here |
| Buttons, downloads, support contact, order details and dates | This card is read-only and shows no order data |

## Known limits

- All formats get the same five lines, so a digital order would also show printer
  and shipping lines.
- The card reflects one response. It does not refresh or notice a later refund.
- Heading IDs are fixed, so render at most one card per page.
- The headings are `h2` and `h3`; the future page must supply the `h1`.
- Server rendering tests do not cover browser layout, zoom, measured contrast or
  screen readers.

## Checks

Run from the repository root with dependencies already installed.

Tests, including the foundation regression suite:

```sh
node --experimental-strip-types --test tests/customer-dashboard-status.test.ts tests/customer-dashboard.test.ts
```

Strict typecheck of this slice against the real source types:

```sh
node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck \
  --target ES2017 --lib dom,dom.iterable,esnext \
  --module esnext --moduleResolution node --esModuleInterop \
  --isolatedModules --allowImportingTsExtensions --types node \
  src/lib/customer-dashboard-display.ts \
  src/components/customer-dashboard/CustomerDashboardStatus.ts \
  tests/customer-dashboard-status.test.ts
```

Whole project, without writing incremental state:

```sh
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --incremental false
```

The project itself is not strict, and the strict command follows imports into
existing files. Report any errors there separately from errors in this slice.

The tests also check that no other file under `src` mentions the component. The
change that mounts it must update that check on purpose.

## Holds before activation

Every hold in `docs/customer-dashboard-foundation.md` still applies: access
lifecycle, legacy links, refunds, downloads and capability scope. For this UI,
also decide or complete:

- **Mounting:** which page hosts the card, and how it gets an authorized response
  without exposing the order ID or token.
- **Refunds after load:** what a customer sees if an open page becomes outdated.
- **Format:** whether digital orders should show printer and shipping lines.
- **Wording:** customer review of “Not confirmed here”, which could worry someone
  whose book has already shipped.
- **More confirmations:** each needs its own evidence rule and a reviewed service
  change. None may be derived from `OrderStatus`.
- **Accessibility and devices:** real browser, phone, zoom and screen-reader
  checks.

Mounting the card and enabling the route should be separate reviewed changes.
