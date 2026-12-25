/**
 * Versioned print page manifest + evidence reconciliation (v1, UNWIRED).
 *
 * All evidence is SYNTHETIC. No PDF is parsed, rendered or measured: "measured"
 * fixtures are supplied attestations, and expected counts are static page
 * allocations, not proof that PDFKit text never overflows onto extra pages.
 *
 * Intended API of src/lib/print-page-manifest-v1.ts (pure; node:crypto only):
 *   planPrintPageManifestV1(unknown) -> { ok: true, manifest } | { ok: false, hold }
 *   computePrintPageManifestIdV1(unknown) -> sha256 hex of key-order-independent
 *     content, excluding manifestId. Identity, not authority.
 *   reconcilePrintPageEvidenceV1(unknown) -> non-null `hold` is a refusal; null
 *     is evidence consistency ONLY, never dispatch permission or buyer consent.
 *   Four version strings, plus PRINT_PAGE_MANIFEST_MAX_PAGES_V1: an engineering
 *     size guard, not product policy.
 * Nothing throws on malformed input, mutates input or rewrites counts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const MODULE = 'src/lib/print-page-manifest-v1.ts';
const repoUrl = (rel: string) => new URL(`../${rel}`, import.meta.url);

async function api(): Promise<any> {
  assert.ok(existsSync(repoUrl(MODULE)), `${MODULE} is not implemented`);
  const mod = await import(repoUrl(MODULE).href);
  for (const name of [
    'PRINT_PAGE_MANIFEST_SCHEMA_V1', 'PRINT_PAGE_RECONCILIATION_SCHEMA_V1', 'NATIVE_DIGITAL_TEMPLATE_V1',
    'PRINT_INTERIOR_TEMPLATE_V1', 'PRINT_PAGE_MANIFEST_MAX_PAGES_V1', 'planPrintPageManifestV1',
    'computePrintPageManifestIdV1', 'reconcilePrintPageEvidenceV1',
  ]) assert.ok(name in mod, `missing export ${name}`);
  return mod;
}

// --- Real source logic, extracted by AST; no provider or renderer execution ---

const plain = (value: unknown): any => JSON.parse(JSON.stringify(value));
const parse = (rel: string) =>
  ts.createSourceFile(rel, readFileSync(repoUrl(rel), 'utf8'), ts.ScriptTarget.ES2022, true);

function namesOf(node: ts.Statement): string[] {
  if (ts.isFunctionDeclaration(node) && node.name) return [node.name.text];
  return ts.isVariableStatement(node) ? node.declarationList.declarations.map((d) => d.name.getText()) : [];
}

function pick(statements: readonly ts.Statement[], names: string[]): ts.Statement[] {
  for (const name of names) {
    assert.equal(statements.filter((s) => namesOf(s).includes(name)).length, 1, `source must declare ${name} once`);
  }
  return statements.filter((s) => namesOf(s).some((n) => names.includes(n)));
}

const code = (statements: ts.Statement[]) =>
  statements.map((s) => s.getText().replace(/^export\s+/, '')).join('\n');

function evaluate(source: string, names: string[]): any {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  return vm.runInNewContext(`${outputText}\n;({ ${names.join(', ')} });`, {}, { timeout: 2000 });
}

const pdf = parse('src/lib/pdf-builder.ts').statements;
const bodyOf = (fn: string) => (pick(pdf, [fn])[0] as ts.FunctionDeclaration).body!;
/** A renderer's own allocation statements, runnable without a document. */
const allocation = (fn: string, locals: string[]) =>
  `function ${fn}(story, order) {\n${code(pick(bodyOf(fn).statements, locals))}\nreturn { frontMatter, backMatter, fillerPages };\n}`;

const PURE = [
  'getMinimumTotalPages', 'FRONT_MATTER_COUNT', 'BACK_MATTER_COUNT', 'INTENTIONAL_MATTER_PAGES',
  'childFirstName', 'buildRichDedication', 'buildFrontMatterPages', 'buildCopyrightBody',
  'buildBackMatterPages', 'buildKeepsakePages', 'getPrintInteriorPageCount', 'getPrintFillerPageCount',
];
const real = evaluate([
  code(pick(pdf, PURE)),
  allocation('buildPdf', ['minimumTotalPages', 'frontMatter', 'backMatter', 'currentInteriorPages', 'fillerPages']),
  allocation('buildPrintInteriorPdf', ['fillerCount', 'fillerPages', 'frontMatter', 'backMatter']),
].join('\n'), [...PURE, 'buildPdf', 'buildPrintInteriorPdf']);

const OFFER = ['LULU_SOFTCOVER_MIN_PAGES', 'LULU_HARDCOVER_MIN_PAGES', 'roundUpEven', 'planQuotePageCounts'];
const { planQuotePageCounts } = evaluate(code(pick(parse('src/lib/print-upgrade-offer.ts').statements, OFFER)), OFFER);

/** Page-allocating steps, in order, inside the renderer's Promise callback. */
function trace(fn: string): string[] {
  let steps: readonly ts.Statement[] = [];
  const find = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText() === 'Promise') {
      steps = ((node.arguments![0] as ts.ArrowFunction).body as ts.Block).statements;
    } else ts.forEachChild(node, find);
  };
  find(bodyOf(fn));
  return steps.flatMap((s, i) => {
    const text = s.getText();
    if (text === 'doc.addPage();') return [steps[i + 1].getText().split('(')[0]];
    const loop = /^([\w.]+)\.forEach\(/.exec(text);
    return loop && /doc\.addPage\(\)|draw(Proof)?MatterPage\b/.test(text) ? [loop[1]] : [];
  });
}

const TITLE = 'The Lantern Path';
const story = (n: number) => ({ title: TITLE, pages: Array.from({ length: n }, () => ({})) });
const order = (bookFormat: string) => ({ id: 'ord_synthetic', childName: 'Luna Vale', bookFormat });

/** [role, kind, storyIndex, title] rows the actual source would allocate. */
function realPages(fn: 'buildPdf' | 'buildPrintInteriorPdf', n: number, format: string): any[][] {
  const made = plain(real[fn](story(n), order(format)));
  const rows = (role: string, list: any[]) => list.map((p) => [role, p.kind, null, p.title]);
  const steps: Record<string, any[][]> = {
    drawCover: [['cover', 'front_cover', null, null]],
    frontMatter: rows('front_matter', made.frontMatter),
    'story.pages': Array.from({ length: n }, (_, i) => ['story', 'story', i, null]),
    backMatter: rows('back_matter', made.backMatter),
    fillerPages: rows('printed_filler', made.fillerPages),
    drawBackPage: [['cover', 'back_cover', null, null]],
  };
  return trace(fn).flatMap((step) => {
    assert.ok(steps[step], `unrecognized allocation step ${step}`);
    return steps[step];
  });
}

// --- Synthetic fixtures ---

const [SOURCE_SHA, OTHER_SHA, FINAL_SHA] = ['a', 'b', 'c'].map((c) => c.repeat(64));
const V = {
  manifest: 'hsb.print-page-manifest/1',
  reconciliation: 'hsb.print-page-reconciliation/1',
  digital: 'hsb.native-digital-proof/1',
  interior: 'hsb.print-interior/1',
};

const sourcePages = (n: number): any[] => [
  { role: 'cover', kind: 'front_cover' },
  ...['title', 'dedication'].map((kind) => ({ role: 'front_matter', kind })),
  ...Array.from({ length: n }, (_, storyIndex) => ({ role: 'story', kind: 'story', storyIndex })),
  ...['end', 'copyright', 'belongs', 'closing'].map((kind) => ({ role: 'back_matter', kind })),
  { role: 'cover', kind: 'back_cover' },
].map((row, i) => ({ sourcePage: i + 1, ...row }));

const planInput = (n: number, targetFormat = 'classic'): any => ({
  schemaVersion: V.manifest,
  interiorTemplateVersion: V.interior,
  targetFormat,
  source: {
    anatomy: 'native_digital',
    sourceTemplateVersion: V.digital,
    identity: { sourceRef: 'proof_synthetic_1', sha256: SOURCE_SHA, pageCount: n + 8 },
    storyPageCount: n,
    pages: sourcePages(n),
  },
});

function manifestOf(mod: any, n: number, format = 'classic', identity = {}): any {
  const input = planInput(n, format);
  Object.assign(input.source.identity, identity);
  const planned = mod.planPrintPageManifestV1(input);
  assert.equal(planned.ok, true, `expected a manifest, got hold ${planned.hold}`);
  return planned.manifest;
}

function evidence(manifest: any, quoted: number, paid = quoted, measured = quoted): any {
  const { manifestId, targetFormat } = manifest;
  const binding = { manifestId, targetFormat, sourceSha256: manifest.source.identity.sha256 };
  const quoteId = 'quote_synthetic';
  return {
    schemaVersion: V.reconciliation,
    manifest,
    finalInteriorSha256: FINAL_SHA,
    quoted: { ...binding, quoteId, interiorPageCount: quoted },
    paid: { ...binding, quoteId, receiptId: 'receipt_synthetic', interiorPageCount: paid },
    measured: {
      ...binding, finalInteriorSha256: FINAL_SHA, interiorPageCount: measured, basis: 'supplied_unverified_attestation',
    },
  };
}

function deepFreeze(value: any): any {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}
const isDeepFrozen = (v: any): boolean =>
  !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(isDeepFrozen));

function reverseKeys(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).reverse().map((k) => [k, reverseKeys(value[k])]));
}

const TITLES: Record<string, string | null> = {
  story: null, title: TITLE, dedication: '', end: 'The End', copyright: TITLE,
  belongs: 'This Book Belongs To', closing: 'About This Book', adventure_endpaper: 'Adventure Endpaper',
  one_more_brave_step: 'One More Brave Step', star_map_of_the_story: 'Star Map Of The Story',
  a_memory_to_keep: 'A Memory To Keep', notes_from_our_adventure: 'Notes From Our Adventure',
};

// [story N, format, interior R, printed filler F, live quote Q, hold when quoted and paid are Q]
const MISMATCH = 'quoted_count_mismatch';
const MATRIX: [number, 'classic' | 'premium', number, number, number, string | null][] = [
  [1, 'classic', 32, 25, 32, null], [1, 'premium', 24, 17, 24, null],
  [6, 'classic', 32, 20, 32, null], [6, 'premium', 24, 12, 24, null],
  [17, 'classic', 32, 9, 32, null], [17, 'premium', 24, 1, 26, MISMATCH],
  [18, 'classic', 32, 8, 32, null], [18, 'premium', 24, 0, 26, MISMATCH],
  [24, 'classic', 32, 2, 32, null], [24, 'premium', 30, 0, 32, MISMATCH],
  [25, 'classic', 32, 1, 34, MISMATCH], [25, 'premium', 31, 0, 34, 'expected_interior_odd'],
  [26, 'classic', 32, 0, 34, MISMATCH], [26, 'premium', 32, 0, 34, MISMATCH],
  [32, 'classic', 38, 0, 40, MISMATCH], [32, 'premium', 38, 0, 40, MISMATCH],
];

// --- Source anchors: characterize EXISTING source, so they pass before v1 exists ---

test('anchor: renderers allocate cover/matter/story/matter/filler in this exact order', () => {
  const interior = ['frontMatter', 'story.pages', 'backMatter', 'fillerPages'];
  assert.deepEqual(trace('buildPdf'), ['drawCover', ...interior, 'drawBackPage']);
  assert.deepEqual(trace('buildPrintInteriorPdf'), interior);
  for (const [fn, sites] of [['buildPdf', 5], ['buildPrintInteriorPdf', 3]] as const) {
    const text = bodyOf(fn).getText();
    assert.equal(text.split('.addPage(').length - 1, sites, `${fn} has an untraced page allocation`);
    assert.match(text, /autoFirstPage: false/);
  }
  const drawers = pdf.filter((s) => namesOf(s).some((n) => n.startsWith('draw')));
  assert.ok(drawers.length > 0 && drawers.every((s) => !s.getText().includes('.addPage(')));
});

test('anchor: digital targets 24 story pages, giving a 32-page source with no filler', () => {
  const { getStoryPageCount } = evaluate(
    code(pick(parse('src/lib/orders.ts').statements, ['getStoryPageCount'])), ['getStoryPageCount']);
  assert.equal(getStoryPageCount('digital'), 24);
  const proof = realPages('buildPdf', 24, 'digital');
  assert.equal(proof.length, 32);
  assert.ok(proof.every(([role]) => role !== 'printed_filler'));
});

test('anchor: matrix and synthetic source mapping match the real source', () => {
  for (const [n, format, r, f, q] of MATRIX) {
    const label = `N=${n} ${format}`;
    assert.equal(real.getPrintInteriorPageCount(story(n), order(format)), r, label);
    assert.equal(real.getPrintFillerPageCount(story(n), order(format)), f, label);
    assert.equal(realPages('buildPrintInteriorPdf', n, format).length, r, label);
    assert.equal(planQuotePageCounts(n + 8)[format], q, label);
    assert.deepEqual(sourcePages(n).map((p) => [p.role, p.kind, p.storyIndex ?? null]),
      realPages('buildPdf', n, 'digital').map((row) => row.slice(0, 3)), label);
  }
});

test('anchor: template v1 covers this printed copyright text; changing it needs a new version', () => {
  assert.equal(real.buildCopyrightBody(story(1), order('classic')),
    '© 2026 Hero Story Books. All rights reserved.\n\nThis book was created uniquely for Luna Vale.\n'
    + 'Personal use only. No part of this book may be reproduced for resale.\n\n'
    + 'Illustrations generated with AI assistance and reviewed before printing.\n\n'
    + 'First printing, May 2026. Printed in the United States.\n\n'
    + 'Hero Story Books Edition: ord_synthetic\nherostorybooks.com');
});

const ADAPTER = 'src/lib/print-upgrade-quote-plan-v1.ts';
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const MODULE_REFERENCE = /print-page-manifest-v1|print-upgrade-quote-plan-v1/i;
/** The only approved edge: one value and one type-only import, as space-joined tokens without commas. */
const APPROVED_EDGE = [
  "import { PRINT_PAGE_MANIFEST_SCHEMA_V1 planPrintPageManifestV1 } from './print-page-manifest-v1.ts' ;",
  'import type { PrintManifestFormatV1 PrintManifestPlanHoldV1 PrintManifestSourceIdentityV1 PrintPageManifestV1 }'
    + " from './print-page-manifest-v1.ts' ;",
];

/** Source tokens in order, without comments or the skipped nodes. */
function tokensOf(node: ts.Node, skip: readonly ts.Node[] = []): string[] {
  if (ts.isJSDoc(node) || skip.includes(node)) return [];
  const children = node.getChildren();
  if (children.length > 0) return children.flatMap((child) => tokensOf(child, skip));
  const text = node.getText();
  return text ? [text] : [];
}
const edgeText = (node: ts.Node) => tokensOf(node).filter((token) => token !== ',').join(' ');

/**
 * Checks repo-relative path -> text. Any mention of either module is refused,
 * even in a comment. Only the two exact module paths may name a module in prose,
 * and only the adapter may hold the approved imports; their other code may not.
 */
function wiringProblems(files: ReadonlyMap<string, string>): string[] {
  const problems = [MODULE, ADAPTER].filter((path) => !files.has(path)).map((path) => `${path}: missing`);
  for (const [path, text] of files) {
    if (!SCRIPT_FILE.test(path)) continue;
    let rest = text;
    if (path === MODULE || path === ADAPTER) {
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true);
      const approved = path === ADAPTER
        ? source.statements.filter((s) => APPROVED_EDGE.includes(edgeText(s))) : [];
      if (path === ADAPTER && approved.map(edgeText).join('\n') !== APPROVED_EDGE.join('\n')) {
        problems.push(`${path}: approved import edge`);
      }
      rest = tokensOf(source, approved).join('\n');
    }
    if (MODULE_REFERENCE.test(rest)) problems.push(`${path}: module reference`);
  }
  return problems;
}

/** The two real modules, held in memory; controls edit copies only. */
const wiredModules = () =>
  new Map([MODULE, ADAPTER].map((path): [string, string] => [path, readFileSync(repoUrl(path), 'utf8')]));

test('anchor: the adapter import is the only edge to the manifest, and nothing consumes the adapter', () => {
  const files = new Map<string, string>();
  for (const dir of ['src/', 'scripts/']) {
    for (const entry of readdirSync(repoUrl(dir), { recursive: true }) as string[]) {
      if (SCRIPT_FILE.test(entry)) files.set(`${dir}${entry}`, readFileSync(new URL(entry, repoUrl(dir)), 'utf8'));
    }
  }
  assert.deepEqual(wiringProblems(files), []);
});

test('anchor control: missing, repeated, altered or additional adapter edges are refused', () => {
  const base = wiredModules();
  assert.deepEqual(wiringProblems(base), [], 'positive control');
  const original = base.get(ADAPTER)!;
  const imports = parse(ADAPTER).statements.filter(ts.isImportDeclaration).map((s) => s.getText());
  const [valueImport, typeImport] = APPROVED_EDGE.map((edge) => {
    const found = parse(ADAPTER).statements.filter((s) => edgeText(s) === edge).map((s) => s.getText());
    assert.equal(found.length, 1);
    assert.ok(imports.includes(found[0]));
    return found[0];
  });
  const swap = (text: string, from: string, to: string) => {
    assert.ok(text.includes(from), `fixture must contain ${from}`);
    return text.replace(from, () => to);
  };
  const inAdapter = (from: string, to: string) => swap(original, from, to);
  const inValue = (from: string, to: string) => inAdapter(valueImport, swap(valueImport, from, to));
  const inType = (from: string, to: string) => inAdapter(typeImport, swap(typeImport, from, to));
  const EDGE = `${ADAPTER}: approved import edge`;
  const REF = `${ADAPTER}: module reference`;
  const path = './print-page-manifest-v1.ts';

  const cases: [string, string, string[]][] = [
    ['missing value import', inAdapter(valueImport, ''), [EDGE]],
    ['missing type import', inAdapter(typeImport, ''), [EDGE]],
    ['commented-out import', inAdapter(valueImport, `/* ${valueImport} */`), [EDGE]],
    ['repeated value import', inAdapter(valueImport, `${valueImport}\n${valueImport}`), [EDGE]],
    ['repeated type import', inAdapter(typeImport, `${typeImport}\n${typeImport}`), [EDGE]],
    ['aliased value', inValue('planPrintPageManifestV1', 'planPrintPageManifestV1 as plan'), [EDGE, REF]],
    ['aliased type', inType('PrintManifestFormatV1', 'PrintManifestFormatV1 as Format'), [EDGE, REF]],
    ['additional value', inValue('{', '{ computePrintPageManifestIdV1,'), [EDGE, REF]],
    ['additional type', inType('{', '{ PrintPageReconciliationV1,'), [EDGE, REF]],
    ['wrong value', inValue('planPrintPageManifestV1', 'reconcilePrintPageEvidenceV1'), [EDGE, REF]],
    ['value import made type-only', inValue('import', 'import type'), [EDGE, REF]],
    ['type import made a value import', inType('import type', 'import'), [EDGE, REF]],
    ['default binding', inValue('import', 'import manifest,'), [EDGE, REF]],
    ['nested path', inValue(path, './nested/print-page-manifest-v1.ts'), [EDGE, REF]],
    ['indirect path', inValue(path, '../lib/print-page-manifest-v1.ts'), [EDGE, REF]],
    ['extensionless path', inValue(path, './print-page-manifest-v1'), [EDGE, REF]],
    ['unrelated path', inValue(path, './other-manifest.ts'), [EDGE]],
    ...[
      `import * as extra from '${path}';`,
      `import '${path}';`,
      `export * from '${path}';`,
      `const extra = import('${path}');`,
      `const extra = require('${path}');`,
      `type Extra = import('${path}').PrintPageManifestV1;`,
      `const extra = '${path}';`,
      "import * as self from './print-upgrade-quote-plan-v1.ts';",
    ].map((extra): [string, string, string[]] => [extra, `${original}\n${extra}\n`, [REF]]),
  ];
  for (const [label, text, expected] of cases) {
    assert.notEqual(text, original, label);
    assert.deepEqual(wiringProblems(new Map(base).set(ADAPTER, text)), expected, label);
  }

  const withoutAdapter = new Map(base);
  withoutAdapter.delete(ADAPTER);
  assert.deepEqual(wiringProblems(withoutAdapter), [`${ADAPTER}: missing`]);
  for (const target of [path, './print-upgrade-quote-plan-v1.ts']) {
    const manifest = `${base.get(MODULE)}\nexport * from '${target}';\n`;
    assert.deepEqual(wiringProblems(new Map(base).set(MODULE, manifest)), [`${MODULE}: module reference`], target);
  }
});

test('anchor control: other consumers and same-basename files are never exempt', () => {
  const base = wiredModules();
  const refused = (path: string, text: string) =>
    assert.deepEqual(wiringProblems(new Map(base).set(path, text)), [`${path}: module reference`], `${path}: ${text.slice(0, 80)}`);

  for (const dir of ['src/', 'scripts/']) {
    for (const name of ['print-page-manifest-v1', 'print-upgrade-quote-plan-v1']) {
      const target = dir === 'src/' ? `./lib/${name}.ts` : `../src/lib/${name}.ts`;
      for (const extension of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']) {
        refused(`${dir}synthetic-consumer.${extension}`, `import * as used from '${target}';`);
      }
      for (const text of [
        `export * from '${target}';`, `const used = import('${target}');`, `const used = require('${target}');`,
        `import type { Used } from '${target}';`, `// see ${name}`,
      ]) refused(`${dir}synthetic-consumer.ts`, text);
    }
  }

  // Same basename elsewhere, even holding the approved adapter source verbatim.
  for (const name of ['print-page-manifest-v1.ts', 'print-upgrade-quote-plan-v1.ts']) {
    for (const dir of ['src/', 'src/lib/nested/', 'src/nested/lib/', 'scripts/', 'scripts/lib/', 'scripts/src/lib/']) {
      refused(`${dir}${name}`, base.get(ADAPTER)!);
    }
  }
});

// --- Planning ---

test('module exposes exact versions, a finite guard and no live imports', async () => {
  const mod = await api();
  assert.deepEqual([
    mod.PRINT_PAGE_MANIFEST_SCHEMA_V1, mod.PRINT_PAGE_RECONCILIATION_SCHEMA_V1,
    mod.NATIVE_DIGITAL_TEMPLATE_V1, mod.PRINT_INTERIOR_TEMPLATE_V1,
  ], Object.values(V));
  assert.ok(Number.isSafeInteger(mod.PRINT_PAGE_MANIFEST_MAX_PAGES_V1) && mod.PRINT_PAGE_MANIFEST_MAX_PAGES_V1 >= 40);
  const imports = parse(MODULE).statements.filter(ts.isImportDeclaration);
  assert.ok(imports.every((s) => (s.moduleSpecifier as ts.StringLiteral).text === 'node:crypto'));
});

for (const [n, format, r, f, q, hold] of MATRIX) {
  test(`N=${n} ${format}: plans ${r} pages with ${f} printed filler; quote ${q} -> ${hold ?? 'consistent'}`, async () => {
    const mod = await api();
    const m = manifestOf(mod, n, format);
    assert.deepEqual(
      [m.storyPageCount, m.expectedInteriorPageCount, m.printedFillerPageCount, m.blankPageCount, m.minimumInteriorPages],
      [n, r, f, 0, real.getMinimumTotalPages(format)]);
    assert.deepEqual(m.interior.map((p: any) => p.interiorPage), Array.from({ length: r }, (_, i) => i + 1));
    assert.ok(m.interior.every((p: any) => p.contentKey in TITLES));
    assert.deepEqual(m.interior.map((p: any) => [p.role, p.kind, p.storyIndex, TITLES[p.contentKey]]),
      realPages('buildPrintInteriorPdf', n, format));

    const result = mod.reconcilePrintPageEvidenceV1(evidence(m, q, q, r));
    assert.deepEqual([result.status, result.hold], [hold ? 'hold' : 'evidence_consistent', hold]);
    assert.deepEqual(result.counts, { expected: r, quoted: q, paid: q, measured: r }, 'reported, never normalized');
    assert.deepEqual([result.dispatchAuthorized, result.consentEstablished], [false, false]);
  });
}

test('plan: covers are excluded, matter maps to source pages and only filler is new', async () => {
  const mod = await api();
  const m = manifestOf(mod, 24);
  assert.deepEqual(m.excludedCovers, [{ sourcePage: 1, kind: 'front_cover' }, { sourcePage: 32, kind: 'back_cover' }]);
  assert.deepEqual(m.interior.map((p: any) => p.sourcePage), [...Array.from({ length: 30 }, (_, i) => i + 2), null, null]);
  assert.equal(m.source.evidence, 'asserted_not_measured');
  const filler = manifestOf(mod, 18).interior.filter((p: any) => p.role === 'printed_filler');
  const notes = 'notes_from_our_adventure';
  assert.deepEqual(filler.map((p: any) => p.contentKey), ['adventure_endpaper', 'one_more_brave_step',
    'star_map_of_the_story', 'a_memory_to_keep', 'copyright', notes, notes, notes]);
});

test('plan: identity is stable, key-order independent and bound to every input', async () => {
  const mod = await api();
  const m = manifestOf(mod, 24);
  assert.match(m.manifestId, /^[a-f0-9]{64}$/);
  assert.equal(mod.computePrintPageManifestIdV1(reverseKeys(plain(m))), m.manifestId);
  assert.equal(mod.planPrintPageManifestV1(reverseKeys(planInput(24))).manifest.manifestId, m.manifestId);
  const ids = [m, manifestOf(mod, 24, 'premium'), manifestOf(mod, 25), manifestOf(mod, 24, 'classic', { sha256: OTHER_SHA }),
    manifestOf(mod, 24, 'classic', { sourceRef: 'proof_synthetic_2' })].map((x) => x.manifestId);
  assert.equal(new Set(ids).size, ids.length);
});

test('plan: input is untouched; the manifest is frozen and does not alias input', async () => {
  const mod = await api();
  assert.equal(mod.planPrintPageManifestV1(deepFreeze(planInput(24))).ok, true);
  const input = planInput(24);
  const { manifest } = mod.planPrintPageManifestV1(input);
  assert.deepEqual(input, planInput(24));
  assert.ok(isDeepFrozen(manifest));
  const before = plain(manifest);
  input.source.identity.sha256 = OTHER_SHA;
  input.source.pages[3].storyIndex = 9;
  assert.deepEqual(plain(manifest), before);
});

test('plan: a 25-page unknown source holds and is never read as 25 story pages', async () => {
  const mod = await api();
  assert.equal(manifestOf(mod, 17).storyPageCount, 17, 'only explicit native anatomy resolves 25 source pages');
  for (const anatomy of ['unknown', 'external', 'manual', 'legacy', null, undefined]) {
    const mapped = planInput(17);
    mapped.source.anatomy = anatomy;
    const bare = { ...mapped, source: { anatomy, identity: mapped.source.identity } };
    for (const input of [mapped, bare]) {
      assert.deepEqual(mod.planPrintPageManifestV1(input), { ok: false, hold: 'source_anatomy_unsupported' });
    }
  }
  const conflated = planInput(25);
  conflated.source.identity.pageCount = 25;
  assert.deepEqual(mod.planPrintPageManifestV1(conflated), { ok: false, hold: 'source_count_invalid' });
});

// i = input, s = source, d = source identity, p = source pages (N=24: stories at p[3]..p[26])
type Corrupt = (i: any, s: any, d: any, p: any[]) => unknown;
const PLAN_CORRUPTIONS: Record<string, Corrupt[]> = {
  schema_version_unsupported: [(i) => (i.schemaVersion = 'hsb.print-page-manifest/2'), (i) => delete i.schemaVersion],
  template_version_unsupported: [
    (i) => (i.interiorTemplateVersion = 'hsb.print-interior/2'),
    (i, s) => (s.sourceTemplateVersion = 'hsb.native-digital-proof/2'),
  ],
  target_format_unsupported: [(i) => (i.targetFormat = 'digital'), (i) => (i.targetFormat = 'constructor')],
  input_invalid: [(i) => (i.approved = true), (i) => (i.source = 'native_digital')],
  source_identity_invalid: [
    (i, s, d) => (d.sha256 = 'A'.repeat(64)), (i, s, d) => (d.sha256 = 'a'.repeat(63)), (i, s, d) => delete d.sha256,
    (i, s, d) => (d.sourceRef = '  '), (i, s, d) => (d.sourceRef = 'x'.repeat(5000)),
  ],
  source_count_invalid: [
    (i, s, d) => (d.pageCount = '32'), (i, s, d) => (d.pageCount = 2 ** 53), (i, s) => (s.storyPageCount = 24.5),
    (i, s) => (s.storyPageCount = NaN), (i, s) => (s.storyPageCount = 0), (i, s) => (s.storyPageCount = 25),
  ],
  source_mapping_invalid: [
    (i, s) => (s.pages = { length: 32 }),
    (i, s, d, p) => p.pop(),
    (i, s, d, p) => p.push({ sourcePage: 33, role: 'cover', kind: 'back_cover' }),
    (i, s, d, p) => delete p[5],
    (i, s, d, p) => (p[5] = null),
    (i, s, d, p) => (p[5].sourcePage = 5),
    (i, s, d, p) => (p[31].sourcePage = 33),
    (i, s, d, p) => (p[5].sourcePage = '6'),
    (i, s, d, p) => ([p[3].storyIndex, p[4].storyIndex] = [1, 0]),
    (i, s, d, p) => (p[4].storyIndex = 0),
    (i, s, d, p) => delete p[4].storyIndex,
    (i, s, d, p) => p.slice(3, 27).forEach((page) => (page.storyIndex += 1)),
    (i, s, d, p) => (p[1].storyIndex = 0),
    (i, s, d, p) => (p[0] = { sourcePage: 1, role: 'story', kind: 'story', storyIndex: 0 }),
    (i, s, d, p) => (p[31].kind = 'front_cover'),
    (i, s, d, p) => (p[27].kind = 'closing'),
    (i, s, d, p) => (p[1].role = 'back_matter'),
    (i, s, d, p) => (p[30] = { sourcePage: 31, role: 'blank', kind: 'blank' }),
    (i, s, d, p) => (p[5].note = 'x'),
  ],
};

test('plan: each single corruption of a valid source holds with its own code', async () => {
  const mod = await api();
  for (const [hold, corruptions] of Object.entries(PLAN_CORRUPTIONS)) {
    for (const corrupt of corruptions) {
      const input = planInput(24);
      assert.equal(mod.planPrintPageManifestV1(input).ok, true, 'positive control');
      corrupt(input, input.source, input.source.identity, input.source.pages);
      assert.deepEqual(mod.planPrintPageManifestV1(input), { ok: false, hold }, String(corrupt));
    }
  }
});

test('plan: the size guard accepts its limit and holds one page above it', async () => {
  const mod = await api();
  const max = mod.PRINT_PAGE_MANIFEST_MAX_PAGES_V1;
  assert.equal(manifestOf(mod, max - 8).source.identity.pageCount, max);
  assert.deepEqual(mod.planPrintPageManifestV1(planInput(max - 7)), { ok: false, hold: 'size_limit_exceeded' });
});

test('plan and reconcile: non-object and hostile input holds without throwing', async () => {
  const mod = await api();
  const get = () => { throw new Error('hostile'); };
  for (const input of [
    undefined, null, 25, 'x', true, [], () => {}, new Date(0),
    new Proxy({}, { get, has: get, ownKeys: get, getPrototypeOf: get, getOwnPropertyDescriptor: get }),
    Object.defineProperty({}, 'schemaVersion', { enumerable: true, get }),
  ]) {
    assert.deepEqual(mod.planPrintPageManifestV1(input), { ok: false, hold: 'input_invalid' });
    const { status, hold, dispatchAuthorized, consentEstablished } = mod.reconcilePrintPageEvidenceV1(input);
    assert.deepEqual([status, hold, dispatchAuthorized, consentEstablished], ['hold', 'input_invalid', false, false]);
  }
});

// --- Reconciliation ---

test('reconcile: exact consistent result is evidence only, never dispatch or consent', async () => {
  const mod = await api();
  const manifest = manifestOf(mod, 24);
  const input = deepFreeze(evidence(manifest, 32));
  const before = plain(input);
  const result = mod.reconcilePrintPageEvidenceV1(input);
  assert.deepEqual(result, {
    schemaVersion: V.reconciliation,
    status: 'evidence_consistent',
    hold: null,
    manifestId: manifest.manifestId,
    counts: { expected: 32, quoted: 32, paid: 32, measured: 32 },
    meaning: 'evidence_consistency_only',
    measurementBasis: 'supplied_unverified_attestation',
    dispatchAuthorized: false,
    consentEstablished: false,
  });
  assert.ok(isDeepFrozen(result));
  assert.deepEqual(plain(input), before);
  assert.equal(mod.reconcilePrintPageEvidenceV1(reverseKeys(before)).hold, null, 'stored JSON may reorder keys');
});

test('reconcile: an odd interior holds even when every count agrees', async () => {
  const mod = await api();
  for (const [n, count, hold] of [[26, 32, null], [25, 31, 'expected_interior_odd'], [27, 33, 'expected_interior_odd']] as const) {
    assert.equal(mod.reconcilePrintPageEvidenceV1(evidence(manifestOf(mod, n, 'premium'), count)).hold, hold);
  }
});

const GROUPS = ['quoted', 'paid', 'measured'];

test('reconcile: equal counts from another manifest or source do not transfer', async () => {
  const mod = await api();
  const target = manifestOf(mod, 26, 'premium');
  for (const other of [
    manifestOf(mod, 26, 'classic'),
    manifestOf(mod, 26, 'premium', { sha256: OTHER_SHA }),
    manifestOf(mod, 26, 'premium', { sourceRef: 'proof_synthetic_2' }),
  ]) {
    const foreign = evidence(other, 32);
    assert.equal(mod.reconcilePrintPageEvidenceV1(foreign).hold, null);
    for (const g of GROUPS) {
      const mixed = { ...evidence(target, 32), [g]: foreign[g] };
      assert.equal(mod.reconcilePrintPageEvidenceV1(mixed).hold, `${g}_binding_mismatch`);
    }
  }
});

test('reconcile: each corrupted evidence field turns a matching positive into a hold', async () => {
  const mod = await api();
  const manifest = manifestOf(mod, 24);
  const holds = (hold: string, corrupt: (e: any) => unknown): any => {
    const input = evidence(manifest, 32);
    assert.equal(mod.reconcilePrintPageEvidenceV1(input).hold, null, 'positive control');
    corrupt(input);
    const result = mod.reconcilePrintPageEvidenceV1(input);
    assert.deepEqual([result.status, result.hold, result.dispatchAuthorized, result.consentEstablished],
      ['hold', hold, false, false], String(corrupt));
    return result;
  };
  for (const g of GROUPS) {
    holds(`${g}_evidence_missing`, (e) => delete e[g]);
    holds(`${g}_evidence_missing`, (e) => (e[g] = null));
    holds(`${g}_evidence_invalid`, (e) => (e[g] = 32));
    holds(`${g}_evidence_invalid`, (e) => (e[g].approved = true));
    holds(`${g}_evidence_invalid`, (e) => (e[g].manifestId = 'latest'));
    for (const bad of ['32', 32.5, NaN, Infinity, 0, -32, 2 ** 53, mod.PRINT_PAGE_MANIFEST_MAX_PAGES_V1 + 1, null, undefined]) {
      const { counts } = holds(`${g}_evidence_invalid`, (e) => (e[g].interiorPageCount = bad));
      assert.equal(counts[g], null, 'an invalid count is never coerced');
    }
    for (const [key, other] of [['manifestId', OTHER_SHA], ['sourceSha256', OTHER_SHA], ['targetFormat', 'premium']]) {
      holds(`${g}_evidence_invalid`, (e) => delete e[g][key]);
      holds(`${g}_binding_mismatch`, (e) => (e[g][key] = other));
    }
    for (const count of [30, 31, 34]) {
      const { counts } = holds(`${g}_count_mismatch`, (e) => (e[g].interiorPageCount = count));
      assert.deepEqual(counts, { expected: 32, quoted: 32, paid: 32, measured: 32, [g]: count });
    }
  }
  holds('quoted_evidence_invalid', (e) => (e.quoted.quoteId = ''));
  holds('paid_evidence_invalid', (e) => delete e.paid.receiptId);
  holds('paid_binding_mismatch', (e) => (e.paid.quoteId = 'quote_other'));
  holds('measured_evidence_invalid', (e) => (e.measured.basis = 'verified'));
  holds('final_interior_mismatch', (e) => (e.measured.finalInteriorSha256 = OTHER_SHA));
  holds('final_interior_identity_invalid', (e) => delete e.finalInteriorSha256);
  holds('final_interior_identity_invalid', (e) => (e.finalInteriorSha256 = 'C'.repeat(64)));
  holds('final_interior_matches_source', (e) => (e.finalInteriorSha256 = e.measured.finalInteriorSha256 = SOURCE_SHA));
  holds('schema_version_unsupported', (e) => (e.schemaVersion = 'hsb.print-page-reconciliation/2'));
  holds('input_invalid', (e) => (e.consentEstablished = true));
  holds('manifest_invalid', (e) => delete e.manifest);
});

const FORGERIES: ((m: any) => unknown)[] = [
  (m) => (m.expectedInteriorPageCount = 30),
  (m) => ([m.printedFillerPageCount, m.blankPageCount] = [0, 2]),
  (m) => (m.interior[31].role = 'blank'),
  (m) => m.interior.pop(),
  (m) => m.interior.reverse(),
  (m) => (m.interior[31].sourcePage = 31),
  (m) => m.excludedCovers.pop(),
  (m) => (m.minimumInteriorPages = 24),
  (m) => (m.storyPageCount = 25),
  (m) => (m.source.identity.pageCount = 25),
  (m) => (m.source.anatomy = 'manual'),
  (m) => (m.source.evidence = 'measured'),
  (m) => (m.source.sourceTemplateVersion = 'hsb.native-digital-proof/2'),
  (m) => (m.interiorTemplateVersion = 'hsb.print-interior/2'),
  (m) => (m.schemaVersion = 'hsb.print-page-manifest/2'),
  (m) => (m.targetFormat = 'premium'),
  (m) => (m.approved = true),
];

test('reconcile: forged manifests hold even when resealed with a matching id', async () => {
  const mod = await api();
  const genuine = plain(manifestOf(mod, 24));
  const holdFor = (m: any) => mod.reconcilePrintPageEvidenceV1(evidence(m, 32)).hold;
  assert.equal(mod.computePrintPageManifestIdV1(genuine), genuine.manifestId);
  assert.equal(holdFor(genuine), null);
  for (const forge of FORGERIES) {
    const forged = plain(genuine);
    forge(forged);
    assert.equal(holdFor(forged), 'manifest_invalid', `stale id: ${forge}`);
    forged.manifestId = mod.computePrintPageManifestIdV1(forged);
    assert.notEqual(forged.manifestId, genuine.manifestId);
    assert.equal(holdFor(forged), 'manifest_invalid', `resealed: ${forge}`);
  }
  assert.equal(holdFor({ ...genuine, manifestId: OTHER_SHA }), 'manifest_invalid');
  const cyclic = plain(genuine);
  cyclic.self = cyclic;
  assert.equal(holdFor(cyclic), 'manifest_invalid');
});

// --- Review round 1 hardening ---

// Engineering cap on canonical JSON, in serialized UTF-8 bytes. Not product policy.
const KIB = 1024;
const CANONICAL_CAP = 256 * KIB;

test('identity: canonical content is capped by serialized UTF-8 bytes, not JS length', async () => {
  const { computePrintPageManifestIdV1: idOf } = await api();
  const envelope = Buffer.byteLength(JSON.stringify({ pad: '' }));
  // [label, repeated text, UTF-8 bytes per repeat once serialized]
  for (const [label, unit, bytes] of [['ascii', 'x', 1], ['multibyte', 'é', 2], ['escaped', '"', 2]] as const) {
    const fits = { pad: unit.repeat((CANONICAL_CAP - envelope) / bytes) };
    assert.equal(Buffer.byteLength(JSON.stringify(fits)), CANONICAL_CAP, `${label}: fixture is exactly at the cap`);
    assert.match(String(idOf(fits)), /^[a-f0-9]{64}$/, `${label}: at the cap`);
    assert.equal(idOf({ pad: `${fits.pad}x` }), null, `${label}: one byte over`);
  }
  assert.equal(idOf({ pad: 'x'.repeat(270 * KIB) }), null, 'oversized value');
  assert.equal(idOf({ ['k'.repeat(270 * KIB)]: 1 }), null, 'oversized key');
});

test('identity: repeated references to one shared string count every time', async () => {
  const { computePrintPageManifestIdV1: idOf } = await api();
  const shared = 'x'.repeat(10 * KIB);
  assert.match(String(idOf({ list: Array(20).fill(shared) })), /^[a-f0-9]{64}$/, 'about 200 KiB fits');
  assert.equal(idOf({ list: Array(30).fill(shared) }), null, 'about 300 KiB in an array');
  assert.equal(idOf(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, shared]))), null, 'across keys');
});

test('reconcile: an oversized manifest holds with every count unknown', async () => {
  const mod = await api();
  const genuine = plain(manifestOf(mod, 24));
  assert.equal(mod.reconcilePrintPageEvidenceV1(evidence(genuine, 32)).hold, null, 'positive control');
  const shared = 'x'.repeat(10 * KIB);
  for (const inflate of [
    (m: any) => (m.source.identity.sourceRef = 'x'.repeat(270 * KIB)),
    (m: any) => (m.note = 'é'.repeat(140 * KIB)),
    (m: any) => m.interior.forEach((page: any) => (page.contentKey = shared)),
  ]) {
    const inflated = plain(genuine);
    inflate(inflated);
    const result = mod.reconcilePrintPageEvidenceV1(evidence(inflated, 32));
    assert.deepEqual([result.status, result.hold, result.manifestId], ['hold', 'manifest_invalid', null], String(inflate));
    assert.deepEqual(result.counts, { expected: null, quoted: null, paid: null, measured: null });
    assert.deepEqual([result.dispatchAuthorized, result.consentEstablished], [false, false]);
  }
});

test('identity and reconcile: the largest permitted manifest stays under the byte cap', async () => {
  const mod = await api();
  const n = mod.PRINT_PAGE_MANIFEST_MAX_PAGES_V1 - 8;
  for (const format of ['classic', 'premium']) {
    const manifest = manifestOf(mod, n, format, { sourceRef: 'r'.repeat(200) });
    assert.ok(Buffer.byteLength(JSON.stringify(manifest)) < CANONICAL_CAP);
    assert.equal(mod.computePrintPageManifestIdV1(plain(manifest)), manifest.manifestId);
    assert.equal(mod.reconcilePrintPageEvidenceV1(evidence(plain(manifest), n + 6)).hold, null);
  }
});

test('plan: every matter page names its own content, independent of shared titles', async () => {
  const mod = await api();
  for (const [n, format] of MATRIX) {
    const matter = manifestOf(mod, n, format).interior.filter((p: any) => /^(front|back)_matter$/.test(p.role));
    assert.deepEqual(matter.map((p: any) => p.kind), ['title', 'dedication', 'end', 'copyright', 'belongs', 'closing']);
    for (const page of matter) assert.equal(page.contentKey, page.kind, `N=${n} ${format} page ${page.interiorPage}`);
  }
});
