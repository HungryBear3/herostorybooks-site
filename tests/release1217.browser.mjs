import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const browser = await chromium.launch({headless:true});
try {
 for(const width of [390,1440]) {
  const context=await browser.newContext({viewport:{width,height:1000}});
  const page=await context.newPage(); const external=[]; const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>{
   const u=new URL(r.request().url());
   if(u.origin!=='http://127.0.0.1:4317'){external.push(u.origin);return r.abort();}
   if(u.pathname.startsWith('/api/')) return r.abort();
   return r.continue();
  });
  await page.goto('http://127.0.0.1:4317/');
  const primary=page.getByRole('link',{name:'Start your Custom Story →',exact:true});
  await primary.scrollIntoViewIfNeeded();
  assert.equal(await primary.getAttribute('href'),'/checkout?format=premium&direction=custom');
  const exposureCount=()=>page.evaluate(()=>window.hsbEvents?.filter(e=>e.event==='story_picker_in_view').length??0);
  await page.waitForTimeout(1300); assert.equal(await exposureCount(),0);
  await page.getByRole('button',{name:'Allow analytics',exact:true}).evaluate(e=>e.click());
  await page.waitForTimeout(400); assert.equal(await exposureCount(),0);
  await page.getByRole('button',{name:'Analytics settings',exact:true}).evaluate(e=>e.click());
  await page.getByRole('button',{name:'Decline',exact:true}).evaluate(e=>e.click());
  await page.waitForTimeout(1200); assert.equal(await exposureCount(),0);
  await page.getByRole('button',{name:'Analytics settings',exact:true}).evaluate(e=>e.click());
  await page.getByRole('button',{name:'Allow analytics',exact:true}).evaluate(e=>e.click());
  await primary.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400); assert.equal(await exposureCount(),0);
  await page.waitForTimeout(900); assert.equal(await exposureCount(),1);
  await page.waitForTimeout(1200); assert.equal(await exposureCount(),1);
  const themes=page.locator('[data-home-story-picker] details');
  assert.equal(await themes.evaluate(e=>e.open),false);
  assert.equal(await themes.locator('a').count(),4);
  await page.locator('[data-home-sample]').click();
  await page.locator('[data-home-sample-page]').waitFor({state:'visible'});
  await page.screenshot({path:`../home-${width}.png`,fullPage:false});
  await primary.click();
  await page.waitForURL('**/checkout?format=premium&direction=custom');
  await page.getByText('Tell us your story',{exact:true}).waitFor();
  assert.equal(await page.locator('textarea').first().getAttribute('placeholder'),'Tell us about a family trip, a bedtime ritual, or a joke only your child gets. What happened, who was there, and what should your child remember?');
  await page.screenshot({path:`../checkout-${width}.png`,fullPage:false});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  console.log(JSON.stringify({width,customCheckout:true,themesCollapsed:true,sampleVisible:true,noExternalRequests:true,pageErrors:errors}));
  await context.close();
 }
}finally{await browser.close();}
