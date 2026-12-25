/**
 * Print page manifest + evidence reconciliation, v1. Pure and UNWIRED.
 *
 * The manifest describes, page by page, the interior that the CURRENT print
 * renderer (`buildPrintInteriorPdf` in pdf-builder.ts) allocates for a native
 * digital source. Filler is recorded as the printed content it is, never as
 * blank pages, and odd interiors are described rather than padded.
 *
 * Limits, by design:
 * - Source anatomy is ASSERTED by the caller. Nothing here opens a PDF, and a
 *   bare page count is never turned into a story length.
 * - Expected counts are static allocations. They do not show that a real PDF
 *   has that many pages (text overflow can add some).
 * - "Measured" evidence is a supplied, unverified attestation.
 * - `hold: null` means the evidence agrees with itself. It is never permission
 *   to dispatch and never buyer consent. A non-null hold is a refusal.
 *
 * Any change to the renderer's page order, counts or printed matter needs a new
 * template version here, not an edit to v1.
 */
import { createHash } from 'node:crypto';

export const PRINT_PAGE_MANIFEST_SCHEMA_V1 = 'hsb.print-page-manifest/1';
export const PRINT_PAGE_RECONCILIATION_SCHEMA_V1 = 'hsb.print-page-reconciliation/1';
export const NATIVE_DIGITAL_TEMPLATE_V1 = 'hsb.native-digital-proof/1';
export const PRINT_INTERIOR_TEMPLATE_V1 = 'hsb.print-interior/1';

/** Engineering bound on work per call, covers included. Not a product limit. */
export const PRINT_PAGE_MANIFEST_MAX_PAGES_V1 = 512;

export type PrintManifestFormatV1 = 'classic' | 'premium';

export type PrintManifestPlanHoldV1 =
  | 'input_invalid'
  | 'schema_version_unsupported'
  | 'template_version_unsupported'
  | 'target_format_unsupported'
  | 'source_anatomy_unsupported'
  | 'source_identity_invalid'
  | 'source_count_invalid'
  | 'source_mapping_invalid'
  | 'size_limit_exceeded';

type EvidenceGroup = 'quoted' | 'paid' | 'measured';

export type PrintPageReconciliationHoldV1 =
  | 'input_invalid'
  | 'schema_version_unsupported'
  | 'manifest_invalid'
  | 'final_interior_identity_invalid'
  | 'final_interior_matches_source'
  | 'final_interior_mismatch'
  | 'expected_interior_odd'
  | `${EvidenceGroup}_evidence_missing`
  | `${EvidenceGroup}_evidence_invalid`
  | `${EvidenceGroup}_binding_mismatch`
  | `${EvidenceGroup}_count_mismatch`;

export interface PrintManifestSourceIdentityV1 {
  readonly sourceRef: string;
  readonly sha256: string;
  /** Every page of the source file, both covers included. */
  readonly pageCount: number;
}

type FrontMatterKind = 'title' | 'dedication';
type BackMatterKind = 'end' | 'copyright' | 'belongs' | 'closing';
type CoverKind = 'front_cover' | 'back_cover';
type FillerKind = 'endpaper' | 'vignette' | 'copyright';
type FillerContentKey =
  | 'adventure_endpaper'
  | 'one_more_brave_step'
  | 'star_map_of_the_story'
  | 'a_memory_to_keep'
  | 'copyright'
  | 'notes_from_our_adventure';

export interface PrintManifestInteriorPageV1 {
  /** 1-based position in the print interior. */
  readonly interiorPage: number;
  readonly role: 'front_matter' | 'story' | 'back_matter' | 'printed_filler';
  readonly kind: FrontMatterKind | 'story' | BackMatterKind | FillerKind;
  /**
   * Which template content appears. Every story page has the key 'story' and is
   * told apart by `storyIndex`, so never deduplicate story pages by this key.
   * On matter and filler pages, equal keys mean the same content is repeated.
   */
  readonly contentKey: FrontMatterKind | 'story' | BackMatterKind | FillerContentKey;
  /** 1-based page in the source file, or null when the source has no such page. */
  readonly sourcePage: number | null;
  /** 0-based index into the story, or null for non-story pages. */
  readonly storyIndex: number | null;
}

export interface PrintPageManifestV1 {
  readonly schemaVersion: typeof PRINT_PAGE_MANIFEST_SCHEMA_V1;
  readonly manifestId: string;
  readonly targetFormat: PrintManifestFormatV1;
  readonly interiorTemplateVersion: typeof PRINT_INTERIOR_TEMPLATE_V1;
  readonly source: {
    readonly anatomy: 'native_digital';
    readonly sourceTemplateVersion: typeof NATIVE_DIGITAL_TEMPLATE_V1;
    readonly identity: PrintManifestSourceIdentityV1;
    readonly evidence: 'asserted_not_measured';
  };
  readonly storyPageCount: number;
  readonly minimumInteriorPages: number;
  readonly expectedInteriorPageCount: number;
  readonly printedFillerPageCount: number;
  /** The current renderer never emits a blank page. */
  readonly blankPageCount: 0;
  readonly interior: readonly PrintManifestInteriorPageV1[];
  /** Source covers, listed so their exclusion from the interior is explicit. */
  readonly excludedCovers: readonly { readonly sourcePage: number; readonly kind: CoverKind }[];
}

export type PrintPageManifestPlanV1 =
  | { readonly ok: true; readonly manifest: PrintPageManifestV1 }
  | { readonly ok: false; readonly hold: PrintManifestPlanHoldV1 };

export interface PrintPageReconciliationV1 {
  readonly schemaVersion: typeof PRINT_PAGE_RECONCILIATION_SCHEMA_V1;
  readonly status: 'hold' | 'evidence_consistent';
  readonly hold: PrintPageReconciliationHoldV1 | null;
  /** Null until the supplied manifest has been verified. */
  readonly manifestId: string | null;
  /** Counts as supplied, side by side; null when missing or malformed. */
  readonly counts: {
    readonly expected: number | null;
    readonly quoted: number | null;
    readonly paid: number | null;
    readonly measured: number | null;
  };
  readonly meaning: 'evidence_consistency_only';
  readonly measurementBasis: 'supplied_unverified_attestation';
  readonly dispatchAuthorized: false;
  readonly consentEstablished: false;
}

// --- Renderer template v1 ---

const FRONT_MATTER: readonly FrontMatterKind[] = ['title', 'dedication'];
const BACK_MATTER: readonly BackMatterKind[] = ['end', 'copyright', 'belongs', 'closing'];
const MATTER_PAGE_COUNT = FRONT_MATTER.length + BACK_MATTER.length;
const COVER_PAGE_COUNT = 2;

/** Filler prefix in print order. The fifth page repeats the copyright matter. */
const FILLER_PREFIX: readonly { readonly kind: FillerKind; readonly contentKey: FillerContentKey }[] = [
  { kind: 'endpaper', contentKey: 'adventure_endpaper' },
  { kind: 'vignette', contentKey: 'one_more_brave_step' },
  { kind: 'endpaper', contentKey: 'star_map_of_the_story' },
  { kind: 'vignette', contentKey: 'a_memory_to_keep' },
  { kind: 'copyright', contentKey: 'copyright' },
];

function fillerAt(index: number): { readonly kind: FillerKind; readonly contentKey: FillerContentKey } {
  return FILLER_PREFIX[index]
    ?? { kind: index % 2 === 0 ? 'endpaper' : 'vignette', contentKey: 'notes_from_our_adventure' };
}

function minimumInteriorPagesFor(format: PrintManifestFormatV1): number {
  return format === 'classic' ? 32 : 24;
}

type SourcePage =
  | { readonly sourcePage: number; readonly role: 'cover'; readonly kind: CoverKind }
  | { readonly sourcePage: number; readonly role: 'front_matter'; readonly kind: FrontMatterKind }
  | { readonly sourcePage: number; readonly role: 'story'; readonly kind: 'story'; readonly storyIndex: number }
  | { readonly sourcePage: number; readonly role: 'back_matter'; readonly kind: BackMatterKind };

/** The one page order a native digital source of this template can have. */
function nativeDigitalSourcePages(storyPageCount: number): SourcePage[] {
  const pages: SourcePage[] = [{ sourcePage: 1, role: 'cover', kind: 'front_cover' }];
  for (const kind of FRONT_MATTER) pages.push({ sourcePage: pages.length + 1, role: 'front_matter', kind });
  for (let storyIndex = 0; storyIndex < storyPageCount; storyIndex += 1) {
    pages.push({ sourcePage: pages.length + 1, role: 'story', kind: 'story', storyIndex });
  }
  for (const kind of BACK_MATTER) pages.push({ sourcePage: pages.length + 1, role: 'back_matter', kind });
  pages.push({ sourcePage: pages.length + 1, role: 'cover', kind: 'back_cover' });
  return pages;
}

// --- Untrusted input: read each value once, through descriptors, never throwing ---

type DataRecord = Readonly<Record<string, unknown>>;

/** Snapshot of a plain data object, or null. Accessors are refused, not invoked. */
function readRecord(value: unknown): DataRecord | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const snapshot: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null;
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  } catch {
    return null;
  }
}

/** Snapshot of a dense plain array no longer than `maxLength`, or null. */
function readArray(value: unknown, maxLength: number): readonly unknown[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const length: unknown = value.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length > maxLength) return null;
    // Exactly the indices plus `length`: no holes and no extra properties.
    if (Reflect.ownKeys(value).length !== length + 1) return null;
    const snapshot: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !('value' in descriptor)) return null;
      snapshot.push(descriptor.value);
    }
    return snapshot;
  } catch {
    return null;
  }
}

function hasOnlyKeys(record: DataRecord, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function hasExactKeys(record: DataRecord, expected: readonly string[]): boolean {
  return Object.keys(record).length === expected.length && hasOnlyKeys(record, expected);
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const OPAQUE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

function isReference(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_REFERENCE.test(value);
}

function isPositiveCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFormat(value: unknown): value is PrintManifestFormatV1 {
  return value === 'classic' || value === 'premium';
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// --- Identity ---

const CANONICAL_MAX_DEPTH = 8;
const CANONICAL_MAX_VALUES = PRINT_PAGE_MANIFEST_MAX_PAGES_V1 * 16;
/** Engineering bound on serialized UTF-8 size. Not a product limit. */
const CANONICAL_MAX_BYTES = 256 * 1024;

/**
 * Key-sorted JSON, or null for anything not representable as bounded plain JSON.
 * Bytes are charged as they are produced, so a string referenced many times is
 * charged every time and output never grows past the bound.
 */
function canonicalJson(root: unknown): string | null {
  let remainingValues = CANONICAL_MAX_VALUES;
  let remainingBytes = CANONICAL_MAX_BYTES;
  const spend = (bytes: number): boolean => {
    remainingBytes -= bytes;
    return remainingBytes >= 0;
  };
  const encodeString = (text: string): string | null => {
    // Each UTF-16 unit needs at least one UTF-8 byte, plus two quotes. Checking
    // that first avoids serializing a string that cannot fit.
    if (text.length + 2 > remainingBytes) return null;
    const encoded = JSON.stringify(text);
    return spend(Buffer.byteLength(encoded, 'utf8')) ? encoded : null;
  };
  const encode = (value: unknown, depth: number): string | null => {
    remainingValues -= 1;
    if (remainingValues < 0 || depth > CANONICAL_MAX_DEPTH) return null;
    if (typeof value === 'string') return encodeString(value);
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      const encoded = JSON.stringify(value);
      return spend(encoded.length) ? encoded : null;
    }
    const parts: string[] = [];
    const list = readArray(value, remainingValues);
    if (list) {
      // Two brackets plus the commas between items.
      if (!spend(2 + Math.max(0, list.length - 1))) return null;
      for (const item of list) {
        const encoded = encode(item, depth + 1);
        if (encoded === null) return null;
        parts.push(encoded);
      }
      return `[${parts.join(',')}]`;
    }
    const record = readRecord(value);
    if (!record) return null;
    const keys = Object.keys(record);
    // Two braces, a colon per entry and the commas between entries.
    if (keys.length > remainingValues || !spend(2 + keys.length + Math.max(0, keys.length - 1))) return null;
    for (const key of keys.sort()) {
      const encodedKey = encodeString(key);
      if (encodedKey === null) return null;
      const encoded = encode(record[key], depth + 1);
      if (encoded === null) return null;
      parts.push(`${encodedKey}:${encoded}`);
    }
    return `{${parts.join(',')}}`;
  };
  return encode(root, 0);
}

/**
 * Content identity: SHA-256 over key-sorted JSON, leaving out `manifestId`,
 * which does not count towards the size bound either.
 * Null when the value is not a bounded plain JSON object. Anyone can compute
 * this for any content, so a matching id alone proves nothing about validity.
 */
export function computePrintPageManifestIdV1(manifest: unknown): string | null {
  const record = readRecord(manifest);
  if (!record) return null;
  const content = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'manifestId'));
  const canonical = canonicalJson(content);
  return canonical === null ? null : createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// --- Planning ---

/** Builds the frozen manifest from facts that have already been validated. */
function buildManifest(
  targetFormat: PrintManifestFormatV1,
  storyPageCount: number,
  identity: PrintManifestSourceIdentityV1,
): PrintPageManifestV1 {
  const minimumInteriorPages = minimumInteriorPagesFor(targetFormat);
  const designedPageCount = storyPageCount + MATTER_PAGE_COUNT;
  const expectedInteriorPageCount = Math.max(designedPageCount, minimumInteriorPages);
  const printedFillerPageCount = expectedInteriorPageCount - designedPageCount;

  const interior: PrintManifestInteriorPageV1[] = [];
  const excludedCovers: { sourcePage: number; kind: CoverKind }[] = [];
  for (const page of nativeDigitalSourcePages(storyPageCount)) {
    if (page.role === 'cover') {
      excludedCovers.push({ sourcePage: page.sourcePage, kind: page.kind });
      continue;
    }
    interior.push({
      interiorPage: interior.length + 1,
      role: page.role,
      kind: page.kind,
      contentKey: page.kind,
      sourcePage: page.sourcePage,
      storyIndex: page.role === 'story' ? page.storyIndex : null,
    });
  }
  for (let index = 0; index < printedFillerPageCount; index += 1) {
    const { kind, contentKey } = fillerAt(index);
    interior.push({
      interiorPage: interior.length + 1,
      role: 'printed_filler',
      kind,
      contentKey,
      sourcePage: null,
      storyIndex: null,
    });
  }

  const content: Omit<PrintPageManifestV1, 'manifestId'> = {
    schemaVersion: PRINT_PAGE_MANIFEST_SCHEMA_V1,
    targetFormat,
    interiorTemplateVersion: PRINT_INTERIOR_TEMPLATE_V1,
    source: {
      anatomy: 'native_digital',
      sourceTemplateVersion: NATIVE_DIGITAL_TEMPLATE_V1,
      identity: { sourceRef: identity.sourceRef, sha256: identity.sha256, pageCount: identity.pageCount },
      evidence: 'asserted_not_measured',
    },
    storyPageCount,
    minimumInteriorPages,
    expectedInteriorPageCount,
    printedFillerPageCount,
    blankPageCount: 0,
    interior,
    excludedCovers,
  };
  const manifestId = computePrintPageManifestIdV1(content);
  // Unreachable within the page guard; an unidentified manifest must not escape.
  if (manifestId === null) throw new Error('print page manifest content is not canonicalizable');
  return deepFreeze({ ...content, manifestId });
}

type SourceFacts = { readonly identity: PrintManifestSourceIdentityV1; readonly storyPageCount: number };

/** Validates identity and counts together, since each constrains the other. */
function readSourceFacts(identityInput: unknown, storyPageCount: unknown): SourceFacts | PrintManifestPlanHoldV1 {
  const identity = readRecord(identityInput);
  if (!identity || !hasExactKeys(identity, ['sourceRef', 'sha256', 'pageCount'])) return 'source_identity_invalid';
  const { sourceRef, sha256, pageCount } = identity;
  if (!isReference(sourceRef) || !isSha256(sha256)) return 'source_identity_invalid';
  if (!isPositiveCount(pageCount) || !isPositiveCount(storyPageCount)) return 'source_count_invalid';
  if (pageCount > PRINT_PAGE_MANIFEST_MAX_PAGES_V1) return 'size_limit_exceeded';
  if (pageCount !== storyPageCount + MATTER_PAGE_COUNT + COVER_PAGE_COUNT) return 'source_count_invalid';
  return { identity: { sourceRef, sha256, pageCount }, storyPageCount };
}

/** True only when the asserted pages are exactly the native digital sequence. */
function isNativeDigitalMapping(input: unknown, storyPageCount: number): boolean {
  const expected = nativeDigitalSourcePages(storyPageCount);
  const supplied = readArray(input, expected.length);
  if (!supplied || supplied.length !== expected.length) return false;
  return expected.every((page, index) => {
    const candidate = readRecord(supplied[index]);
    return candidate !== null
      && hasExactKeys(candidate, Object.keys(page))
      && Object.entries(page).every(([key, value]) => candidate[key] === value);
  });
}

function planHold(hold: PrintManifestPlanHoldV1): PrintPageManifestPlanV1 {
  return Object.freeze({ ok: false as const, hold });
}

/**
 * Plans the ordered interior for a native digital source whose full page
 * mapping is supplied. Any other anatomy holds, whatever its page count.
 */
export function planPrintPageManifestV1(input: unknown): PrintPageManifestPlanV1 {
  const request = readRecord(input);
  if (!request) return planHold('input_invalid');
  if (request.schemaVersion !== PRINT_PAGE_MANIFEST_SCHEMA_V1) return planHold('schema_version_unsupported');
  if (!hasOnlyKeys(request, ['schemaVersion', 'interiorTemplateVersion', 'targetFormat', 'source'])) {
    return planHold('input_invalid');
  }
  if (request.interiorTemplateVersion !== PRINT_INTERIOR_TEMPLATE_V1) return planHold('template_version_unsupported');
  const { targetFormat } = request;
  if (!isFormat(targetFormat)) return planHold('target_format_unsupported');

  const source = readRecord(request.source);
  if (!source) return planHold('input_invalid');
  // Checked before shape: unknown anatomy may lack a mapping altogether.
  if (source.anatomy !== 'native_digital') return planHold('source_anatomy_unsupported');
  if (!hasExactKeys(source, ['anatomy', 'sourceTemplateVersion', 'identity', 'storyPageCount', 'pages'])) {
    return planHold('input_invalid');
  }
  if (source.sourceTemplateVersion !== NATIVE_DIGITAL_TEMPLATE_V1) return planHold('template_version_unsupported');

  const facts = readSourceFacts(source.identity, source.storyPageCount);
  if (typeof facts === 'string') return planHold(facts);
  if (!isNativeDigitalMapping(source.pages, facts.storyPageCount)) return planHold('source_mapping_invalid');
  return Object.freeze({
    ok: true as const,
    manifest: buildManifest(targetFormat, facts.storyPageCount, facts.identity),
  });
}

// --- Reconciliation ---

/**
 * Rebuilds the manifest from its own facts and requires full equality, so an
 * edited manifest fails even when its id was recomputed. Returns the rebuilt
 * copy; the supplied object is not used afterwards.
 */
function verifyManifest(input: unknown): PrintPageManifestV1 | null {
  const supplied = canonicalJson(input);
  if (supplied === null) return null;
  const manifest = readRecord(JSON.parse(supplied));
  const source = manifest && readRecord(manifest.source);
  if (!manifest || !source || !isFormat(manifest.targetFormat)) return null;
  const facts = readSourceFacts(source.identity, manifest.storyPageCount);
  if (typeof facts === 'string') return null;
  const rebuilt = buildManifest(manifest.targetFormat, facts.storyPageCount, facts.identity);
  return canonicalJson(rebuilt) === supplied ? rebuilt : null;
}

interface CountEvidence {
  readonly manifestId: string;
  readonly sourceSha256: string;
  readonly targetFormat: PrintManifestFormatV1;
  readonly interiorPageCount: number;
  /** Validated fields specific to the evidence group. */
  readonly details: DataRecord;
}

interface InspectedEvidence {
  readonly hold: PrintPageReconciliationHoldV1 | null;
  readonly evidence: CountEvidence | null;
}

const isUnverifiedBasis = (value: unknown): boolean => value === 'supplied_unverified_attestation';

const EVIDENCE_DETAILS: Readonly<Record<EvidenceGroup, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  quoted: { quoteId: isReference },
  paid: { quoteId: isReference, receiptId: isReference },
  measured: { finalInteriorSha256: isSha256, basis: isUnverifiedBasis },
};

function inspectEvidence(group: EvidenceGroup, input: unknown): InspectedEvidence {
  if (input === undefined || input === null) return { hold: `${group}_evidence_missing` as const, evidence: null };
  const invalid: InspectedEvidence = { hold: `${group}_evidence_invalid` as const, evidence: null };
  const record = readRecord(input);
  const details = EVIDENCE_DETAILS[group];
  const expectedKeys = ['manifestId', 'sourceSha256', 'targetFormat', 'interiorPageCount', ...Object.keys(details)];
  if (!record || !hasExactKeys(record, expectedKeys)) return invalid;
  const { manifestId, sourceSha256, targetFormat, interiorPageCount } = record;
  if (!isSha256(manifestId) || !isSha256(sourceSha256) || !isFormat(targetFormat)) return invalid;
  if (!isPositiveCount(interiorPageCount) || interiorPageCount > PRINT_PAGE_MANIFEST_MAX_PAGES_V1) return invalid;
  if (!Object.entries(details).every(([key, isValid]) => isValid(record[key]))) return invalid;
  return { hold: null, evidence: { manifestId, sourceSha256, targetFormat, interiorPageCount, details: record } };
}

function isBoundTo(manifest: PrintPageManifestV1, evidence: CountEvidence): boolean {
  return evidence.manifestId === manifest.manifestId
    && evidence.sourceSha256 === manifest.source.identity.sha256
    && evidence.targetFormat === manifest.targetFormat;
}

/** First refusal in fixed order, or null when all supplied evidence agrees. */
function firstHold(
  manifest: PrintPageManifestV1,
  finalInteriorSha256: unknown,
  quoted: InspectedEvidence,
  paid: InspectedEvidence,
  measured: InspectedEvidence,
): PrintPageReconciliationHoldV1 | null {
  const expected = manifest.expectedInteriorPageCount;
  if (!isSha256(finalInteriorSha256)) return 'final_interior_identity_invalid';
  // The source includes covers, so its bytes can never be the interior.
  if (finalInteriorSha256 === manifest.source.identity.sha256) return 'final_interior_matches_source';
  if (expected % 2 !== 0) return 'expected_interior_odd';

  if (!quoted.evidence) return quoted.hold ?? 'quoted_evidence_invalid';
  if (!isBoundTo(manifest, quoted.evidence)) return 'quoted_binding_mismatch';
  if (quoted.evidence.interiorPageCount !== expected) return 'quoted_count_mismatch';

  if (!paid.evidence) return paid.hold ?? 'paid_evidence_invalid';
  if (!isBoundTo(manifest, paid.evidence)
    || paid.evidence.details.quoteId !== quoted.evidence.details.quoteId) return 'paid_binding_mismatch';
  if (paid.evidence.interiorPageCount !== expected) return 'paid_count_mismatch';

  if (!measured.evidence) return measured.hold ?? 'measured_evidence_invalid';
  if (!isBoundTo(manifest, measured.evidence)) return 'measured_binding_mismatch';
  if (measured.evidence.details.finalInteriorSha256 !== finalInteriorSha256) return 'final_interior_mismatch';
  if (measured.evidence.interiorPageCount !== expected) return 'measured_count_mismatch';
  return null;
}

const NO_COUNTS: PrintPageReconciliationV1['counts'] = { expected: null, quoted: null, paid: null, measured: null };

function reconciliation(
  hold: PrintPageReconciliationHoldV1 | null,
  manifestId: string | null = null,
  counts: PrintPageReconciliationV1['counts'] = NO_COUNTS,
): PrintPageReconciliationV1 {
  return deepFreeze<PrintPageReconciliationV1>({
    schemaVersion: PRINT_PAGE_RECONCILIATION_SCHEMA_V1,
    status: hold === null ? 'evidence_consistent' : 'hold',
    hold,
    manifestId,
    counts: { ...counts },
    meaning: 'evidence_consistency_only',
    measurementBasis: 'supplied_unverified_attestation',
    dispatchAuthorized: false,
    consentEstablished: false,
  });
}

/**
 * Compares the expected, quoted, paid and measured counts for one exact
 * manifest, source and final file. Nothing is repaired: any missing, malformed,
 * unbound or unequal value holds, and every count is reported as supplied.
 */
export function reconcilePrintPageEvidenceV1(input: unknown): PrintPageReconciliationV1 {
  const request = readRecord(input);
  if (!request) return reconciliation('input_invalid');
  if (request.schemaVersion !== PRINT_PAGE_RECONCILIATION_SCHEMA_V1) return reconciliation('schema_version_unsupported');
  if (!hasOnlyKeys(request, ['schemaVersion', 'manifest', 'finalInteriorSha256', 'quoted', 'paid', 'measured'])) {
    return reconciliation('input_invalid');
  }
  const manifest = verifyManifest(request.manifest);
  if (!manifest) return reconciliation('manifest_invalid');

  const quoted = inspectEvidence('quoted', request.quoted);
  const paid = inspectEvidence('paid', request.paid);
  const measured = inspectEvidence('measured', request.measured);
  return reconciliation(
    firstHold(manifest, request.finalInteriorSha256, quoted, paid, measured),
    manifest.manifestId,
    {
      expected: manifest.expectedInteriorPageCount,
      quoted: quoted.evidence?.interiorPageCount ?? null,
      paid: paid.evidence?.interiorPageCount ?? null,
      measured: measured.evidence?.interiorPageCount ?? null,
    },
  );
}
