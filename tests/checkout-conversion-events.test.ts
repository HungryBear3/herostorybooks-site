import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { createDirectIntakePreparation, captureDirectIntakeAttemptAuthority, submitCheckoutIntakeOrder, type DirectIntakeSubmissionCache } from '../src/lib/checkout-intake-client-flow.ts';
import { checkoutStepEventProps, createCheckoutStepViewDeduper } from '../src/lib/checkout-step-telemetry.ts';
import { checkoutDraftHasSavedContent, resolveEntryFormatPreference, resolveEntryPrefill } from '../src/lib/checkout-format-receipt.ts';

// Execute actual component effect/handler ASTs offline, not rewritten logic.
// This is not a mounted-browser or final vendor-envelope test.
const source = readFileSync('src/app/checkout/checkout-form.tsx', 'utf8');
const ast = ts.createSourceFile('checkout-form.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const nodes: ts.Node[] = [];
function walk(node: ts.Node) { nodes.push(node); ts.forEachChild(node, walk); }
walk(ast);
function variable(name: string) {
  const node = nodes.find(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === name) as ts.VariableDeclaration;
  assert.ok(node?.initializer, name);
  return node.initializer.getText(ast);
}
function effect(marker: string) {
  const node = nodes.find(n => ts.isCallExpression(n) && n.expression.getText(ast) === 'useEffect' && n.arguments[0]?.getText(ast).includes(marker)) as ts.CallExpression;
  assert.ok(node, marker);
  return node.arguments[0].getText(ast);
}
function run(code: string, context: Record<string, unknown>) {
  return vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
}
const ref = (current: unknown) => ({ current });
function entry(search = '', saved: Record<string, unknown> | null = null, handoff: unknown = null) {
  const events: unknown[][] = [];
  const context: Record<string, any> = {
    URLSearchParams, window: { location: { search } },
    loadProgress: () => saved, readNamePreviewHandoff: () => handoff,
    normalizeSavedFamilyCharacters: (x: unknown) => x,
    sanitizeChildNameParam: (x: string) => x || '',
    normalizeBookFormat: (x: string) => ['digital', 'classic', 'premium'].includes(x) ? x : '',
    DEFAULT_BOOK_FORMAT: '', TRIP_DIRECTION: 'trip', CUSTOM_STORY_THEME_ID: 'custom-voice-story',
    entryInitializedRef: ref(false), entryThemeRef: ref(''), checkoutOpenedRef: ref(false),
    stepViewDeduperRef: ref(createCheckoutStepViewDeduper()), entryReady: false,
    currentStepId: 'hero-details', form: { theme: '', bookFormat: '' },
    showRecovery: false, formatEntry: null, checkoutStepEventProps,
    // Real entry helpers the restore effect now calls (bound, not rewritten).
    checkoutDraftHasSavedContent, resolveEntryFormatPreference, resolveEntryPrefill,
    track: (...args: unknown[]) => events.push(JSON.parse(JSON.stringify(args))),
  };
  context.setForm = (fn: (x: unknown) => unknown) => { context.form = fn(context.form); };
  context.setEntryReady = (value: boolean) => { context.entryReady = value; };
  context.setShowRecovery = (value: boolean) => { context.showRecovery = value; };
  context.setFormatEntry = (value: unknown) => { context.formatEntry = value; };
  context.LAUNCH_THEME_IDS = run(`new Set(${variable('LAUNCH_THEME_IDS').replace(/^new Set\(/, '').replace(/\)$/, '')})`, context);
  context.DIRECTION_TO_THEME = run(`(${variable('DIRECTION_TO_THEME')})`, context);
  const directionFn = nodes.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'themeIdFromDirection')!;
  context.themeIdFromDirection = run(`${directionFn.getText(ast)}; themeIdFromDirection`, context);
  const restore = () => run(`(${effect('const saved = loadProgress()')})()`, context);
  const view = () => run(`(${effect('track("checkout_step_view"')})()`, context);
  return { context, events, restore, view };
}

test('fresh story direction opens once without a format after restoration; StrictMode replay is inert', () => {
  const h = entry('?direction=dinosaur&childName=PRIVATE_NAME');
  h.view(); assert.deepEqual(h.events, []);
  h.restore(); h.view(); h.restore(); h.view();
  assert.equal(h.context.form.bookFormat, '');
  assert.deepEqual(h.events, [
    ['checkout_opened', { bookFormat: '' }],
    ['checkout_step_view', { ...checkoutStepEventProps('hero-details', ''), theme_preselected: true, theme: 'dinosaur-discovery' }],
  ]);
  h.context.currentStepId = 'hero-appearance'; h.view(); h.view();
  assert.equal(h.events.length, 3);
  assert.equal(JSON.stringify(h.events).includes('PRIVATE'), false);
});

test('one-time handoff survives effect replay; each new visit can open again', () => {
  const h = entry('', null, { childName: 'PRIVATE_CHILD', direction: 'space' });
  h.restore(); h.context.readNamePreviewHandoff = () => null; h.restore(); h.view();
  assert.equal(h.context.form.theme, 'space-voyager');
  assert.equal(h.context.form.bookFormat, '');
  const again = entry(); again.restore(); again.view();
  assert.deepEqual(again.events[0], ['checkout_opened', { bookFormat: '' }]);
});

test('saved draft story, format and custom text survive direction entry', () => {
  for (const direction of ['space', 'trip']) {
    const saved = { childName: 'PRIVATE_NAME', theme: 'custom-voice-story', bookFormat: 'classic', customStoryMemory: 'PRIVATE_MEMORY', email: 'PRIVATE_EMAIL' };
    const h = entry(`?direction=${direction}`, saved);
    h.restore(); h.view();
    for (const key of Object.keys(saved)) assert.equal(h.context.form[key], saved[key]);
    assert.deepEqual(h.events[0], ['checkout_opened', { bookFormat: 'classic' }]);
    assert.equal(JSON.stringify(h.events).includes('PRIVATE'), false);
  }
});

test('explicit format wins; hostile directions and saved themes never enter telemetry', () => {
  const explicit = entry('?direction=ocean&format=digital'); explicit.restore(); explicit.view();
  assert.equal(explicit.context.form.bookFormat, 'digital');
  for (const direction of ['PRIVATE_EMAIL', 'constructor', '__proto__']) {
    const h = entry(`?direction=${direction}`); h.restore(); h.view();
    assert.equal(h.context.form.bookFormat, '');
    assert.deepEqual(h.events[1], ['checkout_step_view', { ...checkoutStepEventProps('hero-details', ''), theme_preselected: false }]);
  }
  const h = entry('', { childName: 'PRIVATE', theme: 'PRIVATE_THEME', bookFormat: 'premium' });
  h.restore(); h.view(); assert.equal(JSON.stringify(h.events).includes('PRIVATE'), false);
});

test('message-only and partial saved drafts ignore URL theme, name, occasion and format; saved blanks stay blank', () => {
  const blankView = ['checkout_step_view', { ...checkoutStepEventProps('hero-details', ''), theme_preselected: false }];
  const drafts: Record<string, unknown>[] = [
    { giftMessage: 'PRIVATE_MESSAGE' },
    { occasion: 'PRIVATE_OCCASION', recipientName: 'PRIVATE_RECIPIENT' },
    { childName: 'PRIVATE_NAME', theme: '', bookFormat: '' },
  ];
  for (const saved of drafts) for (const direction of ['space', 'trip', 'custom']) {
    const h = entry(`?direction=${direction}&format=premium&childName=URL_NAME&occasion=Christmas`, saved);
    h.restore(); h.view(); h.restore(); h.view();
    assert.equal(h.context.entryThemeRef.current, '');
    assert.equal(h.context.form.theme, '');
    assert.equal(h.context.form.bookFormat, '');
    assert.equal(h.context.form.childName ?? '', saved.childName ?? '');
    assert.equal(h.context.form.occasion ?? '', saved.occasion ?? '');
    for (const key of Object.keys(saved)) assert.equal(h.context.form[key], saved[key]);
    // formatEntry is built inside the vm realm, so its prototype differs from this realm's Object.
    // Pin it exactly: a non-null object, exactly these two keys, each strictly ''.
    assert.equal(typeof h.context.formatEntry, 'object');
    assert.notEqual(h.context.formatEntry, null);
    assert.deepEqual(Object.keys(h.context.formatEntry).sort(), ['requestedFormat', 'savedFormat']);
    assert.equal(h.context.formatEntry.savedFormat, '');
    assert.equal(h.context.formatEntry.requestedFormat, '');
    assert.equal(h.context.showRecovery, Boolean(saved.childName));
    assert.deepEqual(h.events, [['checkout_opened', { bookFormat: '' }], blankView]);
    assert.equal(JSON.stringify(h.events).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(h.events).includes('URL_NAME'), false);
  }
});

test('both actual story-choice handlers emit only canonical theme and checkout location', () => {
  const handlers = nodes.filter(n => ts.isJsxAttribute(n) && n.name.getText(ast) === 'onClick' && n.getText(ast).includes('track("story_selected"')) as ts.JsxAttribute[];
  assert.equal(handlers.length, 2);
  for (const handler of handlers) {
    const expression = (handler.initializer as ts.JsxExpression).expression!;
    const events: unknown[] = [];
    run(`(${expression.getText(ast)})()`, { theme: { id: 'space-voyager' }, customStoryTheme: { id: 'custom-voice-story' }, set: () => {}, track: (...args: unknown[]) => events.push(JSON.parse(JSON.stringify(args))) });
    assert.deepEqual(events, [['story_selected', { theme: handler.getText(ast).includes('customStoryTheme') ? 'custom-voice-story' : 'space-voyager', location: 'checkout' }]]);
  }
  assert.equal((source.match(/track\("begin_checkout"\)/g) || []).length, 1);
});

test('verified photo reporter counts photos only, dedupes retries, never exports asset IDs or capabilities', () => {
  const events: unknown[] = [];
  const report = run(`(${variable('reportVerifiedPhotos')})`, { reportedPhotoAssetsRef: ref(new Set()), track: (...args: unknown[]) => events.push(JSON.parse(JSON.stringify(args))) });
  report(null);
  const selection = { primaryHeroPhotoAssetId: 'PRIVATE_HERO', familyCharacterAssets: [{ assetId: 'PRIVATE_FAMILY', familyCharacterId: 'PRIVATE_PERSON' }], guidedStillAssetIds: ['PRIVATE_STILL'], voiceAssetId: 'PRIVATE_VOICE', documentAssetId: 'PRIVATE_DOC' };
  const cache = { submission: { selection, session: { capability: 'PRIVATE_CAPABILITY' } } };
  report(cache); report(cache);
  selection.guidedStillAssetIds.push('PRIVATE_NEW'); report(cache);
  assert.deepEqual(events, [['photo_uploaded', { count: 3, failed: false }], ['photo_uploaded', { count: 1, failed: false }]]);
  assert.equal(JSON.stringify(events).includes('PRIVATE'), false);
});

test('real intake orchestration emits nothing until reconciliation, rejects failed/stale work, dedupes retry', async () => {
  for (const outcome of ['activated', 'refused', 'cancelled', 'legacy']) {
    const events: unknown[] = [];
    const report = run(`(${variable('reportVerifiedPhotos')})`, { reportedPhotoAssetsRef: ref(new Set()), track: (...args: unknown[]) => events.push(JSON.parse(JSON.stringify(args))) });
    const preparation = createDirectIntakePreparation();
    const refs = { preparation: { current: preparation }, completed: { current: null as DirectIntakeSubmissionCache | null } };
    let release!: () => void;
    let reached!: () => void;
    const atResolve = new Promise<void>(resolve => { reached = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const params = {
      enabled: outcome !== 'legacy', heroPhoto: new File(['synthetic'], 'PRIVATE_NAME.jpg', { type: 'image/jpeg' }),
      familyCharacterIds: [], familyPhotos: [], guidedStills: [], voice: null, document: null,
      transport: {
        async intake(body: Record<string, unknown>) {
          if (body.action === 'create') return { ok: true, status: 200, body: { intakeId: 'PRIVATE_INTAKE', capability: 'PRIVATE_CAPABILITY', expiresAt: '2099-01-01T00:00:00Z' } };
          if (body.action === 'reserve-upload') return { ok: true, status: 200, body: { pathname: 'PRIVATE_PATH', reservationId: 'PRIVATE_RESERVATION', generation: 1 } };
          if (body.action === 'resolve-upload') {
            reached(); await hold;
            if (outcome === 'refused') return { ok: false, status: 409, body: { error: 'upload_not_reconciled' } };
            return { ok: true, status: 200, body: { status: 'activated', asset: { assetId: 'PRIVATE_ASSET' } } };
          }
          throw new Error('unexpected synthetic transport action');
        },
        async upload() { assert.deepEqual(events, []); },
      },
    };
    const submit = () => submitCheckoutIntakeOrder({ params, refs,
      authority: captureDirectIntakeAttemptAuthority(preparation), payload: new FormData(), familyPhotos: [],
      applyLegacyMedia: () => {}, dispatchOrder: () => { report(refs.completed.current); return 'synthetic order response'; },
    });
    const pending = submit();
    if (outcome !== 'legacy') {
      await atResolve; assert.deepEqual(events, []);
      if (outcome === 'cancelled') preparation.reset();
      release();
    }
    if (outcome === 'refused' || outcome === 'cancelled') { await assert.rejects(pending); assert.deepEqual(events, []); }
    else {
      await pending;
      if (outcome === 'activated') { await submit(); assert.deepEqual(events, [['photo_uploaded', { count: 1, failed: false }]]); }
      else assert.deepEqual(events, []);
    }
  }
});

test('reporter is only wired to reconciled cache boundaries, never FileReader, upload transport or selection', () => {
  const calls = nodes.filter(n => ts.isCallExpression(n) && n.expression.getText(ast) === 'reportVerifiedPhotos');
  assert.equal(calls.length, 2);
  const quote = variable('getShippingQuote');
  assert.ok(quote.indexOf('assertDirectIntakeAttemptAuthorityIsCurrent') < quote.indexOf('reportVerifiedPhotos(prepared.cache)'));
  const submit = variable('handleSubmit');
  assert.match(submit, /dispatchOrder: async \(payload\) => \{[\s\S]*?reportVerifiedPhotos\(intakeSessionRef.current\)/);
  for (const name of ['processPhoto', 'processSupportingCharacterPhoto', 'applyHeroPhotoSelection', 'handleGuidedFramesChange']) {
    assert.doesNotMatch(variable(name), /photo_uploaded|reportVerifiedPhotos/);
  }
});