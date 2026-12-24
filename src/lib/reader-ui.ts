// Self-contained feedback documents. Route handlers own authentication, cookies,
// authorization, revision checks, suppression and no-store response headers.
export const customerHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; object-src 'none'"><meta name="referrer" content="no-referrer"><script>(()=>{'use strict';
// Capture the capability only in this closure; strip it before any request.
let key=null,invalidLink=false;
if(location.hash){
 const match=/^#key=([0-9a-f]{64})$/.exec(location.hash);
 key=match?match[1]:null;invalidLink=!match;
 try{history.replaceState(null,'',location.pathname+location.search);}catch{key=null;invalidLink=true;}
}
document.addEventListener('DOMContentLoaded',()=>{
const $=id=>document.getElementById(id),form=$('reviewForm'),permission=$('allowWebsite');
let snapshot=null,saved=null,revision=null,busy=false,failed=false;
const current=()=>({rating:Number(form.elements.rating.value),comment:''});
const identity=()=>JSON.stringify(current());
const valid=()=>Number.isInteger(current().rating)&&current().rating>=1&&current().rating<=5;
async function post(data){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
 try{
  const response=await fetch(location.pathname,{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:controller.signal});
  if(!response.ok)throw Error('Request not confirmed');
  return response;
 }finally{clearTimeout(timer);}
}
async function rpc(data){
 const response=await post({...data,revision}),d=await response.json();
 if(!d||typeof d.revision!=='string'||!Object.prototype.hasOwnProperty.call(d,'value'))throw Error('Invalid response');
 if(failed)throw Error('Inactive');
 revision=d.revision;
 if(d.restricted){
   form.hidden=true;$('receipt').hidden=true;document.querySelector('.intro').hidden=true;
   $('lateWithdraw').hidden=d.stopOnly;
   $('privacyNotice').textContent=d.stopOnly?'Stop feedback emails?':'Ratings are closed. You can still withdraw permission or stop feedback emails.';
 }
 if(d.unsubscribed)$('unsubscribeStatus').textContent='Feedback invitations and reminders are turned off.';
 return d.value;
}
function receipt(){
 $('receipt').hidden=!saved;if(!saved){$('payload').textContent='';$('receiptText').textContent='';return;}
 $('payload').textContent=saved.rating+' out of 5';
 $('receiptText').textContent=saved.allowWebsite?'Saved with permission for this exact anonymous preview. Separate owner approval is required; saving does not publish it.':'Saved privately. No website permission.';
}
function render(){
 const v=current();
 $('previewRating').textContent=v.rating?v.rating+' out of 5':'No rating selected';

 permission.disabled=!valid();$('withdraw').hidden=$('withdraw').disabled=!(permission.checked||(saved&&saved.allowWebsite));receipt();
}
function clearPrivate(){key=null;snapshot=null;saved=null;revision=null;form.reset();$('ratingError').hidden=true;render();}
async function enqueue(task){
 if(busy||failed)return;busy=true;form.inert=true;$('clear').disabled=true;$('unsubscribe').disabled=true;form.setAttribute('aria-busy','true');$('status').textContent='Checking saved feedback…';
 try{await task();form.inert=false;$('clear').disabled=false;$('unsubscribe').disabled=false;}
 catch{if(form.hidden)$('privacyNotice').textContent='Not confirmed. Reload to check before trying again.';failed=true;clearPrivate();$('unsubscribeStatus').textContent='';$('status').textContent='Unable to verify your feedback or changes. Nothing will be retried automatically. Reload to check saved feedback and permission; if access has expired, reopen your original feedback link.';}
 finally{busy=false;form.setAttribute('aria-busy','false');}
}
function revoke(){
 return enqueue(async()=>{if(saved&&saved.allowWebsite)saved=await rpc({op:'revoke'});$('status').textContent='Website permission off. Save to update your feedback.';render();});
}
function edited(){
 if(busy||failed)return;permission.checked=false;snapshot=null;$('ratingError').hidden=true;render();
 if(saved&&saved.allowWebsite)void revoke();else $('status').textContent='You have unsaved changes.';
}
form.addEventListener('input',e=>{if(e.target.name==='rating')edited();});
permission.addEventListener('change',()=>{snapshot=permission.checked&&valid()?identity():null;if(!permission.checked)void revoke();render();});
form.addEventListener('submit',e=>{
 e.preventDefault();if(busy||failed)return;
 if(!valid()){$('ratingError').hidden=!!current().rating;if(!current().rating)form.querySelector('[name=rating]').focus();return;}
 const payload={...current(),allowWebsite:permission.checked&&snapshot===identity()};
 void enqueue(async()=>{saved=await rpc({op:'save',payload});$('status').textContent='Feedback saved. Saving does not publish your feedback.';render();});
});
$('withdraw').addEventListener('click',()=>{if(busy||failed)return;permission.checked=false;snapshot=null;void revoke();});
$('clear').textContent='Reset draft (withdraw website permission)';
$('clear').addEventListener('click',()=>{if(busy||failed)return;form.reset();snapshot=null;render();void revoke();});
$('lateWithdraw').onclick=()=>void enqueue(async()=>{
 await rpc({op:'revoke'});$('privacyNotice').textContent='Website permission withdrawn.';
});
$('unsubscribe').addEventListener('click',()=>{
 void enqueue(async()=>{await rpc({op:'unsubscribe'});$('unsubscribeStatus').textContent='Feedback invitations and reminders are turned off.';$('status').textContent='Reminder preference saved. Your feedback and website permission are unchanged.';});
});
// Back/forward cache must not redisplay private data without a fresh request.
window.addEventListener('pagehide',()=>{failed=true;clearPrivate();form.inert=true;$('unsubscribe').disabled=true;});
window.addEventListener('pageshow',event=>{if(event.persisted){$('status').textContent='Reload to securely check your saved feedback.';}});
render();
void enqueue(async()=>{
 if(invalidLink)throw Error('Invalid link');
 if(key){try{await post({op:'exchange',key});}finally{key=null;}}
 saved=await rpc({op:'load'});
 if(saved){form.elements.rating.value=String(saved.rating);permission.checked=saved.allowWebsite;snapshot=saved.allowWebsite?identity():null;}
 $('status').textContent=saved?'Saved rating verified. Changes require a new save.':'No saved rating found. Choose a rating to save.';render();
});
});
})();</script><title>Your book, your honest feedback · Hero Story Books</title><style>
:root{color-scheme:light;--ink:#283a35;--muted:#56655d;--paper:#fffdf7;--green:#294c3f;--line:#d7dbce}*{box-sizing:border-box}body{margin:0;background:#f2f1e8;color:var(--ink);font:16px/1.55 system-ui,-apple-system,sans-serif}header{max-width:1060px;margin:auto;padding:26px 24px;display:flex;justify-content:space-between;align-items:center;gap:16px}.brand{font-family:Georgia,serif;font-size:21px;font-weight:bold}.demo{font-size:11px;letter-spacing:.12em;text-transform:uppercase;border:1px solid #b9c4b8;border-radius:30px;padding:6px 10px;white-space:nowrap}main{max-width:720px;margin:12px auto 52px;padding:0 24px}.intro{text-align:center;padding:8px 0 26px}.eyebrow{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);font-weight:650}h1{font:normal clamp(34px,6vw,48px)/1.12 Georgia,serif;letter-spacing:-.03em;margin:14px 0}p{margin:10px 0}.intro p{color:var(--muted);max-width:480px;margin:16px auto 0}.card{background:var(--paper);border:1px solid var(--line);border-radius:22px;padding:32px;box-shadow:0 12px 38px #283a3508}fieldset{border:0;padding:0;margin:0 0 28px;min-width:0}legend,.field-label{font-weight:650;font-size:18px;display:block;margin-bottom:8px}.hint{font-size:14px;color:var(--muted)}.ratings{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;margin:18px 0 6px}.rating{position:relative}.rating input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}.rating span{display:grid;place-items:center;border:1px solid #b8c4b9;border-radius:12px;min-height:60px;font-size:23px;background:#fff}.rating input:checked+span{background:var(--green);color:white;border-color:var(--green)}.rating input:focus-visible+span{outline:3px solid #95672e;outline-offset:4px}.anchors{display:flex;justify-content:space-between;font-size:12px;color:var(--muted)}textarea{display:block;width:100%;min-height:136px;resize:vertical;border:1px solid #abb9ad;background:#fff;border-radius:12px;padding:14px;font:inherit;color:inherit;margin-top:12px}textarea:focus-visible,button:focus-visible,input[type=checkbox]:focus-visible{outline:3px solid #95672e;outline-offset:4px}.count{text-align:right;font-size:12px;color:var(--muted);margin:6px 0 22px}.preview{border:1px solid var(--line);border-radius:12px;padding:18px;background:#f5f5ec;margin:16px 0}.preview-title{font-size:11px;letter-spacing:.12em;text-transform:uppercase;font-weight:700;color:var(--muted)}#previewRating{font-weight:650;margin-top:10px}#previewComment{white-space:pre-wrap;overflow-wrap:anywhere;font-family:Georgia,serif;font-size:19px}.author{font-size:13px;color:var(--muted);margin-top:12px}.permission{display:flex;align-items:flex-start;gap:12px;font-size:14px;cursor:pointer}.permission input{flex:none;width:21px;height:21px;margin:2px 0;accent-color:var(--green)}.permission strong{display:block;font-size:15px}.privacy{border-top:1px solid var(--line);padding-top:22px;margin-top:24px}.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:22px}button{font:600 15px/1.3 system-ui;min-height:48px;padding:13px 20px;border-radius:10px;border:1px solid var(--green);cursor:pointer;background:var(--green);color:white}button.secondary{background:transparent;color:var(--green)}button:disabled{opacity:.5;cursor:not-allowed}.error{color:#8c2727;font-size:14px;font-weight:600}.status{font-size:14px;margin-top:16px}.notice{font-size:12px;text-align:center;color:var(--muted);margin:20px auto;max-width:510px}#receipt{border-top:1px solid var(--line);margin-top:24px;padding-top:18px}#receipt h2{font:normal 25px Georgia,serif;margin:0 0 8px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:#f2f1e8;padding:14px;border-radius:10px}details summary{cursor:pointer;font-size:13px} [hidden]{display:none!important}@media(max-width:480px){header{padding:20px 18px}.brand{font-size:17px}.demo{font-size:9px;padding:5px 8px}main{padding:0 14px;margin-top:4px}.card{padding:23px 18px;border-radius:18px}.intro{padding:8px 8px 22px}.ratings{gap:8px}.rating span{min-height:56px}.actions button{width:100%}.field-label,legend{font-size:17px}}
header{flex-wrap:wrap}.brand{white-space:nowrap;flex-shrink:0}@media(max-width:420px){header{padding:18px 16px;gap:8px}.brand{font-size:20px}}
</style></head><body><header><div class="brand">Hero Story Books<span aria-hidden="true"> ✦</span></div><div class="demo">Your feedback</div></header><main><section class="intro"><div class="eyebrow">After the last page</div><h1>How was your<br>book experience?</h1><p>The lovely parts. The things we could do better.<br>Your honest feedback is equally welcome.</p></section><section class="card" aria-label="Book feedback"><form id="reviewForm" novalidate inert><fieldset aria-describedby="ratingHint ratingError"><legend>Choose your rating</legend><div class="hint" id="ratingHint">Choose a number from 1 to 5.</div><div class="ratings"><label class="rating"><input type="radio" name="rating" value="1" aria-label="1 out of 5" required><span>1</span></label><label class="rating"><input type="radio" name="rating" value="2" aria-label="2 out of 5"><span>2</span></label><label class="rating"><input type="radio" name="rating" value="3" aria-label="3 out of 5"><span>3</span></label><label class="rating"><input type="radio" name="rating" value="4" aria-label="4 out of 5"><span>4</span></label><label class="rating"><input type="radio" name="rating" value="5" aria-label="5 out of 5"><span>5</span></label></div><div class="anchors"><span>Very disappointed</span><span>Very happy</span></div><p class="error" id="ratingError" hidden>Choose a rating from 1 to 5.</p></fieldset><div class="privacy"><div class="eyebrow">Private by default</div><p class="hint">Every rating is welcome.</p><div class="preview" aria-label="Exact anonymous website preview"><div class="preview-title">Exact anonymous website preview</div><div id="previewRating">No rating selected</div><div class="author">Anonymous · Verified order</div></div><label class="permission"><input id="allowWebsite" type="checkbox" disabled><span><strong>Allow this exact anonymous preview on the website</strong>Optional. Only the rating and label above may appear on our homepage, after owner approval. Editing clears permission.</span></label><p class="hint">You can withdraw permission at any time.</p></div><p id="status" class="status" role="status" aria-live="polite">Loading…</p><div class="actions"><button type="submit">Save feedback</button><button type="button" class="secondary" id="withdraw" disabled>Withdraw website permission</button></div></form><section id="receipt" hidden aria-labelledby="receiptHeading"><h2 id="receiptHeading" tabindex="-1">Thank you for your honest feedback.</h2><p class="hint" id="receiptText"></p><details><summary>View saved details</summary><pre id="payload"></pre></details><button type="button" class="secondary" id="clear">Reset draft</button></section><section class="privacy" aria-label="Feedback reminders"><p id="privacyNotice" role="status"></p><button type="button" class="secondary" id="lateWithdraw" hidden>Withdraw website permission</button><p class="hint">This stops feedback invitations and reminders only. Your order emails, rating and website permission won’t change.</p><button type="button" class="secondary" id="unsubscribe" disabled>Stop feedback emails</button><p id="unsubscribeStatus" class="status" role="status"></p></section></section><p class="notice">Your feedback is private unless you choose website permission.<br>You can withdraw permission or stop feedback reminders independently.</p></main><noscript><p class="notice">JavaScript is required to securely load and save feedback.</p></noscript></body></html>`;

export const ownerHtml = `<!doctype html><html lang="en"><head><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; object-src 'none'"><title>Feedback | Hero Story Books</title><style>
*{box-sizing:border-box}body{margin:auto;max-width:880px;padding:4vw 5%;background:#fbf6ef;color:#38293b;font:16px/1.5 system-ui}header,section,footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}header{border-bottom:1px solid #e6d9cd;padding-bottom:18px;font:bold 20px Georgia}small,span{font:600 13px system-ui;letter-spacing:.02em;color:#705869}h1{font:normal clamp(34px,5vw,52px) Georgia;margin:30px 0 0}article{background:white;padding:22px;border:1px solid #e8dfd7;border-radius:19px;margin:16px auto;box-shadow:0 5px 14px #44332205}blockquote{font:22px/1.45 Georgia;white-space:pre-wrap;overflow-wrap:anywhere;margin:16px 0}button,select{border:1px solid #d9caca;border-radius:24px;font:bold 14px system-ui;padding:12px 17px;color:#572e43;background:white;cursor:pointer}button:first-of-type{background:#62314b;color:white}span{background:#f9ead5;padding:8px 12px;border-radius:20px}span[data-s=Approved]{background:#dcefe5;color:#195c46}span[data-s=Private]{background:#eee}footer{justify-content:flex-start}footer small{margin-right:auto}p{color:#665263}b{color:#86521c}button:focus-visible,select:focus-visible{outline:3px solid #95672e;outline-offset:4px}button:disabled{opacity:.5;cursor:not-allowed}button,select{min-height:44px}#notice{min-height:24px;margin-top:14px}article:focus{outline:2px solid #95672e}@media(max-width:420px){article{padding:18px}footer button{width:100%}select{max-width:100%}}
</style></head><body>
<header>Hero Story Books ✦ <small>OWNER · REVIEW QUEUE</small></header><h1>Reader feedback</h1><p>Review the number and label below. Approval can put the anonymous rating on the homepage when public ratings are enabled. Approval is not confirmation of publication. Apply the same standards to every score.</p><section><select aria-label="Filter reviews"><option>All feedback</option><option>Needs review</option><option>Private</option><option>On hold</option><option>Kept private</option><option value="Approved">Approved for display</option></select><small id=count></small></section><div role=status aria-live="polite" id=notice></div><main></main><noscript><p>JavaScript is required to securely load and moderate feedback.</p></noscript><script>
(()=>{'use strict';
const list=document.querySelector('main'),filter=document.querySelector('select'),note=document.querySelector('#notice');let rows=[],busy=false,failed=false;
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;}
function draw(){
 list.replaceChildren();const shown=rows.filter(r=>!filter.selectedIndex||r.state===filter.value);document.querySelector('#count').textContent=shown.length+' of '+rows.length+' reviews';
 if(!shown.length)add(list,'p',rows.length?'No feedback matches this filter.':'No feedback to review yet.');
 for(const r of shown){
  const card=add(list,'article','');card.id=r.id;card.tabIndex=-1;const top=add(card,'section','');
  add(top,'b',r.value.rating+' out of 5');add(top,'span',r.state==='Approved'?'Approved for display':r.state).dataset.s=r.state;
  add(card,'blockquote','Anonymous · Verified order');const bar=add(card,'footer','');
  add(bar,'small',(r.value.allowWebsite?'Permission granted':'No website permission')+' · v'+r.revision.split(':')[0]);
  if(!r.value.allowWebsite)continue;
  function action(op,label){const button=add(bar,'button',label);button.type='button';button.onclick=()=>{if(op==='withdraw'&&!confirm('Verified withdrawal request? This clears consent and approval.'))return;void send({op,id:r.id,token:r.token});};}
  if(r.eligible&&r.state!=='Approved')action('approve','Approve this version');
  if(r.eligible&&r.state!=='Kept private')action('hold',r.state==='Approved'?'Retract approval':'Keep private');
  action('withdraw','Record customer withdrawal');
 }
}
async function send(body){
 if(busy||failed)return;busy=true;list.inert=true;filter.disabled=true;list.setAttribute('aria-busy','true');note.textContent=body.op==='list'?'Loading feedback…':'Saving decision…';
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
 try{
  const res=await fetch(location.pathname,{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
  if(!res.ok)throw Error('Request not confirmed');const data=await res.json();if(failed)return;if(!Array.isArray(data))throw Error('Invalid response');
  rows=data;draw();note.textContent=body.op==='list'?'':'Decision saved. Eligible approved ratings may appear when public ratings are enabled.';list.inert=false;filter.disabled=false;
  if(body.op!=='list'){const card=document.getElementById(body.id);if(card)card.focus();else filter.focus();}
 }catch{failed=true;rows=[];list.replaceChildren();document.querySelector('#count').textContent='';note.textContent='Feedback or decision could not be verified. Nothing will be retried automatically. Reload to check the latest version before deciding again.';}
 finally{clearTimeout(timer);busy=false;list.setAttribute('aria-busy','false');}
}
window.addEventListener('pagehide',()=>{failed=true;rows=[];list.replaceChildren();document.querySelector('#count').textContent='';filter.disabled=true;});
window.addEventListener('pageshow',event=>{if(event.persisted)note.textContent='Reload to securely check the latest feedback.';});
const panel=document.createElement('details');list.before(panel);
add(panel,'summary','Confirmed deliveries & follow-up drafts');
add(panel,'p','Enter only verified final delivery dates in your local time. Print orders require both the PDF and all physical copies. This does not send email.');
const form=add(panel,'form','');
function field(text,type,required=false){const label=add(form,'label',text+' ');label.style.display='block';label.style.margin='14px 0';const input=add(label,'input','');input.type=type;input.required=required;input.style.cssText='max-width:100%;padding:8px;font:inherit';return input;}
const id=field('Order ID','text',true),digital=field('Final PDF received','datetime-local',true),physical=field('Print copies received','datetime-local'),contact=field('I verified the intended adult received the completed order, contact is permitted, and no dispute, refund, reprint, revision, gift or other hold is open.','checkbox',true);
add(form,'button','Record delivery').type='submit';const show=add(panel,'button','Check due drafts'),result=add(panel,'div','');result.setAttribute('role','status');
async function update(body){if(busy||failed)return;busy=true;panel.inert=true;list.inert=true;result.replaceChildren();if(body.op!=='drafts')ops.replaceChildren();try{
 const res=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!res.ok)throw Error();const data=await res.json();if(failed)return;
 if(body.op==='enroll'){form.reset();add(result,'p','Delivery recorded. No email sent.');}
 else if(body.op==='suspend'){wipe();add(result,'p','Hold recorded. Reload to refresh decisions.');list.replaceChildren();rows=[];filter.disabled=true;failed=true;}
 else if(body.op==='record'){add(result,'p','Outcome recorded. No email sent.');}
 else{add(result,'p',data.drafts.length+' due · draft only. Check sent mail before using any reminder. An unrecorded reminder may already have been sent.');for(const d of data.drafts){add(result,'b',d.id+' · '+d.subject);add(result,'p',d.text).style.whiteSpace='pre-line';}}
 }catch{add(result,'p','Not confirmed. Check the order, dates and existing enrollment before trying again.');}finally{busy=false;panel.inert=failed;list.inert=failed;}}
form.onsubmit=e=>{e.preventDefault();void update({op:'enroll',id:id.value.trim(),digital:Date.parse(digital.value),physical:physical.value?Date.parse(physical.value):null,contact:contact.checked,recent:false});};
const hold=add(panel,'select','');hold.setAttribute('aria-label','Hold reason');
for(const [value,label] of [['','Select hold reason'],['service','Order needs attention'],['dispute','Dispute or non-receipt'],['privacy','Privacy concern'],['duplicate','Possible duplicate'],['wrong_recipient','Wrong recipient — invalidate links and stop emails']])add(hold,'option',label).value=value;
add(panel,'button','Place hold').onclick=()=>{if(id.value.trim()&&hold.value&&confirm('Suspend feedback for this order? This cannot be undone here.'))void update({op:'suspend',id:id.value.trim(),reason:hold.value});};
show.onclick=()=>void update({op:'drafts'});window.addEventListener('pagehide',()=>{form.reset();result.replaceChildren();panel.inert=true;});
// Link issue and manual send outcomes. Links live only in the visible page text.
const follow=add(panel,'div','');add(follow,'h2','Links and send outcomes');
add(follow,'p','Uses the order ID above. Nothing here sends email or retries. Check due drafts first, then check the order status, issue links, send by hand and record what happened.');
const checkButton=add(follow,'button','Check order status'),openButton=add(follow,'button','List unrecorded sends'),say=add(follow,'p',''),links=add(follow,'div',''),ops=add(follow,'div','');
say.setAttribute('role','status');
function wipe(){links.replaceChildren();}
function conceal(){if(!links.childNodes.length)return;wipe();say.textContent='Links cleared because they were hidden. They cannot be shown again. Check order status to record the outcome.';}
async function operate(body,done){
 if(busy)return;
 if(failed){say.textContent='Reload this page before continuing.';return;}
 if(links.childNodes.length){say.textContent='Copy both links, then choose Hide links before continuing.';return;}
 busy=true;panel.inert=true;list.inert=true;ops.replaceChildren();say.textContent='Working, please wait.';
 try{
  const res=await fetch(location.pathname,{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  if(res.status===403&&!failed){say.textContent='Request refused. Check the order status and the actual send time. Nothing was retried.';return;}
  if(!res.ok)throw Error();const data=await res.json();if(failed)return;done(data);
 }catch{
  if(failed)return;wipe();ops.replaceChildren();
  say.textContent=body.op==='status'?'Status could not be verified. Nothing was changed. Check the order ID.':'Not confirmed. The change may or may not have been saved, and nothing was retried. Check order status before doing anything else.'+(body.op==='issue'?' If links were issued, they cannot be shown again.':'');
 }finally{busy=false;panel.inert=failed;list.inert=failed;}
}
function look(orderId){
 if(!orderId){say.textContent='Enter an order ID above.';return;}
 void operate({op:'status',id:orderId},s=>showStatus(s,orderId));
}
function issueLinks(orderId){
 if(!confirm('Issue the only links for '+orderId+'? They are shown once and cannot be recovered or replaced. Have the draft ready and copy both links before leaving this tab. No email is sent.'))return;
 void operate({op:'issue',id:orderId},data=>{
  const shape=new RegExp('^/feedback#key=[0-9a-f]{64}$');
  if(!data||!shape.test(data.path)||!shape.test(data.stopPath)||data.path===data.stopPath)throw Error();
  if(document.hidden||!panel.open){say.textContent='Links were issued for '+orderId+' while this page was hidden, so they were not shown and cannot be recovered. Check order status to record that nothing was sent.';return;}
  add(links,'p','For '+orderId+' only. Select and copy both lines together now. They are cleared when you leave this tab. Do not open them yourself.');
  const box=add(links,'div','');box.style.cssText='user-select:all;overflow-wrap:anywhere;font-family:monospace;padding:12px;border:1px solid #d9caca';
  add(box,'div','feedback_link: '+location.origin+data.path);add(box,'div','opt_out_link: '+location.origin+data.stopPath);
  add(links,'button','Hide links').onclick=()=>{wipe();say.textContent='Links hidden. After sending by hand, check order status to record the outcome.';};
  say.textContent='Links issued. No email sent. Keep the sent invitation: a reminder must reuse these same links.';
 });
}
function showStatus(s,orderId){
 if(!s||s.id!==orderId||typeof s.enrolled!=='boolean')throw Error();
 say.textContent='Status checked for '+orderId+'.';
 if(!s.enrolled){add(ops,'p','This order is not enrolled. Record its delivery first.');return;}
 const time=n=>new Date(n).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'medium'});
 add(ops,'p',s.issued?'Links issued '+time(s.issued)+'. They cannot be shown again.':'No links issued.');
 if(s.invited)add(ops,'p','Invitation recorded as sent '+time(s.invited)+'.');
 if(s.reminded)add(ops,'p','The one reminder is recorded as sent.');
 if(s.hold)add(ops,'p',(s.invited?'Reminder':'Invitation')+' outcome recorded as '+s.hold+'. Follow-up has stopped. Do not send again.');
 if(s.blocked)add(ops,'p','Order hold: '+s.blocked.replace('_',' ')+'.');
 if(s.unsubscribed)add(ops,'p','This customer turned off feedback emails.');
 if(s.answered)add(ops,'p','A rating has already been saved.');
 if(s.issue)add(ops,'button','Issue links once').onclick=()=>issueLinks(orderId);
 if(!s.record){if(!s.issue)add(ops,'p','No link or outcome action is available now.');return;}
 add(ops,'p',s.record==='invite'?'The invitation outcome is not recorded. It may already have been sent. Check your sent mail first and never send it twice.':'No reminder outcome is recorded. A reminder may already have been sent. Check your sent mail first and never send it twice. A reminder must reuse the links in the original invitation.');
 if(!s.eligible)add(ops,'p','Do not send now: this order is not currently eligible for follow-up.');
 const outcome=add(ops,'select','');outcome.setAttribute('aria-label','Send outcome');
 for(const [value,label] of [['','Select what happened'],['confirmed','Confirmed sent by hand'],['failed','Failed or never sent (stops follow-up)'],['unknown','Unknown (stops follow-up)']])add(outcome,'option',label).value=value;
 const label=add(ops,'label','Actual time sent, only if confirmed '),when=add(label,'input','');label.style.cssText='display:block;margin:14px 0';when.type='datetime-local';when.step='1';when.setAttribute('aria-label','Time sent');
 add(ops,'button','Record '+(s.record==='invite'?'invitation':'reminder')+' outcome').onclick=()=>{
  const value=outcome.value,body={op:'record',id:orderId,kind:s.record,outcome:value};
  if(!value){say.textContent='Select what happened first.';return;}
  if(value==='confirmed'){
   body.at=Date.parse(when.value);
   if(!(body.at>=s.from&&body.at<=Date.now())){say.textContent='Enter the actual time sent, including seconds, between '+time(s.from)+' and now.';return;}
  }
  if(!confirm(value==='confirmed'?'Record that you sent this '+s.record+' by hand to the intended customer at '+time(body.at)+'? This cannot be undone here.':'Record the '+s.record+' outcome as '+value+'? This permanently stops follow-up for '+orderId+' here.'))return;
  void operate(body,data=>{if(!data||data.ok!==true)throw Error();say.textContent='Outcome recorded for '+orderId+'. No email sent.';});
 };
}
checkButton.onclick=()=>look(id.value.trim());
openButton.onclick=()=>void operate({op:'status'},data=>{
 if(!data||!Array.isArray(data.open))throw Error();
 say.textContent=data.open.length?'These orders may have an unrecorded send. Choose one to check it.':'No unrecorded sends found.';
 for(const item of data.open)add(ops,'button',item.id+' ('+item.kind+')').onclick=()=>{id.value=item.id;look(item.id);};
});
id.addEventListener('input',()=>{ops.replaceChildren();});
panel.addEventListener('toggle',()=>{if(!panel.open)conceal();});
document.addEventListener('visibilitychange',()=>{if(document.hidden)conceal();});
window.addEventListener('pagehide',()=>{wipe();ops.replaceChildren();say.textContent='';});
filter.onchange=draw;void send({op:'list'});
})();
</script></body></html>`;
