import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {processReview,Refusal,type Store,type Ledger} from '../src/lib/reader-core.ts';
import {ownerHtml} from '../src/lib/reader-ui.ts';
import type {OrderRecord} from '../src/lib/orders.ts';

const day=86400000,id=('ord_'+(161).toString(16).padStart(16,'0')),secret=/[0-9a-f]{64}/;
function fixture(){
 const now=Date.now();
 let data:Ledger={schema:1,anchor:now-30*day,entries:[],unsubscribed:[]},v=0;
 const order={id,email:'fixture@example.invalid',bookFormat:'digital',createdAt:new Date(now-25*day).toISOString(),paidAt:new Date(now-25*day).toISOString(),stripeSessionId:'cs_live_synthetic',paymentStatus:'paid',fulfillmentStatus:'complete',status:'preview_ready'} as OrderRecord;
 const store:Store={async read(){return {data:structuredClone(data),etag:String(v)}},async write(d,t){if(t!==String(v))throw new Refusal(409);data=structuredClone(d);v++},async order(){return {version:'1',order}}};
 const owner=(op:string,props:object={},at=Date.now())=>processReview(store,true,'',{op,...props},at) as Promise<any>;
 const enroll=()=>owner('enroll',{id,digital:now-20*day,physical:null,contact:true,recent:false});
 const invited=async()=>{
  await enroll();const issued=await owner('issue',{id},now-15*day);
  await owner('record',{id,kind:'invite',outcome:'confirmed',at:now-15*day},now-15*day);return issued;
 };
 return {now,store,order,owner,enroll,invited,version:()=>v,ledger:()=>structuredClone(data)};
}

test('core status is owner-only, read-only and contains no secrets or customer data',async()=>{
 const f=fixture();
 assert.deepEqual(await f.owner('status',{id}),{id,enrolled:false});
 await assert.rejects(f.owner('status',{id:'bad'}));
 await f.enroll();
 const ready=await f.owner('status',{id});assert.equal(ready.issue,true);assert.equal(ready.record,null);
 const issued=await f.owner('issue',{id}),before=f.version(),ledger=f.ledger();
 const s=await f.owner('status',{id});
 assert.equal(s.issue,false);assert.equal(s.record,'invite');assert.equal(s.from,s.issued);
 assert.deepEqual((await f.owner('status')).open,[{id,kind:'invite'}]);
 assert.doesNotMatch(JSON.stringify(s),secret);assert.ok(!JSON.stringify(s).includes('example.invalid'));
 assert.equal(f.version(),before);assert.deepEqual(f.ledger(),ledger);
 const key=issued.path.split('=')[1];
 await assert.rejects(processReview(f.store,false,key,{op:'status',id},Date.now()));
});

test('core status recovers an unrecorded reminder and keeps an unknown outcome closed',async()=>{
 const f=fixture();await f.invited();
 assert.equal((await f.owner('status',{id},f.now-14*day)).record,null);
 const s=await f.owner('status',{id});
 assert.equal(s.record,'reminder');assert.equal(s.eligible,true);assert.equal(s.from,s.invited+7*day);
 assert.deepEqual((await f.owner('status')).open,[{id,kind:'reminder'}]);
 await f.owner('record',{id,kind:'reminder',outcome:'unknown'});
 const held=await f.owner('status',{id});
 assert.equal(held.hold,'unknown');assert.equal(held.record,null);assert.equal(held.issue,false);
 assert.deepEqual((await f.owner('status')).open,[]);assert.deepEqual((await f.owner('drafts')).drafts,[]);
 await assert.rejects(f.owner('record',{id,kind:'reminder',outcome:'confirmed',at:Date.now()}));
});

test('core status fails closed on changed or unreadable orders; issue gate still refuses',async()=>{
 const f=fixture();await f.enroll();f.order.refundClaimId='synthetic';
 assert.equal((await f.owner('status',{id})).issue,false);await assert.rejects(f.owner('issue',{id}));
 f.store.order=async()=>{throw Error('synthetic')};
 const s=await f.owner('status',{id});assert.equal(s.enrolled,true);assert.equal(s.eligible,false);assert.equal(s.issue,false);
});

// Minimal synthetic DOM: runs the shipped owner script against the real core.
class El{
 [k:string]:any;
 constructor(tag:string){Object.assign(this,{tag,childNodes:[],textContent:'',value:'',style:{},dataset:{},attrs:{},handlers:{},selectedIndex:0});}
 append(el:El){this.childNodes.push(el);}
 replaceChildren(){this.childNodes=[];this.textContent='';}
 setAttribute(k:string,v:string){this.attrs[k]=v;}
 addEventListener(k:string,fn:any){(this.handlers[k]??=[]).push(fn);}
 fire(k:string){for(const fn of this.handlers[k]??[])fn({});}
 reset(){}
 focus(){}
}
const walk=(el:El):El[]=>[el,...el.childNodes.flatMap(walk)];
const text=(el:El)=>walk(el).map(e=>e.textContent).join(' ');
const flush=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));};

async function page(f:ReturnType<typeof fixture>){
 const nodes:Record<string,El>={main:new El('main'),select:new El('select'),'#notice':new El('div'),'#count':new El('small')};
 const win=new El('window'),doc=new El('document'),calls:any[]=[],prompts:string[]=[],created:string[]=[];
 const net:any={answer:true,lose:false,gate:null};let panel:any=null;
 nodes.main.before=(el:El)=>{panel=el;};
 doc.hidden=false;doc.querySelector=(q:string)=>nodes[q];doc.getElementById=()=>null;
 doc.createElement=(tag:string)=>{created.push(tag);return new El(tag);};
 const location=Object.freeze({pathname:'/admin/reviews',origin:'https://herostorybooks.com'});
 const fetch=async(_url:string,init:any)=>{
  const b=JSON.parse(init.body);calls.push(b);
  let value:any;try{value=await processReview(f.store,true,'',b,Date.now());}catch{return {ok:false};}
  if(net.gate)await net.gate;
  if(net.lose&&b.op!=='status')throw Error('lost response');
  return {ok:true,json:async()=>value};
 };
 const script=/<script>([\s\S]*)<\/script>/.exec(ownerHtml)![1];
 vm.runInNewContext(script,{document:doc,window:win,location,fetch,confirm:(m:string)=>{prompts.push(m);return net.answer;},AbortController,AbortSignal,setTimeout,clearTimeout});
 await flush();panel.open=true;
 const button=(label:string)=>walk(panel).find(e=>e.tag==='button'&&e.textContent===label);
 const click=async(label:string)=>{const b=button(label);assert.ok(b,'missing button: '+label);b.onclick();await flush();};
 const attr=(label:string)=>walk(panel).find(e=>e.attrs['aria-label']===label)!;
 walk(panel).find(e=>e.tag==='input')!.value=id;
 return {panel:panel as El,win,doc,calls,prompts,created,net,button,click,attr,count:(op:string)=>calls.filter(c=>c.op===op).length};
}

test('owner page: loading issues nothing; issue needs a status check and confirmation',async()=>{
 const f=fixture();await f.enroll();const p=await page(f);
 assert.deepEqual(p.calls.map(c=>c.op),['list']);assert.equal(p.button('Issue links once'),undefined);
 await p.click('Check order status');p.net.answer=false;await p.click('Issue links once');
 assert.equal(p.count('issue'),0);assert.equal(p.prompts.length,1);
});

test('owner page: links are plain text, block other actions, clear on hide, then record by hand',async()=>{
 const f=fixture();await f.enroll();const p=await page(f);
 await p.click('Check order status');await p.click('Issue links once');
 assert.equal(text(p.panel).match(/[0-9a-f]{64}/g)?.length,2);assert.ok(!p.created.includes('a'));
 const before=p.calls.length;await p.click('Check order status');
 assert.equal(p.calls.length,before);assert.match(text(p.panel),secret);
 p.doc.hidden=true;p.doc.fire('visibilitychange');assert.doesNotMatch(text(p.panel),secret);assert.equal(p.calls.length,before);
 p.doc.hidden=false;p.doc.fire('visibilitychange');assert.doesNotMatch(text(p.panel),secret);
 await p.click('Check order status');assert.equal(p.button('Issue links once'),undefined);
 await p.click('Record invitation outcome');assert.equal(p.count('record'),0);
 p.attr('Send outcome').value='confirmed';await p.click('Record invitation outcome');assert.equal(p.count('record'),0);
 p.attr('Time sent').value=new Date().toISOString();p.net.answer=false;await p.click('Record invitation outcome');assert.equal(p.count('record'),0);
 p.net.answer=true;await p.click('Record invitation outcome');
 assert.equal(p.count('record'),1);assert.ok(f.ledger().entries[0].invited);assert.match(text(p.panel),/Outcome recorded/);
});

test('owner page: collapsing the panel or choosing Hide links clears them',async()=>{
 for(const way of ['toggle','button']){
  const f=fixture();await f.enroll();const p=await page(f);
  await p.click('Check order status');await p.click('Issue links once');assert.match(text(p.panel),secret);
  if(way==='button')await p.click('Hide links');else{p.panel.open=false;p.panel.fire('toggle');}
  assert.doesNotMatch(text(p.panel),secret);
 }
});

test('owner page: lost issue response is never retried and recovers without re-issue after reload',async()=>{
 const f=fixture();await f.enroll();const p=await page(f);
 await p.click('Check order status');p.net.lose=true;await p.click('Issue links once');
 assert.equal(p.count('issue'),1);assert.match(text(p.panel),/Not confirmed/);
 assert.doesNotMatch(text(p.panel),secret);assert.equal(p.button('Issue links once'),undefined);
 const q=await page(f);await q.click('List unrecorded sends');await q.click(id+' (invite)');
 assert.equal(q.button('Issue links once'),undefined);
 q.attr('Send outcome').value='failed';await q.click('Record invitation outcome');
 assert.equal(f.ledger().entries[0].mailHold,'failed');assert.equal(q.count('issue'),0);
});

test('owner page: unrecorded reminder is recoverable; lost record response is not repeated',async()=>{
 const f=fixture();await f.invited();const p=await page(f);
 await p.click('List unrecorded sends');await p.click(id+' (reminder)');
 assert.match(text(p.panel),/reminder may already have been sent/);
 p.attr('Send outcome').value='unknown';p.net.lose=true;await p.click('Record reminder outcome');
 assert.equal(p.count('record'),1);assert.match(text(p.panel),/Not confirmed/);
 await p.click('Check order status');
 assert.match(text(p.panel),/Reminder outcome recorded as unknown/);assert.equal(p.button('Record reminder outcome'),undefined);
 assert.equal(p.count('record'),1);
});

test('owner page: double click issues once; late responses never show links on a hidden page',async()=>{
 for(const way of ['visible','hidden','pagehide']){
  const f=fixture();await f.enroll();const p=await page(f);await p.click('Check order status');
  let release=()=>{};p.net.gate=new Promise<void>(r=>{release=r;});
  const b=p.button('Issue links once')!;b.onclick();b.onclick();await flush();
  if(way==='hidden'){p.doc.hidden=true;p.doc.fire('visibilitychange');}
  if(way==='pagehide')p.win.fire('pagehide');
  release();await flush();
  assert.equal(p.count('issue'),1);
  if(way==='visible')assert.match(text(p.panel),secret);else assert.doesNotMatch(text(p.panel),secret);
 }
});

test('owner page source has no link, navigation, storage, clipboard or logging sinks',()=>{
 assert.doesNotMatch(ownerHtml,/localStorage|sessionStorage|indexedDB|document\.cookie|console\.|clipboard|innerHTML|href|window\.open|location\.(assign|replace)|pushState|replaceState/);
 for(const kept of ['Approve this version','Record customer withdrawal','Record delivery','Check due drafts','Place hold'])assert.ok(ownerHtml.includes(kept));
});

for(const op of ['save','unsubscribe','suspend','refund'])test(`record historical invite after ${op} without reopening contact`,async()=>{
 const f=fixture();await f.enroll();const at=f.now-day;
 const key=(await f.owner('issue',{id},at)).path.split('=')[1];
 if(op==='suspend')await f.owner(op,{id,reason:'service'});
 else if(op==='refund')f.store.order=async()=>null;
 else {
  const {revision}=await processReview(f.store,false,key,{op:'load'},f.now) as any;
  await processReview(f.store,false,key,{op,revision,payload:{rating:1,comment:'',allowWebsite:false}},f.now);
 }
 const record=(time:number)=>f.owner('record',{id,kind:'invite',outcome:'confirmed',at:time},f.now);
 await assert.rejects(record(at-1));await assert.rejects(record(f.now+1));await record(at);
 assert.equal(f.ledger().entries[0].invited,at);assert.deepEqual((await f.owner('status')).open,[]);
 assert.equal((await f.owner('status',{id},f.now+7*day)).eligible,false);await assert.rejects(record(at));
});
