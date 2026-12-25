import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {handle} from '../src/lib/reader-http.ts';
import {publicRatings,Refusal,type Store,type Ledger} from '../src/lib/reader-core.ts';
import type {OrderRecord} from '../src/lib/orders.ts';

// No server, browser, SDK or provider: shipped HTML/script -> actual Request
// handler -> disk-backed synthetic CAS store. This is not browser/layout QA.
const hour=3600000,D=Date.UTC(2026,11,10),id='ord_'+randomBytes(8).toString('hex');
const origin='https://herostorybooks.com';
class Element {
  value='';checked=false;disabled=false;hidden=false;inert=false;textContent='';
  name='';handlers:Record<string,((event:any)=>void)[]>={};attrs:Record<string,string>={};
  onclick?:()=>void;
  addEventListener(type:string,fn:(event:any)=>void){(this.handlers[type]??=[]).push(fn);}
  fire(type:string,event:object={}){for(const fn of this.handlers[type]??[])fn({preventDefault(){},...event});}
  setAttribute(k:string,v:string){this.attrs[k]=v;}
  focus(){}
}
const flush=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));};
function fixture(t:any){
  let clock=D+72*hour;
  t.mock.method(Date,'now',()=>clock);
  const previous=process.env.HSB_ORDER_ADMIN_KEY;
  process.env.HSB_ORDER_ADMIN_KEY='synthetic-feedback-owner-only';
  t.after(()=>{if(previous===undefined)delete process.env.HSB_ORDER_ADMIN_KEY;else process.env.HSB_ORDER_ADMIN_KEY=previous;});
  const dir=mkdtempSync(join(tmpdir(),'hsb-feedback-247-')),file=join(dir,'ledger.json');
  t.after(()=>rmSync(dir,{recursive:true}));
  writeFileSync(file,JSON.stringify({data:{schema:1,anchor:D-96*hour,entries:[],unsubscribed:[]} satisfies Ledger,etag:'0'}));
  const order={id,email:'synthetic@example.invalid',createdAt:new Date(D-48*hour).toISOString(),paidAt:new Date(D-24*hour).toISOString(),bookFormat:'digital',paymentStatus:'paid',stripeSessionId:'cs_live_synthetic',fulfillmentStatus:'complete',status:'preview_ready'} as OrderRecord;
  const open=():Store=>({
    async read(){return JSON.parse(readFileSync(file,'utf8'));},
    async write(data,etag){const old=JSON.parse(readFileSync(file,'utf8'));if(old.etag!==etag)throw new Refusal(409);writeFileSync(file,JSON.stringify({data,etag:String(Number(old.etag)+1)}));},
    async order(key){return key===id?{order:structuredClone(order),version:'synthetic-version'}:null;},
  });
  async function post(body:any,owner=false,cookie=''){
    const raw=JSON.stringify(body);
    return handle(new Request(origin+(owner?'/admin/reviews':'/feedback'),{method:'POST',headers:{host:'herostorybooks.com',origin,'content-type':'application/json','content-length':String(Buffer.byteLength(raw)),cookie:owner?'hsb-ops-key=synthetic-feedback-owner-only':cookie},body:raw}),owner,open);
  }
  const admin=(op:string,props:object={})=>post({op,id,...props},true);
  const ok=async(response:Promise<Response>)=>{const r=await response;assert.equal(r.status,200);return r.json() as Promise<any>;};
  const enroll=()=>ok(admin('enroll',{digital:D,physical:null,contact:true,recent:false}));
  const issue=()=>ok(admin('issue'));
  const read=async()=> (await open().read()).data;
  return {open,order,post,admin,ok,enroll,issue,read,time:(hours:number)=>{clock=D+hours*hour;}};
}
async function customer(f:ReturnType<typeof fixture>,path:string){
  const response=await handle(new Request(origin+'/feedback'),false,f.open);
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'private, no-store');
  const html=await response.text();
  assert.doesNotMatch(html,/<input[^>]+(?:type="radio"|type="checkbox")[^>]*\schecked(?:\s|>)/);
  assert.doesNotMatch(html,/<textarea|<script[^>]+src=/);
  const nodes:Record<string,Element>={};
  for(const match of html.matchAll(/\bid="([^"]+)"/g))nodes[match[1]]=new Element();
  // Match the shipped button's initial state before executing its reveal path.
  assert.match(html,/<button\b[^>]*\bid="lateWithdraw"[^>]*\shidden(?:\s|>)/);
  nodes.lateWithdraw.hidden=true;
  const form=nodes.reviewForm as Element & {elements:any;reset:()=>void;querySelector:()=>Element};
  const radio=new Element();radio.name='rating';form.elements={rating:radio};
  form.reset=()=>{radio.value='';nodes.allowWebsite.checked=false;};form.querySelector=()=>radio;
  const doc=new Element() as Element & {getElementById:any;querySelector:any};
  doc.getElementById=(key:string)=>{assert.ok(nodes[key],key);return nodes[key];};doc.querySelector=()=>new Element();
  let cookie='',stripped=false,loseSave=false;
  const calls:any[]=[];
  const fetch=async(url:string,options:any)=>{
    assert.equal(url,'/feedback');assert.equal(stripped,true);
    const body=JSON.parse(options.body);calls.push(body);
    const res=await f.post(body,false,cookie);
    const next=res.headers.get('set-cookie');if(next)cookie=next.split(';')[0];
    if(loseSave&&body.op==='save')throw Error('synthetic lost acknowledgement');
    return res;
  };
  vm.runInNewContext(/<script>([\s\S]*?)<\/script>/.exec(html)![1],{document:doc,window:new Element(),location:{hash:path.slice(path.indexOf('#')),pathname:'/feedback',search:''},history:{replaceState(){stripped=true;}},fetch,AbortController,setTimeout,clearTimeout});
  doc.fire('DOMContentLoaded');await flush();
  assert.deepEqual(calls.map(x=>x.op),['exchange','load']);
  assert.equal(form.inert,false);
  return {nodes,form,calls,lose(){loseSave=true;},async rate(n:number){radio.value=String(n);form.fire('input',{target:radio});await flush();},async consent(){nodes.allowWebsite.checked=true;nodes.allowWebsite.fire('change');await flush();},async submit(){form.fire('submit');await flush();},async withdraw(){nodes.withdraw.fire('click');await flush();},async unsubscribe(){nodes.unsubscribe.fire('click');await flush();}};
}
for(const rating of [1,5])test(`shipped form -> private ${rating}/5 -> separate consent -> owner decision -> withdrawal`,async t=>{
  const f=fixture(t);await f.enroll();const {path}=await f.issue();const page=await customer(f,path);
  assert.equal(page.form.elements.rating.value,'');assert.equal(page.nodes.allowWebsite.checked,false);
  await page.submit();assert.equal(page.calls.filter(x=>x.op==='save').length,0);
  await page.rate(rating);assert.equal(page.nodes.allowWebsite.checked,false);await page.submit();
  let entry=(await f.read()).entries[0];assert.deepEqual(entry.value,{rating,comment:'',allowWebsite:false});
  let [row]=await f.ok(f.admin('list'));assert.equal(row.state,'Private');
  assert.equal((await f.admin('approve',{token:row.token})).status,403);
  const reloaded=await customer(f,path);assert.equal(reloaded.form.elements.rating.value,String(rating));assert.equal(reloaded.nodes.allowWebsite.checked,false);
  await reloaded.consent();assert.equal((await f.read()).entries[0].value!.allowWebsite,false);
  await reloaded.submit();[row]=await f.ok(f.admin('list'));assert.equal(row.state,'Needs review');
  assert.equal(row.value.rating,rating);await f.ok(f.admin('approve',{token:row.token}));
  entry=(await f.read()).entries[0];assert.equal(entry.decision,'approved');
  let touched=0;assert.deepEqual(await publicRatings(undefined,()=>{touched++;return f.open();}),[]);assert.equal(touched,0);
  await reloaded.unsubscribe();entry=(await f.read()).entries[0];assert.equal(entry.value!.allowWebsite,true);assert.equal(entry.decision,'approved');
  assert.equal((await f.read()).unsubscribed.length,1);assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);
  await reloaded.withdraw();entry=(await f.read()).entries[0];assert.equal(entry.value!.allowWebsite,false);assert.equal(entry.decision,'pending');
  assert.equal((await f.admin('approve',{token:row.token})).status,409); // stale owner decision
  [row]=await f.ok(f.admin('list'));assert.equal(row.state,'Private');
  assert.equal((await f.admin('approve',{token:row.token})).status,403); // fresh token, withdrawn consent
  assert.deepEqual((await f.read()).entries[0],entry);
});
test('actual form ambiguous save is held without replay; reopening reads durable private rating',async t=>{
  const f=fixture(t);await f.enroll();const {path}=await f.issue();const p=await customer(f,path);
  await p.rate(1);p.lose();await p.submit();assert.equal(p.form.inert,true);assert.match(p.nodes.status.textContent,/Nothing will be retried automatically/);
  await p.submit();assert.equal(p.calls.filter(x=>x.op==='save').length,1);
  const q=await customer(f,path);assert.equal(q.form.elements.rating.value,'1');assert.equal(q.nodes.allowWebsite.checked,false);
});
test('real HTTP cadence and durable CAS: +72h invite, +168h reminder, at most one reminder',async t=>{
  const f=fixture(t);await f.enroll();f.time(72-1/3600000);assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);
  f.time(72);assert.equal((await f.ok(f.admin('drafts'))).drafts[0].kind,'invite');await f.issue();
  assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]); // issued is not sent
  await f.ok(f.admin('record',{kind:'invite',outcome:'confirmed',at:Date.now()}));
  f.time(240-1/3600000);assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);
  f.time(240);assert.equal((await f.ok(f.admin('drafts'))).drafts[0].kind,'reminder');
  const results=await Promise.all([1,2].map(()=>f.admin('record',{kind:'reminder',outcome:'confirmed',at:Date.now()})));
  assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);assert.equal((await f.read()).entries[0].reminded,true);
  assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);
});
for(const outcome of ['unknown','failed'])test(`uncertain or failed invitation ${outcome} stays held after reopening`,async t=>{
  const f=fixture(t);await f.enroll();await f.issue();await f.ok(f.admin('record',{kind:'invite',outcome}));f.time(240);
  assert.equal((await f.read()).entries[0].mailHold,outcome);assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);
  assert.equal((await f.admin('record',{kind:'invite',outcome:'confirmed',at:Date.now()})).status,409);assert.equal((await f.admin('issue')).status,409);
});
test('expired link reveals withdrawal button and withdraws a consented approved rating durably',async t=>{
  const f=fixture(t);await f.enroll();const {path}=await f.issue();const page=await customer(f,path);
  assert.equal(page.nodes.lateWithdraw.hidden,true);
  await page.rate(5);await page.consent();await page.submit();
  const [row]=await f.ok(f.admin('list'));assert.equal(row.state,'Needs review');
  await f.ok(f.admin('approve',{token:row.token}));
  const approved=(await f.read()).entries[0];
  assert.deepEqual(approved.value,{rating:5,comment:'',allowWebsite:true});assert.equal(approved.decision,'approved');
  f.time((approved.expires-D)/hour+1/3600000);assert.ok(Date.now()>approved.expires);
  const expired=await customer(f,path);
  assert.equal(expired.form.hidden,true);assert.equal(expired.nodes.lateWithdraw.hidden,false);
  assert.equal(typeof expired.nodes.lateWithdraw.onclick,'function');
  expired.nodes.lateWithdraw.onclick!();await flush();
  assert.deepEqual(expired.calls.map(x=>x.op),['exchange','load','revoke']);
  const withdrawn=(await f.read()).entries[0];
  assert.deepEqual(withdrawn.value,{rating:5,comment:'',allowWebsite:false});assert.equal(withdrawn.decision,'pending');
  assert.equal(withdrawn.rev,approved.rev+1);
  assert.equal(expired.nodes.privacyNotice.textContent,'Website permission withdrawn.');
  await customer(f,path);assert.deepEqual((await f.read()).entries[0],withdrawn);
});

test('late invitation cannot extend contact deadline; expired link preserves privacy controls',async t=>{
  const f=fixture(t);await f.enroll();f.time(551);const {path}=await f.issue();await f.ok(f.admin('record',{kind:'invite',outcome:'confirmed',at:Date.now()}));
  f.time(720-1/3600000);assert.equal((await f.ok(f.admin('drafts'))).drafts[0].kind,'reminder');
  for(const at of [720,720+1/3600000]){f.time(at);assert.deepEqual((await f.ok(f.admin('drafts'))).drafts,[]);}
  const p=await customer(f,path);assert.equal(p.form.hidden,true);assert.equal(p.nodes.lateWithdraw.hidden,false);await p.unsubscribe();assert.equal((await f.read()).unsubscribed.length,1);
});
