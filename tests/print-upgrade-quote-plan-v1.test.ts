/**
 * Dormant digital-to-print quote page planning adapter (v1, UNWIRED).
 *
 * All fixtures are SYNTHETIC. No PDF is opened, rendered or measured and no
 * provider, order store or live offer code runs. The anatomy in these fixtures
 * is asserted by the test, exactly as a caller would assert it: a plan built
 * from it is arithmetic over untrusted claims, not approval or authorization.
 *
 * Page order, minimums and filler belong to print-page-manifest-v1. Expected
 * manifests therefore come from that module, never from a second copy here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';

import {
  NATIVE_DIGITAL_TEMPLATE_V1,
  PRINT_INTERIOR_TEMPLATE_V1,
  PRINT_PAGE_MANIFEST_MAX_PAGES_V1,
  PRINT_PAGE_MANIFEST_SCHEMA_V1,
  computePrintPageManifestIdV1,
  planPrintPageManifestV1,
} from '../src/lib/print-page-manifest-v1.ts';

const MODULE = 'src/lib/print-upgrade-quote-plan-v1.ts';
const SCHEMA = 'hsb.print-upgrade-quote-plan/1';
const repoUrl = (rel: string) => new URL(`../${rel}`, import.meta.url);

/** Loads the module under test; absence is an assertion failure in each test. */
async function api(): Promise<any> {
  let mod: any = null;
  let failure = '';
  try {
    mod = await import(repoUrl(MODULE).href);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  assert.ok(mod, `${MODULE} is not implemented or does not load: ${failure}`);
  assert.equal(mod.PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1, SCHEMA);
  assert.equal(typeof mod.planPrintUpgradeQuotePagesV1, 'function');
  return mod;
}

// --- Synthetic fixtures ---

const SOURCE_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

const sourcePages = (n: number): any[] => [
  { role: 'cover', kind: 'front_cover' },
  ...['title', 'dedication'].map((kind) => ({ role: 'front_matter', kind })),
  ...Array.from({ length: n }, (_, storyIndex) => ({ role: 'story', kind: 'story', storyIndex })),
  ...['end', 'copyright', 'belongs', 'closing'].map((kind) => ({ role: 'back_matter', kind })),
  { role: 'cover', kind: 'back_cover' },
].map((row, i) => ({ sourcePage: i + 1, ...row }));

const planningSource = (n: number): any => ({
  anatomy: 'native_digital',
  sourceTemplateVersion: NATIVE_DIGITAL_TEMPLATE_V1,
  identity: { sourceRef: 'proof_synthetic_1', sha256: SOURCE_SHA, pageCount: n + 8 },
  storyPageCount: n,
  pages: sourcePages(n),
});

const handoff = (n = 24): any => ({
  schemaVersion: SCHEMA,
  interiorTemplateVersion: PRINT_INTERIOR_TEMPLATE_V1,
  approvedSource: { sha256: SOURCE_SHA, pageCount: n + 8, label: null },
  planningSource: planningSource(n),
});

/** What the existing offer can supply today: identity and a count, no anatomy. */
const bareHandoff = (pageCount: number, label: string | null = null): any => ({
  schemaVersion: SCHEMA,
  interiorTemplateVersion: PRINT_INTERIOR_TEMPLATE_V1,
  approvedSource: { sha256: SOURCE_SHA, pageCount, label },
});

function canonicalManifest(source: any, targetFormat: 'classic' | 'premium'): any {
  const planned = planPrintPageManifestV1({
    schemaVersion: PRINT_PAGE_MANIFEST_SCHEMA_V1,
    interiorTemplateVersion: PRINT_INTERIOR_TEMPLATE_V1,
    targetFormat,
    source,
  });
  if (planned.ok === false) assert.fail(`fixture must be canonical, got ${planned.hold}`);
  return planned.manifest;
}

/** The complete refusal: exact equality proves no partial counts or manifests leak. */
const held = (hold: string) => ({
  ok: false,
  schemaVersion: SCHEMA,
  hold,
  consentEstablished: false,
  dispatchAuthorized: false,
});

const plain = (value: unknown): any => JSON.parse(JSON.stringify(value));

function deepFreeze(value: any): any {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

const isDeepFrozen = (value: any): boolean =>
  !value || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));

function reverseKeys(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reverseKeys(value[key])]));
}

// --- Source anchors: characterize the repo, so they pass before the module exists ---

test('anchor: the stored approved source is only sha256, pageCount and label', () => {
  assert.match(
    readFileSync(repoUrl('src/lib/orders.ts'), 'utf8'),
    /approvedSource: \{ sha256: string; pageCount: number; label: string \| null \};/,
    'if the offer starts carrying anatomy, revisit the handoff boundary',
  );
});

test('anchor: nothing calls the adapter, and only the adapter may use the manifest', () => {
  const adapter = 'lib/print-upgrade-quote-plan-v1.ts';
  const manifest = 'lib/print-page-manifest-v1.ts';
  for (const dir of ['src/', 'scripts/']) {
    for (const entry of readdirSync(repoUrl(dir), { recursive: true }) as string[]) {
      if (!/\.(tsx?|m?js)$/.test(entry)) continue;
      const isAdapter = dir === 'src/' && entry === adapter;
      const isManifest = dir === 'src/' && entry === manifest;
      const text = readFileSync(new URL(entry, repoUrl(dir)), 'utf8');
      if (!isAdapter) assert.doesNotMatch(text, /print-upgrade-quote-plan-v1/, `${dir}${entry}`);
      if (!isAdapter && !isManifest) assert.doesNotMatch(text, /print-page-manifest-v1/, `${dir}${entry}`);
    }
  }
});

// --- Module boundary ---

test('module: the manifest helper is the only runtime import and no page rule is copied', async () => {
  await api();
  const source = ts.createSourceFile(MODULE, readFileSync(repoUrl(MODULE), 'utf8'), ts.ScriptTarget.ES2022, true);
  const runtimeImports: string[] = [];
  const numbers: number[] = [];
  const impure: string[] = [];
  const forbidden = ['process', 'fetch', 'console', 'Date', 'Math', 'globalThis', 'eval', 'setTimeout'];
  const visit = (node: ts.Node): void => {
    // Only a whole `import type` is erased; `import { type X }` still loads the module.
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      runtimeImports.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      runtimeImports.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === 'require')) {
      runtimeImports.push(node.getText());
    } else if (ts.isNumericLiteral(node)) {
      numbers.push(Number(node.text));
    } else if (ts.isIdentifier(node) && forbidden.includes(node.text)) {
      impure.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(runtimeImports, ['./print-page-manifest-v1.ts']);
  assert.deepEqual(numbers.filter((value) => value > 2), [], 'minimums, matter and cover counts stay canonical');
  assert.deepEqual(impure, []);
});

// --- Planning ---

test('plan: an explicit 24-story, 32-page native source plans classic 32 and premium 30', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const result = plan(handoff());
  assert.deepEqual(result, {
    ok: true,
    schemaVersion: SCHEMA,
    meaning: 'planning_only',
    sourceEvidence: 'asserted_not_measured',
    sourceProvenance: 'untrusted_caller_assertion',
    quotePageCounts: { classic: 32, premium: 30 },
    manifests: {
      classic: canonicalManifest(planningSource(24), 'classic'),
      premium: canonicalManifest(planningSource(24), 'premium'),
    },
    consentEstablished: false,
    dispatchAuthorized: false,
  });
});

test('plan: counts and ids are those of the canonical manifests for every even plan', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  // [story pages, classic, premium]; 17 story pages is an explicit 25-page source.
  for (const [n, classic, premium] of [[17, 32, 24], [18, 32, 24], [24, 32, 30], [26, 32, 32], [32, 38, 38]]) {
    const result = plan(handoff(n));
    assert.equal(result.ok, true, `N=${n}: ${result.hold}`);
    assert.deepEqual(result.quotePageCounts, { classic, premium }, `N=${n}`);
    for (const format of ['classic', 'premium'] as const) {
      const manifest = result.manifests[format];
      const expected = canonicalManifest(planningSource(n), format);
      assert.deepEqual(manifest, expected, `N=${n} ${format}`);
      assert.equal(manifest.manifestId, expected.manifestId);
      assert.equal(computePrintPageManifestIdV1(manifest), manifest.manifestId);
      assert.equal(manifest.targetFormat, format);
      assert.equal(manifest.expectedInteriorPageCount, result.quotePageCounts[format]);
      assert.equal(manifest.source.evidence, 'asserted_not_measured');
    }
    assert.notEqual(result.manifests.classic.manifestId, result.manifests.premium.manifestId);
  }
});

test('hold: a source count alone never plans, whatever its value or label', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  for (const pageCount of [24, 25, 30, 32, 38]) {
    for (const label of [null, 'native digital proof, 24 story pages', 'classic']) {
      const bare = bareHandoff(pageCount, label);
      assert.deepEqual(plan(bare), held('planning_source_missing'), `${pageCount} ${label}`);
      assert.deepEqual(plan({ ...bare, planningSource: null }), held('planning_source_missing'));
      assert.deepEqual(plan({ ...bare, planningSource: undefined }), held('planning_source_missing'));
    }
  }
});

test('hold: unknown, external, manual or absent anatomy refuses even with a full mapping', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  for (const anatomy of ['unknown', 'external', 'manual', 'legacy', 'digital', '', null, undefined]) {
    for (const n of [17, 24]) {
      const input = handoff(n);
      input.planningSource.anatomy = anatomy;
      assert.deepEqual(plan(input), held('source_anatomy_unsupported'), String(anatomy));
    }
  }
  const missing = handoff();
  delete missing.planningSource.anatomy;
  assert.deepEqual(plan(missing), held('source_anatomy_unsupported'));
  // Order-record facts are not an anatomy claim.
  const orderFacts = { bookFormat: 'digital', layoutVersion: 'synthetic', proofVersion: 'proof_synthetic_1', storyPageCount: 24 };
  assert.deepEqual(plan({ ...bareHandoff(32), planningSource: orderFacts }), held('source_anatomy_unsupported'));
});

test('hold: one odd target refuses the whole plan, with no rounding and no partial result', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  // N=25: classic is an even 32 but premium is 31. N=27: both are 33.
  for (const [n, classic, premium] of [[25, 32, 31], [27, 33, 33]]) {
    assert.equal(canonicalManifest(planningSource(n), 'classic').expectedInteriorPageCount, classic);
    assert.equal(canonicalManifest(planningSource(n), 'premium').expectedInteriorPageCount, premium);
    assert.deepEqual(plan(handoff(n)), held('expected_interior_odd'), `N=${n}`);
  }
});

test('hold: anatomy for another file or another count does not transfer to the approved source', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const mismatches: ((i: any) => unknown)[] = [
    (i) => (i.approvedSource.sha256 = OTHER_SHA),
    (i) => (i.planningSource.identity.sha256 = OTHER_SHA),
    (i) => (i.approvedSource.pageCount = 25),
    (i) => (i.approvedSource.pageCount = 30),
    (i) => (i.approvedSource.pageCount = 34),
    (i) => (i.planningSource = planningSource(26)),
  ];
  for (const corrupt of mismatches) {
    const input = handoff();
    assert.equal(plan(input).ok, true, 'positive control');
    corrupt(input);
    assert.deepEqual(plan(input), held('approved_source_mismatch'), String(corrupt));
  }
});

// i = handoff, a = approved source, s = planning source, p = source pages
type Corrupt = (i: any, a: any, s: any, p: any[]) => unknown;
const CORRUPTIONS: Record<string, Corrupt[]> = {
  schema_version_unsupported: [
    (i) => (i.schemaVersion = 'hsb.print-upgrade-quote-plan/2'),
    (i) => (i.schemaVersion = PRINT_PAGE_MANIFEST_SCHEMA_V1),
    (i) => delete i.schemaVersion,
  ],
  template_version_unsupported: [
    (i) => (i.interiorTemplateVersion = 'hsb.print-interior/2'),
    (i) => delete i.interiorTemplateVersion,
    (i, a, s) => (s.sourceTemplateVersion = 'hsb.native-digital-proof/2'),
    (i, a, s) => (s.sourceTemplateVersion = null),
  ],
  input_invalid: [
    (i) => (i.orderId = 'ord_synthetic'),
    (i) => (i.quotePageCounts = { classic: 32, premium: 32 }),
    (i) => (i.consentEstablished = true),
    (i) => (i.dispatchAuthorized = true),
    (i) => (i.planningSource = 'native_digital'),
    (i) => (i.planningSource = []),
    (i, a, s) => (s.evidence = 'measured'),
    (i, a, s) => delete s.pages,
    // The canonical planner checks the exact source keys before reading identity.
    (i, a, s) => delete s.identity,
  ],
  approved_source_invalid: [
    (i) => delete i.approvedSource,
    (i) => (i.approvedSource = null),
    (i) => (i.approvedSource = [SOURCE_SHA, 32, null]),
    (i, a) => (i.approvedSource = Object.create(a)),
    (i, a) => (a.anatomy = 'native_digital'),
    (i, a) => delete a.sha256,
    (i, a) => (a.sha256 = 'A'.repeat(64)),
    (i, a) => (a.sha256 = 'a'.repeat(63)),
    (i, a) => delete a.pageCount,
    (i, a) => (a.pageCount = '32'),
    (i, a) => (a.pageCount = 32.5),
    (i, a) => (a.pageCount = 0),
    (i, a) => (a.pageCount = NaN),
    (i, a) => delete a.label,
    (i, a) => (a.label = 32),
  ],
  source_identity_invalid: [
    (i, a, s) => delete s.identity.sourceRef,
    (i, a, s) => (s.identity.sha256 = 'A'.repeat(64)),
  ],
  source_count_invalid: [
    (i, a, s) => (s.identity.pageCount = 33),
    (i, a, s) => (s.storyPageCount = 32),
    (i, a, s) => (s.storyPageCount = '24'),
    (i, a, s) => (s.storyPageCount = undefined),
  ],
  source_mapping_invalid: [
    (i, a, s) => (s.pages = []),
    (i, a, s) => (s.pages = null),
    (i, a, s) => (s.pages = sourcePages(23)),
    (i, a, s, p) => p.pop(),
    (i, a, s, p) => p.reverse(),
    (i, a, s, p) => delete p[5],
    (i, a, s, p) => (p[5].sourcePage = 5),
    (i, a, s, p) => (p[4].storyIndex = 0),
    (i, a, s, p) => (p[27].kind = 'closing'),
    (i, a, s, p) => (p[30] = { sourcePage: 31, role: 'blank', kind: 'blank' }),
  ],
};

test('hold: each single corruption of a valid handoff refuses with its own code', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  for (const [hold, corruptions] of Object.entries(CORRUPTIONS)) {
    for (const corrupt of corruptions) {
      const input = handoff();
      assert.equal(plan(input).ok, true, 'positive control');
      corrupt(input, input.approvedSource, input.planningSource, input.planningSource.pages);
      const result = plan(input);
      assert.deepEqual(result, held(hold), String(corrupt));
      assert.ok(isDeepFrozen(result));
    }
  }
});

test('hold: the canonical size guard still applies', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const n = PRINT_PAGE_MANIFEST_MAX_PAGES_V1 - 8;
  assert.equal(plan(handoff(n)).ok, true);
  assert.deepEqual(plan(handoff(n + 1)), held('size_limit_exceeded'));
});

// --- Hostile runtime input ---

test('hold: malformed and hostile values refuse without throwing', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const boom = () => { throw new Error('hostile'); };
  const hostile = () => new Proxy({}, {
    get: boom, has: boom, ownKeys: boom, getPrototypeOf: boom, getOwnPropertyDescriptor: boom,
  });
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const values = [undefined, null, 32, 'x', true, [], () => {}, new Date(0), Object.create(handoff()), hostile(), revoked()];
  values.forEach((value, index) => {
    assert.deepEqual(plan(value), held('input_invalid'), `value ${index}`);
  });
  for (const make of [hostile, revoked]) {
    assert.deepEqual(plan({ ...handoff(), approvedSource: make() }), held('approved_source_invalid'));
    assert.deepEqual(plan({ ...handoff(), planningSource: make() }), held('input_invalid'));
  }
});

test('hold: accessors are refused at every depth and never invoked', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  // [hold, object owning the property, property]
  const cases: [string, (i: any) => any, string][] = [
    ['input_invalid', (i) => i, 'schemaVersion'],
    ['input_invalid', (i) => i, 'planningSource'],
    ['input_invalid', (i) => i, 'approvedSource'],
    ['approved_source_invalid', (i) => i.approvedSource, 'sha256'],
    ['approved_source_invalid', (i) => i.approvedSource, 'label'],
    ['input_invalid', (i) => i.planningSource, 'anatomy'],
    ['source_identity_invalid', (i) => i.planningSource.identity, 'sha256'],
    ['source_mapping_invalid', (i) => i.planningSource.pages[3], 'storyIndex'],
  ];
  for (const [hold, ownerOf, key] of cases) {
    const input = handoff();
    const owner = ownerOf(input);
    const value = owner[key];
    let calls = 0;
    Object.defineProperty(owner, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        calls += 1;
        return value;
      },
    });
    assert.deepEqual(plan(input), held(hold), key);
    assert.equal(calls, 0, `${key} getter was invoked`);
  }
});

test('hold: a source whose sourceRef differs between the two format reads refuses', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const ref = 'proof_synthetic_1';
  const otherRef = 'proof_synthetic_2';
  // Answers successive sourceRef reads from `refs`; everything else is the valid fixture.
  const planWithRefs = (refs: string[]): any => {
    const input = handoff();
    let reads = 0;
    input.planningSource.identity = new Proxy(input.planningSource.identity, {
      getOwnPropertyDescriptor: (target, key) => {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key !== 'sourceRef' || !descriptor) return descriptor;
        const value = refs[reads];
        reads += 1;
        return { ...descriptor, value };
      },
    });
    const result = plan(input);
    assert.equal(reads, refs.length, 'sourceRef is read once per format');
    return result;
  };

  // Positive controls: a normal source, then a Proxy that answers consistently.
  const normal = plan(handoff());
  assert.equal(normal.ok, true, 'positive control');
  assert.equal(normal.manifests.classic.source.identity.sourceRef, ref);
  assert.equal(normal.manifests.premium.source.identity.sourceRef, ref);
  assert.deepEqual(planWithRefs([ref, ref]), normal);
  assert.equal(planWithRefs([otherRef, otherRef]).ok, true, 'the other ref is valid by itself');

  for (const refs of [[ref, otherRef], [otherRef, ref]]) {
    const result = planWithRefs(refs);
    assert.deepEqual(result, held('input_invalid'), refs.join(' then '));
    assert.ok(isDeepFrozen(result));
  }
});

// --- Determinism and immutability ---

test('plan: the result is deterministic, key-order independent and ignores the label', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  const expected = plan(handoff());
  assert.equal(expected.ok, true);
  assert.deepEqual(plan(handoff()), expected);
  assert.deepEqual(plan(reverseKeys(handoff())), expected);
  for (const label of ['', 'external.pdf', 'classic, 38 pages']) {
    const labelled = handoff();
    labelled.approvedSource.label = label;
    assert.deepEqual(plan(labelled), expected, label);
  }
});

test('plan: input is untouched and the frozen result does not alias it', async () => {
  const { planPrintUpgradeQuotePagesV1: plan } = await api();
  assert.equal(plan(deepFreeze(handoff())).ok, true);
  const input = handoff();
  const result = plan(input);
  assert.deepEqual(input, handoff());
  assert.ok(isDeepFrozen(result));
  const before = plain(result);
  input.approvedSource.sha256 = OTHER_SHA;
  input.planningSource.identity.sha256 = OTHER_SHA;
  input.planningSource.pages[3].storyIndex = 9;
  assert.deepEqual(plain(result), before);
});
