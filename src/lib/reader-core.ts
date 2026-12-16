import {createHash,randomBytes} from 'node:crypto';
import type {VersionedOrder} from './orders.ts';
import {deliveryAt,followup} from './reader-delivery.ts';

type Review={rating:number;comment:string;allowWebsite:boolean};
type Entry={id:string;orderVersion:string;buyer:string;digital:number|null;physical:number|null;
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
 for(const x of d.entries)demand(validId(x.id)&&[x.access,x.buyer,x.orderVersion].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))&&[x.rev,x.seq,x.expires].every(n=>Number.isSafeInteger(n)&&n>=0)&&[x.contact,x.reminded,x.recent].every(v=>typeof v==='boolean')&&[x.digital,x.physical,x.invited].every(n=>n===null||Number.isSafeInteger(n)&&n>0)&&['pending','approved','held'].includes(x.decision)&&(x.value===null||validReview(x.value))&&(x.decision!=='approved'||x.value?.allowWebsite===true),503);
}
export async function processReview(store:Store,owner:boolean,key:string,b:Record<string,unknown>,now:number){
 demand(b&&typeof b==='object'&&!Array.isArray(b));
 const {data:d,etag}=await store.read();validate(d);
 const persist=async()=>{validate(d);await store.write(d,etag)};
 const version=(x:Entry)=>x.access.slice(0,20)+':'+x.rev;
 const receipt=(x:Entry)=>({revision:version(x),value:x.value,unsubscribed:d.unsubscribed.includes(x.buyer)});
 async function delivery(x:Entry){
   const v=await store.order(x.id);
   if(!v||v.order.id!==x.id||digest(v.version)!==x.orderVersion||digest(v.order.email.trim().toLowerCase())!==x.buyer)return null;
   return deliveryAt(v.order,now,{digital:x.digital??undefined,physical:x.physical??undefined});
 }
 if(!owner){
   demand(typeof key==='string'&&/^[a-f0-9]{64}$/.test(key),403);
   const x=d.entries.find(e=>e.access===digest(key));demand(x&&now<x.expires,403);
   if(b.op==='exchange')return {ok:true};
   if(b.op==='load')return receipt(x);
   demand(b.revision===version(x),409);
   if(b.op==='unsubscribe'){
     if(!d.unsubscribed.includes(x.buyer))d.unsubscribed.push(x.buyer);
   }else if(b.op==='revoke'){
     if(x.value)x.value.allowWebsite=false;x.rev++;x.decision='pending';
   }else{
     demand(b.op==='save',403);const value=b.payload as Review;demand(validReview(value));
     demand(await delivery(x)!==null,403);
     x.value=value;x.rev++;x.decision='pending';
   }
   await persist();return receipt(x);
 }
 if(b.op==='enroll'){
   const id=String(b.id);demand(validId(id)&&b.contact===true&&typeof b.recent==='boolean');
   demand(!d.entries.some(x=>x.id===id)&&d.entries.length<250,409);
   const v=await store.order(id);demand(v&&v.order.id===id&&v.order.email?.trim()&&v.version,403);
   const buyer=digest(v.order.email.trim().toLowerCase());demand(!d.unsubscribed.includes(buyer),403);
   const date=(n:unknown)=>{if(n===null)return null;demand(typeof n==='number'&&Number.isSafeInteger(n)&&n>0&&n<=now);return n};
   const x:Entry={id,buyer,digital:date(b.digital),physical:date(b.physical),orderVersion:digest(v.version),contact:true,recent:b.recent,access:digest(randomBytes(32).toString('hex')),expires:0,rev:0,seq:0,value:null,decision:'pending',invited:null,reminded:false};
   const at=await delivery(x);demand(at!==null&&at<=now&&(at>=d.anchor||x.recent&&at>=d.anchor-30*day),403);
   d.entries.push(x);await persist();return {ok:true};
 }
 if(b.op==='issue'){
   // First issue only: a replacement must never invalidate an existing withdrawal link.
   const x=d.entries.find(e=>e.id===b.id);demand(x&&!x.expires&&!x.value,409);
   demand(!d.unsubscribed.includes(x.buyer)&&x.contact,403);
   const kind=followup({delivery:await delivery(x),now,anchor:d.anchor,recent:x.recent,contact:x.contact,suppressed:false,reviewed:false,invited:x.invited,reminded:x.reminded});
   demand(kind==='invite',403);
   const secret=randomBytes(32).toString('hex');x.access=digest(secret);x.expires=now+90*day;
   await persist();return {path:'/feedback#key='+secret};
 }
 if(b.op==='drafts'){
   const drafts=[];
   for(const x of d.entries){
     if(x.value||d.unsubscribed.includes(x.buyer)||!x.contact)continue;
     const kind=followup({delivery:await delivery(x),now,anchor:d.anchor,recent:x.recent,contact:x.contact,suppressed:false,reviewed:false,invited:x.invited,reminded:x.reminded});
     if(kind)drafts.push({id:x.id,kind,subject:kind==='invite'?'How was your Hero Story Books experience?':'An optional reminder about your book',text:'We welcome every rating. Share what worked or what we could improve. Your feedback is private unless you give separate permission. Please leave out names and personal details. You can opt out of review requests at any time.'});
   }
   return {drafts};
 }
 const token=(x:Entry)=>digest([x.id,x.orderVersion,x.rev,x.seq].join(':'));
 if(b.op!=='list'){
   demand(b.op==='approve'||b.op==='hold',403);
   const x=d.entries.find(e=>e.id===b.id);demand(x&&b.token===token(x),409);demand(x.value?.allowWebsite,403);
   if(b.op==='approve')demand(await delivery(x)!==null,403);
   x.decision=b.op==='approve'?'approved':'held';x.seq++;await persist();
 }
 const rows=[];
 for(const x of d.entries){if(!x.value)continue;
   const state=!x.value.allowWebsite?'Private':x.decision==='held'?'Kept private':x.decision==='approved'&&await delivery(x)!==null?'Approved':'Needs review';
   rows.push({id:x.id,revision:String(x.rev),value:x.value,state,token:token(x)});
 }
 return rows;
}
