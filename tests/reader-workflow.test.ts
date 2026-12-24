import { test } from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {processReview,publicRatings,Refusal,type Store,type Ledger} from '../src/lib/reader-core.ts';
import {handle} from '../src/lib/reader-http.ts';
import {ownerHtml} from '../src/lib/reader-ui.ts';
test('moderators understand approval can display a score when enabled',()=>{
 assert.match(ownerHtml,/Approval can put the anonymous rating on the homepage when public ratings are enabled/);
 assert.doesNotMatch(ownerHtml,/Approved, not published|Nothing published|Approving here does not publish/i);
});
import type {OrderRecord} from '../src/lib/orders.ts';
const day=86400000,now=Date.now(),id='ord_'+randomBytes(8).toString('hex');
function fixture(){
 let data:Ledger={schema:1,anchor:now-10*day,entries:[],unsubscribed:[]},v=0;
 const order={id,email:'fiction@example.invalid',bookFormat:'digital',createdAt:new Date(now-8*day).toISOString(),stripeSessionId:'cs_live_synthetic',paymentStatus:'paid',fulfillmentStatus:'complete',paidAt:new Date(now-8*day).toISOString()} as OrderRecord;
 const store:Store={async read(){return {data:structuredClone(data),etag:String(v)}},async write(d,t){if(t!==String(v))throw new Refusal(409);data=structuredClone(d);v++},async order(){return {version:'1',order}}};
 const owner=async(op:string,props={})=>processReview(store,true,'',{op,...props},now) as Promise<any>;
 const enroll=()=>owner('enroll',{id,digital:now-5*day,physical:null,contact:true,recent:false});
 async function reader(){await enroll();const key=(await owner('issue',{id})).path.split('=')[1];return {key,act:(op:string,props={})=>processReview(store,false,key,{op,...props},now) as Promise<any>}}
 return {store,owner,enroll,reader,order};
}
const rating={rating:1,comment:'',allowWebsite:true};
const shown=(store:Store|null,at=now)=>publicRatings('true',()=>store,at);
async function approvedFixture(value=rating){
 const f=fixture(),r=await f.reader();
 const saved=await r.act('save',{revision:(await r.act('load')).revision,payload:value});
 const [row]=await f.owner('list');const [approved]=await f.owner('approve',{id,token:row.token});
 return {...f,...r,saved,approved};
}
test('public projection: default off without touching the store; only exact true opts in',async()=>{
 const {store}=await approvedFixture();let calls=0;
 for(const flag of [undefined,'','false','TRUE','1',' true'])assert.deepEqual(await publicRatings(flag,()=>{calls++;return store},now),[]);
 assert.equal(calls,0);assert.deepEqual(await shown(store),[1]);
});
test('public projection: every score is treated alike, bare numbers only, ledger order kept',async()=>{
 for(const n of [1,2,3,4,5]){const {store}=await approvedFixture({...rating,rating:n});assert.equal(JSON.stringify(await shown(store)),'['+n+']')}
 const {store,order}=await approvedFixture();const {data}=await store.read();const base=data.entries[0];
 const entries=[2,5,1,5].map((n,i)=>({...base,id:'ord_'+String(i).padStart(16,'0'),value:{...base.value!,rating:n}}));
 const many:Store={...store,read:async()=>({data:{...data,entries},etag:'1'}),order:async key=>({version:'1',order:{...order,id:key}})};
 assert.deepEqual(await shown(many),[2,5,1,5]);
 const partial:Store={...many,order:async key=>{if(key===entries[2].id)throw Error('synthetic');return many.order(key)}};
 assert.deepEqual(await shown(partial),[]);
});
test('public projection: consent, approval of the latest revision, hold and revoke are honored',async()=>{
 const f=fixture(),r=await f.reader();assert.deepEqual(await shown(f.store),[]);
 const first=await r.act('save',{revision:(await r.act('load')).revision,payload:{...rating,allowWebsite:false}});assert.deepEqual(await shown(f.store),[]);
 const second=await r.act('save',{revision:first.revision,payload:rating});assert.deepEqual(await shown(f.store),[]);
 let [row]=await f.owner('list');[row]=await f.owner('approve',{id,token:row.token});assert.deepEqual(await shown(f.store),[1]);
 [row]=await f.owner('hold',{id,token:row.token});assert.deepEqual(await shown(f.store),[]);
 [row]=await f.owner('approve',{id,token:row.token});assert.deepEqual(await shown(f.store),[1]);
 const third=await r.act('save',{revision:second.revision,payload:{...rating,rating:4}});assert.deepEqual(await shown(f.store),[]);
 [row]=await f.owner('list');await f.owner('approve',{id,token:row.token});assert.deepEqual(await shown(f.store),[4]);
 const out=await r.act('unsubscribe',{revision:third.revision});assert.deepEqual(await shown(f.store),[4]);
 await r.act('revoke',{revision:out.revision});assert.deepEqual(await shown(f.store),[]);
});
test('public projection: refund, changed order version or buyer, missing order and expired link hide it',async()=>{
 const {store,order}=await approvedFixture();
 order.paymentStatus='refunded';assert.deepEqual(await shown(store),[]);
 order.paymentStatus='paid';assert.deepEqual(await shown(store),[1]);
 for(const found of [null,{version:'2',order},{version:'1',order:{...order,email:'other@example.invalid'}},{version:'1',order:{...order,id:('ord_'+(0).toString(16).padStart(16,'0'))}},{version:'1',order:{...order,refundClaimId:'synthetic'}}])assert.deepEqual(await shown({...store,order:async()=>found}),[]);
 assert.deepEqual(await shown(store,now+25*day-1),[1]);
 assert.deepEqual(await shown(store,now+25*day),[]);
});
test('public projection: unavailable, throwing or malformed stores fail closed',async()=>{
 const {store}=await approvedFixture();assert.deepEqual(await shown(null),[]);
 assert.deepEqual(await publicRatings('true',()=>{throw Error('synthetic')},now),[]);
 assert.deepEqual(await shown({...store,read:async()=>{throw new Refusal(503)}}),[]);
 assert.deepEqual(await shown({...store,read:async()=>({data:{} as Ledger,etag:'1'})}),[]);
 assert.deepEqual(await shown({...store,order:async()=>{throw Error('synthetic')}}),[]);
});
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
