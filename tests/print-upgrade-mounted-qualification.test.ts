/** Offline route-export qualification. Only provider adapters are replaced. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { NextResponse } from 'next/server.js';
import Stripe from 'stripe';
import * as handlers from '../src/lib/print-upgrade-route-handler.ts';
import { POST as webhook } from '../src/app/api/webhooks/stripe/route.ts';
import { createOrderRecord, persistOrder, readOrderVersioned } from '../src/lib/orders.ts';
import { prepareCustomerPrintUpgradeOffer } from '../src/lib/print-upgrade-offer.ts';
import { quotePrintUpgradeAtCost } from '../src/lib/print-upgrade-quote.ts';
import type { PrintUpgradeCheckoutSessionCreate } from '../src/lib/print-upgrade-checkout.ts';

const now = '2026-12-24T12:00:00.000Z';
const rate = { rateId: 'synthetic_not_processor_terms', bps: 350, fixedCents: 30 };
const id = 'ord_synthetic_mounted_upgrade';
const address = { name: 'Synthetic Recipient', line1: '100 Example Street', city: 'Exampletown', state: 'IL', zip: '60601', country: 'US' };
const post = (body: unknown) => new Request('https://fixture.invalid/', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

// Execute each actual route export, not a parallel router. Transpile only to
// resolve Next aliases under native node:test; unexpected imports fail closed.
function mounted(name: string, deps: handlers.PrintUpgradeRouteDeps<NextResponse>) {
  const file = `src/app/api/order/[orderId]/print-upgrade/${name}/route.ts`;
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, any> = {};
  new Function('exports', 'require', code)(exports, (key: string) => {
    if (key === 'next/server') return { NextResponse };
    if (key === '@/lib/print-upgrade-route-handler') return handlers;
    if (key === '@/lib/print-upgrade-route-deps') return { printUpgradeRouteDeps: () => deps };
    throw new Error(`Unexpected route dependency: ${key}`);
  });
  return (body: unknown): Promise<Response> => exports.POST(post(body), { params: Promise.resolve({ orderId: id }) });
}

async function fixture(run: (f: any) => Promise<void>, legacy = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hsb-mounted-rate-'));
  const keys = ['HSB_ORDER_STORE_DIR', 'HSB_PAYMENT_RECOVERY_STORE_DIR', 'HSB_REQUIRE_DURABLE_PERSISTENCE', 'VERCEL', 'VERCEL_ENV', 'BLOB_READ_WRITE_TOKEN', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'HSB_CONTROL_PLANE_SHADOW'];
  const saved = keys.map(key => [key, process.env[key]] as const);
  const realFetch = globalThis.fetch;
  for (const key of keys) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = join(dir, 'orders');
  process.env.HSB_PAYMENT_RECOVERY_STORE_DIR = join(dir, 'recovery');
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  process.env.STRIPE_SECRET_KEY = 'sk_test_synthetic_mounted';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_synthetic_mounted';
  globalThis.fetch = async () => { throw new Error('NETWORK DENIED'); };
  try {
    await persistOrder({ ...createOrderRecord({ childName: 'Synthetic', bookFormat: 'digital', email: 'fixture@example.invalid' }, { id, now }), paymentStatus: 'paid', paidAt: now, settledAmountCents: 1900, stripeSessionId: 'cs_synthetic_original', fulfillmentMode: 'manual_hold' });
    const prepared = await prepareCustomerPrintUpgradeOffer(id, { approvedSourceSha256: 'a'.repeat(64), approvedSourcePageCount: 25, now, ...(legacy ? {} : { pricing: { version: 1 as const, digitalAccess: 'purchased' as const, policy: { kind: 'processing_inclusive_upgrade' as const, rate } } }) });
    assert.ok(prepared.ok);
    const calls = { factory: 0, quote: 0, checkout: [] as PrintUpgradeCheckoutSessionCreate[] };
    const verified = ({ offerId }: { offerId: string }) => ({ ...rate, offerId, verifiedAtMs: Date.parse(now) - 1000, expiresAtMs: Date.parse(now) + 3600000 });
    const deps: handlers.PrintUpgradeRouteDeps<NextResponse> = {
      now: () => now, baseUrl: () => 'https://fixture.invalid', json: (body, status) => NextResponse.json(body, { status }), verifiedRateFor: legacy ? undefined : verified,
      quoteProvider: () => { calls.factory++; return { async quote(req) { calls.quote++; const printCents = req.targetFormat === 'classic' ? 973 : 1973; return { provider: 'lulu', podPackageId: req.targetFormat + '.SYNTHETIC', shippingLevel: 'MAIL', currency: 'usd', printCents, shippingCents: 449, fulfillmentCents: 150, taxCents: 161, totalCents: printCents + 760, estimatedDeliveryStart: '2027-01-04', estimatedDeliveryEnd: '2027-01-10' }; } }; },
      createCheckoutSession: async params => { calls.checkout.push(params); return { id: 'cs_synthetic_mounted', url: 'https://checkout.example.invalid/synthetic' }; },
    };
    await run({ token: prepared.token, deps, calls, verified, offer: mounted('offer', deps), quote: mounted('quote', deps), checkout: mounted('checkout', deps) });
  } finally {
    globalThis.fetch = realFetch;
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const bad of ['missing', 'stale', 'changed']) test(`mounted quote refuses ${bad} rate before provider construction or calls`, async () => {
  await fixture(async ({ token, deps, calls, verified, quote }) => {
    deps.verifiedRateFor = bad === 'missing' ? undefined : (terms: any) => ({ ...verified(terms), ...(bad === 'stale' ? { expiresAtMs: Date.parse(now) } : { bps: 351 }) });
    const before = await readOrderVersioned(id);
    const response = await quote({ token, shippingAddress: address });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'pricing_unavailable' });
    assert.deepEqual(calls, { factory: 0, quote: 0, checkout: [] });
    assert.deepEqual(await readOrderVersioned(id), before);
  });
});

test('direct quote service also refuses absent rate before provider calls', async () => {
  await fixture(async ({ token, deps, calls }) => {
    const result = await quotePrintUpgradeAtCost(id, { token, shippingAddress: address }, { provider: deps.quoteProvider(), now });
    assert.deepEqual(result, { ok: false, reason: 'pricing_unavailable' });
    assert.equal(calls.quote, 0);
  });
});

for (const legacy of [false, true]) for (const targetFormat of ['classic', 'premium']) test(`mounted ${legacy ? 'legacy at-cost' : 'processing-inclusive'} ${targetFormat}: selection to signed settlement and retry`, async () => {
  await fixture(async ({ token, deps, calls, verified, offer, quote, checkout }) => {
    assert.equal((await offer({ token })).status, 200);
    const quoted = await quote({ token, shippingAddress: address });
    assert.equal(quoted.status, 200);
    const q = (await quoted.json()).quotes.find((row: any) => row.targetFormat === targetFormat);
    const providerTotal = targetFormat === 'classic' ? 1733 : 2733;
    const expected = legacy ? providerTotal : Number((BigInt(providerTotal + 30) * BigInt(10000) + BigInt(9649)) / BigInt(9650));
    assert.equal(q.totalCents, expected);
    if (!legacy) for (const bad of ['missing', 'stale', 'changed']) {
      deps.verifiedRateFor = bad === 'missing' ? undefined : (terms: any) => ({ ...verified(terms), ...(bad === 'stale' ? { expiresAtMs: Date.parse(now) } : { fixedCents: 31 }) });
      const denied = await checkout({ token, quoteId: q.quoteId, totalCents: 1 });
      assert.equal(denied.status, 503);
      assert.deepEqual(await denied.json(), { error: 'pricing_unavailable' });
      assert.equal(calls.checkout.length, 0);
    }
    deps.verifiedRateFor = legacy ? undefined : verified;
    const opened = await checkout({ token, quoteId: q.quoteId, totalCents: 1 });
    assert.equal(opened.status, 200);
    const openBody = await opened.json();
    assert.equal(openBody.totalCents, expected);
    assert.equal(openBody.targetFormat, targetFormat);
    const retry = await checkout({ token, quoteId: q.quoteId });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).reused, true);
    assert.equal(calls.checkout.length, 1);
    const params = calls.checkout[0];
    assert.equal(params.line_items.reduce((sum: number, item: any) => sum + item.price_data.unit_amount * item.quantity, 0), expected);
    const locked = (await readOrderVersioned(id))!.order;
    assert.equal(locked.printUpgradeLock?.totalCents, expected);
    // Settlement honors the locked obligation even after current rate disappears.
    delete deps.verifiedRateFor;
    for (const outcome of ['paid', 'replay']) {
      const payload = JSON.stringify({ id: 'evt_synthetic_mounted', object: 'event', type: 'checkout.session.completed', data: { object: { id: 'cs_synthetic_mounted', mode: params.mode, metadata: params.metadata, client_reference_id: params.client_reference_id, amount_total: expected, amount_subtotal: expected, currency: 'usd', payment_status: 'paid', payment_intent: 'pi_synthetic_mounted' } } });
      const signature = new Stripe(process.env.STRIPE_SECRET_KEY!).webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET! });
      const response = await webhook(new Request('https://fixture.invalid/api/webhooks/stripe', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, printUpgradeAtCost: outcome });
    }
    const stored = (await readOrderVersioned(id))!.order;
    assert.equal(stored.printUpgradeAmountCents, expected);
    assert.equal(stored.printCopyPurchases?.length, 1);
    assert.equal(stored.bookFormat, 'digital');
    assert.equal(stored.settledAmountCents, 1900);
    assert.equal(stored.fulfillmentMode, 'manual_hold');
    assert.equal(stored.printJobId ?? null, null);
    assert.equal(stored.proofApprovedAt ?? null, null);
    assert.equal(calls.checkout.length, 1);
    assert.equal(calls.quote, 2);
  }, legacy);
});
