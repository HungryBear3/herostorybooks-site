import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as clientModule from '../src/lib/initial-shipping-client.ts';
import { sha256 } from '../src/lib/initial-shipping-contract.ts';
import {
  CHECKOUT_ATTEMPT_ID_STORAGE_KEY, checkoutAttemptWasSent, checkoutSubmitAttemptRisk, checkoutSubmitBannerAttemptRisk,
  readCheckoutAttemptStorageSnapshot, reconcileCheckoutAttemptIdentity,
  recordCheckoutAttemptReserved, recordCheckoutAttemptSent,
} from '../src/lib/checkout-saved-draft.ts';
import { decideCheckoutAttemptContinue, resolveStoredCheckoutAttemptForNewPurchase } from '../src/lib/checkout-attempt-restart-client.ts';
import { checkoutSubmitBanner } from '../src/lib/checkout-direct-intake-error-copy.ts';
import { PROVIDER } from './support/initial-shipping-fixture.ts';

const client = clientModule as any;
const contact: any = { name: 'Synthetic Adult', phone: '+13125550999', line1: '1 Test Lane', line2: '', city: 'Chicago', state: 'IL', postalCode: '60601', country: 'US' };
const session: any = { intakeId: 'intake_' + 'a'.repeat(32), capability: 'c'.repeat(64), expiresAt: new Date(2_000_000).toISOString() };
const quoteId = '00000000-0000-4000-8000-000000000001';
const SUBMIT_BY = 5000; const EXPIRES = 10_000;
const receipt = (op: string, cutoff: Record<string, unknown> = { submitByMs: SUBMIT_BY }) => {
  const priced = op === 'quote' || op === 'select';
  return { bookFormat: 'classic', revision: 1, bookCents: 3900, deltaCents: priced ? 420 : 0, deltaTaxIncludedCents: priced ? 20 : 0,
    totalCents: priced ? 4320 : 3900, selectedQuoteId: op === 'select' ? quoteId : null, estimate: 'Proof first',
    quote: priced ? { quoteId, deltaCents: 420, expiresAtMs: EXPIRES, service: 'EXPEDITED', label: 'Expedited', transitDays: 2, ...cutoff } : null };
};
function setup(onSend: (op: string, clock: { t: number }) => void = () => {}) {
  const clock = { t: 1 }; const calls: string[] = [];
  const c = new client.InitialShippingClient(() => {}, async (b: any) => { calls.push(b.op); onSend(b.op, clock); return receipt(b.op); }, () => clock.t);
  return { c, clock, calls, quote: () => c.quote('classic', contact, async () => session) };
}
const payload = () => {
  const f = new FormData(); f.set('checkoutIntake', JSON.stringify({ intakeId: session.intakeId }));
  f.set('checkoutIntakeCapability', session.capability); return f;
};

test('ready and bind use the server cutoff before, at and after it, not the later quote expiry', async () => {
  const { c, clock, quote } = setup(); await quote(); await c.select();
  clock.t = SUBMIT_BY - 1; assert.equal(c.ready('classic'), true);
  const f = payload(); c.bind(f, c.epoch, 'classic'); assert.equal(f.get('expeditedQuoteId'), quoteId);
  for (const t of [SUBMIT_BY, SUBMIT_BY + 1]) {
    clock.t = t; assert.equal(c.ready('classic'), false); assert.throws(() => c.bind(payload(), c.epoch, 'classic'));
  }
});

test('expire clears the receipt at the cutoff and a new quote restores readiness', async () => {
  const { c, clock, quote } = setup(); await quote(); await c.select();
  clock.t = SUBMIT_BY - 1; c.expire(); assert.equal(c.view.status, 'selected');
  clock.t = SUBMIT_BY; c.expire(); assert.equal(c.view.receipt, null); assert.equal(c.view.status, 'error');
  clock.t = 1; await quote(); await c.select(); assert.equal(c.ready('classic'), true);
});

test('quote and select refuse when the cutoff passes before or during their await', async () => {
  const late = setup((op, clock) => { if (op === 'quote') clock.t = SUBMIT_BY; });
  await late.quote(); assert.equal(late.c.view.status, 'error');
  const idle = setup(); await idle.quote(); idle.clock.t = SUBMIT_BY; await idle.c.select();
  assert.ok(!idle.calls.includes('select')); assert.equal(idle.c.ready('classic'), false);
  const race = setup((op, clock) => { if (op === 'select') clock.t = SUBMIT_BY; });
  await race.quote(); await race.c.select();
  assert.ok(race.calls.includes('select')); assert.equal(race.c.view.status, 'error'); assert.equal(race.c.ready('classic'), false);
});

test('absent or malformed cutoff fails closed', () => {
  assert.equal(client.parseShippingReceipt(receipt('quote')).quote.submitByMs, SUBMIT_BY);
  for (const cutoff of [{}, ...[null, '5000', 1.5, 0, -1, NaN, EXPIRES, EXPIRES + 1].map(submitByMs => ({ submitByMs }))]) {
    assert.throws(() => client.parseShippingReceipt(receipt('quote', cutoff)), JSON.stringify(cutoff));
  }
});

test('refresh requirement drops the stale quote without sending or retrying anything', async () => {
  const { c, calls, quote } = setup(); await quote(); await c.select();
  const before = calls.length; const epoch = c.epoch;
  c.requireRefresh();
  assert.equal(calls.length, before); assert.equal(c.ready('classic'), false); assert.equal(c.view.mode, 'expedited');
  assert.equal(c.view.receipt, null); assert.match(c.view.message, /new shipping quote/i);
  assert.throws(() => c.bind(payload(), epoch, 'classic'));
  await quote(); await c.select(); assert.equal(c.ready('classic'), true);
});

test('only the exact refresh refusal is recognized', () => {
  assert.equal(client.isShippingRefreshRefusal(409, 'shipping_quote_refresh_required'), true);
  for (const [status, code] of [[503, 'shipping_quote_refresh_required'], [409, 'checkout_unconfirmed'], [409, null], [200, 'shipping_quote_refresh_required']]) {
    assert.equal(client.isShippingRefreshRefusal(status, code), false);
  }
});

const ATTEMPT = 'a'.repeat(32);
/** Browser state exactly as a refresh refusal leaves it: the dispatched attempt stays sent. */
function sentCustody() {
  const values = new Map<string, string>(); const state = { denied: false, writes: 0 };
  const storage: any = {
    getItem: (k: string) => { if (state.denied) throw new Error('synthetic denied'); return values.get(k) ?? null; },
    setItem: (k: string, v: string) => { state.writes++; values.set(k, String(v)); },
    removeItem: (k: string) => { state.writes++; values.delete(k); },
  };
  storage.setItem(CHECKOUT_ATTEMPT_ID_STORAGE_KEY, ATTEMPT);
  assert.equal(recordCheckoutAttemptReserved(storage, ATTEMPT), true);
  assert.equal(recordCheckoutAttemptSent(storage, ATTEMPT), true);
  state.writes = 0;
  return { values, state, storage };
}

for (const [name, respond, action] of [
  ['no order recorded', async () => Response.json({ status: 'unknown', reason: 'provider_ambiguous' }), 'reuse_attempt'],
  ['lookup refused', async () => Response.json({}, { status: 503 }), 'reuse_attempt'],
  ['lookup unreachable', async () => { throw new Error('synthetic network'); }, 'reuse_attempt'],
  ['copied tab has an open session', async () => Response.json({ status: 'resume_required', reason: 'session_open' }), 'reuse_attempt'],
  ['copied tab already paid', async () => Response.json({ status: 'restart_allowed', reason: 'completed_paid' }), 'paid_confirmation_required'],
] as any[]) {
  test(`manual continue after a refresh refusal keeps one identity and sent custody: ${name}`, async () => {
    const { values, state, storage } = sentCustody(); const before = JSON.stringify([...values]);
    // Mounted page, a repeat after an unknown outcome, then a reload that lost every in-memory ref.
    for (const inMemory of [ATTEMPT, ATTEMPT, null]) {
      const identity = reconcileCheckoutAttemptIdentity(readCheckoutAttemptStorageSnapshot(storage), inMemory);
      assert.deepEqual(identity, { attemptId: ATTEMPT, reliable: true });
      assert.equal(checkoutAttemptWasSent(storage, ATTEMPT, inMemory), true);
      const decision = await resolveStoredCheckoutAttemptForNewPurchase(ATTEMPT, respond);
      assert.equal(decideCheckoutAttemptContinue({ attemptId: ATTEMPT, decision, newPurchaseConsentAttemptId: null }).action, action);
    }
    assert.equal(state.writes, 0); assert.equal(JSON.stringify([...values]), before);
  });
}

test('no failure after a refresh refusal can claim the buyer was not charged', () => {
  const { state, storage } = sentCustody();
  const bannerRisk = (inMemory: string | null) => checkoutSubmitBannerAttemptRisk({ storage, inMemoryAttemptId: inMemory,
    inMemorySentAttemptId: inMemory, resolvedAttemptId: null });
  const risks = [
    checkoutSubmitAttemptRisk({ requestSent: false, previouslySent: checkoutAttemptWasSent(storage, ATTEMPT, null) }),
    checkoutSubmitAttemptRisk({ requestSent: true, previouslySent: true }),
    bannerRisk(ATTEMPT), bannerRisk(null),
  ];
  state.denied = true; risks.push(bannerRisk(ATTEMPT), bannerRisk(null));
  assert.deepEqual(risks, ['previous_attempt_unresolved', 'current_order_request_sent', ...Array(4).fill('previous_attempt_unresolved')]);
  for (const attemptRisk of risks) {
    const banner = checkoutSubmitBanner({ message: 'We could not save a file. You have not been charged.', attemptRisk });
    assert.equal(banner.noChargeReassurance, false); assert.doesNotMatch(banner.lines.join(' '), /not been charged/i);
  }
});

test('refresh refusal shows the exact message and waits for an explicit Standard confirmation', async () => {
  const { c, calls, quote } = setup(); await quote(); await c.select();
  const before = calls.length; c.requireRefresh();
  assert.equal(c.view.message, client.SHIPPING_REFRESH_MESSAGE); assert.doesNotMatch(c.view.message, /charge/i);
  assert.equal(calls.length, before); assert.equal(c.ready('classic'), false);
  await c.standard();
  assert.deepEqual(calls.slice(before), ['clear']); assert.equal(c.view.mode, 'standard'); assert.equal(c.ready('classic'), true);
});

test('Stripe authority accepts only matching live/live and test/sandbox identities and binds one key', async () => {
  const { qualifyShippingStripe } = await import('../src/lib/initial-shipping-stripe.ts');
  const old = process.env.STRIPE_SECRET_KEY;
  const LIVE = 'https://api.lulu.com'; const SANDBOX = 'https://api.sandbox.lulu.com';
  const opened: string[] = []; let creates = 0;
  const open: any = (key: string) => { opened.push(key); return { retrieveAccount: async () => ({ id: 'acct_synthetic' }),
    createCheckoutSession: async () => { creates++; return { id: 'cs_synthetic' }; }, retrieveCheckoutSession: async (id: string) => ({ id }) }; };
  try {
    for (const live of [true, false]) for (const origin of [LIVE, SANDBOX, 'https://lulu.example.test']) for (const key of ['sk_live_synthetic', 'sk_test_synthetic', 'rk_test_synthetic']) {
      process.env.STRIPE_SECRET_KEY = key; const count = opened.length;
      const provider = { ...PROVIDER, endpointOrigin: origin, stripeLivemode: live, stripeAccountBinding: sha256('acct_synthetic') };
      const good = live ? origin === LIVE && key === 'sk_live_synthetic' : origin === SANDBOX && key === 'sk_test_synthetic';
      if (!good) { await assert.rejects(qualifyShippingStripe(provider, open)); assert.equal(opened.length, count); continue; }
      const authority = await qualifyShippingStripe(provider, open);
      assert.equal(authority.livemode, live); assert.equal(opened.at(-1), key);
      const before = creates; await authority.createCheckoutSession({} as any); assert.equal(creates, before + 1);
      process.env.STRIPE_SECRET_KEY = key + 'rotated';
      await assert.rejects(authority.createCheckoutSession({} as any)); await assert.rejects(authority.retrieveCheckoutSession('cs_synthetic'));
      assert.equal(creates, before + 1);
    }
  } finally { if (old === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = old; }
});

// Wiring only; behavior is exercised above and through the exported order handler.
test('route binds the SDK to the supplied key and the form consumes the refresh refusal', () => {
  const route = readFileSync('src/app/api/order/route.ts', 'utf8');
  assert.ok(route.includes('new Stripe(secretKey)')); assert.ok(route.includes('stripe.accounts.retrieveCurrent()')); assert.ok(!route.includes('stripe.accounts.retrieve()'));
  assert.ok(route.includes('openShippingStripe: openBoundShippingStripe'));
  const form = readFileSync('src/app/checkout/checkout-form.tsx', 'utf8');
  const start = form.indexOf('if (isShippingRefreshRefusal(response.status, serverCode)) {');
  const end = form.indexOf('checkoutSubmitFailureMessage(serverMessage, serverCode)', start);
  assert.ok(start > 0 && end > start);
  const branch = form.slice(start, end);
  assert.match(branch, /shipping\.requireRefresh\(\);\s*submitLockRef\.current\?\.release\(\);\s*return;/);
  // The refusal may not downgrade the attempt, touch storage or resend anything.
  assert.doesNotMatch(branch, /requestSent\s*=|checkoutAttemptSentRef|checkoutAttemptIdRef|checkoutAttemptStorage|fetch\(/);
  assert.ok(!form.includes('reopenCheckoutAttemptForShippingRefresh'));
  assert.equal(client.reopenCheckoutAttemptForShippingRefresh, undefined);
});
