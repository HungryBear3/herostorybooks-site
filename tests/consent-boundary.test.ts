import test from 'node:test';
import assert from 'node:assert/strict';
import {withBrowser} from './helpers/analytics-browser-fixture.ts';
import {track,trackCoverEvent,currentGaClientId} from '../src/lib/analytics.ts';
import {browserCheckoutAnalyticsFormFields} from '../src/lib/checkout-analytics-context.ts';
import {recordBrowserAttributionLanding} from '../src/lib/attribution-contract.ts';
import {dispatchTrustedPurchaseAnalytics} from '../src/lib/purchase-analytics.ts';
import {processEnv} from './support/process-env.ts';
for(const choice of [null,'no','yes-old','yes ']) test(`no optional analytics: ${choice}`,async()=>{
 await withBrowser({href:'https://herostorybooks.com/?utm_source=google',now:1800000000000,cookie:'_ga=GA1.1.123456789.1727500000'},f=>{
 const key='hsb:analytics:v1'; f.local.delete(key);if(choice) f.local.set(key,choice);
 assert.equal(track('checkout_opened',{bookFormat:'premium'}),null);
 trackCoverEvent('preview_click',{});assert.deepEqual(f.gtag,[]);assert.deepEqual(f.win.hsbEvents,[]);
 assert.equal(recordBrowserAttributionLanding(),null);assert.equal(currentGaClientId(),null);assert.deepEqual(browserCheckoutAnalyticsFormFields(),{});
 });
});
test('live payment alone is not server analytics consent',async()=>{
 let sent=false;
 const out=await dispatchTrustedPurchaseAnalytics({transactionId:'cs_live_a1B2c3D4e5',livemode:true,paymentStatus:'paid',amountCents:1900,currency:'usd',itemId:'book_digital',metadata:{analyticsConsent:'yes'}},{env:processEnv({VERCEL_ENV:'production',GA4_MEASUREMENT_ID:'G-68FKEDZEG3',GA4_API_SECRET:'fixture'}),fetchImpl:async()=>{sent=true;return new Response(null,{status:204})}});
 assert.equal(sent,false);assert.deepEqual(out,{status:'skipped',reason:'consent_required'});
});
