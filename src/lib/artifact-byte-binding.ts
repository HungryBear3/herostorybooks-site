/**
 * SC1 artifact byte binding (schema hsb.proof-artifact-binding.v1).
 *
 * Policy layers (INTERFACE-CLOSURE url_policy_layers):
 *  - Common caller: readRenderImageInputs, verifyUploadedArtifact and
 *    readReleaseArtifactEvidence. Reader injection never replaces it. It owns the
 *    role size caps, streamed-count == content-length, the PDF / PNG / JPEG
 *    signature and MIME facts, raw SHA-256 (and MD5 where bound), the image-set
 *    aggregate cap, a full bounded pixel decode of every page image through the
 *    public sharp API, and exact URL equality with the binding.
 *  - Default production reader (createDefaultArtifactReader): HTTPS canonical
 *    form, exact Blob origin and role path for artifact roles, public-IPv4-only
 *    resolution with the validated address pinned to the TLS connection under the
 *    original server name, no redirect, no-store, identity encoding, status 200.
 *  - Injected owned local reader (createLocalArtifactReader): registered exact URL
 *    to owned file map, realpath containment, regular file, registration checks.
 *  - Pure predicates (verifyBindingInvariants, bindingRefusal, evidenceRefusal):
 *    synchronous and I/O-free. They compare already-validated frozen facts with a
 *    record and apply no URL-shape policy.
 *
 * Evidence records matching bytes at the respective bounded reads only. The reads
 * of one batch are not concurrent with each other in any guaranteed sense, and
 * nothing here is evidence about bytes a provider fetches after the POST.
 *
 * This module imports neither fulfillment nor runtime orders (type-only import).
 */
import crypto from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';

import { applyBlobNamespace } from './blob-namespace.ts';
import { parseBlobToken } from './checkout-blob-identity.ts';
import { canonicalSourceHash } from './review-source-identity.ts';
import type { OrderRecord, ProofArtifactBindingV1, ProofArtifactRenderInputV1 } from './orders.ts';

export type { ProofArtifactBindingV1, ProofArtifactRenderInputV1 } from './orders.ts';

// ── Constants (INTERFACE-CLOSURE constants) ──────────────────────────────────

export const EVIDENCE_READ_TIMEOUT_MS = 20_000;
export const EVIDENCE_READ_CONCURRENCY = 4;
export const EVIDENCE_BATCH_DEADLINE_MS = 240_000;
export const TOKEN_MIN_REMAINING_MS = 300_000;
export const AUTHORIZATION_MAX_AGE_MS = 600_000;
export const PDF_MAX_BYTES = 67_108_864;
export const IMAGE_MAX_BYTES = 16_777_216;
export const IMAGE_SET_MAX_BYTES = 134_217_728;
export const IMAGE_MAX_DIMENSION = 8192;
export const IMAGE_MAX_PIXELS = 16_777_216;

export const PROOF_ARTIFACT_BINDING_SCHEMA = 'hsb.proof-artifact-binding.v1' as const;
export const RELEASE_EVIDENCE_SCHEMA = 'hsb.release-artifact-evidence.v1' as const;

export const BINDING_PRODUCERS = [
  'runDigitalFulfillment',
  'runPrintFulfillment',
  'buildProofArtifactFromPageArtifacts',
  'rebuildPrintOrder',
] as const;
export type BindingProducer = typeof BINDING_PRODUCERS[number];

export type ArtifactRole = 'image' | 'proof' | 'interior' | 'cover';

export type ArtifactReadCode =
  | 'artifact_unsupported_scheme'
  | 'artifact_namespace_mismatch'
  | 'artifact_unreadable'
  | 'artifact_oversize'
  | 'artifact_evidence_deadline';

/** evidenceRefusal precedence among read outcomes, then artifact_bytes_mismatch. */
export const EVIDENCE_REFUSAL_PRECEDENCE: readonly ArtifactReadCode[] = Object.freeze([
  'artifact_unsupported_scheme',
  'artifact_namespace_mismatch',
  'artifact_unreadable',
  'artifact_oversize',
  'artifact_evidence_deadline',
]);

export type EvidenceRefusalCode = ArtifactReadCode | 'artifact_bytes_mismatch' | 'artifact_binding_missing';
export type BindingValidationCode = 'binding_missing' | 'binding_corrupt';
export type BindingRefusalCode = BindingValidationCode | 'proof_ack_stale' | 'whole_book_not_approved';

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MD5_HEX = /^[a-f0-9]{32}$/;
/** Exact grammar of fulfillment.ts newProofVersion output. */
const PROOF_VERSION_RE = /^pv_[0-9a-z]+_[0-9a-f]{16}$/;
const COVER_SLUG_RE = /^[a-z0-9-]{1,40}$/;

// ── Errors ───────────────────────────────────────────────────────────────────

/** A raw-byte read refusal. `retryable` follows producer_failure_classification. */
export class ArtifactReadError extends Error {
  readonly code: ArtifactReadCode;
  readonly retryable: boolean;
  constructor(code: ArtifactReadCode, retryable: boolean) {
    super(code);
    this.name = 'ArtifactReadError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** A deterministic image refusal (signature, MIME, size, decode, dimension). Never retryable. */
export class Sc1ImageRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'Sc1ImageRefusal';
    this.code = code;
  }
}

type TaskFailure = ArtifactReadError | Sc1ImageRefusal;

/** Producer-side mapping: deterministic refusals end the run without regeneration. */
function producerError(failure: TaskFailure): Error {
  if (failure instanceof Sc1ImageRefusal) return new Error(`sc1_terminal:${failure.code}`);
  return failure.retryable
    ? new Error(`artifact_read_failed:${failure.code}`)
    : new Error(`sc1_terminal:${failure.code}`);
}

function isTerminal(failure: TaskFailure): boolean {
  return failure instanceof Sc1ImageRefusal || !failure.retryable;
}

function terminal(code: string): never {
  throw new Error(`sc1_terminal:${code}`);
}

// ── Owned raw-byte reader seam (INTERFACE-CLOSURE owned_byte_reader) ─────────

export interface ArtifactReadRequest {
  readonly role: ArtifactRole;
  /** Exact string; the common caller compares it with the bound URL. */
  readonly url: string;
  readonly orderId: string;
  /** Exact current revision for proof/interior; informational otherwise. */
  readonly proofVersion: string | null;
  /** Captured exact namespace (may be empty for flat production paths). */
  readonly namespace: string;
  /** Cover role only: safeSlug exactly as fulfillment computes it. */
  readonly coverSlug: string | null;
  /** Advisory streaming cap; the common caller re-checks every cap. */
  readonly maxBytes: number;
  /** Bound to EVIDENCE_READ_TIMEOUT_MS and the batch deadline. */
  readonly signal: AbortSignal;
}

export interface ArtifactReadResult {
  readonly bytes: Uint8Array;
  readonly status: number;
  readonly finalUrl: string;
  readonly redirected: boolean;
  readonly contentType: string | null;
  readonly contentLength: string | null;
  readonly contentEncoding: string | null;
}

/** Returns raw bytes and transport facts only; never binding/approval authority. */
export type ReadArtifactBytes = (request: ArtifactReadRequest) => Promise<ArtifactReadResult>;

// ── Hashing, signatures, slugs ───────────────────────────────────────────────

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function md5HexOf(bytes: Uint8Array): string {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

/** Exactly the cover safeSlug rule of runPrintProduction. */
export function coverSafeSlug(childName: string): string {
  return childName.replace(/[^a-z0-9]/gi, '-').toLowerCase().slice(0, 40);
}

export type RasterFormat = 'png' | 'jpeg';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_SIGNATURE = Buffer.from('%PDF-', 'ascii');
const RASTER_MIME: Readonly<Record<RasterFormat, string>> = Object.freeze({ png: 'image/png', jpeg: 'image/jpeg' });

function hasPrefix(bytes: Uint8Array, signature: Buffer): boolean {
  if (bytes.byteLength < signature.length) return false;
  return Buffer.from(bytes.buffer, bytes.byteOffset, signature.length).equals(signature);
}

export function rasterFormatOf(bytes: Uint8Array): RasterFormat | null {
  if (hasPrefix(bytes, PNG_SIGNATURE)) return 'png';
  if (hasPrefix(bytes, JPEG_SIGNATURE)) return 'jpeg';
  return null;
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  return hasPrefix(bytes, PDF_SIGNATURE);
}

function mediaType(contentType: string | null): string | null {
  if (typeof contentType !== 'string') return null;
  const value = contentType.split(';')[0]?.trim().toLowerCase();
  return value ? value : null;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value) && !ArrayBuffer.isView(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// ── Bounded evidence batches (N5) ────────────────────────────────────────────

export interface BatchOptions {
  readonly concurrency?: number;
  readonly deadlineMs?: number;
  readonly perTaskTimeoutMs?: number;
  readonly now?: () => number;
}

export type BatchResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: TaskFailure };

export interface BatchOutcome<T> {
  readonly startedAtMs: number;
  readonly results: readonly BatchResult<T>[];
}

function abortRejection(): ArtifactReadError {
  return new ArtifactReadError('artifact_unreadable', true);
}

/** Resolve with `promise`, or reject as soon as `signal` aborts (non-cooperative work cannot hold a slot). */
function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortRejection());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortRejection());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Runs at most EVIDENCE_READ_CONCURRENCY tasks in flight. When
 * EVIDENCE_BATCH_DEADLINE_MS elapses from batch start every in-flight task is
 * aborted and every unfinished task fails with artifact_evidence_deadline.
 */
export async function runEvidenceBatch<T>(
  tasks: ReadonlyArray<(signal: AbortSignal) => Promise<T>>,
  options: BatchOptions = {},
): Promise<BatchOutcome<T>> {
  const now = options.now ?? Date.now;
  const requested = options.concurrency ?? EVIDENCE_READ_CONCURRENCY;
  const concurrency = Number.isSafeInteger(requested)
    ? Math.min(Math.max(requested, 1), EVIDENCE_READ_CONCURRENCY)
    : EVIDENCE_READ_CONCURRENCY;
  const deadlineMs = Math.min(options.deadlineMs ?? EVIDENCE_BATCH_DEADLINE_MS, EVIDENCE_BATCH_DEADLINE_MS);
  const perTaskTimeoutMs = Math.min(options.perTaskTimeoutMs ?? EVIDENCE_READ_TIMEOUT_MS, EVIDENCE_READ_TIMEOUT_MS);
  const startedAtMs = now();
  const batch = new AbortController();
  let deadlineHit = false;
  const batchTimer = setTimeout(() => {
    deadlineHit = true;
    batch.abort();
  }, Math.max(0, deadlineMs));
  const results: BatchResult<T>[] = new Array(tasks.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= tasks.length) return;
      if (batch.signal.aborted) {
        results[index] = { ok: false, error: new ArtifactReadError('artifact_evidence_deadline', true) };
        continue;
      }
      const local = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        local.abort();
      }, Math.max(0, perTaskTimeoutMs));
      const onBatchAbort = () => local.abort();
      batch.signal.addEventListener('abort', onBatchAbort, { once: true });
      try {
        const task = tasks[index]!;
        const value = await withSignal(Promise.resolve().then(() => task(local.signal)), local.signal);
        results[index] = { ok: true, value };
      } catch (error) {
        let failure: TaskFailure;
        if (deadlineHit) failure = new ArtifactReadError('artifact_evidence_deadline', true);
        else if (timedOut) failure = new ArtifactReadError('artifact_unreadable', true);
        else if (error instanceof ArtifactReadError || error instanceof Sc1ImageRefusal) failure = error;
        else failure = new ArtifactReadError('artifact_unreadable', true);
        results[index] = { ok: false, error: failure };
      } finally {
        clearTimeout(timer);
        batch.signal.removeEventListener('abort', onBatchAbort);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  } finally {
    clearTimeout(batchTimer);
  }
  return Object.freeze({ startedAtMs, results: Object.freeze(results) });
}

// ── Common caller: checked raw read ──────────────────────────────────────────

interface CheckedBytes {
  readonly bytes: Buffer;
  readonly contentType: string | null;
}

async function readChecked(reader: ReadArtifactBytes, request: ArtifactReadRequest): Promise<CheckedBytes> {
  let result: ArtifactReadResult;
  try {
    result = await reader(request);
  } catch (error) {
    if (error instanceof ArtifactReadError) throw error;
    throw new ArtifactReadError('artifact_unreadable', true);
  }
  if (!result || !(result.bytes instanceof Uint8Array)) throw new ArtifactReadError('artifact_unreadable', true);
  if (result.redirected === true || result.finalUrl !== request.url) {
    throw new ArtifactReadError('artifact_unsupported_scheme', false);
  }
  if (result.status !== 200) throw new ArtifactReadError('artifact_unreadable', true);
  if (result.contentEncoding != null && result.contentEncoding.trim().toLowerCase() !== 'identity') {
    throw new ArtifactReadError('artifact_unreadable', false);
  }
  const lengthText = result.contentLength;
  if (typeof lengthText !== 'string' || !/^[0-9]{1,16}$/.test(lengthText)) {
    throw new ArtifactReadError('artifact_unreadable', false);
  }
  const declared = Number(lengthText);
  if (!Number.isSafeInteger(declared) || declared > request.maxBytes || result.bytes.byteLength > request.maxBytes) {
    throw new ArtifactReadError('artifact_oversize', false);
  }
  // A short stream is truncation (retryable); a long one is a dishonest length.
  if (result.bytes.byteLength < declared) throw new ArtifactReadError('artifact_unreadable', true);
  if (result.bytes.byteLength !== declared) throw new ArtifactReadError('artifact_unreadable', false);
  // Owned copy: no external writable alias of the reader's buffer survives.
  return { bytes: Buffer.from(result.bytes), contentType: result.contentType };
}

// ── Full bounded PNG/JPEG decode through the public sharp API ────────────────

export interface DecodedImageFacts {
  readonly format: RasterFormat;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
}

interface SharpMetadataLike {
  format?: string;
  width?: number;
  height?: number;
  pages?: number;
}

interface SharpRawOutputLike {
  data: Buffer;
  info: { width: number; height: number; channels: number; size: number };
}

interface SharpPipelineLike {
  metadata(): Promise<SharpMetadataLike>;
  timeout(options: { seconds: number }): SharpPipelineLike;
  raw(options?: { depth?: 'uchar' }): SharpPipelineLike;
  toBuffer(options: { resolveWithObject: true }): Promise<SharpRawOutputLike>;
}

type SharpFactoryLike = (input: Buffer, options: Record<string, unknown>) => SharpPipelineLike;

/**
 * Public sharp constructor options (sharp/lib/input.js): failOn 'error' rejects
 * corrupt input, limitInputPixels is checked against the header before pixel
 * work, unlimited:false keeps libvips decoder safety limits, animated:false
 * decodes exactly one frame. No autoOrient, so raw dimensions equal the header.
 */
const SHARP_DECODE_OPTIONS: Readonly<Record<string, unknown>> = Object.freeze({
  failOn: 'error',
  limitInputPixels: IMAGE_MAX_PIXELS,
  unlimited: false,
  sequentialRead: true,
  animated: false,
});

let sharpFactoryPromise: Promise<SharpFactoryLike> | null = null;

/** Lazy public `import('sharp')`; no private addon path, no child process. */
function loadSharpFactory(): Promise<SharpFactoryLike> {
  if (!sharpFactoryPromise) {
    sharpFactoryPromise = import('sharp')
      .then((mod: unknown) => {
        const candidate = (mod as { default?: unknown }).default ?? mod;
        if (typeof candidate !== 'function') throw new Sc1ImageRefusal('image_decoder_unavailable');
        return candidate as SharpFactoryLike;
      })
      .catch((error: unknown) => {
        sharpFactoryPromise = null;
        throw error;
      });
  }
  return sharpFactoryPromise;
}

export interface DecodeOptions {
  readonly signal?: AbortSignal;
  /** Absolute ms; the sharp timeout is clamped to the remaining batch time. */
  readonly deadlineAtMs?: number;
  readonly now?: () => number;
}

/**
 * Full pixel decode of one PNG or JPEG with signature, header-dimension, pixel,
 * byte and time bounds. Throws Sc1ImageRefusal (deterministic) or
 * ArtifactReadError (deadline/abort). Header-only metadata is never accepted as
 * a decode: the raw pixel buffer must be produced and its size must equal
 * width * height * channels.
 */
export async function decodeImageFully(
  bytes: Buffer,
  expected: RasterFormat,
  options: DecodeOptions = {},
): Promise<DecodedImageFacts> {
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) throw new Sc1ImageRefusal('image_oversize');
  if (rasterFormatOf(bytes) !== expected) throw new Sc1ImageRefusal('image_signature_mismatch');
  const now = options.now ?? Date.now;
  const remainingMs = options.deadlineAtMs === undefined ? EVIDENCE_READ_TIMEOUT_MS : options.deadlineAtMs - now();
  if (remainingMs <= 0) throw new ArtifactReadError('artifact_evidence_deadline', true);
  const seconds = Math.max(1, Math.min(Math.ceil(EVIDENCE_READ_TIMEOUT_MS / 1000), Math.ceil(remainingMs / 1000)));

  let factory: SharpFactoryLike;
  try {
    factory = await withSignal(loadSharpFactory(), options.signal);
  } catch (error) {
    if (error instanceof ArtifactReadError) throw error;
    throw new Sc1ImageRefusal('image_decoder_unavailable');
  }

  let header: SharpMetadataLike;
  try {
    header = await withSignal(factory(bytes, { ...SHARP_DECODE_OPTIONS }).metadata(), options.signal);
  } catch (error) {
    if (error instanceof ArtifactReadError) throw error;
    throw new Sc1ImageRefusal('image_decode_failed');
  }
  const width = header.width ?? 0;
  const height = header.height ?? 0;
  if (header.format !== expected) throw new Sc1ImageRefusal('image_signature_mismatch');
  if ((header.pages ?? 1) !== 1) throw new Sc1ImageRefusal('image_decode_failed');
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || width > IMAGE_MAX_DIMENSION || height > IMAGE_MAX_DIMENSION
    || width * height > IMAGE_MAX_PIXELS
  ) {
    throw new Sc1ImageRefusal('image_dimension_exceeded');
  }

  let decoded: SharpRawOutputLike;
  try {
    decoded = await withSignal(
      factory(bytes, { ...SHARP_DECODE_OPTIONS })
        .timeout({ seconds })
        .raw({ depth: 'uchar' })
        .toBuffer({ resolveWithObject: true }),
      options.signal,
    );
  } catch (error) {
    if (error instanceof ArtifactReadError) throw error;
    throw new Sc1ImageRefusal('image_decode_failed');
  }
  const info = decoded?.info;
  if (
    !info || !Buffer.isBuffer(decoded.data)
    || info.width !== width || info.height !== height
    || !Number.isSafeInteger(info.channels) || info.channels < 1 || info.channels > 4
    || decoded.data.byteLength !== width * height * info.channels
  ) {
    throw new Sc1ImageRefusal('image_decode_failed');
  }
  return Object.freeze({ format: expected, width, height, channels: info.channels });
}

// ── Producer acquisition: one frozen read per distinct URL ───────────────────

export interface FrozenRenderInputs {
  readonly slots: readonly ProofArtifactRenderInputV1[];
  /** One owned buffer per slot, in slot order. */
  readonly buffers: readonly Buffer[];
  readonly batchStartedAtMs: number;
}

export interface ReadRenderImageInputsArgs {
  /** Exactly [cover (page 0 URL), page 0 .. page n-1] as the renderers receive them. */
  readonly urls: readonly (string | null)[];
  readonly orderId: string;
  readonly namespace: string;
  readonly reader: ReadArtifactBytes;
  readonly batch?: BatchOptions;
}

/**
 * Reads each distinct URL once, enforces the role/aggregate caps, the
 * signature/MIME facts and a full bounded decode, and returns slot-ordered owned
 * buffers. Deterministic refusals throw Error('sc1_terminal:<code>'); transient
 * read failures throw Error('artifact_read_failed:<code>') and stay retryable.
 */
export async function readRenderImageInputs(args: ReadRenderImageInputsArgs): Promise<FrozenRenderInputs> {
  const urls = args.urls;
  if (
    urls.length < 2
    || urls.some((url) => typeof url !== 'string' || url.length === 0)
    || urls[0] !== urls[1]
  ) {
    terminal('render_input_missing');
  }
  const distinct = [...new Set(urls as readonly string[])];
  const now = args.batch?.now ?? Date.now;
  const deadlineAtMs = now() + Math.min(args.batch?.deadlineMs ?? EVIDENCE_BATCH_DEADLINE_MS, EVIDENCE_BATCH_DEADLINE_MS);
  let aggregate = 0;

  const outcome = await runEvidenceBatch(
    distinct.map((url) => async (signal: AbortSignal) => {
      const read = await readChecked(args.reader, {
        role: 'image',
        url,
        orderId: args.orderId,
        proofVersion: null,
        namespace: args.namespace,
        coverSlug: null,
        maxBytes: IMAGE_MAX_BYTES,
        signal,
      });
      aggregate += read.bytes.byteLength;
      if (aggregate > IMAGE_SET_MAX_BYTES) throw new Sc1ImageRefusal('image_set_oversize');
      const format = rasterFormatOf(read.bytes);
      if (!format) throw new Sc1ImageRefusal('image_signature_unsupported');
      if (mediaType(read.contentType) !== RASTER_MIME[format]) throw new Sc1ImageRefusal('image_mime_mismatch');
      await decodeImageFully(read.bytes, format, { signal, deadlineAtMs, now });
      return { url, bytes: read.bytes, sha256: sha256Hex(read.bytes) };
    }),
    args.batch,
  );

  const failures = outcome.results.filter((result): result is { ok: false; error: TaskFailure } => !result.ok);
  if (failures.length > 0) {
    const chosen = failures.find((failure) => isTerminal(failure.error)) ?? failures[0]!;
    throw producerError(chosen.error);
  }
  const byUrl = new Map<string, { bytes: Buffer; sha256: string }>();
  for (const result of outcome.results) {
    if (result.ok) byUrl.set(result.value.url, { bytes: result.value.bytes, sha256: result.value.sha256 });
  }
  const slots: ProofArtifactRenderInputV1[] = urls.map((url, index) => {
    const entry = byUrl.get(url as string);
    if (!entry) terminal('render_input_missing');
    return Object.freeze({
      slot: index,
      pageIndex: index === 0 ? null : index - 1,
      url: url as string,
      sha256: entry.sha256,
      bytes: entry.bytes.byteLength,
    });
  });
  const buffers = urls.map((url) => Buffer.from(byUrl.get(url as string)!.bytes));
  return Object.freeze({
    slots: Object.freeze(slots),
    buffers: Object.freeze(buffers),
    batchStartedAtMs: outcome.startedAtMs,
  });
}

/** Strict renderer options (INTERFACE-CLOSURE strict_renderer_options). */
export interface Sc1StrictRenderOptions {
  frozenImageBuffers: Buffer[];
  strictImageInputs: true;
}

/** Each renderer receives its own exclusively owned copies, in slot order. */
export function strictRenderOptions(frozen: FrozenRenderInputs): Sc1StrictRenderOptions {
  return {
    frozenImageBuffers: frozen.buffers.map((buffer) => Buffer.from(buffer)),
    strictImageInputs: true,
  };
}

/** After a render: refuse if any frozen or handed-over buffer changed. */
export function assertStrictRenderBuffersUnchanged(frozen: FrozenRenderInputs, options: Sc1StrictRenderOptions): void {
  if (options.frozenImageBuffers.length !== frozen.slots.length || frozen.buffers.length !== frozen.slots.length) {
    terminal('render_input_mutated');
  }
  frozen.slots.forEach((slot, index) => {
    for (const buffer of [options.frozenImageBuffers[index], frozen.buffers[index]]) {
      if (!buffer || buffer.byteLength !== slot.bytes || sha256Hex(buffer) !== slot.sha256) terminal('render_input_mutated');
    }
  });
}

// ── Upload readback ──────────────────────────────────────────────────────────

export interface VerifyUploadedArtifactArgs {
  readonly role: 'proof' | 'interior' | 'cover';
  readonly url: string;
  readonly bytes: Buffer;
  readonly orderId: string;
  readonly proofVersion: string | null;
  readonly namespace: string;
  readonly reader: ReadArtifactBytes;
  readonly coverSlug?: string | null;
  readonly batch?: BatchOptions;
}

/**
 * Served bytes at the returned URL must equal the in-memory artifact exactly.
 * Policy refusals are terminal; transport failures and a readback mismatch are
 * retryable (artifact_read_failed:<code> / artifact_readback_mismatch).
 */
export async function verifyUploadedArtifact(
  args: VerifyUploadedArtifactArgs,
): Promise<{ sha256: string; md5: string; bytes: number }> {
  if (!isPdfBytes(args.bytes) || args.bytes.byteLength > PDF_MAX_BYTES) terminal('artifact_signature_mismatch');
  const expectedSha = sha256Hex(args.bytes);
  const outcome = await runEvidenceBatch(
    [async (signal: AbortSignal) => readChecked(args.reader, {
      role: args.role,
      url: args.url,
      orderId: args.orderId,
      proofVersion: args.proofVersion,
      namespace: args.namespace,
      coverSlug: args.coverSlug ?? null,
      maxBytes: PDF_MAX_BYTES,
      signal,
    })],
    args.batch,
  );
  const result = outcome.results[0]!;
  if (result.ok === false) throw producerError(result.error);
  if (mediaType(result.value.contentType) !== 'application/pdf') terminal('artifact_mime_mismatch');
  if (result.value.bytes.byteLength !== args.bytes.byteLength || sha256Hex(result.value.bytes) !== expectedSha) {
    throw new Error('artifact_readback_mismatch');
  }
  return { sha256: expectedSha, md5: md5HexOf(args.bytes), bytes: args.bytes.byteLength };
}

// ── Binding construction and validation ──────────────────────────────────────

export interface BuildProofArtifactBindingInput {
  readonly producer: BindingProducer;
  readonly proofVersion: string;
  readonly sourceFingerprint: string;
  readonly namespace: string;
  readonly renderInputs: readonly ProofArtifactRenderInputV1[];
  readonly proof: { readonly url: string; readonly bytes: Uint8Array };
  /** null exactly for non-print formats. */
  readonly interior: { readonly url: string; readonly bytes: Uint8Array; readonly pageCount: number } | null;
}

function isSafeCount(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const actual = Object.keys(value as Record<string, unknown>);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

const RENDER_INPUT_KEYS = ['slot', 'pageIndex', 'url', 'sha256', 'bytes'] as const;
const BINDING_KEYS = [
  'schema', 'proofVersion', 'sourceFingerprint', 'producer', 'namespace',
  'renderInputs', 'renderInputsDigest', 'proof', 'interior', 'bindingDigest',
] as const;
const PROOF_KEYS = ['url', 'sha256', 'bytes'] as const;
const INTERIOR_KEYS = ['url', 'sha256', 'md5', 'bytes', 'pageCount'] as const;

/** Exactly page count plus cover slot; slot 0 duplicates page 0's URL/hash/length. */
function renderInputsShapeValid(slots: unknown): slots is ProofArtifactRenderInputV1[] {
  if (!Array.isArray(slots) || slots.length < 2) return false;
  for (let index = 0; index < slots.length; index += 1) {
    const slot: unknown = slots[index];
    if (!hasExactKeys(slot, RENDER_INPUT_KEYS)) return false;
    if (slot.slot !== index) return false;
    if (slot.pageIndex !== (index === 0 ? null : index - 1)) return false;
    if (typeof slot.url !== 'string' || slot.url.length === 0) return false;
    if (typeof slot.sha256 !== 'string' || !SHA256_HEX.test(slot.sha256)) return false;
    if (!isSafeCount(slot.bytes, 1, IMAGE_MAX_BYTES)) return false;
  }
  const cover = slots[0] as ProofArtifactRenderInputV1;
  const first = slots[1] as ProofArtifactRenderInputV1;
  return cover.url === first.url && cover.sha256 === first.sha256 && cover.bytes === first.bytes;
}

function bindingDigestOf(body: Omit<ProofArtifactBindingV1, 'bindingDigest'>): string {
  return canonicalSourceHash(body);
}

/**
 * Builds the binding from the exact in-memory output buffers and the frozen
 * render inputs. Any invariant failure is a terminal producer refusal.
 */
export function buildProofArtifactBinding(input: BuildProofArtifactBindingInput): ProofArtifactBindingV1 {
  const fail = (): never => terminal('binding_invariant_failed');
  if (!(BINDING_PRODUCERS as readonly string[]).includes(input.producer)) fail();
  if (typeof input.proofVersion !== 'string' || !PROOF_VERSION_RE.test(input.proofVersion)) fail();
  if (typeof input.sourceFingerprint !== 'string' || input.sourceFingerprint.length === 0) fail();
  if (typeof input.namespace !== 'string') fail();
  if (!renderInputsShapeValid(input.renderInputs.map((slot) => ({ ...slot })))) fail();
  if (typeof input.proof.url !== 'string' || input.proof.url.length === 0) fail();
  if (!isPdfBytes(input.proof.bytes) || input.proof.bytes.byteLength > PDF_MAX_BYTES) fail();
  if (input.interior !== null) {
    if (typeof input.interior.url !== 'string' || input.interior.url.length === 0) fail();
    if (!isPdfBytes(input.interior.bytes) || input.interior.bytes.byteLength > PDF_MAX_BYTES) fail();
    if (!isSafeCount(input.interior.pageCount, 1, Number.MAX_SAFE_INTEGER)) fail();
  }
  const renderInputs: ProofArtifactRenderInputV1[] = input.renderInputs.map((slot) => ({
    slot: slot.slot,
    pageIndex: slot.pageIndex,
    url: slot.url,
    sha256: slot.sha256,
    bytes: slot.bytes,
  }));
  const body: Omit<ProofArtifactBindingV1, 'bindingDigest'> = {
    schema: PROOF_ARTIFACT_BINDING_SCHEMA,
    proofVersion: input.proofVersion,
    sourceFingerprint: input.sourceFingerprint,
    producer: input.producer,
    namespace: input.namespace,
    renderInputs,
    renderInputsDigest: canonicalSourceHash(renderInputs),
    proof: {
      url: input.proof.url,
      sha256: sha256Hex(input.proof.bytes),
      bytes: input.proof.bytes.byteLength,
    },
    interior: input.interior === null
      ? null
      : {
          url: input.interior.url,
          sha256: sha256Hex(input.interior.bytes),
          md5: md5HexOf(input.interior.bytes),
          bytes: input.interior.bytes.byteLength,
          pageCount: input.interior.pageCount,
        },
  };
  return { ...body, bindingDigest: bindingDigestOf(body) };
}

/** Print applicability (existing isPrintFormat) and the record's page URL list. */
export interface BindingContext {
  readonly print: boolean;
  /** pageImageUrlsFromArtifacts(pages) for the record being checked. */
  readonly pageImageUrls: readonly (string | null)[];
}

export type BindingOrderView = Pick<
  OrderRecord,
  | 'proofArtifactBinding'
  | 'proofVersion'
  | 'proofSourceFingerprint'
  | 'storyArtifactUrl'
  | 'printInteriorArtifactUrl'
  | 'printInteriorMd5'
  | 'printInteriorPageCount'
  | 'printInteriorProofVersion'
>;

function bindingBodyValid(raw: unknown, order: BindingOrderView, context: BindingContext): boolean {
  if (!hasExactKeys(raw, BINDING_KEYS)) return false;
  const binding = raw as unknown as ProofArtifactBindingV1;
  if (binding.schema !== PROOF_ARTIFACT_BINDING_SCHEMA) return false;
  if (!(BINDING_PRODUCERS as readonly string[]).includes(binding.producer)) return false;
  if (typeof binding.namespace !== 'string') return false;
  if (typeof binding.proofVersion !== 'string' || !PROOF_VERSION_RE.test(binding.proofVersion)) return false;
  if (binding.proofVersion !== order.proofVersion) return false;
  if (typeof binding.sourceFingerprint !== 'string' || binding.sourceFingerprint.length === 0) return false;
  if (binding.sourceFingerprint !== order.proofSourceFingerprint) return false;

  if (!hasExactKeys(binding.proof, PROOF_KEYS)) return false;
  if (typeof binding.proof.url !== 'string' || binding.proof.url !== order.storyArtifactUrl) return false;
  if (typeof binding.proof.sha256 !== 'string' || !SHA256_HEX.test(binding.proof.sha256)) return false;
  if (!isSafeCount(binding.proof.bytes, PDF_SIGNATURE.length, PDF_MAX_BYTES)) return false;

  if (context.print) {
    const interior = binding.interior;
    if (!hasExactKeys(interior, INTERIOR_KEYS)) return false;
    if (typeof interior.url !== 'string' || interior.url !== order.printInteriorArtifactUrl) return false;
    if (typeof interior.sha256 !== 'string' || !SHA256_HEX.test(interior.sha256)) return false;
    if (typeof interior.md5 !== 'string' || !MD5_HEX.test(interior.md5) || interior.md5 !== order.printInteriorMd5) return false;
    if (!isSafeCount(interior.bytes, PDF_SIGNATURE.length, PDF_MAX_BYTES)) return false;
    if (!isSafeCount(interior.pageCount, 1, Number.MAX_SAFE_INTEGER) || interior.pageCount !== order.printInteriorPageCount) return false;
    if (order.printInteriorProofVersion !== binding.proofVersion) return false;
  } else if (binding.interior !== null) {
    return false;
  }

  if (!renderInputsShapeValid(binding.renderInputs)) return false;
  const pages = context.pageImageUrls;
  if (binding.renderInputs.length !== pages.length + 1) return false;
  for (let index = 1; index < binding.renderInputs.length; index += 1) {
    if (binding.renderInputs[index]!.url !== pages[index - 1]) return false;
  }
  if (typeof binding.renderInputsDigest !== 'string' || binding.renderInputsDigest !== canonicalSourceHash(binding.renderInputs)) {
    return false;
  }
  const { bindingDigest, ...body } = binding;
  return typeof bindingDigest === 'string' && SHA256_HEX.test(bindingDigest) && bindingDigest === bindingDigestOf(body);
}

/**
 * Pure, synchronous. Absent/null is binding_missing (legacy and unbound records
 * fail closed); any present value that fails an invariant is binding_corrupt.
 */
export function verifyBindingInvariants(order: BindingOrderView, context: BindingContext): BindingValidationCode | null {
  const raw: unknown = order.proofArtifactBinding;
  if (raw === undefined || raw === null) return 'binding_missing';
  return bindingBodyValid(raw, order, context) ? null : 'binding_corrupt';
}

export type BindingRefusalView = BindingOrderView & Pick<OrderRecord, 'proofReviewedBindingDigest' | 'wholeBookApprovedBindingDigest'>;

/** binding_missing -> binding_corrupt -> proof_ack_stale -> whole_book_not_approved. */
export function bindingRefusal(order: BindingRefusalView, context: BindingContext): BindingRefusalCode | null {
  const invalid = verifyBindingInvariants(order, context);
  if (invalid) return invalid;
  const digest = (order.proofArtifactBinding as ProofArtifactBindingV1).bindingDigest;
  if (typeof order.proofReviewedBindingDigest !== 'string' || order.proofReviewedBindingDigest !== digest) return 'proof_ack_stale';
  if (typeof order.wholeBookApprovedBindingDigest !== 'string' || order.wholeBookApprovedBindingDigest !== digest) {
    return 'whole_book_not_approved';
  }
  return null;
}

/**
 * Builder-result self-consistency (isUsableProofBuild / isUsablePrintProofBuild).
 * Publication still re-validates against the current record and pages.
 */
export function proofBuildBindingConsistent(
  build: {
    readonly proofUrl?: unknown;
    readonly sourceFingerprint?: unknown;
    readonly proofVersion?: unknown;
    readonly printInteriorArtifactUrl?: unknown;
    readonly printInteriorMd5?: unknown;
    readonly printInteriorPageCount?: unknown;
    readonly binding?: unknown;
  },
  requirePrintInterior: boolean,
): boolean {
  const binding = build.binding;
  if (!hasExactKeys(binding, BINDING_KEYS)) return false;
  const typed = binding as unknown as ProofArtifactBindingV1;
  if (!Array.isArray(typed.renderInputs)) return false;
  const print = requirePrintInterior || typed.interior !== null;
  const view = {
    proofArtifactBinding: typed,
    proofVersion: build.proofVersion as string,
    proofSourceFingerprint: build.sourceFingerprint as string,
    storyArtifactUrl: build.proofUrl as string,
    printInteriorArtifactUrl: build.printInteriorArtifactUrl as string,
    printInteriorMd5: build.printInteriorMd5 as string,
    printInteriorPageCount: build.printInteriorPageCount as number,
    printInteriorProofVersion: build.proofVersion as string,
  };
  const pageImageUrls = typed.renderInputs.slice(1).map((slot) => (slot && typeof slot.url === 'string' ? slot.url : null));
  return verifyBindingInvariants(view, { print, pageImageUrls }) === null;
}

// ── Release evidence (E1 / E2) ───────────────────────────────────────────────

export interface ReleaseEvidenceItem {
  readonly role: ArtifactRole;
  readonly url: string;
  readonly outcome: 'read' | 'refused';
  readonly code: ArtifactReadCode | null;
  readonly sha256: string | null;
  readonly md5: string | null;
  readonly bytes: number | null;
  /** PDF: %PDF- and application/pdf. Image: PNG/JPEG signature and matching MIME. */
  readonly signatureOk: boolean | null;
}

export interface ReleaseArtifactEvidence {
  readonly schema: typeof RELEASE_EVIDENCE_SCHEMA;
  readonly orderId: string;
  readonly bindingDigest: string | null;
  readonly namespace: string | null;
  readonly includeCover: boolean;
  readonly batchStartedAtMs: number;
  readonly completedAtMs: number;
  readonly items: readonly ReleaseEvidenceItem[];
}

export type EvidenceOrderView = Pick<OrderRecord, 'id' | 'childName' | 'proofArtifactBinding' | 'printCoverArtifactUrl'>;

export interface ReadReleaseArtifactEvidenceArgs {
  readonly order: EvidenceOrderView;
  readonly includeCover: boolean;
  /** Live getBlobNamespace() captured by the caller; null when it cannot be resolved. */
  readonly namespace: string | null;
  readonly reader: ReadArtifactBytes;
  readonly batch?: BatchOptions;
}

interface EvidenceTarget {
  readonly role: ArtifactRole;
  readonly url: string;
}

/**
 * Reads proof, interior, (served) cover and every distinct render-input URL of
 * the binding once each, outside any transaction, and returns frozen evidence.
 * Never throws for read outcomes: each failure is recorded with its code so the
 * synchronous evidenceRefusal applies the fixed precedence. Never refreshed.
 */
export async function readReleaseArtifactEvidence(args: ReadReleaseArtifactEvidenceArgs): Promise<ReleaseArtifactEvidence> {
  const now = args.batch?.now ?? Date.now;
  const raw: unknown = args.order.proofArtifactBinding;
  const binding = hasExactKeys(raw, BINDING_KEYS) ? (raw as unknown as ProofArtifactBindingV1) : null;
  const targets: EvidenceTarget[] = [];
  if (binding) {
    if (binding.proof && typeof binding.proof.url === 'string') targets.push({ role: 'proof', url: binding.proof.url });
    if (binding.interior && typeof binding.interior.url === 'string') targets.push({ role: 'interior', url: binding.interior.url });
    if (args.includeCover && typeof args.order.printCoverArtifactUrl === 'string' && args.order.printCoverArtifactUrl.length > 0) {
      targets.push({ role: 'cover', url: args.order.printCoverArtifactUrl });
    }
    const seen = new Set<string>();
    for (const slot of Array.isArray(binding.renderInputs) ? binding.renderInputs : []) {
      if (slot && typeof slot.url === 'string' && !seen.has(slot.url)) {
        seen.add(slot.url);
        targets.push({ role: 'image', url: slot.url });
      }
    }
  }
  const proofVersion = binding && typeof binding.proofVersion === 'string' ? binding.proofVersion : null;
  const namespace = args.namespace;
  const refused = (target: EvidenceTarget, code: ArtifactReadCode): ReleaseEvidenceItem => ({
    role: target.role, url: target.url, outcome: 'refused', code, sha256: null, md5: null, bytes: null, signatureOk: null,
  });

  let startedAtMs = now();
  let items: ReleaseEvidenceItem[];
  if (namespace === null) {
    items = targets.map((target) => refused(target, 'artifact_namespace_mismatch'));
  } else {
    const outcome = await runEvidenceBatch(
      targets.map((target) => async (signal: AbortSignal) => readChecked(args.reader, {
        role: target.role,
        url: target.url,
        orderId: args.order.id,
        proofVersion,
        namespace,
        coverSlug: target.role === 'cover' ? coverSafeSlug(args.order.childName) : null,
        maxBytes: target.role === 'image' ? IMAGE_MAX_BYTES : PDF_MAX_BYTES,
        signal,
      })),
      args.batch,
    );
    startedAtMs = outcome.startedAtMs;
    items = targets.map((target, index): ReleaseEvidenceItem => {
      const result = outcome.results[index]!;
      if (result.ok === false) {
        const code = result.error instanceof ArtifactReadError ? result.error.code : 'artifact_unreadable';
        return refused(target, code);
      }
      const bytes = result.value.bytes;
      const type = mediaType(result.value.contentType);
      let signatureOk: boolean;
      if (target.role === 'image') {
        const format = rasterFormatOf(bytes);
        signatureOk = format !== null && type === RASTER_MIME[format];
      } else {
        signatureOk = isPdfBytes(bytes) && type === 'application/pdf';
      }
      return {
        role: target.role,
        url: target.url,
        outcome: 'read',
        code: null,
        sha256: sha256Hex(bytes),
        md5: target.role === 'image' ? null : md5HexOf(bytes),
        bytes: bytes.byteLength,
        signatureOk,
      };
    });
  }
  return deepFreeze({
    schema: RELEASE_EVIDENCE_SCHEMA,
    orderId: args.order.id,
    bindingDigest: binding && typeof binding.bindingDigest === 'string' ? binding.bindingDigest : null,
    namespace,
    includeCover: args.includeCover,
    batchStartedAtMs: startedAtMs,
    completedAtMs: now(),
    items,
  });
}

export type EvidenceCompareView = Pick<
  OrderRecord,
  'id' | 'proofArtifactBinding' | 'printCoverArtifactUrl' | 'printCoverMd5' | 'printCoverSha256'
>;

/**
 * Pure, synchronous, I/O-free. Call only after bindingRefusal returned null.
 * Precedence: artifact_unsupported_scheme -> artifact_namespace_mismatch ->
 * artifact_unreadable -> artifact_oversize -> artifact_evidence_deadline ->
 * artifact_bytes_mismatch. With includeCover an incomplete cover tuple is
 * artifact_binding_missing.
 */
export function evidenceRefusal(
  order: EvidenceCompareView,
  evidence: ReleaseArtifactEvidence | null,
  options: { readonly includeCover: boolean },
): EvidenceRefusalCode | null {
  const raw: unknown = order.proofArtifactBinding;
  if (!hasExactKeys(raw, BINDING_KEYS)) return 'artifact_bytes_mismatch';
  const binding = raw as unknown as ProofArtifactBindingV1;
  if (!evidence) return 'artifact_unreadable';
  if (
    evidence.schema !== RELEASE_EVIDENCE_SCHEMA
    || evidence.orderId !== order.id
    || evidence.bindingDigest !== binding.bindingDigest
    || evidence.includeCover !== options.includeCover
  ) {
    return 'artifact_bytes_mismatch';
  }
  const expected: Array<{ role: ArtifactRole; url: string; sha256: string; md5: string | null; bytes: number | null }> = [];
  expected.push({ role: 'proof', url: binding.proof.url, sha256: binding.proof.sha256, md5: null, bytes: binding.proof.bytes });
  if (binding.interior) {
    expected.push({
      role: 'interior', url: binding.interior.url, sha256: binding.interior.sha256, md5: binding.interior.md5, bytes: binding.interior.bytes,
    });
  }
  if (options.includeCover) {
    if (!order.printCoverArtifactUrl || !order.printCoverMd5 || !order.printCoverSha256) return 'artifact_binding_missing';
    expected.push({ role: 'cover', url: order.printCoverArtifactUrl, sha256: order.printCoverSha256, md5: order.printCoverMd5, bytes: null });
  }
  for (const slot of binding.renderInputs) {
    expected.push({ role: 'image', url: slot.url as string, sha256: slot.sha256 as string, md5: null, bytes: slot.bytes });
  }
  const matched = expected.map((want) => evidence.items.find((item) => item.role === want.role && item.url === want.url) ?? null);
  const codes = new Set<ArtifactReadCode>();
  for (const item of matched) {
    if (!item) codes.add('artifact_unreadable');
    else if (item.outcome !== 'read') codes.add(item.code ?? 'artifact_unreadable');
  }
  for (const code of EVIDENCE_REFUSAL_PRECEDENCE) if (codes.has(code)) return code;
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const item = matched[index]!;
    if (
      item.signatureOk !== true
      || item.sha256 !== want.sha256
      || (want.bytes !== null && item.bytes !== want.bytes)
      || (want.md5 !== null && item.md5 !== want.md5)
    ) {
      return 'artifact_bytes_mismatch';
    }
  }
  return null;
}

/** E2 age measured from E2 batch start: 0 .. AUTHORIZATION_MAX_AGE_MS. */
export function evidenceAgeWithin(evidence: ReleaseArtifactEvidence, nowMs: number): boolean {
  return Number.isFinite(nowMs)
    && nowMs >= evidence.batchStartedAtMs
    && nowMs - evidence.batchStartedAtMs <= AUTHORIZATION_MAX_AGE_MS;
}

/** printSubmissionEvidenceDigest: canonicalSourceHash of the frozen pre-fence evidence. */
export function releaseEvidenceDigest(evidence: ReleaseArtifactEvidence): string {
  return canonicalSourceHash(evidence);
}

/** Expedited lane: the authorization's earlier artifact facts must equal E2. */
export function expeditedFactsMatchEvidence(
  facts: { readonly proofSha256: string; readonly interiorSha256: string; readonly coverSha256: string },
  evidence: ReleaseArtifactEvidence,
): boolean {
  const shaOf = (role: ArtifactRole): string | null => {
    const items = evidence.items.filter((item) => item.role === role && item.outcome === 'read');
    return items.length === 1 ? items[0]!.sha256 : null;
  };
  return shaOf('proof') === facts.proofSha256
    && shaOf('interior') === facts.interiorSha256
    && shaOf('cover') === facts.coverSha256;
}

// ── Default production reader ────────────────────────────────────────────────

export interface PinnedHttpsTransport {
  resolveIPv4(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
  get(request: { url: URL; address: string; maxBytes: number; signal: AbortSignal }): Promise<ArtifactReadResult>;
}

function isPublicIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** HTTPS canonical form, checked before any resolution or connection. */
function canonicalHttpsUrl(raw: string, allowQuery: boolean): URL {
  const refuse = (): never => {
    throw new ArtifactReadError('artifact_unsupported_scheme', false);
  };
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) refuse();
  if (/[\\\s\u0000-\u001f\u007f]/.test(raw) || raw.includes('#') || (!allowQuery && raw.includes('?'))) refuse();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse();
  }
  if (
    url.protocol !== 'https:'
    || url.username !== ''
    || url.password !== ''
    || url.port !== ''
    || url.hash !== ''
    || (!allowQuery && url.search !== '')
    || url.href !== raw
  ) {
    refuse();
  }
  if (isIP(url.hostname) !== 0 || !url.hostname.includes('.')) refuse();
  if (/%(?:2f|5c|2e)/i.test(url.pathname)) refuse();
  if (url.pathname.split('/').some((segment) => segment === '.' || segment === '..')) refuse();
  return url;
}

function roleLeaf(request: ArtifactReadRequest): string | null {
  const pv = request.proofVersion;
  if (request.role === 'proof' || request.role === 'interior') {
    if (typeof pv !== 'string' || !PROOF_VERSION_RE.test(pv)) return null;
    return request.role === 'proof' ? `proofs/${pv}.pdf` : `interiors/${pv}.pdf`;
  }
  if (request.role === 'cover') {
    const slug = request.coverSlug;
    if (typeof slug !== 'string' || !COVER_SLUG_RE.test(slug)) return null;
    return `${slug}-cover.pdf`;
  }
  return null;
}

/** Exact Blob origin and exact constructed role path for proof/interior/cover. */
function assertBlobRolePath(url: URL, request: ArtifactReadRequest, env: NodeJS.ProcessEnv): void {
  let storeId: string;
  try {
    storeId = parseBlobToken(env.BLOB_READ_WRITE_TOKEN, 'artifact-evidence').storeId;
  } catch {
    throw new ArtifactReadError('artifact_unsupported_scheme', false);
  }
  if (url.origin !== `https://${storeId.toLowerCase()}.public.blob.vercel-storage.com`) {
    throw new ArtifactReadError('artifact_unsupported_scheme', false);
  }
  const orderId = request.orderId;
  if (typeof orderId !== 'string' || orderId.length === 0 || orderId === '.' || orderId === '..' || /[/\\?#%]/.test(orderId)) {
    throw new ArtifactReadError('artifact_namespace_mismatch', false);
  }
  const leaf = roleLeaf(request);
  if (leaf === null) throw new ArtifactReadError('artifact_namespace_mismatch', false);
  const expected = '/' + applyBlobNamespace(`orders/${orderId}/${leaf}`, request.namespace);
  if (url.pathname !== expected) throw new ArtifactReadError('artifact_namespace_mismatch', false);
}

type LookupCallback = (error: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

const nodePinnedHttpsTransport: PinnedHttpsTransport = {
  async resolveIPv4(hostname: string): Promise<readonly string[]> {
    const records = await dnsLookup(hostname, { all: true, family: 4, verbatim: true });
    return records.map((record) => record.address);
  },
  get({ url, address, maxBytes, signal }): Promise<ArtifactReadResult> {
    return new Promise<ArtifactReadResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(new ArtifactReadError('artifact_unreadable', true));
        return;
      }
      // The validated address is the only address this connection can use; TLS
      // keeps the original hostname for SNI and certificate verification.
      const pinnedLookup = ((_hostname: string, lookupOptions: { all?: boolean } | undefined, callback: LookupCallback) => {
        if (lookupOptions && lookupOptions.all) callback(null, [{ address, family: 4 }]);
        else callback(null, address, 4);
      }) as unknown as RequestOptions['lookup'];
      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: 443,
          method: 'GET',
          path: `${url.pathname}${url.search}`,
          servername: url.hostname,
          agent: false,
          lookup: pinnedLookup,
          signal,
          headers: {
            Host: url.hostname,
            'Accept-Encoding': 'identity',
            'Cache-Control': 'no-store',
            'User-Agent': 'HeroStoryBooks artifact evidence reader',
          },
        },
        (res: IncomingMessage) => {
          const status = res.statusCode ?? 0;
          const header = (name: string): string | null => {
            const value = res.headers[name];
            return typeof value === 'string' ? value : null;
          };
          const facts = {
            status,
            finalUrl: url.href,
            contentType: header('content-type'),
            contentLength: header('content-length'),
            contentEncoding: header('content-encoding'),
          };
          if (status !== 200) {
            res.resume();
            resolve(Object.freeze({ ...facts, bytes: new Uint8Array(0), redirected: status >= 300 && status < 400 }));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          let failed = false;
          res.on('data', (chunk: Buffer) => {
            if (failed) return;
            total += chunk.byteLength;
            if (total > maxBytes) {
              failed = true;
              res.destroy();
              reject(new ArtifactReadError('artifact_oversize', false));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (!failed) resolve(Object.freeze({ ...facts, bytes: Buffer.concat(chunks), redirected: false }));
          });
          res.on('error', () => {
            failed = true;
            reject(new ArtifactReadError('artifact_unreadable', true));
          });
        },
      );
      req.on('error', () => reject(new ArtifactReadError('artifact_unreadable', true)));
      req.end();
    });
  },
};

export interface DefaultArtifactReaderOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Fake transport for policy tests; the policy checks run before it is used. */
  readonly transport?: PinnedHttpsTransport;
}

/**
 * Production reader. Every policy check runs before resolution or connection.
 * Image role: canonical HTTPS provider URL, read as-is (no rehosting). Artifact
 * roles: exact Blob store origin from BLOB_READ_WRITE_TOKEN and exact role path.
 * No other URL form is accepted by this reader.
 */
export function createDefaultArtifactReader(options: DefaultArtifactReaderOptions = {}): ReadArtifactBytes {
  const transport = options.transport ?? nodePinnedHttpsTransport;
  return async (request: ArtifactReadRequest): Promise<ArtifactReadResult> => {
    const url = canonicalHttpsUrl(request.url, request.role === 'image');
    if (request.role !== 'image') assertBlobRolePath(url, request, options.env ?? process.env);
    let addresses: readonly string[];
    try {
      addresses = await transport.resolveIPv4(url.hostname, request.signal);
    } catch {
      throw new ArtifactReadError('artifact_unreadable', true);
    }
    if (addresses.length === 0 || !addresses.every(isPublicIPv4)) {
      throw new ArtifactReadError('artifact_unsupported_scheme', false);
    }
    return transport.get({ url, address: addresses[0]!, maxBytes: request.maxBytes, signal: request.signal });
  };
}

export const defaultReadArtifactBytes: ReadArtifactBytes = createDefaultArtifactReader();

// ── Injected owned local reader (tests/fixtures only; never a default) ───────

export interface LocalArtifactRegistration {
  readonly url: string;
  readonly filePath: string;
  readonly role: ArtifactRole;
  readonly orderId: string;
  /** Required equal for proof/interior requests; ignored for image/cover. */
  readonly proofVersion: string | null;
  /** Honest media type of the owned file. */
  readonly contentType: string;
}

export interface LocalArtifactReaderOptions {
  readonly fixtureRoot: string;
  readonly registrations: readonly LocalArtifactRegistration[];
}

/**
 * Exact registered URL -> owned file. Realpath must stay inside the fixture
 * root, the target must be a regular file, and bytes are reread on every call.
 * Unregistered URLs are refused; there is no network fallback.
 */
export function createLocalArtifactReader(options: LocalArtifactReaderOptions): ReadArtifactBytes {
  const byUrl = new Map<string, LocalArtifactRegistration>();
  for (const registration of options.registrations) {
    if (byUrl.has(registration.url)) throw new Error('duplicate local artifact registration');
    byUrl.set(registration.url, Object.freeze({ ...registration }));
  }
  return async (request: ArtifactReadRequest): Promise<ArtifactReadResult> => {
    const registration = byUrl.get(request.url);
    if (!registration) throw new ArtifactReadError('artifact_unsupported_scheme', false);
    if (
      registration.role !== request.role
      || registration.orderId !== request.orderId
      || ((request.role === 'proof' || request.role === 'interior') && registration.proofVersion !== request.proofVersion)
    ) {
      throw new ArtifactReadError('artifact_namespace_mismatch', false);
    }
    if (request.signal.aborted) throw new ArtifactReadError('artifact_unreadable', true);
    let root: string;
    let target: string;
    try {
      root = await realpath(options.fixtureRoot);
      target = await realpath(registration.filePath);
    } catch {
      throw new ArtifactReadError('artifact_unreadable', true);
    }
    if (!target.startsWith(root + path.sep)) throw new ArtifactReadError('artifact_unsupported_scheme', false);
    let size: number;
    try {
      const info = await stat(target);
      if (!info.isFile()) throw new ArtifactReadError('artifact_unsupported_scheme', false);
      size = info.size;
    } catch (error) {
      if (error instanceof ArtifactReadError) throw error;
      throw new ArtifactReadError('artifact_unreadable', true);
    }
    if (size > request.maxBytes) throw new ArtifactReadError('artifact_oversize', false);
    const handle = await open(target, 'r');
    try {
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, 0);
      if (request.signal.aborted) throw new ArtifactReadError('artifact_unreadable', true);
      return Object.freeze({
        bytes: bytes.subarray(0, bytesRead),
        status: 200,
        finalUrl: request.url,
        redirected: false,
        contentType: registration.contentType,
        contentLength: String(size),
        contentEncoding: null,
      });
    } finally {
      await handle.close();
    }
  };
}
