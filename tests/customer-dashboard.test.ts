import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleCustomerDashboardRequest } from '../src/lib/customer-dashboard.ts';
import type { OrderRecord } from '../src/lib/orders.ts';
import {
  buildHashedReviewCapabilityPatch,
  buildPrivateReviewSessionCookie,
  getPrivateReviewSessionCookieName,
  hasReviewCapability,
} from '../src/lib/review-capability.ts';

// Everything here is synthetic. No order store, network or provider is used.
const ORDER_ID = 'hsb_synthetic_A1';
const OTHER_ID = 'hsb_synthetic_B2';
const TOKEN = 'synthetic-token-for-order-a';
const OTHER_TOKEN = 'synthetic-token-for-order-b';
const NOW = new Date('2030-01-01T00:00:00.000Z');
const EXPIRES_AT = '2030-01-01T01:00:00.000Z';
const EXPIRES_MS = Date.parse(EXPIRES_AT);

const EXPECTED_SUMMARY = {
  status: 'payment_confirmed',
  message: 'Your payment is confirmed. No further order details are shown here.',
};

function syntheticOrder(overrides: Record<string, unknown> = {}): OrderRecord {
  return {
    id: ORDER_ID,
    status: 'paid',
    paymentStatus: 'paid',
    ...buildHashedReviewCapabilityPatch(TOKEN, EXPIRES_AT),
    ...overrides,
  } as unknown as OrderRecord;
}

function cookieFor(orderId: string, token: string): string {
  return buildPrivateReviewSessionCookie(orderId, token, NOW, EXPIRES_AT).split(';')[0];
}

function requestWith(cookie: string | null, query = ''): Request {
  return new Request(`https://dashboard.invalid/api/order/x/dashboard${query}`, {
    headers: cookie ? { cookie } : {},
  });
}

function countingReader(result: unknown) {
  const calls: string[] = [];
  return {
    calls,
    readOrder: async (id: string): Promise<OrderRecord | null> => {
      calls.push(id);
      return result as OrderRecord | null;
    },
  };
}

function assertPrivateHeaders(response: Response, label: string): void {
  assert.equal(response.headers.get('cache-control'), 'private, no-store, max-age=0', label);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', label);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer', label);
  assert.equal(response.headers.get('set-cookie'), null, label);
}

async function assertRefused(response: Response, label: string): Promise<void> {
  assert.equal(response.status, 404, label);
  assertPrivateHeaders(response, label);
  assert.equal(await response.text(), JSON.stringify({ error: 'Not found' }), label);
}

async function assertConfirmed(response: Response, label: string): Promise<void> {
  assert.equal(response.status, 200, label);
  assertPrivateHeaders(response, label);
  assert.deepEqual(await response.json(), EXPECTED_SUMMARY, label);
}

/** Correct cookie, enabled service, valid clock: only the record varies. */
function viewRecord(record: unknown): Promise<Response> {
  return handleCustomerDashboardRequest(requestWith(cookieFor(ORDER_ID, TOKEN)), ORDER_ID, {
    enabled: true,
    now: () => NOW,
    readOrder: countingReader(record).readOrder,
  });
}

test('a valid order cookie yields exactly the fixed summary and leaks nothing', async () => {
  const order = syntheticOrder({
    childName: 'SENTINEL child',
    email: 'SENTINEL@example.invalid',
    shippingAddress: { line1: 'SENTINEL street' },
    priceCents: 987654,
    storyArtifactUrl: 'https://SENTINEL.invalid/book.pdf',
    pageArtifacts: [{ text: 'SENTINEL page' }],
    stripeSessionId: 'SENTINEL_session',
    stripePaymentIntentId: 'SENTINEL_intent',
    printJobId: 'SENTINEL_job',
    trackingNumber: 'SENTINEL_tracking',
    trackingUrl: 'https://SENTINEL.invalid/track',
    shippedAt: 'SENTINEL shipped',
    proofApprovedAt: 'SENTINEL approved',
    qaBlockedReason: 'SENTINEL reason',
    fulfillmentLastError: 'SENTINEL error',
    queueStatusNote: 'SENTINEL note',
  });
  const before = structuredClone(order);
  Object.freeze(order);
  const reader = countingReader(order);
  const response = await handleCustomerDashboardRequest(
    requestWith(cookieFor(ORDER_ID, TOKEN)),
    ORDER_ID,
    { enabled: true, now: () => NOW, readOrder: reader.readOrder },
  );

  assert.equal(response.status, 200);
  assertPrivateHeaders(response, 'success');
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), EXPECTED_SUMMARY);
  for (const secret of ['SENTINEL', ORDER_ID, TOKEN, String(order.proofApprovalTokenHash), '987654', EXPIRES_AT]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.deepEqual(reader.calls, [ORDER_ID]);
  assert.deepEqual(order, before);
});

test('anything but enabled: true refuses without reading, whatever the URL says', async () => {
  for (const enabled of [false, undefined, null, 1, 'true']) {
    const reader = countingReader(syntheticOrder());
    const response = await handleCustomerDashboardRequest(
      requestWith(cookieFor(ORDER_ID, TOKEN), '?enabled=true&dashboard=1'),
      ORDER_ID,
      { enabled: enabled as unknown as boolean, now: () => NOW, readOrder: reader.readOrder },
    );
    await assertRefused(response, String(enabled));
    assert.equal(reader.calls.length, 0, String(enabled));
  }
});

test('a missing, URL-only, empty, malformed or differently named cookie refuses without reading', async () => {
  const name = getPrivateReviewSessionCookieName(ORDER_ID);
  const cases: Array<[string, Request]> = [
    ['no cookie', requestWith(null)],
    ['URL token only', requestWith(null, `?token=${TOKEN}`)],
    ['empty value', requestWith(`${name}=`)],
    ['bad encoding', requestWith(`${name}=%E0%A4%A`)],
    ['cookie of another order', requestWith(cookieFor(OTHER_ID, OTHER_TOKEN))],
    ['cookie of another order plus URL token', requestWith(cookieFor(OTHER_ID, OTHER_TOKEN), `?token=${TOKEN}`)],
  ];
  for (const [label, request] of cases) {
    const reader = countingReader(syntheticOrder());
    const response = await handleCustomerDashboardRequest(request, ORDER_ID, {
      enabled: true,
      now: () => NOW,
      readOrder: reader.readOrder,
    });
    await assertRefused(response, label);
    assert.equal(reader.calls.length, 0, label);
  }
});

test('a wrong or cross-order token is refused, even beside a correct URL token', async () => {
  for (const token of ['wrong-token', OTHER_TOKEN]) {
    const response = await handleCustomerDashboardRequest(
      requestWith(cookieFor(ORDER_ID, token), `?token=${TOKEN}`),
      ORDER_ID,
      { enabled: true, now: () => NOW, readOrder: countingReader(syntheticOrder()).readOrder },
    );
    await assertRefused(response, token);
  }
});

test('malformed order ids refuse without reading', async () => {
  const ids: unknown[] = ['', ' ', '-lead', '../x', 'a/b', 'a b', 'a%2Fb', 'a.b', 'a'.repeat(129), undefined, null, 7];
  for (const id of ids) {
    const reader = countingReader(syntheticOrder({ id }));
    const response = await handleCustomerDashboardRequest(
      requestWith(cookieFor(String(id), TOKEN)),
      id as string,
      { enabled: true, now: () => NOW, readOrder: reader.readOrder },
    );
    await assertRefused(response, String(id));
    assert.equal(reader.calls.length, 0, String(id));
  }
});

test('a missing order or a mismatched stored id is refused', async () => {
  await assertRefused(await viewRecord(null), 'null record');
  await assertRefused(await viewRecord(undefined), 'undefined record');
  for (const id of [OTHER_ID, ORDER_ID.toLowerCase(), '', undefined]) {
    await assertRefused(await viewRecord(syntheticOrder({ id })), String(id));
  }
});

test('the capability ends exactly at its expiry', async () => {
  const at = (ms: number) => handleCustomerDashboardRequest(
    requestWith(cookieFor(ORDER_ID, TOKEN)),
    ORDER_ID,
    { enabled: true, now: () => new Date(ms), readOrder: countingReader(syntheticOrder()).readOrder },
  );
  await assertConfirmed(await at(EXPIRES_MS - 1), 'one millisecond before');
  await assertRefused(await at(EXPIRES_MS), 'at expiry');
  await assertRefused(await at(EXPIRES_MS + 1), 'after expiry');
});

test('a capability that expires during the read is refused', async () => {
  let nowMs = EXPIRES_MS - 1;
  const response = await handleCustomerDashboardRequest(
    requestWith(cookieFor(ORDER_ID, TOKEN)),
    ORDER_ID,
    {
      enabled: true,
      now: () => new Date(nowMs),
      readOrder: async () => {
        nowMs = EXPIRES_MS;
        return syntheticOrder();
      },
    },
  );
  await assertRefused(response, 'expired mid-read');
});

test('revoked, rotated and undated capabilities are refused', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['revoked', { proofApprovalTokenHash: null, proofApprovalTokenExpiresAt: null }],
    ['hash removed only', { proofApprovalTokenHash: null }],
    ['rotated', buildHashedReviewCapabilityPatch(OTHER_TOKEN, EXPIRES_AT)],
    ['unparseable expiry', { proofApprovalTokenExpiresAt: 'not-a-date' }],
    ['infinite expiry', { proofApprovalTokenExpiresAt: 'Infinity' }],
    ['empty expiry', { proofApprovalTokenExpiresAt: '' }],
    ['null expiry', { proofApprovalTokenExpiresAt: null }],
    ['numeric expiry', { proofApprovalTokenExpiresAt: EXPIRES_MS }],
  ];
  for (const [label, overrides] of cases) {
    await assertRefused(await viewRecord(syntheticOrder(overrides)), label);
  }
});

test('a raw legacy token still satisfies the shared helper but not the dashboard', async () => {
  for (const expiry of [null, EXPIRES_AT]) {
    const legacy = syntheticOrder({
      proofApprovalToken: TOKEN,
      proofApprovalTokenHash: null,
      proofApprovalTokenExpiresAt: expiry,
    });
    assert.equal(hasReviewCapability(legacy, TOKEN, NOW), true);
    await assertRefused(await viewRecord(legacy), `legacy with expiry ${expiry}`);
  }
});

test('an invalid clock refuses, before the read when it is already invalid', async () => {
  const clocks: Array<[string, () => Date]> = [
    ['invalid date', () => new Date(Number.NaN)],
    ['not a date', () => undefined as unknown as Date],
    ['throws', () => { throw new Error('SENTINEL clock'); }],
  ];
  for (const [label, now] of clocks) {
    const reader = countingReader(syntheticOrder());
    const response = await handleCustomerDashboardRequest(
      requestWith(cookieFor(ORDER_ID, TOKEN)),
      ORDER_ID,
      { enabled: true, now, readOrder: reader.readOrder },
    );
    await assertRefused(response, label);
    assert.equal(reader.calls.length, 0, label);
  }

  let samples = 0;
  const response = await handleCustomerDashboardRequest(
    requestWith(cookieFor(ORDER_ID, TOKEN)),
    ORDER_ID,
    {
      enabled: true,
      now: () => (samples++ === 0 ? NOW : new Date(Number.NaN)),
      readOrder: countingReader(syntheticOrder()).readOrder,
    },
  );
  await assertRefused(response, 'invalid after the read');
});

test('read failures are generic and unlogged', async (t) => {
  const logged = (['log', 'info', 'warn', 'error'] as const).map((method) => t.mock.method(console, method, () => {}));
  const readers: Array<[string, () => Promise<OrderRecord | null>]> = [
    ['rejects', async () => { throw new Error('SENTINEL store detail'); }],
    ['throws synchronously', () => { throw new Error('SENTINEL store detail'); }],
  ];
  for (const [label, readOrder] of readers) {
    const response = await handleCustomerDashboardRequest(
      requestWith(cookieFor(ORDER_ID, TOKEN)),
      ORDER_ID,
      { enabled: true, now: () => NOW, readOrder },
    );
    await assertRefused(response, label);
  }
  for (const method of logged) assert.equal(method.mock.callCount(), 0);
});

test('unpaid, refunded, contested, terminal and dispositioned orders are refused', async () => {
  const cases: Array<Record<string, unknown>> = [
    { paymentStatus: 'pending' },
    { paymentStatus: 'refunded' },
    { paymentStatus: 'partially_refunded' },
    { paymentStatus: undefined },
    { refundedAt: '2029-12-31T00:00:00.000Z' },
    { refundReason: 'SENTINEL reason' },
    { stripeRefundId: 'SENTINEL_refund' },
    { stripeRefundedAmountCents: 1 },
    { refundClaimId: 'SENTINEL_claim' },
    { internalDisposition: 'SENTINEL_disposition' },
    { internalDispositionNote: 'SENTINEL note' },
    { internalDispositionAt: '2029-12-31T00:00:00.000Z' },
    { status: 'failed' },
    { status: 'cancelled' },
    { status: 'refunded' },
    { status: undefined },
    { fulfillmentStatus: 'failed' },
  ];
  for (const overrides of cases) {
    await assertRefused(await viewRecord(syntheticOrder(overrides)), JSON.stringify(overrides));
  }
});

test('cleared refund and disposition fields do not block a paid order', async () => {
  const response = await viewRecord(syntheticOrder({
    refundedAt: null,
    refundReason: null,
    stripeRefundId: null,
    stripeRefundedAmountCents: 0,
    refundClaimId: null,
    internalDisposition: null,
    fulfillmentStatus: undefined,
  }));
  await assertConfirmed(response, 'cleared fields');
});

test('the real GET route stays off despite activation-looking environment and URL values', async () => {
  const names = ['CUSTOMER_DASHBOARD_ENABLED', 'HSB_CUSTOMER_DASHBOARD_ENABLED', 'NEXT_PUBLIC_CUSTOMER_DASHBOARD_ENABLED'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  try {
    for (const name of names) process.env[name] = 'true';
    // Imported after the environment is set, so module-level reads would see it.
    const { GET } = await import('../src/app/api/order/[orderId]/dashboard/route.ts');
    const context = { params: Promise.resolve({ orderId: ORDER_ID }) };
    await assertRefused(
      await GET(requestWith(cookieFor(ORDER_ID, TOKEN), `?enabled=true&token=${TOKEN}`), context),
      'real request',
    );

    // A disabled route must not inspect the request at all.
    const untouchable = {
      get headers(): Headers { throw new Error('headers were read'); },
      get url(): string { throw new Error('url was read'); },
    } as unknown as Request;
    await assertRefused(await GET(untouchable, context), 'untouchable request');
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
