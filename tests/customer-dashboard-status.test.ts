import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CustomerDashboardStatus } from '../src/components/customer-dashboard/CustomerDashboardStatus.ts';
import {
  CUSTOMER_DASHBOARD_FICTIONAL_STATES,
  mapCustomerDashboardDisplay,
} from '../src/lib/customer-dashboard-display.ts';
import { handleCustomerDashboardRequest } from '../src/lib/customer-dashboard.ts';
import type { OrderRecord, OrderStatus } from '../src/lib/orders.ts';
import {
  buildHashedReviewCapabilityPatch,
  buildPrivateReviewSessionCookie,
} from '../src/lib/review-capability.ts';

// Everything here is fictional. No order store, network or provider is used, and
// the only file access is reading source for the static checks.
const ORDER_ID = 'hsb_fictional_status_A1';
const TOKEN = 'fictional-status-token';
const NOW = new Date('2030-01-01T00:00:00.000Z');
const EXPIRES_AT = '2030-01-01T01:00:00.000Z';

const SUMMARY = {
  status: 'payment_confirmed',
  message: 'Your payment is confirmed. No further order details are shown here.',
};

const LOADING_TEXT = ['Your order', 'Loading order information.'];
const UNAVAILABLE_TEXT = ['Your order', 'Order information is not available here.'];
const READY_TEXT = [
  'Your order',
  'Your payment is confirmed. No further order details are shown here.',
  'Confirmations',
  'Each line is separate. “Not confirmed here” means only that this page has no confirmation to show. It does not say whether something has happened.',
  'Payment:', 'Confirmed',
  'Proof approval:', 'Not confirmed here',
  'Printer acceptance:', 'Not confirmed here',
  'Shipping:', 'Not confirmed here',
  'Book received:', 'Not confirmed here',
];

function render(state: unknown): string {
  return renderToStaticMarkup(createElement(CustomerDashboardStatus, { state }));
}

/** Every piece of text in the markup, in order. */
function textOf(html: string): string[] {
  return html.split(/<[^>]*>/).map((chunk) => chunk.trim()).filter((chunk) => chunk !== '');
}

function countOf(html: string, pattern: RegExp): number {
  return (html.match(pattern) ?? []).length;
}

function assertUnavailable(state: unknown, label: string): void {
  assert.equal(mapCustomerDashboardDisplay(state).kind, 'unavailable', label);
  const html = render(state);
  assert.deepEqual(textOf(html), UNAVAILABLE_TEXT, label);
  assert.equal(html.includes('SENTINEL'), false, label);
}

function dashboardRequest(): Request {
  const cookie = buildPrivateReviewSessionCookie(ORDER_ID, TOKEN, NOW, EXPIRES_AT).split(';')[0];
  return new Request('https://dashboard.invalid/api/order/x/dashboard', { headers: { cookie } });
}

type PaymentStatus = OrderRecord['paymentStatus'];
type ExpectedOutcome = Readonly<Record<PaymentStatus, 'summary' | 'refused'>>;

const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'pending', 'paid', 'failed', 'partially_refunded', 'refunded',
];

const ONLY_WHEN_PAID: ExpectedOutcome = {
  pending: 'refused',
  paid: 'summary',
  failed: 'refused',
  partially_refunded: 'refused',
  refunded: 'refused',
};

/** Exhaustive: a new OrderStatus fails the typecheck until it is decided here. */
const CURRENT_STATE_MATRIX = {
  order_received: ONLY_WHEN_PAID,
  preview_ready: ONLY_WHEN_PAID,
  print_in_production: ONLY_WHEN_PAID,
  shipped: ONLY_WHEN_PAID,
} satisfies Record<OrderStatus, ExpectedOutcome>;

/** A complete, typed record whose raw fields tempt every claim we must not make. */
function fictionalOrder(status: OrderStatus, paymentStatus: PaymentStatus = 'paid'): OrderRecord {
  return {
    id: ORDER_ID,
    status,
    paymentStatus,
    childName: 'SENTINEL child',
    email: 'SENTINEL@example.invalid',
    bookFormat: 'premium',
    formatLabel: 'SENTINEL format',
    priceCents: 987654,
    deliveryExpectation: 'SENTINEL delivery expectation',
    createdAt: '2029-12-01T00:00:00.000Z',
    updatedAt: '2029-12-31T00:00:00.000Z',
    paidAt: '2029-12-01T00:05:00.000Z',
    proofVersion: 'SENTINEL proof version',
    proofApprovedAt: '2029-12-10T00:00:00.000Z',
    printApprovedAt: '2029-12-11T00:00:00.000Z',
    printSubmittedAt: '2029-12-12T00:00:00.000Z',
    printJobId: 'SENTINEL job',
    printJobStatus: 'SENTINEL accepted',
    trackingNumber: 'SENTINEL tracking',
    trackingUrl: 'https://SENTINEL.invalid/track',
    shippedAt: '2029-12-20T00:00:00.000Z',
    shippedEmailSentAt: '2029-12-20T00:01:00.000Z',
    queueStatusNote: 'SENTINEL note',
    ...buildHashedReviewCapabilityPatch(TOKEN, EXPIRES_AT),
  };
}

const CURRENT_STATE_ORDERS = {
  order_received: fictionalOrder('order_received'),
  preview_ready: fictionalOrder('preview_ready'),
  print_in_production: fictionalOrder('print_in_production'),
  shipped: fictionalOrder('shipped'),
} satisfies Record<OrderStatus, OrderRecord>;

test('the fictional states render exactly their fixed text, without React warnings', (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { loading, unavailable, ready } = CUSTOMER_DASHBOARD_FICTIONAL_STATES;
  assert.deepEqual(textOf(render(loading)), LOADING_TEXT);
  assert.deepEqual(textOf(render(unavailable)), UNAVAILABLE_TEXT);
  assert.deepEqual(textOf(render(ready)), READY_TEXT);
  assert.equal(errors.mock.callCount(), 0);
});

test('markup is semantic, with one restrained live region', () => {
  for (const [kind, state] of Object.entries(CUSTOMER_DASHBOARD_FICTIONAL_STATES)) {
    const html = render(state);
    assert.equal(countOf(html, /<section\b/g), 1, kind);
    assert.equal(countOf(html, /<h2\b/g), 1, kind);
    assert.match(html, /<section aria-labelledby="customer-dashboard-status-heading"/, kind);
    assert.match(html, /<h2 id="customer-dashboard-status-heading"/, kind);
    assert.equal(countOf(html, /role="status"/g), 1, kind);
    assert.equal(countOf(html, /aria-live=/g), 1, kind);
    assert.match(html, /<p role="status" aria-live="polite"/, kind);
    // An ordered list or progress element would imply that one line follows another.
    assert.doesNotMatch(html, /<(?:ol|progress|meter)\b|aria-current|aria-valuenow/, kind);
    assert.equal(countOf(html, /<ul\b/g), kind === 'ready' ? 1 : 0, kind);
    assert.equal(countOf(html, /<li\b/g), kind === 'ready' ? 5 : 0, kind);
  }
  const ready = render(CUSTOMER_DASHBOARD_FICTIONAL_STATES.ready);
  assert.match(ready, /<h3 id="customer-dashboard-status-list-heading"/);
  assert.match(ready, /<ul role="list" aria-labelledby="customer-dashboard-status-list-heading"/);
});

test('no state contains an action, an image or an external reference', () => {
  for (const [kind, state] of Object.entries(CUSTOMER_DASHBOARD_FICTIONAL_STATES)) {
    const html = render(state);
    assert.doesNotMatch(
      html,
      /<(?:a|button|form|input|select|textarea|summary|details|dialog|img|picture|svg|video|audio|iframe|object|embed|script|link|style)\b/i,
      kind,
    );
    assert.doesNotMatch(html, /\s(?:href|src|srcset|action|tabindex|contenteditable|on\w+)=/i, kind);
    assert.doesNotMatch(html, /https?:|mailto:|tel:|url\(|@/i, kind);
  }
});

test('malformed, legacy and unwrapped inputs become the generic unavailable view', () => {
  class SummaryLike {
    status = SUMMARY.status;
    message = SUMMARY.message;
  }
  const summaries: Array<[string, unknown]> = [
    ['undefined summary', undefined],
    ['null summary', null],
    ['string summary', 'SENTINEL'],
    ['JSON text', JSON.stringify(SUMMARY)],
    ['array summary', [SUMMARY.status, SUMMARY.message]],
    ['empty summary', {}],
    ['refusal body', { error: 'Not found' }],
    ['status only', { status: SUMMARY.status }],
    ['message only', { message: SUMMARY.message }],
    ['raw payment word', { ...SUMMARY, status: 'paid' }],
    ['raw order status', { ...SUMMARY, status: 'shipped' }],
    ['status case', { ...SUMMARY, status: 'PAYMENT_CONFIRMED' }],
    ['other message', { ...SUMMARY, message: 'SENTINEL message' }],
    ['message with extra space', { ...SUMMARY, message: `${SUMMARY.message} ` }],
    ['markup message', { ...SUMMARY, message: '<b>SENTINEL</b>' }],
    ['boxed message', { ...SUMMARY, message: new String(SUMMARY.message) }],
    ['extra field', { ...SUMMARY, trackingNumber: 'SENTINEL' }],
    ['extra undefined field', { ...SUMMARY, extra: undefined }],
    ['extra symbol field', { ...SUMMARY, [Symbol('SENTINEL')]: true }],
    ['extra hidden field', Object.defineProperty({ ...SUMMARY }, 'extra', { value: 'SENTINEL' })],
    ['inherited fields', Object.create(SUMMARY)],
    ['class instance', new SummaryLike()],
    ['legacy order shape', { id: 'SENTINEL', status: 'shipped', paymentStatus: 'paid' }],
    ['complete raw order', fictionalOrder('shipped')],
  ];
  for (const [label, summary] of summaries) assertUnavailable({ kind: 'ready', summary }, label);

  const states: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null', null],
    ['number', 1],
    ['true', true],
    ['string', 'ready'],
    ['array', ['ready', SUMMARY]],
    ['function', () => SUMMARY],
    ['empty object', {}],
    ['summary without a ready state', SUMMARY],
    ['raw order without a ready state', fictionalOrder('shipped')],
    ['ready without a summary', { kind: 'ready' }],
    ['unknown kind', { kind: 'SENTINEL', summary: SUMMARY }],
    ['kind case', { kind: 'READY', summary: SUMMARY }],
    ['loading with a summary', { kind: 'loading', summary: SUMMARY }],
    ['ready with an extra field', { kind: 'ready', summary: SUMMARY, note: 'SENTINEL' }],
  ];
  for (const [label, state] of states) assertUnavailable(state, label);
});

test('accessors are never run and hostile objects are contained', () => {
  let reads = 0;
  const throwing = {
    status: SUMMARY.status,
    get message(): string { reads += 1; throw new Error('SENTINEL getter'); },
  };
  const plausible = {
    status: SUMMARY.status,
    get message(): string { reads += 1; return SUMMARY.message; },
  };
  const stateGetter = {
    kind: 'ready',
    get summary(): unknown { reads += 1; throw new Error('SENTINEL getter'); },
  };
  const trapped = new Proxy({ ...SUMMARY }, {
    ownKeys() { throw new Error('SENTINEL trap'); },
  });
  const revoked = Proxy.revocable({ ...SUMMARY }, {});
  revoked.revoke();

  assertUnavailable({ kind: 'ready', summary: throwing }, 'throwing getter');
  assertUnavailable({ kind: 'ready', summary: plausible }, 'plausible getter');
  assertUnavailable(stateGetter, 'getter on the state');
  assertUnavailable({ kind: 'ready', summary: trapped }, 'throwing proxy');
  assertUnavailable({ kind: 'ready', summary: revoked.proxy }, 'revoked proxy');
  assertUnavailable(revoked.proxy, 'revoked proxy as the state');
  assert.equal(reads, 0);
});

test('every current order status yields only the fixed summary, and only when paid', async () => {
  assert.deepEqual(Object.keys(CURRENT_STATE_ORDERS).sort(), Object.keys(CURRENT_STATE_MATRIX).sort());
  const readyHtml = render(CUSTOMER_DASHBOARD_FICTIONAL_STATES.ready);

  for (const base of Object.values(CURRENT_STATE_ORDERS)) {
    for (const paymentStatus of PAYMENT_STATUSES) {
      const label = `${base.status} / ${paymentStatus}`;
      const order = Object.freeze(fictionalOrder(base.status, paymentStatus));
      const calls: string[] = [];
      const response = await handleCustomerDashboardRequest(dashboardRequest(), ORDER_ID, {
        enabled: true,
        now: () => NOW,
        readOrder: async (id) => {
          calls.push(id);
          return order;
        },
      });
      assert.deepEqual(calls, [ORDER_ID], label);
      const body: unknown = await response.json();
      const state = { kind: 'ready', summary: body };

      if (CURRENT_STATE_MATRIX[base.status][paymentStatus] === 'refused') {
        assert.equal(response.status, 404, label);
        assertUnavailable(state, label);
        continue;
      }

      assert.equal(response.status, 200, label);
      assert.deepEqual(body, SUMMARY, label);
      const view = mapCustomerDashboardDisplay(state);
      assert.equal(view.kind, 'ready', label);
      for (const row of view.confirmations) {
        assert.equal(row.status, row.id === 'payment' ? 'Confirmed' : 'Not confirmed here', `${label} ${row.id}`);
      }
      const html = render(state);
      // Same markup for every status, so no raw field can have influenced it.
      assert.equal(html, readyHtml, label);
      assert.deepEqual(textOf(html), READY_TEXT, label);
      for (const raw of ['SENTINEL', ORDER_ID, TOKEN, '987654', '2029-12', base.status]) {
        assert.equal(html.includes(raw), false, `${label} ${raw}`);
      }
    }
  }
});

test('a disabled service never calls the reader', async () => {
  let reads = 0;
  const response = await handleCustomerDashboardRequest(dashboardRequest(), ORDER_ID, {
    enabled: false,
    now: () => NOW,
    readOrder: async () => {
      reads += 1;
      return fictionalOrder('shipped');
    },
  });
  assert.equal(response.status, 404);
  assert.equal(reads, 0);
  assertUnavailable({ kind: 'ready', summary: await response.json() }, 'disabled service');
});

test('the real GET route is off: it touches neither the request nor the order store', async () => {
  const { GET } = await import('../src/app/api/order/[orderId]/dashboard/route.ts');
  const touched: string[] = [];
  const request = new Proxy(dashboardRequest(), {
    get(target, property) {
      touched.push(String(property));
      return Reflect.get(target, property, target);
    },
  });
  const response = await GET(request, { params: Promise.resolve({ orderId: ORDER_ID }) });
  assert.equal(response.status, 404);
  // The service must read the cookie header before it can call the reader, so an
  // untouched request means the reader, and its store import, were not reached.
  assert.deepEqual(touched, []);
  assertUnavailable({ kind: 'ready', summary: await response.json() }, 'real route');

  const route = readFileSync(
    fileURLToPath(new URL('../src/app/api/order/[orderId]/dashboard/route.ts', import.meta.url)),
    'utf8',
  );
  assert.match(route, /const CUSTOMER_DASHBOARD_ENABLED: boolean = false;/);
  assert.equal(countOf(route, /lib\/orders\.ts/g), 1);
  assert.match(route, /await import\('[^']*lib\/orders\.ts'\)/);
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?[jt]sx?|mdx)$/.test(entry.name) ? [full] : [];
  });
}

test('static check: the component is unmounted and has no side-effect code', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const display = path.join(root, 'lib', 'customer-dashboard-display.ts');
  const component = path.join(root, 'components', 'customer-dashboard', 'CustomerDashboardStatus.ts');

  const mentions = sourceFiles(root).filter((file) =>
    /customer-dashboard-display|CustomerDashboardStatus/.test(readFileSync(file, 'utf8')));
  // The display module names neither, so only the component itself may match.
  assert.deepEqual(mentions, [component]);

  const importsOf = (source: string) => [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  const displaySource = readFileSync(display, 'utf8');
  const componentSource = readFileSync(component, 'utf8');
  assert.deepEqual(importsOf(displaySource), ['./customer-dashboard.ts']);
  assert.match(displaySource, /^import type \{ CustomerDashboardSummary \}/m);
  assert.deepEqual(importsOf(componentSource), ['react', '../../lib/customer-dashboard-display.ts']);
  for (const source of [displaySource, componentSource]) {
    assert.doesNotMatch(
      source,
      /use client|\b(?:fetch|useEffect|useLayoutEffect|useState|setTimeout|setInterval|localStorage|document|window)\b|\bimport\(/,
    );
  }
});
