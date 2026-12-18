import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { projectBrowserEventParams } from '../src/lib/analytics-event-contract.ts';

const path = new URL('../src/components/home-story-tracking.tsx', import.meta.url);
function fixture() {
  assert.ok(fs.existsSync(path), 'homepage telemetry implementation exists');
  const events = [], timers = new Map(), observers = [];
  let now = 0, id = 0, allowed = true;
  class Element {
    listeners = new Map(); open = false; complete = false; naturalWidth = 0;
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n) { this.listeners.delete(n); }
    dispatch(n, event = {}) { this.listeners.get(n)?.(event); }
  }
  const picker = new Element(), sample = new Element(), details = new Element(), image = new Element();
  const targets = { '[data-home-story-picker]': picker, '[data-home-sample]': sample, '[data-home-sample-details]': details, '[data-home-sample-page]': image };
  const root = new Element(); root.querySelector = s => targets[s];
  const document = new Element(); document.visibilityState = 'visible';
  const window = new Element();
  class IO {
    constructor(fn) { this.fn = fn; this.targets = new Set(); observers.push(this); }
    observe(t) { this.targets.add(t); }
    unobserve(t) { this.targets.delete(t); }
    disconnect() { this.targets.clear(); }
    queued = [];
    takeRecords() { return this.queued.splice(0); }
  }
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, require: n => n.includes('analytics-consent') ? { analyticsAllowed: () => allowed, consentChangedEvent: 'consent' } : n.includes('analytics') ? { track: (name, params) => allowed ? events.push([name, projectBrowserEventParams(name, JSON.parse(JSON.stringify(params)))]) : null } : {},
    document, window, IntersectionObserver: IO,
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; }, clearTimeout: id => timers.delete(id),
  });
  const seen = new Set();
  const mount = () => exports.observeHomeStoryTracking(root, seen);
  const enter = (target, ratio = 0.5) => observers.filter(o => o.targets.has(target)).forEach(o => o.fn([{ target, isIntersecting: ratio > 0, intersectionRatio: ratio }]));
  const tick = ms => { now += ms; for (const [key, t] of [...timers]) if (t.at <= now) { timers.delete(key); t.fn(); } };
  return { events, mount, enter, tick, picker, sample, details, image, document, root, timers, observers, consent(value) { allowed=value; window.dispatch('consent'); } };
}

test('50% must remain continuously visible for one second, once per mounted page', () => {
  const f = fixture(); const stop = f.mount();
  f.enter(f.picker, 0.49); f.tick(1200); assert.equal(f.events.length, 0);
  f.enter(f.picker); f.tick(999); assert.equal(f.events.length, 0);
  f.enter(f.picker, 0.1); f.tick(1); assert.equal(f.events.length, 0);
  f.enter(f.picker); f.tick(1000);
  assert.deepEqual(f.events, [['story_picker_in_view', { location: 'home' }]]);
  f.enter(f.picker); f.tick(2000); assert.equal(f.events.length, 1); stop();
});

test('StrictMode cleanup cancels timers; effect replay retains sent dedupe', () => {
  const f = fixture(); let stop = f.mount(); f.enter(f.sample); f.tick(500); stop(); f.tick(1000);
  assert.equal(f.events.length, 0); stop = f.mount(); f.enter(f.sample); f.tick(1000); stop();
  stop = f.mount(); f.enter(f.sample); f.tick(1000);
  assert.deepEqual(f.events, [['sample_in_view', { location: 'home', sample_id: 'kind-dragon' }]]); stop();
});

test('background tab interrupts dwell and returning requires fresh intersection', () => {
  const f = fixture(); const stop = f.mount(); f.enter(f.picker); f.tick(900);
  f.document.visibilityState = 'hidden'; f.document.dispatch('visibilitychange'); f.tick(2000);
  f.document.visibilityState = 'visible'; f.document.dispatch('visibilitychange'); f.tick(2000);
  assert.equal(f.events.length, 0); f.enter(f.picker); f.tick(1000); assert.equal(f.events.length, 1); stop();
});

test('opening is not preview seen: loaded, visible page is required, close cancels dwell', () => {
  const f = fixture(); const stop = f.mount();
  f.details.open = true; f.details.dispatch('toggle');
  assert.deepEqual(f.events, [['sample_opened', { location: 'home', sample_id: 'kind-dragon' }]]);
  f.enter(f.image); f.tick(1000); assert.equal(f.events.length, 1);
  f.image.complete = true; f.image.naturalWidth = 300; f.image.dispatch('load');
  f.enter(f.image); f.tick(999); assert.equal(f.events.length, 1);
  f.details.open = false; f.details.dispatch('toggle'); f.tick(1000); assert.equal(f.events.length, 1);
  f.details.open = true; f.details.dispatch('toggle'); f.enter(f.image); f.tick(1000);
  assert.deepEqual(f.events.at(-1), ['preview_seen', { preview_type: 'page' }]);
  f.enter(f.image); f.tick(1000); assert.equal(f.events.filter(([n]) => n === 'preview_seen').length, 1); stop();
});

for (const [direction, theme] of [
  ['dragon', 'dragon-quest'], ['space', 'space-voyager'],
  ['dinosaur', 'dinosaur-discovery'], ['ocean', 'ocean-dreams'],
  ['custom', 'custom-voice-story'],
]) {
  test(`homepage ${direction} selection survives the real analytics projection`, () => {
    const f = fixture(); const stop = f.mount();
    try {
      const href = `/checkout?format=premium&direction=${direction}`;
      const link = { getAttribute: () => href };
      f.picker.dispatch('click', { target: { closest: () => link } });
      assert.deepEqual(f.events, [['story_selected', { theme, location: 'home' }]]);
      assert.equal(link.getAttribute('href'), href);
      f.consent(false);
      f.picker.dispatch('click', { target: { closest: () => link } });
      assert.equal(f.events.length, 1, 'denied selections are not emitted');
    } finally { stop(); }
  });
}

test('unknown picker directions emit nothing', () => {
  const f = fixture(); const stop = f.mount();
  try {
    const link = { getAttribute: () => '/checkout?format=premium&direction=private-name' };
    f.picker.dispatch('click', { target: { closest: () => link } });
    assert.deepEqual(f.events, []);
  } finally { stop(); }
});

test('existing links and sample assets stay in server-rendered editorial markup', () => {
  const source = fs.readFileSync(new URL('../src/components/editorial-site.tsx', import.meta.url), 'utf8');
  assert.match(source, /<HomeStoryTracking>/);
  for (const theme of ['dragon', 'space', 'dinosaur', 'ocean']) assert.ok(source.includes(`/checkout?format=premium&direction=${theme}`));
  for (const marker of ['data-home-story-picker', 'data-home-sample', 'data-home-sample-details', 'data-home-sample-page']) assert.ok(source.includes(marker));
});

test('queued exit then reentry at deadline must start a new full dwell', () => {
  const f = fixture(); const stop = f.mount(); f.enter(f.picker);
  f.observers[0].queued.push(
    { target: f.picker, isIntersecting: false, intersectionRatio: 0 },
    { target: f.picker, isIntersecting: true, intersectionRatio: 0.5 },
  );
  f.tick(1000); assert.equal(f.events.length, 0);
  f.tick(999); assert.equal(f.events.length, 0);
  f.tick(1); assert.equal(f.events.length, 1); stop();
});

test('grant starts fresh dwell; withdrawal cancels and never replays pre-consent exposure', () => {
 const f=fixture(); f.consent(false); const stop=f.mount();
 f.enter(f.picker); f.tick(5000); assert.equal(f.events.length,0);
 f.consent(true); f.enter(f.picker); f.tick(999); assert.equal(f.events.length,0);
 f.consent(false); f.tick(5000); assert.equal(f.events.length,0);
 f.consent(true); f.enter(f.picker); f.tick(999); assert.equal(f.events.length,0);
 f.tick(1); assert.equal(f.events.length,1);
 f.consent(false); f.consent(true); f.enter(f.picker); f.tick(1000);
 assert.equal(f.events.length,1); stop();
});
