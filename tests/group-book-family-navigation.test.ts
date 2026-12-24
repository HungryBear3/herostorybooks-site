import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
async function render(unavailable: boolean) {
  const file = 'src/app/group-book/family/page.tsx';
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {fileName:file,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports: Record<string, any> = {};
  let reads = 0;
  new Function('exports','require',code)(exports, (name: string) => {
    if(name === 'next/headers') return { cookies:async()=>({get:()=>({value:'synthetic-invite'})}) };
    if(name === 'next/navigation') return {redirect:()=>{throw new Error('unexpected redirect');}};
    if(name === '@/components/family-review/atoms') return {Wordmark:()=>null};
    if(name === '@/lib/group-book/session') return {GROUP_BOOK_ACCESS_COOKIE:'synthetic-cookie'};
    if(name === '@/lib/group-book/retention') return {groupBookPhotoAvailability:async()=>({state:'unknown'})};
    if(name === './withdraw-button') return {default:()=>null};
    if(name === '@/lib/group-book/store') return {loadOwnFamilySubmission:async()=>{
      reads++;
      if(unavailable) throw new Error('synthetic storage unavailable');
      return {state:'found',submission:{consent:{version:'group-book-v1'},cohort:{id:'synthetic',label:'Synthetic book'},child:{firstName:'Fixture',ageRange:'5-6'},photos:[],effectiveOmitFromProofAndPrint:false,effectiveStatus:'received'}};
    }};
    return require(name);
  });
  const html = renderToStaticMarkup(await exports.default());
  assert.equal(reads,1,'navigation adds no extra storage work');
  return html;
}

for(const unavailable of [false,true]) test(`family view offers invite navigation without enabling intake (storage unavailable: ${unavailable})`,async()=>{
  const html = await render(unavailable);
  assert.match(html, /href="\/group-book"[^>]*>Return to private invite entry<\/a>/);
  assert.doesNotMatch(html, /signed out|session cleared/i);
  if(unavailable) {
    assert.match(html, /href="\/group-book\/family"[^>]*>Check status again<\/a>/);
    assert.doesNotMatch(html,/Synthetic book|Fixture/);
  } else {
    assert.match(html,/Your family/);
    assert.match(html,/does not create a payment/);
  }
});
