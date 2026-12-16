import { test } from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {processReview,Refusal,type Store,type Ledger} from '../src/lib/reader-core.ts';
import {handle} from '../src/lib/reader-http.ts';
import type {OrderRecord} from '../src/lib/orders.ts';
const day=86400000,now=Date.now(),id='ord_'+randomBytes(8).toString('hex');
function fixture(){
 let data:Ledger={schema:1,anchor:now-10*day,entries:[],unsubscribed:[]},v=0;
 const order={id,email:'fiction@example.invalid',bookFormat:'digital',createdAt:new Date(now-8*day).toISOString(),stripeSessionId:'cs_live_synthetic',paymentStatus:'paid'} as OrderRecord;
 const store:Store={async read(){return {data:structuredClone(data),etag:String(v)}},async write(d,t){if(t!==String(v))throw new Refusal(409);data=structuredClone(d);v++},async order(){return {version:'1',order}}};
 const owner=async(op:string,props={})=>processReview(store,true,'',{op,...props},now) as Promise<any>;
 const enroll=()=>owner('enroll',{id,digital:now-5*day,physical:null,contact:true,recent:false});
 async function reader(){await enroll();const key=(await owner('issue',{id})).path.split('=')[1];return {key,act:(op:string,props={})=>processReview(store,false,key,{op,...props},now) as Promise<any>}}
 return {store,owner,enroll,reader,order};
}
const rating={rating:1,comment:'<b>literal text</b>',allowWebsite:true};
test('requires explicit confirmation and contact; no automatic invite or duplicate enrollment',async()=>{
 const {owner,enroll}=fixture();await assert.rejects(owner('enroll',{id,digital:null,physical:null,contact:true,recent:false}));await assert.rejects(owner('enroll',{id,digital:now-day,physical:null,contact:false,recent:false}));await enroll();await assert.rejects(enroll());assert.equal((await owner('drafts')).drafts[0].kind,'invite');assert.equal((await owner('drafts')).drafts.length,1);
});
test('private independent of score; owner cannot override; reject invalid payload',async()=>{
 const {reader,owner}=fixture();const {act}=await reader();const {revision}=await act('load');await assert.rejects(act('approve'));await assert.rejects(act('save',{revision,payload:{...rating,rating:true}}));await act('save',{revision,payload:{...rating,rating:5,allowWebsite:false}});const [c]=await owner('list');assert.equal(c.state,'Private');await assert.rejects(owner('approve',{id,token:c.token}));assert.equal((await owner('drafts')).drafts.length,0);
});
test('exact revision consent, ABA moderation, withdrawal even after refund',async()=>{
 const {reader,owner,order}=fixture();const {act}=await reader();const {revision}=await act('load');const updated=await act('save',{revision,payload:rating});const [c]=await owner('list');const [approved]=await owner('approve',{id,token:c.token});assert.equal(approved.state,'Approved');const [held]=await owner('hold',{id,token:approved.token});await assert.rejects(owner('approve',{id,token:c.token}));await owner('approve',{id,token:held.token});order.paymentStatus='refunded';assert.notEqual((await owner('list'))[0].state,'Approved');await act('revoke',{revision:updated.revision});assert.equal((await owner('list'))[0].state,'Private');await assert.rejects(act('save',{revision,payload:rating}));
});
test('concurrent user writes: only one succeeds; opt out independent of consent',async()=>{
 const {reader}=fixture();const {act}=await reader();const {revision}=await act('load');const r=await Promise.allSettled([1,5].map(n=>act('save',{revision,payload:{...rating,rating:n}})));assert.equal(r.filter(x=>x.status==='fulfilled').length,1);const result=await act('unsubscribe',{revision:(await act('load')).revision});assert.equal(result.unsubscribed,true);assert.equal(result.value.allowWebsite,true);
});
test('real request boundary: disabled, origin, owner session, cookie exchange, duplicate refusal',async t=>{
 const {reader,store}=fixture();const {key}=await reader();const origin='https://herostorybooks.com',admin=randomBytes(32).toString('hex');const old=process.env.HSB_ORDER_ADMIN_KEY;process.env.HSB_ORDER_ADMIN_KEY=admin;t.after(()=>{if(old===undefined)delete process.env.HSB_ORDER_ADMIN_KEY;else process.env.HSB_ORDER_ADMIN_KEY=old});
 function post(body:object,cookie='',owner=false,source=origin){const raw=JSON.stringify(body);return handle(new Request(origin+(owner?'/admin/reviews':'/feedback'),{method:'POST',headers:{host:'herostorybooks.com',origin:source,cookie,'content-length':String(Buffer.byteLength(raw)),'content-type':'application/json'},body:raw}),owner,()=>store)}
 assert.equal((await handle(new Request(origin+'/feedback'),false,()=>null)).status,404);assert.equal((await post({op:'list'},'',true)).status,403);assert.equal((await post({op:'list'},'hsb-ops-key='+admin,true)).status,200);assert.equal((await post({op:'exchange',key},'',false,'https://example.invalid')).status,403);
 const response=await post({op:'exchange',key});assert.equal(response.status,200);const set=response.headers.get('set-cookie')!;assert.ok(set.includes('HttpOnly')&&set.includes('Secure;'));const cookie=set.split(';')[0];assert.equal((await post({op:'load'},cookie)).status,200);assert.equal((await post({op:'load'},cookie+'; '+cookie)).status,403);assert.equal((await post({op:'list'},cookie,true)).status,403);
});
