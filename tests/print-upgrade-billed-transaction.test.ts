import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { createOrderRecord, persistOrder, readOrderVersioned } from '../src/lib/orders.ts';
import { prepareCustomerPrintUpgradeOffer } from '../src/lib/print-upgrade-offer.ts';
import { settlePrintUpgradeAtCostSession, type PrintUpgradeCheckoutSessionCreate } from '../src/lib/print-upgrade-checkout.ts';
import { handlePrintUpgradeOfferPost, handlePrintUpgradeQuotePost, handlePrintUpgradeCheckoutPost, type PrintUpgradeRouteDeps } from '../src/lib/print-upgrade-route-handler.ts';

const id = 'ord_synthetic_bill_0001';
const now = '2026-10-14T12:00:00.000Z';
const kind = 'processing_inclusive_upgrade';
const rate = { rateId: 'fixture_v1', bps: 350, fixedCents: 30 };
const shippingAddress = { name: 'Test Recipient', line1: '100 Example Street', line2: '', city: 'Sampletown', state: 'IL', zip: '60601', country: 'US' };
const post = (body: unknown) => new Request('https://fixture.invalid/', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

// Render actual chooser JSX with state injected in hook order; no effects or network.
function render(offer: unknown, quotes: unknown) {
  const file = 'src/app/upgrade/[orderId]/upgrade-client.tsx';
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {fileName: file, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }}).outputText;
  const req = createRequire(import.meta.url);
  const state = ['fixture', offer, null, {}, 1, quotes];
  const output: Record<string, any> = {};
  new Function('exports', 'require', code)(output, (name: string) => name === 'react' ? {
    useEffect() {}, useState(initial: unknown) { return [state.length ? state.shift() : initial, () => {}]; },
  } : req(name));
  return renderToStaticMarkup(output.default({ orderId: id }));
}

test('chooser has no premature cost promise and preserves legacy extra-copy copy', () => {
  assert.doesNotMatch(render(null, null), /at (our )?cost|no markup/i);
  assert.match(render({purchaseKind:'extra_copy', formats:[], expiresAt:now}, null), /Extra copies at our cost/);
});

test('malformed breakdowns and unrecognized policies cannot display a payable quote', () => {
  const offer = { purchaseKind:'upgrade', formats:[], expiresAt:now, pricingKind:kind };
  const q = { quoteId:'fixture', providerTotalCents:100, processingCents:5, totalCents:105, printCents:100, shippingCents:0, fulfillmentCents:0, taxCents:0, expiresAt:now, estimatedDeliveryStart:now, estimatedDeliveryEnd:now };
  for (const patch of [{processingCents:undefined},{processingCents:-1},{totalCents:100},{printCents:101},{processingCents:5.5,totalCents:105.5}]) {
    assert.doesNotMatch(render(offer,[{...q,...patch}]), /Continue to payment/);
  }
  assert.doesNotMatch(render({...offer,pricingKind:'unknown'},[q]), /Continue to payment|no markup/i);
});

type ResponseRow = {status:number; body:Record<string, any>};
for (const scenario of ['missing','render','settle']) test(`synthetic billed transaction: ${scenario}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsb-billed-'));
  const previous = process.env.HSB_ORDER_STORE_DIR;
  const blob = process.env.BLOB_READ_WRITE_TOKEN;
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    await persistOrder({...createOrderRecord({childName:'Fixture', bookFormat:'digital', email:'fixture@example.invalid'}, {id, now}), paymentStatus:'paid', paidAt:now, settledAmountCents:1900, stripeSessionId:'cs_synthetic_original', fulfillmentMode:'manual_hold'});
    const prepared = await prepareCustomerPrintUpgradeOffer(id, {approvedSourceSha256:'a'.repeat(64), approvedSourcePageCount:25, now, pricing:{version:1, digitalAccess:'purchased', policy:{kind, rate}}});
    assert.ok(prepared.ok);
    const { token } = prepared;
    const calls: PrintUpgradeCheckoutSessionCreate[] = [];
    const deps: PrintUpgradeRouteDeps<ResponseRow> = {
      now:()=>now, baseUrl:()=> 'https://fixture.invalid', json:(body,status)=>({body:body as ResponseRow['body'],status}),
      quoteProvider:()=>({async quote(request){return {provider:'lulu', podPackageId:request.targetFormat+'.TEST', shippingLevel:'MAIL', currency:'usd', printCents:973, shippingCents:449, fulfillmentCents:150, taxCents:161, totalCents:1733, estimatedDeliveryStart:'2026-10-24', estimatedDeliveryEnd:'2026-10-31'};}}),
      createCheckoutSession:async params=>{ calls.push(params); return {id:'cs_test_synthetic1',url:'https://checkout.example.invalid/fixture'}; },
    };
    const offer = await handlePrintUpgradeOfferPost(post({token}), id, deps);
    assert.equal(offer.body.pricingKind, kind);
    const quote = () => handlePrintUpgradeQuotePost(post({token, shippingAddress, quantity:1}), id, deps);
    if (scenario === 'missing') {
      assert.deepEqual(await quote(), {status:503,body:{error:'pricing_unavailable'}});
      assert.equal(calls.length,0);
      return;
    }
    const verifiedRateFor = ({offerId}: {offerId:string})=>({...rate, offerId, verifiedAtMs:Date.parse(now)-1000, expiresAtMs:Date.parse(now)+7200000});
    deps.verifiedRateFor = verifiedRateFor;
    const result = await quote();
    assert.equal(result.status,200);
    const {quotes} = result.body;
    assert.equal(quotes.length,2);
    const q = quotes[1];
    assert.equal(q.providerTotalCents,1733);
    assert.ok(q.processingCents>0);
    assert.equal(q.totalCents,1733+q.processingCents);
    if (scenario === 'render') {
      const html = render(offer.body,quotes);
      assert.doesNotMatch(html,/at (our )?cost|no markup|live provider prices/i);
      assert.ok(html.includes(`Payment processing</dt><dd>$${(q.processingCents/100).toFixed(2)}`));
      assert.ok(html.includes(`Continue to payment · $${(q.totalCents/100).toFixed(2)}`));
      return;
    }
    const open = () => handlePrintUpgradeCheckoutPost(post({token,quoteId:q.quoteId}),id,deps);
    delete deps.verifiedRateFor;
    assert.deepEqual(await open(), {status:503,body:{error:'pricing_unavailable'}});
    assert.equal(calls.length,0);
    deps.verifiedRateFor = verifiedRateFor;
    assert.equal((await open()).status,200);
    assert.equal(calls.length,1);
    const params = calls[0];
    const total = params.line_items.reduce((n,item)=>n+item.price_data.unit_amount*item.quantity,0);
    assert.equal(total,q.totalCents);
    const session = {id:'cs_test_synthetic1',mode:params.mode,payment_status:'paid',amount_total:total,amount_subtotal:total,currency:'usd',client_reference_id:params.client_reference_id,metadata:params.metadata,payment_intent:'pi_synthetic1'};
    for (const expected of ['paid','replay']) assert.equal((await settlePrintUpgradeAtCostSession(session,{now})).outcome,expected);
    const stored = (await readOrderVersioned(id))!.order;
    assert.equal(stored.printUpgradeAmountCents,total);
    assert.equal(stored.printCopyPurchases?.length,1);
    const purchase = JSON.parse(JSON.stringify(stored.printCopyPurchases![0]));
    assert.equal(purchase.customerCharge.providerTotalCents,1733);
    assert.equal(purchase.customerCharge.processingCents,q.processingCents);
    assert.equal(stored.fulfillmentMode,'manual_hold');
  } finally {
    if(previous===undefined) delete process.env.HSB_ORDER_STORE_DIR; else process.env.HSB_ORDER_STORE_DIR=previous;
    if(blob!==undefined) process.env.BLOB_READ_WRITE_TOKEN=blob;
    rmSync(dir,{recursive:true,force:true});
  }
});
