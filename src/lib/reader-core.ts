import {templates} from './reader-drafts.ts';
import {createHash,randomBytes} from 'node:crypto';
import type {VersionedOrder} from './orders.ts';
import {deliveryAt,followup} from './reader-delivery.ts';

type Review={rating:number;comment:string;allowWebsite:boolean};
type Entry={id:string;orderVersion:string;buyer:string;digital:number|null;physical:number|null;
 stop?:string; blocked?:'wrong_recipient'|'dispute'|'duplicate'|'service'|'privacy'; mailHold?:'unknown'|'failed'; issued?:number; format?:keyof typeof templates;
 recent:boolean;contact:boolean;access:string;expires:number;rev:number;seq:number;
 value:Review|null;decision:'pending'|'approved'|'held';invited:number|null;reminded:boolean};
export type Ledger={schema:1;anchor:number;entries:Entry[];unsubscribed:string[]};
export type Store={read():Promise<{data:Ledger;etag:string|null}>;write(data:Ledger,etag:string|null):Promise<void>;
 order(id:string):Promise<VersionedOrder|null>};
export const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
export class Refusal extends Error {status:number;constructor(status:number){super('Unavailable');this.status=status}}
function demand(condition:unknown,status=400):asserts condition {if(!condition)throw new Refusal(status)}
const validId=(id:unknown)=>typeof id==='string'&&/^ord_[a-f0-9]{16}$/.test(id);
const day=86400000;
function validReview(v:Review){return v&&Object.keys(v).sort().join(',')==='allowWebsite,comment,rating'&&Number.isInteger(v.rating)&&v.rating>=1&&v.rating<=5&&typeof v.comment==='string'&&Array.from(v.comment).length<=500&&!/[\u0000-\u0008\u000b-\u001f\u007f\ud800-\udfff]/u.test(v.comment)&&typeof v.allowWebsite==='boolean'}
export function validate(d:Ledger){
 demand(d.schema===1&&Number.isSafeInteger(d.anchor)&&d.anchor>0&&Array.isArray(d.entries)&&d.entries.length<=250&&Array.isArray(d.unsubscribed)&&d.unsubscribed.every(x=>/^[a-f0-9]{64}$/.test(x)),503);
 demand(new Set(d.entries.map(x=>x.id)).size===d.entries.length,503);
 for(const x of d.entries){
   demand(x.recent===false&&(!x.expires?(!x.value&&!x.invited&&!x.issued&&!x.stop):
     (!!x.issued&&Number.isSafeInteger(x.issued)&&x.issued>=d.anchor&&x.issued<x.expires&&typeof x.stop==='string'&&/^[a-f0-9]{64}$/.test(x.stop)&&x.stop!==x.access))&&
     (!x.value||x.value.comment==='')&&!!x.format&&Object.hasOwn(templates,x.format),503);
   demand(validId(x.id)&&[x.access,x.buyer,x.orderVersion].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))&&[x.rev,x.seq,x.expires].every(n=>Number.isSafeInteger(n)&&n>=0)&&[x.contact,x.reminded,x.recent].every(v=>typeof v==='boolean')&&[x.digital,x.physical,x.invited].every(n=>n===null||Number.isSafeInteger(n)&&n>0)&&['pending','approved','held'].includes(x.decision)&&(x.value===null||validReview(x.value))&&(x.decision!=='approved'||x.value?.allowWebsite===true),503);
 }
}
async function linkedDelivery(store:Store,x:Entry,now:number){
 if(!x.contact||x.blocked||x.recent)return null;
 const v=await store.order(x.id);
 if(!v||v.order.id!==x.id||digest(v.version)!==x.orderVersion||digest(v.order.email.trim().toLowerCase())!==x.buyer)return null;
 const o=v.order;
 if(!o.paidAt||o.fulfillmentStatus!=='complete'||(o.printUpgradeLock&&!['expired','paid'].includes(o.printUpgradeLock.status))||
    (o.printUpgradeLock?.status==='paid'&&!o.printCopyPurchases?.some(c=>c.stripeSessionId===o.printUpgradeLock?.stripeSessionId))||
    (o.printUpgradeStatus&&!['paid','cancelled','declined','expired','offered'].includes(o.printUpgradeStatus))||
    (o.printUpgradePaidAt&&o.printUpgradeStatus!=='paid')||o.printCopyPurchases?.some(c=>c.printStatus!=='shipped')||
    ((o.bookFormat!=='digital'||o.printUpgradePaidAt)&&o.status!=='shipped')||
    (o.printJobStatus&&/cancel|error|fail|reject|hold/i.test(o.printJobStatus)))return null;
 return deliveryAt(v.order,now,{digital:x.digital??undefined,physical:x.physical??undefined});
}
// Public projection: bare scores only, in ledger order, never selected or sorted by score.
// Saving or revoking resets approval, so 'approved' always refers to the latest revision.
// Requires an unexpired withdrawal link. Any error hides everything, never a partial set.
export async function publicRatings(flag:string|undefined,resolve:()=>Store|null,now=Date.now()):Promise<number[]>{
 if(flag!=='true')return [];
 try{
   const store=resolve();if(!store)return [];
   const {data,etag}=await store.read();validate(data);
   const live=data.entries.filter(x=>x.decision==='approved'&&x.value?.allowWebsite===true&&now<x.expires);
   const delivered=await Promise.all(live.map(x=>linkedDelivery(store,x,now)));
   if(live.length&&(await store.read()).etag!==etag)return [];
   return live.flatMap((x,i)=>x.value&&delivered[i]!==null?[x.value.rating]:[]);
 }catch{return []}
}
export async function processReview(store:Store,owner:boolean,key:string,b:Record<string,unknown>,now:number){
 demand(b&&typeof b==='object'&&!Array.isArray(b));
 const {data:d,etag}=await store.read();validate(d);
 const persist=async()=>{validate(d);await store.write(d,etag)};
 const version=(x:Entry)=>x.access.slice(0,20)+':'+x.rev;
 const receipt=(x:Entry,stopOnly:boolean,restricted:boolean)=>({revision:version(x),value:restricted?null:x.value,unsubscribed:d.unsubscribed.includes(x.buyer),stopOnly,restricted});
 const delivery=(x:Entry)=>linkedDelivery(store,x,now);
 if(!owner){
   demand(typeof key==='string'&&/^[a-f0-9]{64}$/.test(key),403);
   const hash=digest(key);
   const x=d.entries.find(e=>e.access===hash||e.stop===hash);
   demand(x&&x.issued&&x.expires&&x.blocked!=='wrong_recipient',403);
   const stopOnly=x.stop===hash;
   if(b.op==='exchange')return {ok:true};
   const restricted=stopOnly||now>=x.expires||!!x.blocked||await delivery(x).catch(()=>null)===null;
   if(b.op==='load')return receipt(x,stopOnly,restricted);
   if(stopOnly)demand(b.op==='unsubscribe',403);
   demand(b.revision===version(x),409);
   if(b.op==='unsubscribe'){
     if(!d.unsubscribed.includes(x.buyer))d.unsubscribed.push(x.buyer);
   }else if(b.op==='revoke'){
     if(x.value)x.value.allowWebsite=false;x.rev++;x.decision='pending';
   }else{
     demand(b.op==='save',403);const value=b.payload as Review;demand(!restricted,403);demand(validReview(value)&&value.comment==='');
     demand(await delivery(x)!==null,403);
     if(x.value?.rating===value.rating&&x.value.allowWebsite===value.allowWebsite)return receipt(x,false,false);
     x.value=value;x.rev++;x.decision='pending';
   }
   await persist();return receipt(x,stopOnly,restricted);
 }
 if(b.op==='enroll'){
   const id=String(b.id);demand(validId(id)&&b.contact===true&&b.recent===false);
   demand(!d.entries.some(x=>x.id===id)&&d.entries.length<250,409);
   const v=await store.order(id);demand(v&&v.order.id===id&&v.order.email?.trim()&&v.version,403);
   const buyer=digest(v.order.email.trim().toLowerCase());demand(!d.unsubscribed.includes(buyer),403);
   demand(Date.parse(v.order.createdAt)>=d.anchor,403);
   const date=(n:unknown)=>{if(n===null)return null;demand(typeof n==='number'&&Number.isSafeInteger(n)&&n>0&&n<=now);return n};
   const x:Entry={id,buyer,digital:date(b.digital),physical:date(b.physical),orderVersion:digest(v.version),format:v.order.printUpgradePaidAt||v.order.printCopyPurchases?.length?'combined':v.order.bookFormat,contact:true,recent:false,access:digest(randomBytes(32).toString('hex')),expires:0,rev:0,seq:0,value:null,decision:'pending',invited:null,reminded:false};
   const at=await delivery(x);demand(at!==null&&at<=now&&(at>=d.anchor||x.recent&&at>=d.anchor-30*day),403);
   if(d.entries.some(e=>e.buyer===buyer)){
     for(const e of d.entries.filter(e=>e.buyer===buyer)){
       if(!e.blocked)e.blocked='duplicate';e.seq++;e.decision='held';
     }
     await persist();throw new Refusal(409);
   }
   d.entries.push(x);await persist();return {ok:true};
 }
 if(b.op==='issue'){
   // First issue only: a replacement must never invalidate an existing withdrawal link.
   const x=d.entries.find(e=>e.id===b.id);demand(x&&!x.expires&&!x.value,409);
   demand(!d.unsubscribed.includes(x.buyer)&&x.contact,403);
   const at=await delivery(x);const kind=followup({delivery:at,now,anchor:d.anchor,recent:x.recent,contact:x.contact,suppressed:false,reviewed:false,invited:x.invited,reminded:x.reminded});
   demand(at!==null&&kind==='invite'&&!x.mailHold,403);
   const secret=randomBytes(32).toString('hex');x.access=digest(secret);x.issued=now;x.expires=at+30*day;
   const stop=randomBytes(32).toString('hex');x.stop=digest(stop);
   await persist();return {path:'/feedback#key='+secret,stopPath:'/feedback#key='+stop};
 }
 // A delivery hold is independent of moderation and never restores a revoked link.
 if(b.op==='suspend'){
   const x=d.entries.find(e=>e.id===b.id);
   demand(x&&['dispute','wrong_recipient','service','privacy','duplicate'].includes(String(b.reason))&&typeof b.reason==='string');
   if(x.blocked!=='wrong_recipient')x.blocked=b.reason as Entry['blocked'];
   if(b.reason==='wrong_recipient'&&!d.unsubscribed.includes(x.buyer))d.unsubscribed.push(x.buyer);
   x.decision='held';x.seq++;await persist();return {ok:true};
 }
 async function due(x:Entry,time:number){
   if(x.mailHold||x.blocked||!x.format||x.value||d.unsubscribed.includes(x.buyer)||!x.contact)return null;
   return followup({delivery:await delivery(x),now:time,anchor:d.anchor,recent:false,contact:true,suppressed:false,reviewed:false,invited:x.invited,reminded:x.reminded});
 }
 // Operator attestations only. No email provider or automatic retry in this pilot.
 if(b.op==='record'){
   const x=d.entries.find(e=>e.id===b.id);
   demand(x&&x.issued&&!x.mailHold&&!x.reminded&&b.kind===(x.invited===null?'invite':'reminder'),409);
   if(b.outcome==='failed'||b.outcome==='unknown')x.mailHold=b.outcome;
   else {
     demand(b.outcome==='confirmed'&&typeof b.at==='number'&&Number.isSafeInteger(b.at)&&b.at>=x.issued&&b.at<=now&&b.at<x.expires&&
       followup({delivery:x.expires-30*day,now:b.at,anchor:d.anchor,recent:false,contact:x.contact,suppressed:false,reviewed:false,invited:x.invited,reminded:x.reminded})===b.kind,403);
     if(b.kind==='invite')x.invited=b.at;else x.reminded=true;
   }
   await persist();return {ok:true};
 }
 // Read-only recovery view. Never returns link digests, buyer data or ratings, never writes.
 // `record` names the send whose outcome is still unrecorded, including a possibly sent reminder.
 if(b.op==='status'){
   const unrecorded=(x:Entry)=>!x.issued||x.mailHold||x.reminded?null:x.invited===null?{kind:'invite' as const,from:x.issued}:
     now>=x.invited+7*day?{kind:'reminder' as const,from:x.invited+7*day}:null;
   if(b.id===undefined)return {open:d.entries.flatMap(x=>{
     const r=unrecorded(x);
     return r&&(r.kind==='invite'||(!x.value&&!x.blocked&&!d.unsubscribed.includes(x.buyer)))?[{id:x.id,kind:r.kind}]:[];
   })};
   demand(typeof b.id==='string'&&validId(b.id));
   const x=d.entries.find(e=>e.id===b.id);if(!x)return {id:b.id,enrolled:false};
   const next=await due(x,now).catch(()=>null),r=unrecorded(x);
   return {id:x.id,enrolled:true,issue:!x.expires&&next==='invite',eligible:next!==null,record:r?.kind??null,from:r?.from??null,
     issued:x.issued??null,invited:x.invited,reminded:x.reminded,hold:x.mailHold??null,blocked:x.blocked??null,
     unsubscribed:d.unsubscribed.includes(x.buyer),answered:x.value!==null};
 }
 if(b.op==='drafts'){
   const drafts=[];
   for(const x of d.entries){
     if(x.issued&&!x.invited)continue; // unresolved first send; never re-issue
     const kind=await due(x,now);
     if(kind&&x.format)drafts.push({id:x.id,kind,...templates[x.format][kind]});
   }
   return {drafts};
 }
 const token=(x:Entry)=>digest([x.id,x.orderVersion,x.rev,x.seq].join(':'));
 if(b.op!=='list'){
   demand(b.op==='approve'||b.op==='hold'||b.op==='withdraw',403);
   const x=d.entries.find(e=>e.id===b.id);demand(x&&b.token===token(x),409);demand(x.value?.allowWebsite,403);
   if(b.op==='approve')demand(now<x.expires&&await delivery(x)!==null,403);
   if(b.op==='withdraw'){x.value.allowWebsite=false;x.rev++;}
   x.decision=b.op==='approve'?'approved':'held';x.seq++;await persist();
 }
 const rows=[];
 for(const x of d.entries){if(!x.value)continue;
   const eligible=now<x.expires&&await delivery(x).catch(()=>null)!==null;
   const state=!x.value.allowWebsite?'Private':!eligible?'On hold':x.decision==='held'?'Kept private':x.decision==='approved'?'Approved':'Needs review';
   rows.push({id:x.id,revision:String(x.rev),value:x.value,state,eligible,token:token(x)});
 }
 return rows;
}