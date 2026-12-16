import {isAdminAuthedFromRequest} from './admin-auth.ts';
import {processReview,Refusal,type Store} from './reader-core.ts';
import {customerHtml,ownerHtml} from './reader-ui.ts';
const cookie='__Secure-hsb-reader';
export async function handle(r:Request,owner:boolean,resolve:()=>Store|null){
 const headers=new Headers({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"});
 const fail=(status:number)=>new Response(null,{status,headers});
 try{
  if(owner&&!isAdminAuthedFromRequest(r))return fail(403);
  const store=resolve();if(!store)return fail(404);
  if(r.method==='GET'){
    headers.set('Content-Type','text/html; charset=utf-8');return new Response(owner?ownerHtml:customerHtml,{headers});
  }
  if(r.method!=='POST'||r.headers.get('origin')!=='https://herostorybooks.com'||r.headers.get('host')!=='herostorybooks.com'||r.headers.get('content-type')!=='application/json')return fail(403);
  const len=Number(r.headers.get('content-length'));if(!Number.isInteger(len)||len<1||len>8192)return fail(413);
  const raw=await r.text();if(Buffer.byteLength(raw)!==len)return fail(400);
  let b;try{b=JSON.parse(raw)}catch{return fail(400)}
  if(!b||typeof b.op!=='string')return fail(400);
  const cookies=(r.headers.get('cookie')||'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookie+'='));
  const exchange=!owner&&b.op==='exchange';
  const key=exchange?b.key:cookies.length===1?cookies[0].slice(cookie.length+1):'';
  const value=await processReview(store,owner,key,b,Date.now());
  if(exchange)headers.set('Set-Cookie',cookie+'='+key+'; Path=/feedback; Secure; HttpOnly; SameSite=Strict; Max-Age=1800');
  return Response.json(value,{headers});
 }catch(e){return fail(e instanceof Refusal?e.status:503)}
}
