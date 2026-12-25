import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {customerHtml} from '../src/lib/reader-ui.ts';

// QUALIFICATION: offline and synthetic only.
// - CSS tests read declarations from the shipped source. They do NOT compute a
//   cascade, layout, rendered width or browser fit.
// - Markup tests check source semantics. They are NOT accessibility certification.
// - Component tests run the shipped script unmodified against a small inert DOM
//   and a transport-only fetch adapter. They make NO backend, consent-storage or
//   authorization claim; reader-form-integration.test.ts covers durable behaviour.

// ---- CSS source contracts ----
type Rule = {media: string; selectors: string[]; decls: Record<string, string>};
function parseCss(css: string, media = ''): Rule[] {
  const pattern = /@media([^{]+)\{((?:[^{}]+\{[^{}]*\})*)\s*\}|([^{}]+)\{([^{}]*)\}/g;
  return [...css.matchAll(pattern)].flatMap(([, query, nested, selector, body]) => {
    if (query) return parseCss(nested, query.trim());
    const pairs = body.split(';').filter(d => d.trim()).map(d => {
      const colon = d.indexOf(':');
      return [d.slice(0, colon).trim(), d.slice(colon + 1).trim()];
    });
    return [{media, selectors: selector.split(',').map(s => s.trim()), decls: Object.fromEntries(pairs)}];
  });
}
const RULES = parseCss(/<style>([^]*?)<\/style>/.exec(customerHtml)![1]);
const NARROW = '(max-width:480px)';
// Exact selector within one media scope, merged in source order (not a cascade).
const declared = (selector: string, media = ''): Record<string, string> =>
  Object.assign({}, ...RULES.filter(r => r.media === media && r.selectors.includes(selector)).map(r => r.decls));
// Every value given to one property by an exact selector, in any scope.
const values = (selector: string, prop: string) =>
  RULES.filter(r => r.selectors.includes(selector) && prop in r.decls).map(r => r.decls[prop]);

test('CSS source: zoomable device-width viewport and a narrow breakpoint', () => {
  const viewport = /<meta name="viewport" content="([^"]+)">/.exec(customerHtml)![1];
  assert.deepEqual(viewport.split(',').map(s => s.trim()).sort(), ['initial-scale=1', 'width=device-width']);
  assert.equal(declared('*')['box-sizing'], 'border-box');
  assert.ok(RULES.some(r => r.media === NARROW));
  assert.equal(declared('.actions button', NARROW).width, '100%');
  assert.equal(declared('[hidden]').display, 'none!important');
});

test('CSS source: header and actions declare wrapping in every scope', () => {
  for (const selector of ['header', '.actions']) {
    assert.equal(declared(selector).display, 'flex', selector);
    assert.deepEqual(values(selector, 'flex-wrap'), ['wrap'], selector);
  }
});

test('CSS source: five equal rating tracks and minimum target heights', () => {
  assert.equal(declared('.ratings').display, 'grid');
  assert.deepEqual(values('.ratings', 'grid-template-columns'), ['repeat(5,1fr)']);
  // The transparent native radio is declared to cover its visible tile.
  const input = declared('.rating input');
  assert.deepEqual([input.position, input.width, input.height], ['absolute', '100%', '100%']);
  for (const selector of ['.rating span', 'button']) {
    const heights = values(selector, 'min-height');
    assert.ok(heights.length, selector);
    for (const height of heights) {
      assert.match(height, /^[0-9]+px$/);
      assert.ok(parseInt(height, 10) >= 44, selector + ' ' + height);
    }
  }
});

test('CSS source: keyboard focus outlines are declared and never removed', () => {
  for (const selector of ['.rating input:focus-visible+span', 'button:focus-visible', 'input[type=checkbox]:focus-visible']) {
    const outlines = values(selector, 'outline');
    assert.ok(outlines.length, selector);
    for (const outline of outlines) assert.match(outline, /^[2-9]px solid #[0-9a-f]{6}$/);
  }
  for (const rule of RULES) assert.doesNotMatch(rule.decls.outline ?? '', /^(?:none|0)/);
});

// ---- Inert DOM seeded from shipped markup ----
class El {
  tag: string;
  attrs: Record<string, string>;
  parent: El | null;
  kids: (El | string)[] = [];
  handlers: Record<string, ((event: any) => void)[]> = {};
  focusCount = 0;
  name: string;
  value: string;
  hidden: boolean;
  inert: boolean;
  disabled: boolean;
  checked: boolean;
  constructor(tag: string, attrs: Record<string, string> = {}, parent: El | null = null) {
    this.tag = tag;
    this.attrs = attrs;
    this.parent = parent;
    this.name = attrs.name ?? '';
    this.value = attrs.value ?? '';
    this.hidden = 'hidden' in attrs;
    this.inert = 'inert' in attrs;
    this.disabled = 'disabled' in attrs;
    this.checked = 'checked' in attrs;
  }
  get textContent(): string { return this.kids.map(k => typeof k === 'string' ? k : k.textContent).join(''); }
  set textContent(text: string) { this.kids = [text]; }
  all(): El[] { return this.kids.flatMap(k => typeof k === 'string' ? [] : [k, ...k.all()]); }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  addEventListener(type: string, fn: (event: any) => void) { (this.handlers[type] ??= []).push(fn); }
  fire(type: string, event: object = {}) { for (const fn of this.handlers[type] ?? []) fn({preventDefault() {}, target: this, ...event}); }
  focus() { this.focusCount++; }
  // User-like helpers call this first; raw fire() deliberately bypasses it.
  assertUsable() {
    assert.equal(this.disabled, false, 'control is disabled');
    for (let el: El | null = this; el; el = el.parent) assert.ok(!el.hidden && !el.inert, 'control is hidden or inert');
  }
}

function parseBody() {
  const root = new El('root');
  let at = root;
  const end = '</body>';
  const source = customerHtml.slice(customerHtml.indexOf('<body>'), customerHtml.lastIndexOf(end) + end.length);
  for (const [, close, tag, raw, text] of source.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/g)) {
    if (text !== undefined) { at.kids.push(text); continue; }
    if (close) { assert.equal(at.tag, tag, 'balanced shipped markup'); at = at.parent!; continue; }
    const attrs = Object.fromEntries([...raw.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)].map(m => [m[1], m[2] ?? '']));
    const el = new El(tag, attrs, at);
    at.kids.push(el);
    if (tag !== 'input' && tag !== 'br') at = el;
  }
  assert.ok(at === root, 'balanced shipped markup');
  const all = root.all();
  const byId = (id: string) => {
    const found = all.filter(el => el.attrs.id === id);
    assert.equal(found.length, 1, 'unique id ' + id);
    return found[0];
  };
  return {root, all, byId, radios: all.filter(el => el.attrs.type === 'radio')};
}

test('markup source: rating group has a legend, description and five labelled radios', () => {
  const {all, byId, radios} = parseBody();
  const fieldsets = all.filter(el => el.tag === 'fieldset');
  assert.equal(fieldsets.length, 1);
  const legend = fieldsets[0].kids[0] as El;
  assert.equal(legend.tag, 'legend');
  assert.equal(legend.textContent, 'Choose your rating');
  const described = fieldsets[0].attrs['aria-describedby'].split(' ');
  assert.deepEqual(described, ['ratingHint', 'ratingError']);
  for (const id of described) assert.ok(byId(id).textContent.trim());
  assert.deepEqual(radios.map(r => r.value), ['1', '2', '3', '4', '5']);
  for (const radio of radios) {
    assert.ok(fieldsets[0].all().includes(radio));
    assert.equal(radio.name, 'rating');
    assert.equal(radio.attrs['aria-label'], radio.value + ' out of 5');
    assert.equal(radio.parent!.tag, 'label');
    assert.equal(radio.parent!.parent!.attrs.class, 'ratings');
    // The adjacent tile is what the focus and checked selectors style.
    const [first, tile] = radio.parent!.kids as El[];
    assert.ok(first === radio);
    assert.equal(tile.tag, 'span');
    assert.equal(tile.textContent, radio.value);
  }
});

test('markup source: permission is optional and separate; defaults are inert and unchecked', () => {
  const {all, byId, radios} = parseBody();
  const boxes = all.filter(el => el.attrs.type === 'checkbox');
  assert.equal(boxes.length, 1);
  const box = byId('allowWebsite');
  assert.ok(boxes[0] === box);
  assert.equal(box.parent!.tag, 'label');
  assert.match(box.parent!.textContent, /Allow this exact anonymous preview on the website.*Optional\./);
  assert.equal('required' in box.attrs, false);
  assert.ok(!all.find(el => el.tag === 'fieldset')!.all().includes(box));
  for (const input of [...radios, box]) assert.equal(input.checked, false);
  assert.equal(byId('reviewForm').inert, true);
  for (const id of ['allowWebsite', 'withdraw', 'unsubscribe']) assert.equal(byId(id).disabled, true, id);
  for (const id of ['ratingError', 'receipt', 'lateWithdraw']) assert.equal(byId(id).hidden, true, id);
  for (const id of ['status', 'privacyNotice', 'unsubscribeStatus']) assert.equal(byId(id).attrs.role, 'status', id);
  assert.equal(byId('status').attrs['aria-live'], 'polite');
});

// ---- Shipped script with a transport-only adapter ----
type Value = {rating: number; comment: string; allowWebsite: boolean};
type Reply = (signal: AbortSignal) => Promise<any>;
const value = (rating: number, allowWebsite: boolean): Value => ({rating, comment: '', allowWebsite});
const ok = (revision: string, saved: Value | null): Reply => async () => ({ok: true, json: async () => ({revision, value: saved})});
function gate(reply: Reply) {
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {release: () => release(), reply: (async signal => { await wait; return reply(signal); }) as Reply};
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const LOAD = {op: 'load', revision: null};

async function mount(saved: Value | null) {
  const {root, all, byId, radios} = parseBody();
  const form = Object.assign(byId('reviewForm'), {
    elements: {rating: {
      get value() { return radios.find(r => r.checked)?.value ?? ''; },
      set value(next: string) { for (const r of radios) r.checked = r.value === next; },
    }},
    reset() { for (const el of all) if (el.tag === 'input') el.checked = 'checked' in el.attrs; },
    querySelector(selector: string) { assert.equal(selector, '[name=rating]'); return radios[0]; },
  });
  const document = Object.assign(root, {
    getElementById: byId,
    querySelector(selector: string) { assert.equal(selector, '.intro'); return all.find(el => el.attrs.class === 'intro'); },
  });
  const calls: {url: string; options: any}[] = [];
  const replies: Reply[] = [ok('r1', saved)];
  // Timers are held, never scheduled, so nothing can outlive a test.
  const timers = new Map<number, {fn: () => void; delay: number}>();
  let timerId = 0;
  const scripts = [...customerHtml.matchAll(/<script>([^]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  vm.runInNewContext(scripts[0][1], {
    document, window: new El('window'), AbortController,
    location: {hash: '', pathname: '/feedback', search: ''}, history: {replaceState() {}},
    setTimeout(fn: () => void, delay: number) { timers.set(++timerId, {fn, delay}); return timerId; },
    clearTimeout(id: number) { timers.delete(id); },
    fetch(url: string, options: any) {
      calls.push({url, options});
      const reply = replies.shift();
      return reply ? reply(options.signal) : Promise.reject(Error('unplanned synthetic request'));
    },
  });
  document.fire('DOMContentLoaded');
  await flush();
  const page = {
    byId, form, radios, replies, timers,
    async choose(rating: number) {
      radios[rating - 1].assertUsable();
      form.elements.rating.value = String(rating);
      form.fire('input', {target: radios[rating - 1]});
      await flush();
    },
    async allow(checked: boolean) {
      const box = byId('allowWebsite');
      box.assertUsable();
      box.checked = checked;
      form.fire('input', {target: box}); // native checkbox input events bubble
      box.fire('change');
      await flush();
    },
    async press(id: string) { byId(id).assertUsable(); byId(id).fire('click'); await flush(); },
    async submit() {
      all.find(el => el.attrs.type === 'submit')!.assertUsable();
      form.fire('submit');
      await flush();
    },
    // Bypass native inert/disabled protection to exercise the script's guards.
    async forceAll() {
      form.fire('submit');
      for (const id of ['withdraw', 'clear', 'unsubscribe']) byId(id).fire('click');
      form.fire('input', {target: radios[0]});
      await flush();
    },
    // Exact bodies and envelopes; pending is the number of unfinished requests.
    expectSent(bodies: object[], pending = 0) {
      assert.deepEqual(calls.map(c => JSON.parse(c.options.body)), bodies);
      for (const {url, options} of calls) {
        const {body, headers, signal, ...envelope} = options;
        assert.equal(url, '/feedback');
        assert.equal(typeof body, 'string');
        assert.ok(signal instanceof AbortSignal);
        assert.deepEqual({...headers}, {'Content-Type': 'application/json'});
        assert.deepEqual(envelope, {method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer'});
      }
      assert.deepEqual([...timers.values()].map(timer => timer.delay), Array(pending).fill(20000));
    },
  };
  page.expectSent([LOAD]);
  assert.equal(form.inert, false);
  return page;
}

test('component: missing rating shows the error and focuses the first radio', async () => {
  const p = await mount(null);
  assert.equal(p.byId('ratingError').hidden, true);
  await p.submit();
  assert.equal(p.byId('ratingError').hidden, false);
  assert.deepEqual(p.radios.map(r => r.focusCount), [1, 0, 0, 0, 0]);
  await p.choose(3);
  assert.equal(p.byId('ratingError').hidden, true);
  p.expectSent([LOAD]);
});

test('component: unsaved opt-in sends nothing and an edit removes it from the save', async () => {
  const p = await mount(null);
  assert.equal(p.byId('allowWebsite').disabled, true);
  await p.choose(4);
  await p.allow(true);
  p.expectSent([LOAD]);
  await p.choose(5);
  assert.equal(p.byId('allowWebsite').checked, false);
  p.expectSent([LOAD]);
  p.replies.push(ok('r2', value(5, false)));
  await p.submit();
  p.expectSent([LOAD, {op: 'save', payload: value(5, false), revision: 'r1'}]);
});

test('component: editing saved consent revokes before saving and needs a fresh opt-in', async () => {
  const p = await mount(value(4, true));
  assert.equal(p.byId('allowWebsite').checked, true);
  const revoke = gate(ok('r2', value(4, false)));
  p.replies.push(revoke.reply);
  await p.choose(2);
  const sent: object[] = [LOAD, {op: 'revoke', revision: 'r1'}];
  p.form.fire('submit'); // cannot overtake the outstanding revoke
  await flush();
  p.expectSent(sent, 1);
  revoke.release();
  await flush();
  assert.equal(p.byId('allowWebsite').checked, false);
  assert.equal(p.form.elements.rating.value, '2');
  p.expectSent(sent);

  p.replies.push(ok('r3', value(2, false)));
  await p.submit();
  sent.push({op: 'save', payload: value(2, false), revision: 'r2'});
  p.expectSent(sent);

  await p.allow(true);
  p.expectSent(sent); // opting in alone transmits nothing
  p.replies.push(ok('r4', value(2, true)));
  await p.submit();
  sent.push({op: 'save', payload: value(2, true), revision: 'r3'});
  p.expectSent(sent);
});

for (const action of ['uncheck', 'reset draft']) test('component: ' + action + ' revokes saved permission without saving', async () => {
  const p = await mount(value(4, true));
  p.replies.push(ok('r2', value(4, false)));
  if (action === 'uncheck') await p.allow(false);
  else await p.press('clear');
  p.expectSent([LOAD, {op: 'revoke', revision: 'r1'}]);
  assert.equal(p.byId('allowWebsite').checked, false);
  assert.equal(p.byId('withdraw').hidden, true);
  assert.equal(p.form.elements.rating.value, action === 'uncheck' ? '4' : '');
  assert.equal(p.byId('receiptText').textContent, 'Saved privately. No website permission.');
});

test('component: stopping emails and withdrawing permission are separate requests', async () => {
  const p = await mount(value(4, true));
  p.replies.push(ok('r2', value(4, true)));
  await p.press('unsubscribe');
  p.expectSent([LOAD, {op: 'unsubscribe', revision: 'r1'}]);
  assert.equal(p.byId('allowWebsite').checked, true);
  assert.equal(p.form.elements.rating.value, '4');
  assert.match(p.byId('status').textContent, /website permission are unchanged/);
  const stopped = p.byId('unsubscribeStatus').textContent;
  assert.match(stopped, /turned off/);
  p.replies.push(ok('r3', value(4, false)));
  await p.press('withdraw');
  p.expectSent([LOAD, {op: 'unsubscribe', revision: 'r1'}, {op: 'revoke', revision: 'r2'}]);
  assert.equal(p.byId('allowWebsite').checked, false);
  assert.equal(p.byId('unsubscribeStatus').textContent, stopped);
});

test('component: one request at a time, with aria-busy and disabled controls', async () => {
  const p = await mount(null);
  await p.choose(3);
  const save = gate(ok('r2', value(3, false)));
  p.replies.push(save.reply);
  await p.submit();
  const sent: object[] = [LOAD, {op: 'save', payload: value(3, false), revision: 'r1'}];
  const state = () => [p.form.attrs['aria-busy'], p.form.inert, p.byId('clear').disabled, p.byId('unsubscribe').disabled];
  assert.deepEqual(state(), ['true', true, true, true]);
  await p.forceAll();
  p.expectSent(sent, 1);
  save.release();
  await flush();
  assert.deepEqual(state(), ['false', false, false, false]);
  p.expectSent(sent); // blocked actions were dropped, not queued
  p.replies.push(ok('r3', value(3, false)));
  await p.press('unsubscribe');
  p.expectSent([...sent, {op: 'unsubscribe', revision: 'r2'}]);
});

const ambiguous: Record<string, Reply> = {
  'lost acknowledgement': async () => { throw Error('synthetic lost acknowledgement'); },
  'non-success response': async () => ({ok: false}),
  'malformed response': async () => ({ok: true, json: async () => ({value: null})}),
  'client timeout': signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('synthetic abort')))),
};
for (const [name, reply] of Object.entries(ambiguous)) test('component: ambiguous revoke holds without replay: ' + name, async () => {
  const p = await mount(value(4, true));
  p.replies.push(reply);
  await p.press('withdraw');
  const sent = [LOAD, {op: 'revoke', revision: 'r1'}];
  if (name === 'client timeout') {
    p.expectSent(sent, 1);
    for (const timer of [...p.timers.values()]) timer.fn();
    await flush();
  }
  const status = p.byId('status').textContent;
  assert.match(status, /Unable to verify.*Nothing will be retried automatically.*Reload/);
  assert.doesNotMatch(status, /permission off|withdrawn/i);
  assert.equal(p.form.inert, true);
  assert.equal(p.form.attrs['aria-busy'], 'false');
  assert.equal(p.byId('receipt').hidden, true);
  assert.equal(p.form.elements.rating.value, '');
  await p.forceAll();
  p.expectSent(sent);
  assert.equal(p.byId('status').textContent, status);
});
