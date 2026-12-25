/**
 * Opt-in producer observation for native digital PDFs.
 *
 * The observation reports what the real renderer's pageAdded events did while
 * producing one exact Buffer. It is NOT an independent measurement of the final
 * bytes and NOT approval, custody or authorization of any kind.
 *
 * Everything is fictional and in memory: no files written, no sockets (images
 * are data: URLs), no renderer or PDFKit mocks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { buildPdf, ModernLayoutMetadataError, UnknownLayoutVersionError } from '../src/lib/pdf-builder.ts';
import type { BuildPdfOptions } from '../src/lib/pdf-builder.ts';
import type { OrderRecord } from '../src/lib/orders.ts';
import type { StoryContent } from '../src/lib/fulfillment-types.ts';

const LIMIT = { timeout: 120_000 };

// --- Inert in-memory art ---

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A flat opaque RGB square: no alpha, no metadata. */
function inertPng(size = 4): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  const stride = 1 + size * 3;
  const rows = Buffer.alloc(stride * size, 0x99);
  for (let y = 0; y < size; y += 1) rows[y * stride] = 0; // filter: none
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ART = `data:image/png;base64,${inertPng().toString('base64')}`;

// --- Fictional fixtures ---

const TITLE = 'Zephyr Lantern Path';
const CHILD = 'Quillon Testfixture';
const ORDER_ID = 'ord_fictional_observation';
const EMAIL = 'fixture@example.invalid';
const PROSE = 'A paper lantern drifts past marker';
const PRIVATE = [TITLE, CHILD, 'Quillon', ORDER_ID, EMAIL, PROSE, 'data:'];

function makeStory(count: number, title = TITLE, textLayout?: unknown): StoryContent {
  return {
    title,
    characterDescription: 'A fictional fixture.',
    pages: Array.from({ length: count }, (_, i) => ({
      pageNum: i + 1,
      sceneTitle: `Scene ${i + 1}`,
      story: `${PROSE} ${i + 1}.`,
      imagePrompt: 'unused',
      ...(textLayout ? { textLayout } : {}),
    })),
  } as unknown as StoryContent;
}

const makeOrder = (extra: Record<string, unknown> = {}): OrderRecord =>
  ({ id: ORDER_ID, childName: CHILD, email: EMAIL, bookFormat: 'digital', ...extra }) as unknown as OrderRecord;

/** Slot 0 is the cover; slots 1..n are story art. */
const slots = (count: number, url: string | null): (string | null)[] => Array.from({ length: count + 1 }, () => url);

/** Cast so this file runs against a renderer that lacks the option. */
const observing = (onProducerObservation: (evidence: any) => void, extra: BuildPdfOptions = {}): BuildPdfOptions =>
  ({ ...extra, onProducerObservation }) as BuildPdfOptions;

/**
 * Only inline data: URLs may be fetched. The renderer swallows fetch errors, so
 * violations are also recorded and asserted after the run.
 */
async function guarded<T>(run: () => Promise<T>): Promise<{ value: T; requests: number }> {
  const realFetch = globalThis.fetch;
  let requests = 0;
  let violations = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    requests += 1;
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (!url.startsWith('data:image/png;base64,')) {
      violations += 1;
      throw new Error('test guard: only inline data URLs may be fetched');
    }
    return realFetch(input, init);
  }) as typeof fetch;
  let value: T;
  try {
    value = await run();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(violations, 0, 'a non-data URL was requested');
  return { value, requests };
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/**
 * DIAGNOSTIC ONLY: textual markers in this producer's own uncompressed objects.
 * Not a qualified or independent page count of the final bytes.
 */
const diagnosticPageMarkers = (pdf: Buffer): number =>
  (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

/** Digest ignoring only the creation time and the file ID derived from it. */
const stableDigest = (pdf: Buffer): string =>
  sha256(pdf.toString('latin1').replace(/\(D:\d{14}Z\)/g, '(D)').replace(/\/ID \[[^\]]*\]/g, '/ID []'));

function assertEvidence(evidence: any, pdf: Buffer, pages: unknown[]): void {
  // Strict equality of the whole object also proves the key set is closed.
  assert.deepEqual(evidence, {
    schemaVersion: 'hsb.digital-producer-observation/1',
    sourceTemplateVersion: 'hsb.native-digital-proof/1',
    observationMethod: 'pdfkit_page_added_event',
    sha256: sha256(pdf),
    byteLength: pdf.length,
    observedPageCount: pages.length,
    pages,
    independentMeasurement: false,
    authorization: false,
  });
  assert.ok(Object.isFrozen(evidence), 'evidence is frozen');
  assert.ok(Object.isFrozen(evidence.pages), 'page list is frozen');
  assert.ok(evidence.pages.every((page: unknown) => Object.isFrozen(page)), 'every row is frozen');
  const serialized = JSON.stringify(evidence);
  for (const mark of PRIVATE) assert.ok(!serialized.includes(mark), `evidence leaks ${mark}`);
}

const refusal = (code: string) => (error: any): true => {
  assert.equal(error?.name, 'DigitalProducerObservationError', String(error));
  assert.equal(error.code, code);
  for (const mark of PRIVATE) assert.ok(!String(error.message).includes(mark), `refusal leaks ${mark}`);
  return true;
};

// --- Successful observation ---

test('observes a small digital book in physical order and binds the exact Buffer', LIMIT, async () => {
  const seen: any[] = [];
  const { value: pdf, requests } = await guarded(() =>
    buildPdf(makeStory(2), makeOrder(), slots(2, ART), observing((e) => { seen.push(e); }, { backCoverUrl: ART })));

  assert.ok(Buffer.isBuffer(pdf), 'buildPdf still resolves a Buffer');
  assert.equal(requests, 4, 'cover, two story images and back cover');
  assert.equal(seen.length, 1, 'observer is called exactly once');
  assertEvidence(seen[0], pdf, [
    { sourcePage: 1, role: 'cover', kind: 'front_cover' },
    { sourcePage: 2, role: 'front_matter', kind: 'title' },
    { sourcePage: 3, role: 'front_matter', kind: 'dedication' },
    { sourcePage: 4, role: 'story', kind: 'story', storyIndex: 0 },
    { sourcePage: 5, role: 'story', kind: 'story', storyIndex: 1 },
    { sourcePage: 6, role: 'back_matter', kind: 'end' },
    { sourcePage: 7, role: 'back_matter', kind: 'copyright' },
    { sourcePage: 8, role: 'back_matter', kind: 'belongs' },
    { sourcePage: 9, role: 'back_matter', kind: 'closing' },
    { sourcePage: 10, role: 'cover', kind: 'back_cover' },
  ]);
});

test('observes the standard 24-story-page modern digital book as 32 pages', LIMIT, async (t) => {
  const layout = { zone: 'bottom_band', colorMode: 'dark', panelStyle: 'translucent_cream' };
  const seen: any[] = [];
  const { value: pdf } = await guarded(() => buildPdf(
    makeStory(24, TITLE, layout),
    makeOrder({ layoutVersion: 'modern_full_bleed' }),
    slots(24, ART),
    observing((e) => { seen.push(e); }),
  ));

  const pages = [
    { role: 'cover', kind: 'front_cover' },
    { role: 'front_matter', kind: 'title' },
    { role: 'front_matter', kind: 'dedication' },
    ...Array.from({ length: 24 }, (_, storyIndex) => ({ role: 'story', kind: 'story', storyIndex })),
    ...['end', 'copyright', 'belongs', 'closing'].map((kind) => ({ role: 'back_matter', kind })),
    { role: 'cover', kind: 'back_cover' },
  ].map((page, i) => ({ sourcePage: i + 1, ...page }));
  assert.equal(pages.length, 32);
  assert.equal(seen.length, 1);
  assertEvidence(seen[0], pdf, pages);
  assert.equal(diagnosticPageMarkers(pdf), 32, 'diagnostic marker agreement only');
  // Test evidence only: unqualified producer self-observation of a fictional book.
  t.diagnostic(JSON.stringify({ kind: 'synthetic-native-digital-observation', ...seen[0] }));
});

// --- Ordinary rendering is unchanged ---

test('ordinary rendering is unaffected by the option being absent, undefined or used', LIMIT, async () => {
  const build = async (options?: BuildPdfOptions): Promise<Buffer> =>
    (await guarded(() => buildPdf(makeStory(2), makeOrder(), slots(2, ART), options))).value;

  const plain = await build();
  assert.ok(Buffer.isBuffer(plain));
  assert.equal(plain.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.equal((plain.toString('latin1').match(/\/Subtype \/Image\b/g) ?? []).length, 3, 'inline art was embedded');

  const unset = await build({ onProducerObservation: undefined } as BuildPdfOptions);
  const observed = await build(observing(() => {}));
  assert.equal(stableDigest(unset), stableDigest(plain), 'undefined option changes nothing');
  assert.equal(stableDigest(observed), stableDigest(plain), 'observation does not alter drawing');

  const classic = await buildPdf(makeStory(2), makeOrder({ bookFormat: 'classic' }), slots(2, null));
  assert.ok(Buffer.isBuffer(classic), 'print formats still build without observation');
});

// --- Refusals ---

test('refuses unsupported formats and anatomy before fetching any image', LIMIT, async () => {
  const withPages = (pages: unknown): StoryContent => ({ ...makeStory(2), pages }) as unknown as StoryContent;
  const cases: [string, StoryContent, OrderRecord, string][] = [
    ...['classic', 'premium', 'audiobook', undefined].map(
      (bookFormat): [string, StoryContent, OrderRecord, string] =>
        [`format ${bookFormat}`, makeStory(2), makeOrder({ bookFormat }), 'unsupported_format']),
    ['no story pages', withPages([]), makeOrder(), 'unsupported_anatomy'],
    ['sparse story pages', withPages(new Array(2)), makeOrder(), 'unsupported_anatomy'],
    ['missing story pages', withPages(null), makeOrder(), 'unsupported_anatomy'],
  ];
  for (const [label, story, order, code] of cases) {
    let calls = 0;
    const { requests } = await guarded(() => assert.rejects(
      buildPdf(story, order, slots(2, ART), observing(() => { calls += 1; }, { backCoverUrl: ART })),
      refusal(code),
      label,
    ));
    assert.equal(requests, 0, `${label}: refused before any image fetch`);
    assert.equal(calls, 0, `${label}: no evidence`);
  }
});

test('refuses real text overflow in evidence mode while ordinary rendering keeps the extra page', LIMIT, async () => {
  // Moderate synthetic lengths: each spills onto a few pages at most.
  const cases: [string, StoryContent, OrderRecord, BuildPdfOptions][] = [
    ['long title from the first page', makeStory(2, 'Lantern path '.repeat(70)), makeOrder(), {}],
    ['long name on the copyright page', makeStory(2), makeOrder({ childName: `Quillon ${'Vale '.repeat(300)}` }), {}],
    ['long tagline after the last planned page', makeStory(2), makeOrder(), {
      backCoverUrl: ART,
      backCoverTagline: 'Follow the lantern home. '.repeat(80),
    }],
  ];
  for (const [label, story, order, extra] of cases) {
    const { value: plain } = await guarded(() => buildPdf(story, order, slots(2, null), extra));
    const markers = diagnosticPageMarkers(plain);
    assert.ok(markers > 10 && markers < 25, `${label}: fixture must overflow finitely, diagnostic markers ${markers}`);

    let calls = 0;
    await guarded(() => assert.rejects(
      buildPdf(story, order, slots(2, null), observing(() => { calls += 1; }, extra)),
      refusal('unexpected_physical_page'),
      label,
    ));
    assert.equal(calls, 0, `${label}: no evidence`);
  }
});

test('refuses when the book changes between preflight and drawing', LIMIT, async () => {
  const mutations: [string, (story: any, order: any) => void][] = [
    ['page added', (story) => { story.pages.push({ ...story.pages[0], pageNum: 3 }); }],
    ['page removed', (story) => { story.pages.pop(); }],
    ['format changed', (_story, order) => { order.bookFormat = 'classic'; }],
  ];
  for (const [label, mutate] of mutations) {
    const story = makeStory(2);
    const order = makeOrder();
    let calls = 0;
    const pending = buildPdf(story, order, slots(2, null), observing(() => { calls += 1; }));
    mutate(story, order); // image loading has not settled yet, so nothing is drawn
    await assert.rejects(pending, refusal('page_census_mismatch'), label);
    assert.equal(calls, 0, `${label}: no evidence`);
  }
});

// 32 story pages need no print filler, so the page order alone cannot reveal a format change.
for (const bookFormat of ['classic', 'premium'] as const) {
  for (const timing of ['before drawing', 'after the last planned page'] as const) {
    test(`refuses a filler-free book changed to ${bookFormat} ${timing}`, LIMIT, async () => {
      const printed = await buildPdf(makeStory(32), makeOrder({ bookFormat }), slots(32, null));
      assert.equal(diagnosticPageMarkers(printed), 40, 'fixture must need no filler: 32 story, 6 matter, 2 covers');

      const order = makeOrder();
      let calls = 0;
      const options = observing(() => { calls += 1; });
      if (timing === 'after the last planned page') {
        // The renderer reads the tagline only once the back page has been added.
        Object.defineProperty(options, 'backCoverTagline', {
          get: () => {
            order.bookFormat = bookFormat;
            return null;
          },
        });
      }
      const pending = buildPdf(makeStory(32), order, slots(32, null), options);
      if (timing === 'before drawing') order.bookFormat = bookFormat; // image loading has not settled yet
      await assert.rejects(pending, refusal('page_census_mismatch'));
      assert.equal(order.bookFormat, bookFormat, 'the format change was applied');
      assert.equal(calls, 0, 'no evidence');
    });
  }
}

test('existing layout refusals are unchanged and never produce evidence', LIMIT, async () => {
  const invalid = { zone: 'sideways', colorMode: 'dark', panelStyle: 'translucent_cream' };
  const cases: [string, unknown, typeof ModernLayoutMetadataError | typeof UnknownLayoutVersionError][] = [
    ['modern_full_bleed', undefined, ModernLayoutMetadataError],
    ['modern_full_bleed', invalid, ModernLayoutMetadataError],
    ['future_layout', undefined, UnknownLayoutVersionError],
  ];
  for (const [layoutVersion, textLayout, expected] of cases) {
    const story = makeStory(2, TITLE, textLayout);
    const order = makeOrder({ layoutVersion });
    let calls = 0;
    await assert.rejects(buildPdf(story, order, slots(2, null)), expected);
    await assert.rejects(buildPdf(story, order, slots(2, null), observing(() => { calls += 1; })), expected);
    assert.equal(calls, 0, `${layoutVersion}: no evidence`);
  }
});

test('a throwing observer rejects the build with its own error', LIMIT, async () => {
  const failure = new Error('synthetic observer failure');
  let calls = 0;
  await assert.rejects(
    buildPdf(makeStory(2), makeOrder(), slots(2, null), observing(() => {
      calls += 1;
      throw failure;
    })),
    (error: unknown) => error === failure,
  );
  assert.equal(calls, 1, 'observer is not retried');
});
