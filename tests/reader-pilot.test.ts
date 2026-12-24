import {test} from 'node:test';
import assert from 'node:assert/strict';
import {processReview,publicRatings,Refusal,type Store,type Ledger} from '../src/lib/reader-core.ts';
import {customerHtml,ownerHtml} from '../src/lib/reader-ui.ts';
import type {OrderRecord} from '../src/lib/orders.ts';
const day=86400000,D=Date.UTC(2026,11,10),id=('ord_'+(1).toString(16).padStart(16,'0'));
function setup(format='digital'){
 let data:Ledger={schema:1,anchor:D-day*4,entries:[],unsubscribed:[]},v=0,clock=D+3*day;
 const order={id,email:'fixture@example.invalid',bookFormat:format,createdAt:new Date(D-day*2).toISOString(),paidAt:new Date(D-day).toISOString(),stripeSessionId:'cs_live_synthetic',paymentStatus:'paid',fulfillmentStatus:'complete',status:format==='digital'?'preview_ready':'shipped'} as OrderRecord;
 const store:Store={async read(){return {data:structuredClone(data),etag:String(v)}},async write(d,t){if(t!==String(v))throw new Refusal(409);data=structuredClone(d);v++},async order(k){return {version:'1',order:{...order,id:k}}}};
 const admin=(op:string,props={})=>processReview(store,true,'',{op,id,...props},clock) as Promise<any>;
 const enroll=(props={})=>admin('enroll',{digital:D,physical:format==='digital'?null:D,contact:true,recent:false,...props});
 const drafts=async()=>(await admin('drafts')).drafts;
 let key='',stop='';
 async function issue(){const result=await admin('issue');key=result.path.split('=')[1];stop=result.stopPath?.split('=')[1]}
 const act=(op:string,props={},onlyStop=false)=>processReview(store,false,onlyStop?stop:key,{op,...props},clock) as Promise<any>;
 const save=async(rating:number,allowWebsite=true,comment='')=>act('save',{revision:(await act('load')).revision,payload:{rating,comment,allowWebsite}});
 const approve=async()=>admin('approve',{token:(await admin('list'))[0].token});
 const visible=()=>publicRatings('true',()=>store,clock);
 const record=(kind='invite',outcome='confirmed')=>admin('record',{kind,outcome,at:clock});
 return {store,order,admin,enroll,drafts,issue,act,save,approve,visible,record,time:(t:number)=>{clock=D+t}};
}
for(let i=1;i<=30;i++)test('Duet S'+String(i).padStart(2,'0'),async()=>{
 const f=setup([3,6,8,12,15,19,22,25].includes(i)?'premium':[4,10,13,17,20,24,30].includes(i)?'classic':'digital');
 const {order,enroll,drafts,issue,act,save,approve,visible,record,time,admin}=f;
 if(i===9){order.createdAt=new Date(D-6*day).toISOString();await assert.rejects(enroll({recent:true}));return}
 if(i===19||i===24){await assert.rejects(enroll({physical:null}));return}
 if(i===27){order.stripeSessionId='cs_test_fixture';await assert.rejects(enroll());return}
 await enroll();
 if(i===1){assert.equal((await drafts())[0].kind,'invite');return}
 if(i===2){time(3*day-60000);assert.deepEqual(await drafts(),[]);return}
 if(i===20){assert.equal((await drafts()).length,1);await assert.rejects(enroll());return}
 if(i===21){await assert.rejects(enroll({id:('ord_'+(2).toString(16).padStart(16,'0'))}));assert.deepEqual(await drafts(),[]);return}
 if(i===22||i===26){if(i===22)order.refundClaimId='pending';else order.printUpgradeStatus='checkout_open';assert.deepEqual(await drafts(),[]);return}
 await issue();
 if(i===7||i===8){await record('invite',i===7?'failed':'unknown');time(10*day);assert.deepEqual(await drafts(),[]);await assert.rejects(issue());return}
 if(i===10)time(23*day);
 await record();
 if(i===6)await act('unsubscribe',{revision:(await act('load')).revision});
 if(i===25||i===29)await admin('suspend',{reason:i===25?'dispute':'wrong_recipient'});
 if(i===29)await assert.rejects(act('load'));
 if([3,4,6,10,11,25,29].includes(i)){
  time(i===4?10*day-60000:i===10?30*day:10*day);
  if(i===11){await record('reminder');time(31*day);assert.equal((await act('load')).restricted,true);await assert.rejects(save(1));}
  if(i===3){assert.equal((await drafts())[0].kind,'reminder');await record('reminder');await assert.rejects(record('reminder'))}
  assert.deepEqual(await drafts(),[]);return;
 }
 if(i===28||i===13){await assert.rejects(save(2,false,'private text not accepted in pilot'));if(i===28){assert.deepEqual(await visible(),[]);return}}
 if(i===30){const revision=(await act('load')).revision,original=f.store.write;f.store.write=async(...a)=>{await original(...a);throw Error('lost response')};await assert.rejects(save(1,false));f.store.write=original;assert.equal((await act('load')).value.rating,1);await assert.rejects(act('save',{revision,payload:{rating:1,allowWebsite:false,comment:''}}));assert.equal((await admin('list')).length,1);return}
 const score=i>=12&&i<=16?i-11:3;
 const saved=await save(score,i!==13);assert.deepEqual(await drafts(),[]);assert.deepEqual(await visible(),[]);
 if(i===13){await assert.rejects(approve());return}
 if(i===14){assert.equal((await admin('list'))[0].state,'Needs review');return}
 if(i===15){await act('revoke',{revision:saved.revision});await assert.rejects(approve());return}
 await approve();assert.deepEqual(await visible(),[score]);
 if(i===5){await act('unsubscribe',{revision:saved.revision});assert.deepEqual(await visible(),[score]);return}
 if(i===17)await act('revoke',{revision:saved.revision});else if(i===18)await save(1,false);else if(i===23)order.paymentStatus='refunded';else return;
 assert.deepEqual(await visible(),[]);
});
test('no private notes or pre-launch override; preview and moderation match',()=>{
 assert.equal(customerHtml.includes('<textarea'),false);assert.ok(!ownerHtml.includes('Include this pre-launch'));
 for(const html of [customerHtml,ownerHtml])assert.ok(html.includes('Anonymous · Verified order'));
});
test('stop-only link cannot read rating or withdraw; expired issued key still permits withdrawal',async()=>{
 const f=setup();await f.enroll();await f.issue();await f.save(3);await f.approve();const s=await f.act('load',{},true);assert.equal(s.value,null);assert.equal(s.stopOnly,true);await assert.rejects(f.act('revoke',{revision:s.revision},true));await f.act('unsubscribe',{revision:s.revision},true);assert.deepEqual(await f.visible(),[3]);f.time(31*day);const r=await f.act('load');assert.equal(r.value,null);await f.act('revoke',{revision:r.revision});assert.equal((await f.admin('list'))[0].state,'Private');
});
test('all draft formats include separate links and support; no provider calls',async()=>{
 for(const format of ['premium','classic','digital']){const f=setup(format);await f.enroll();for(const kind of ['invite','reminder']){const [d]=await f.drafts();assert.equal(d.kind,kind);for(const k of ['feedback_link','opt_out_link','support_email'])assert.equal(d.text.split('{{'+k+'}}').length,2);if(kind==='invite'){await f.issue();await f.record();f.time(day*10)}}}
});
test('repeat save after lost confirmation does not replace the reviewed version',async()=>{
 const f=setup();await f.enroll();await f.issue();const r=await f.save(1);await f.approve();assert.equal((await f.save(1)).revision,r.revision);assert.deepEqual(await f.visible(),[1]);
});
test('owner privacy fallback withdraws approval and consent; stale owner review refused',async()=>{
 const f=setup();await f.enroll();await f.issue();await f.save(2);await f.approve();const [row]=await f.admin('list');await f.admin('withdraw',{token:row.token});assert.deepEqual(await f.visible(),[]);assert.equal((await f.act('load')).value.allowWebsite,false);await assert.rejects(f.admin('approve',{token:row.token}));
});
test('owner sees contact hold separately from approval, no stale draft',async()=>{
 const f=setup();await f.enroll();await f.issue();await f.save(2);await f.admin('suspend',{reason:'privacy'});assert.equal((await f.admin('list'))[0].eligible,false);await assert.rejects(f.approve());
});
test('combined upgrade copy uses one neutral invitation, then one reminder',async()=>{
 const f=setup();Object.assign(f.order,{status:'shipped',printUpgradePaidAt:f.order.paidAt,printUpgradeStatus:'paid',printUpgradeTargetFormat:'premium',printUpgradeStripeSessionId:'cs_live_upgrade'});await f.enroll({physical:D});assert.match((await f.drafts())[0].subject,/order/);await f.issue();await f.record();f.time(10*day);assert.match((await f.drafts())[0].subject,/order/);
});
test('concurrent issue, recorded invite and reminder each commit once',async()=>{
 const f=setup();await f.enroll();for(const action of [f.issue,()=>f.record(),()=>{f.time(10*day);return f.record('reminder')}]){const results=await Promise.allSettled([action(),action()]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1)}assert.deepEqual(await f.drafts(),[]);
});
test('public projection rechecks withdrawal during order read',async()=>{
 const f=setup();await f.enroll();await f.issue();const r=await f.save(2);await f.approve();const original=f.store.order;f.store.order=async k=>{f.store.order=original;await f.act('revoke',{revision:r.revision});return original(k)};assert.deepEqual(await f.visible(),[]);
});
