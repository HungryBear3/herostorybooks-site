import test from 'node:test';
import ts from 'typescript';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkoutDraftHasSavedContent,resolveEntryFormatPreference,resolveEntryPrefill} from '../src/lib/checkout-format-receipt.ts';
import {sanitizeLandingPath} from '../src/lib/attribution-contract.ts';
import {APPROVED_PUBLIC_ROUTE_TEMPLATES} from '../src/lib/analytics-event-contract.ts';
test('real checkout prefill keeps a saved story and only selects custom on fresh trip entry',()=>{
 const src=readFileSync('src/app/checkout/checkout-form.tsx','utf8');
 const extract=(a:string,b:string)=>{const start=src.indexOf(a),end=src.indexOf(b,start);assert.ok(start>=0&&end>start);return src.slice(start,end)};
 const js=ts.transpile(extract('const CUSTOM_STORY_THEME_ID','const THEMES =')+extract('const DIRECTION_TO_THEME','const LESSONS =')+extract('const saved = loadProgress();','  }, []);'),{target:ts.ScriptTarget.ES2022});
 function enter(search:string,saved:object|null){let form:any;runInNewContext(js,{window:{location:{search}},URLSearchParams,loadProgress:()=>saved,readNamePreviewHandoff:()=>null,sanitizeChildNameParam:()=>'',normalizeBookFormat:(x:string)=>x,normalizeSavedFamilyCharacters:()=>[],setShowRecovery:()=>{},setFormatEntry:()=>{},checkoutDraftHasSavedContent,resolveEntryFormatPreference,resolveEntryPrefill,entryThemeRef:{current:''},setEntryReady:(ready:boolean)=>assert.equal(ready,true),setForm:(fn:any)=>{form=fn({theme:''})}});return form}
 const q='?format=premium&direction=trip';assert.equal(enter(q,null).theme,'custom-voice-story');assert.equal(enter(q,null).bookFormat,'premium');
 assert.equal(enter(q,{theme:'ocean-dreams',bookFormat:'premium'}).theme,'ocean-dreams');assert.equal(enter('?format=digital&direction=trip-private',null).theme,'');
 assert.equal(enter('?format=digital&direction=space',null).theme,'space-voyager');
});
test('trip attribution is exact and drops personal markers',()=>{
 assert.equal(sanitizeLandingPath('/trip'),'\/trip');
 assert.ok(APPROVED_PUBLIC_ROUTE_TEMPLATES.includes('/trip'));
 assert.equal(sanitizeLandingPath('/trip/private-person'),'/(other)');
 assert.equal(sanitizeLandingPath('/trip?email=private-person#token'),'/trip');
});
test('both trip links start with the hardcover, with no personal parameters',()=>{
 const page=readFileSync('src/app/trip/page.tsx','utf8');
 const links=[...page.matchAll(/href="(\/checkout[^" ]+)"/g)];assert.equal(links.length,2);
 for(const [,url] of links) assert.deepEqual(Object.fromEntries(new URL(url,'https://example.invalid').searchParams),{format:'premium',direction:'trip'});
 for(const text of ['Hardcover $64','Softcover $39','Digital PDF $19'])assert.ok(page.includes(text));
});