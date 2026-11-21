/**
 * Test support: pad a small hand-authored page set up to the digital/classic
 * story-page contract (24 pages) so fixtures satisfy the fail-closed page-count
 * gate without each test having to spell out 24 pages. Provided pages are
 * preserved at their `pageIndex`; every other index gets a valid accepted
 * filler page. Not a test file (outside the `*.test.ts` glob).
 *
 * SC1 synthetic byte-binding fixtures (below): real PNG bytes for every page
 * image URL, an in-memory owned raw-byte reader, a recording upload seam, and
 * a binding builder for seeded records. Nothing here touches a network.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import type { OrderRecord, PageArtifact } from '../../src/lib/orders.ts';
import { isPrintFormat } from '../../src/lib/orders.ts';
import {
  ArtifactReadError,
  buildProofArtifactBinding,
  sha256Hex,
  type ArtifactReadRequest,
  type ArtifactReadResult,
  type ProofArtifactBindingV1,
  type ReadArtifactBytes,
} from '../../src/lib/artifact-byte-binding.ts';
import { pageImageUrlsFromArtifacts, type ProofBuildSuccess } from '../../src/lib/fulfillment.ts';

export function fillerPage(i: number, overrides: Partial<PageArtifact> = {}): PageArtifact {
  return {
    pageIndex: i,
    storyText: `Filler page ${i + 1}`,
    basePrompt: 'filler',
    currentImageUrl: `https://example.invalid/filler-${i}.png`,
    acceptedImageUrl: `https://example.invalid/filler-${i}.png`,
    generationProvider: null,
    generationModel: null,
    regenerateCount: 0,
    accepted: true,
    feedbackHistory: [],
    versionHistory: [],
    ...overrides,
  };
}

/** Return a contiguous 0..count-1 page set: provided pages kept at their index,
 *  missing indices filled with accepted filler. */
export function padPageSet(pages: readonly PageArtifact[], count = 24): PageArtifact[] {
  const byIndex = new Map(pages.map((p) => [p.pageIndex, p]));
  return Array.from({ length: count }, (_, i) => byIndex.get(i) ?? fillerPage(i));
}

// ── SC1 synthetic byte-binding fixtures ─────────────────────────────────────

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed) >>> 0);
  return Buffer.concat([length, typed, crc]);
}

/** A real, fully decodable RGB PNG; the colour depends on `seed`. */
export function sc1Png(seed = 0, width = 2, height = 2): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = (seed * 37) & 0xff;
    row[2 + x * 3] = (seed * 91 + 7) & 0xff;
    row[3 + x * 3] = (seed * 13 + 101) & 0xff;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Deterministic real PNG for an image URL (same URL, same bytes). */
export function sc1ImageBytesFor(url: string): Buffer {
  const seed = crypto.createHash('sha256').update(url).digest()[0]!;
  return sc1Png(seed);
}

/** A synthetic PDF body with a valid %PDF- signature. */
export function sc1Pdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% sc1 synthetic ${label}\n%%EOF\n`);
}

export interface Sc1Fixture {
  readonly reader: ReadArtifactBytes;
  readonly uploads: Map<string, Buffer>;
  readonly reads: ArtifactReadRequest[];
  /** Recording upload seam: stores the exact bytes it is handed. */
  readonly uploadArtifact: (orderId: string, buffer: Buffer, filename: string) => Promise<string>;
  /** Overrides served bytes for one URL (tamper control). */
  readonly serve: (url: string, bytes: Buffer, contentType?: string) => void;
}

export const SC1_FIXTURE_ORIGIN = 'https://blob.sc1-fixture.test';

/**
 * Owned in-memory reader: image URLs serve real PNG bytes (image/png);
 * artifact URLs serve exactly the bytes recorded by `uploadArtifact` or
 * `serve` (application/pdf). Unknown artifact URLs are refused.
 */
export function createSc1Fixture(): Sc1Fixture {
  const uploads = new Map<string, Buffer>();
  const served = new Map<string, { bytes: Buffer; contentType: string }>();
  const reads: ArtifactReadRequest[] = [];
  const reader: ReadArtifactBytes = async (request): Promise<ArtifactReadResult> => {
    reads.push(request);
    if (request.signal.aborted) throw new ArtifactReadError('artifact_unreadable', true);
    let entry = served.get(request.url);
    if (!entry && request.role === 'image') entry = { bytes: sc1ImageBytesFor(request.url), contentType: 'image/png' };
    if (!entry && request.role !== 'image') {
      const uploaded = uploads.get(request.url);
      if (uploaded) entry = { bytes: uploaded, contentType: 'application/pdf' };
    }
    if (!entry) throw new ArtifactReadError('artifact_unsupported_scheme', false);
    return {
      bytes: Buffer.from(entry.bytes),
      status: 200,
      finalUrl: request.url,
      redirected: false,
      contentType: entry.contentType,
      contentLength: String(entry.bytes.byteLength),
      contentEncoding: null,
    };
  };
  return {
    reader,
    uploads,
    reads,
    async uploadArtifact(orderId, buffer, filename) {
      const url = `${SC1_FIXTURE_ORIGIN}/orders/${orderId}/${filename}`;
      uploads.set(url, Buffer.from(buffer));
      return url;
    },
    serve(url, bytes, contentType = 'application/pdf') {
      served.set(url, { bytes: Buffer.from(bytes), contentType });
    },
  };
}

type Sc1Uploader = (orderId: string, buffer: Buffer, filename: string) => Promise<string>;

/**
 * Opt-in byte backing for an existing producer deps object. The test's own
 * uploader still decides the URL (assertions that name URLs are unchanged);
 * the exact bytes it was handed are recorded and served back on readback and
 * evidence reads. Image URLs serve real decodable PNG bytes. Deps without an
 * injected uploader keep the default uploader (and still fail closed).
 */
export function withSc1Bytes<T extends { uploadArtifact?: Sc1Uploader; readArtifactBytes?: ReadArtifactBytes }>(
  deps: T,
  fixture: Sc1Fixture = createSc1Fixture(),
): T & { readArtifactBytes: ReadArtifactBytes } {
  const original = deps.uploadArtifact;
  return {
    ...deps,
    readArtifactBytes: fixture.reader,
    ...(original
      ? {
          uploadArtifact: async (orderId: string, buffer: Buffer, filename: string) => {
            const url = await original(orderId, buffer, filename);
            if (typeof url === 'string' && url.length > 0) fixture.uploads.set(url, Buffer.from(buffer));
            return url;
          },
        }
      : {}),
  };
}

/** A valid proof version in the exact newProofVersion grammar. */
export function sc1ProofVersion(tag = 'seed'): string {
  const suffix = crypto.createHash('sha256').update(tag).digest('hex').slice(0, 16);
  return `pv_${tag.toLowerCase().replace(/[^0-9a-z]/g, '') || 'seed'}_${suffix}`;
}

export interface Sc1BoundBuildOptions {
  /** Any label; mapped into the exact newProofVersion grammar. */
  readonly tag: string;
  readonly sourceFingerprint: string;
  readonly proofUrl?: string;
  readonly interiorUrl?: string;
  readonly printTitle?: string;
  readonly fixture?: Sc1Fixture;
}

/**
 * A builder result for a mocked `buildProof` that carries a genuine SC1 byte
 * binding over the record's CURRENT page URLs (real PNG hashes) and synthetic
 * proof/interior PDF bytes. Print formats get the full interior tuple.
 */
export function sc1BoundBuild(order: OrderRecord, options: Sc1BoundBuildOptions): ProofBuildSuccess {
  const proofVersion = sc1ProofVersion(options.tag);
  const pageUrls = pageImageUrlsFromArtifacts(order.pageArtifacts ?? []);
  const renderInputs = [pageUrls[0] ?? null, ...pageUrls].map((url, index) => {
    const bytes = sc1ImageBytesFor(String(url));
    return { slot: index, pageIndex: index === 0 ? null : index - 1, url: url as string, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
  });
  const print = isPrintFormat(order.bookFormat);
  const proofUrl = options.proofUrl ?? `${SC1_FIXTURE_ORIGIN}/orders/${order.id}/proofs/${proofVersion}.pdf`;
  const interiorUrl = options.interiorUrl ?? `${SC1_FIXTURE_ORIGIN}/orders/${order.id}/interiors/${proofVersion}.pdf`;
  const proofBytes = sc1Pdf(`proof ${order.id} ${proofVersion}`);
  const interiorBytes = sc1Pdf(`interior ${order.id} ${proofVersion}`);
  const pageCount = 32;
  options.fixture?.uploads.set(proofUrl, proofBytes);
  if (print) options.fixture?.uploads.set(interiorUrl, interiorBytes);
  const binding = buildProofArtifactBinding({
    producer: 'buildProofArtifactFromPageArtifacts',
    proofVersion,
    sourceFingerprint: options.sourceFingerprint,
    namespace: '',
    renderInputs,
    proof: { url: proofUrl, bytes: proofBytes },
    interior: print ? { url: interiorUrl, bytes: interiorBytes, pageCount } : null,
  });
  return {
    ok: true,
    proofUrl,
    sourceFingerprint: options.sourceFingerprint,
    proofVersion,
    binding,
    ...(print
      ? {
          printInteriorArtifactUrl: interiorUrl,
          printInteriorMd5: crypto.createHash('md5').update(interiorBytes).digest('hex'),
          printInteriorPageCount: pageCount,
          printInteriorProofVersion: proofVersion,
          printTitle: options.printTitle ?? order.printTitle ?? `${order.childName}'s Hero Story Book`,
        }
      : {}),
  };
}

export interface Sc1BindOptions {
  readonly fixture?: Sc1Fixture;
  /** Also record the acknowledgment digest. */
  readonly acknowledged?: boolean;
  /** Also record the whole-book approval digest. */
  readonly approved?: boolean;
  readonly producer?: ProofArtifactBindingV1['producer'];
}

/**
 * Bind a seeded record: sets a valid proofVersion when absent or not in the
 * grammar, builds the binding over the record's page URLs (real PNG hashes)
 * and synthetic proof/interior PDFs, writes the bound proof/interior identity
 * fields, and registers the bytes with the fixture so evidence reads match.
 * `proofSourceFingerprint` must already be set by the caller.
 */
export function sc1BindSeed(order: OrderRecord, options: Sc1BindOptions = {}): OrderRecord {
  const proofVersion = order.proofVersion && /^pv_[0-9a-z]+_[0-9a-f]{16}$/.test(order.proofVersion)
    ? order.proofVersion
    : sc1ProofVersion(order.proofVersion ?? 'seed');
  const pageUrls = pageImageUrlsFromArtifacts(order.pageArtifacts ?? []);
  const urls = [pageUrls[0] ?? null, ...pageUrls];
  const renderInputs = urls.map((url, index) => {
    const bytes = sc1ImageBytesFor(String(url));
    return { slot: index, pageIndex: index === 0 ? null : index - 1, url: url as string, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
  });
  const proofBytes = sc1Pdf(`proof ${order.id} ${proofVersion}`);
  // Existing seeded URLs are kept (assertions name them); only absent ones are minted.
  const proofUrl = order.storyArtifactUrl || `${SC1_FIXTURE_ORIGIN}/orders/${order.id}/proofs/${proofVersion}.pdf`;
  const print = isPrintFormat(order.bookFormat);
  const interiorBytes = sc1Pdf(`interior ${order.id} ${proofVersion}`);
  const interiorUrl = order.printInteriorArtifactUrl || `${SC1_FIXTURE_ORIGIN}/orders/${order.id}/interiors/${proofVersion}.pdf`;
  const pageCount = order.printInteriorPageCount ?? 32;
  const binding = buildProofArtifactBinding({
    producer: options.producer ?? (print ? 'runPrintFulfillment' : 'runDigitalFulfillment'),
    proofVersion,
    sourceFingerprint: order.proofSourceFingerprint ?? 'fp_missing',
    namespace: '',
    renderInputs,
    proof: { url: proofUrl, bytes: proofBytes },
    interior: print ? { url: interiorUrl, bytes: interiorBytes, pageCount } : null,
  });
  options.fixture?.uploads.set(proofUrl, proofBytes);
  if (print) options.fixture?.uploads.set(interiorUrl, interiorBytes);
  return {
    ...order,
    proofVersion,
    storyArtifactUrl: proofUrl,
    proofReviewedVersion: order.proofReviewedVersion ? proofVersion : order.proofReviewedVersion,
    ...(print
      ? {
          printInteriorArtifactUrl: interiorUrl,
          printInteriorMd5: crypto.createHash('md5').update(interiorBytes).digest('hex'),
          printInteriorPageCount: pageCount,
          printInteriorProofVersion: proofVersion,
        }
      : {}),
    proofArtifactBinding: binding,
    proofReviewedBindingDigest: options.acknowledged ? binding.bindingDigest : null,
    wholeBookApprovedBindingDigest: options.approved ? binding.bindingDigest : null,
  };
}
