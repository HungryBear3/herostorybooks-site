import crypto from 'node:crypto';
import { preclaimShippingGate, prepareProductionDispatch, productionAuthorizationMatches, type ExpeditedDispatchAuthorization } from './initial-shipping-dispatch.ts';
import { readOrderInitialShipping } from './initial-shipping-contract.ts';
import { put } from '@vercel/blob';

import { applyFulfillmentPatchTo, getOrder, getOrderPhotoUrl, isPrintFormat, OrderVersionConflictError, orderRequiresReferenceImage, readOrderVersioned, updateFulfillmentState, withBlobNamespace, withOrderTransaction } from './orders.ts';
import { buildPagePrompt } from './image-prompt-builder.ts';
import type { OrderRecord, PageArtifact } from './orders.ts';
import type { StoryContent } from './fulfillment-types.ts';
import { ensureRecommendedTextLayout, NEW_PROOF_LAYOUT_VERSION, withRecommendedPageMetadata } from './fulfillment-types.ts';
import { assertStoryPageSet, validateStoryPageSet } from './story-page-contract.ts';
import {
  generateStory,
  generateStoryWithMeta,
  hasMediaBackedCustomStorySource,
} from './story-generator.ts';
import type { StoryWithMeta } from './story-generator.ts';
import { generateStoryImageResults, requireCompleteImageResults } from './image-generator.ts';
import type { GeneratedImageResult } from './image-generator.ts';
import { buildPdf, buildPrintCoverPdf, buildPrintInteriorPdf, getPrintInteriorPageCount } from './pdf-builder.ts';
import { calculateCoverDimensions, prepareStandardPrintTransport, submitPrintJob } from './lulu.ts';
import { printDeliveryContactRefusal } from './print-delivery-contact.ts';
import { sendDigitalDeliveryEmail, sendProofReadyEmail, sendLifecycleEmail, sendOperatorFailureAlert } from './order-email.ts';
import { proofRenderSourceFingerprint, proofStoryFromPageArtifacts } from './review-source-identity.ts';
import { getBlobNamespace } from './blob-namespace.ts';
import {
  assertStrictRenderBuffersUnchanged,
  bindingRefusal,
  buildProofArtifactBinding,
  coverSafeSlug,
  defaultReadArtifactBytes,
  evidenceAgeWithin,
  evidenceRefusal,
  expeditedFactsMatchEvidence,
  proofBuildBindingConsistent,
  readReleaseArtifactEvidence,
  readRenderImageInputs,
  releaseEvidenceDigest,
  sha256Hex,
  strictRenderOptions,
  verifyBindingInvariants,
  verifyUploadedArtifact,
  type BindingContext,
  type ProofArtifactBindingV1,
  type ReadArtifactBytes,
  type ReleaseArtifactEvidence,
  type Sc1StrictRenderOptions,
} from './artifact-byte-binding.ts';

// ── Per-page artifact selection (proof rebuild) ───────────────────────────────

/**
 * Returns the URL the proof PDF should use for a given page:
 * acceptedImageUrl when accepted, otherwise currentImageUrl. Falls back to
 * null when the page has no rendered image at all.
 */
export function imageUrlForPage(artifact: import('./orders.ts').PageArtifact): string | null {
  if (artifact.accepted && artifact.acceptedImageUrl) return artifact.acceptedImageUrl;
  return artifact.currentImageUrl ?? null;
}

/** Build the URL list a proof builder should consume, in page order. */
export function pageImageUrlsFromArtifacts(
  artifacts: import('./orders.ts').PageArtifact[],
): (string | null)[] {
  return [...artifacts]
    .sort((a, b) => a.pageIndex - b.pageIndex)
    .map(imageUrlForPage);
}

/**
 * Normalize legacy page-layout metadata without changing any other rendered or
 * operational field. Already-valid pages are returned by reference; only a
 * page with missing/invalid metadata is copied with the recommended layout.
 */
export function normalizePageArtifactTextLayouts(artifacts: PageArtifact[]): PageArtifact[] {
  return artifacts.map((artifact) => {
    const textLayout = ensureRecommendedTextLayout(artifact.textLayout);
    return textLayout === artifact.textLayout ? artifact : { ...artifact, textLayout };
  });
}

// ── Config ────────────────────────────────────────────────────────────────────

export const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 5_000;

export function backoffMs(attempt: number): number {
  return BASE_BACKOFF_MS * Math.pow(5, attempt - 1);
  // attempt 1: 5s, 2: 25s, 3: 125s
}

// ── Injectable deps (for testing) ─────────────────────────────────────────────

export interface FulfillmentDeps {
  generateStory?: (order: OrderRecord) => Promise<StoryContent>;
  /**
   * Structured story-with-meta dep. When set, takes precedence over
   * generateStory. Lets fulfillment persist the StoryMeta record (source/
   * model/generatedAt/fallbackError) onto the order for diagnostics.
   */
  generateStoryWithMeta?: (order: OrderRecord) => Promise<StoryWithMeta>;
  /**
   * Legacy URL-only image gen, kept for tests that don't care about
   * conditioning metadata. Prefer generateImageResults when you want
   * provider/model/conditioning on the persisted PageArtifact.
   */
  generateImages?: (prompts: string[], order: OrderRecord) => Promise<(string | null)[]>;
  /**
   * Structured image gen — returns conditioning metadata per page so
   * fulfillment can persist honest provider/model/conditioning on each
   * PageArtifact. When this is set it takes precedence over generateImages.
   */
  generateImageResults?: (prompts: string[], order: OrderRecord) => Promise<GeneratedImageResult[]>;
  /** SC1 callers pass strict options (frozenImageBuffers, strictImageInputs). */
  buildPdf?: (story: StoryContent, order: OrderRecord, urls: (string | null)[], options?: Sc1StrictRenderOptions) => Promise<Buffer>;
  buildPrintInteriorPdf?: (story: StoryContent, order: OrderRecord, urls: (string | null)[], options?: Sc1StrictRenderOptions) => Promise<Buffer>;
  buildPrintCoverPdf?: (widthPoints: number, heightPoints: number, title: string, order: OrderRecord) => Buffer;
  calculateCoverDimensions?: (order: OrderRecord, interiorPageCount: number) => Promise<{ widthPt: number; heightPt: number }>;
  uploadArtifact?: (orderId: string, buffer: Buffer, filename: string) => Promise<string>;
  submitPrint?: (order: OrderRecord, options?: { authorization?: ExpeditedDispatchAuthorization }) => Promise<{ jobId: string }>;
  /**
   * SC1 prepared post-fence submit (dependency precedence 1). Called once before
   * E2; the returned function is the only post-fence await. When injected, an
   * also-injected submitPrint is never called.
   */
  prepareSubmitPrint?: (
    order: OrderRecord,
    options?: { authorization?: ExpeditedDispatchAuthorization },
  ) => Promise<(fencedOrder: OrderRecord) => Promise<{ jobId: string }>>;
  /** SC1: fetch used only by the default standard prepared Lulu transport. */
  luluFetch?: typeof globalThis.fetch;
  /** SC1 owned raw-byte reader seam (producer acquisition, readback, E1, E2). */
  readArtifactBytes?: ReadArtifactBytes;
  sleep?: (ms: number) => Promise<void>;
  getBaseUrl?: () => string;
}

function paidFulfillmentPatch(_order: OrderRecord, patch: Partial<OrderRecord>): Partial<OrderRecord> {
  // Payment, refund, Stripe-session, and shipping state are authoritative on the
  // current persisted record. Never replay them from a stale fulfillment
  // snapshot; updateFulfillmentState enforces paid-only fields/statuses against
  // its current read.
  return patch;
}

async function assertFulfillmentPaymentCurrent(orderId: string): Promise<void> {
  const current = await getOrder(orderId);
  if (!current) throw new Error('order_not_found');
  if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
    const status = current.refundedAt || current.stripeRefundId ? 'refunded' : current.paymentStatus;
    throw new Error(`paymentStatus=${status}`);
  }
}

// Longer than the cron route's 5-minute maxDuration. A replacement may reclaim
// only after the platform should have terminated the prior invocation.
const FULFILLMENT_KICKOFF_TTL_MS = 6 * 60 * 1000;
const RECOVERABLE_FULFILLMENT_STATUSES = new Set([
  'generating_story',
  'generating_images',
  'building_pdf',
]);

type KickoffClaimResult =
  | { kind: 'claimed'; claimId: string }
  | { kind: 'skipped_already_running'; fulfillmentStatus: string }
  | { kind: 'skipped_already_complete'; fulfillmentStatus: string }
  | { kind: 'payment_no_longer_paid' }
  | { kind: 'policy_not_auto' }
  | { kind: 'media_story_manual_review_required' }
  | { kind: 'not_found' };

async function claimFulfillmentKickoff(orderId: string): Promise<KickoffClaimResult> {
  const now = new Date();
  const nowIso = now.toISOString();
  const claimId = crypto.randomBytes(8).toString('hex');
  const nowMs = now.getTime();

  return withOrderTransaction<KickoffClaimResult>(
    orderId,
    (current) => {
      if (
        current.paymentStatus !== 'paid'
        || current.refundedAt
        || current.stripeRefundId
        || current.refundClaimId
      ) {
        return { abort: { kind: 'payment_no_longer_paid' } };
      }
      if (current.fulfillmentMode !== 'auto' || current.internalDisposition != null) {
        return { abort: { kind: 'policy_not_auto' } };
      }
      if (hasMediaBackedCustomStorySource(current)) {
        return { abort: { kind: 'media_story_manual_review_required' } };
      }

      const cur = current.fulfillmentStatus;
      if (cur === 'complete' || cur === 'delivery_email_failed') {
        return { abort: { kind: 'skipped_already_complete', fulfillmentStatus: cur } };
      }

      const claimedAtMs = current.fulfillmentKickoffAt
        ? Date.parse(current.fulfillmentKickoffAt)
        : Number.NaN;
      if (
        current.fulfillmentKickoffId &&
        Number.isFinite(claimedAtMs) &&
        nowMs - claimedAtMs < FULFILLMENT_KICKOFF_TTL_MS
      ) {
        return {
          abort: {
            kind: 'skipped_already_running',
            fulfillmentStatus: cur ?? 'not_started',
          },
        };
      }
      if (cur && cur !== 'not_started' && !RECOVERABLE_FULFILLMENT_STATUSES.has(cur)) {
        return { abort: { kind: 'skipped_already_running', fulfillmentStatus: cur } };
      }
      if (RECOVERABLE_FULFILLMENT_STATUSES.has(cur ?? '') && !current.fulfillmentKickoffId) {
        return { abort: { kind: 'skipped_already_running', fulfillmentStatus: cur ?? 'in_progress' } };
      }

      return {
        commit: {
          ...current,
          fulfillmentKickoffAt: nowIso,
          fulfillmentKickoffId: claimId,
          updatedAt: nowIso,
        },
        result: { kind: 'claimed', claimId },
      };
    },
    { notFound: () => ({ kind: 'not_found' }) },
  );
}

async function startClaimedFulfillment(
  orderId: string,
  claimId: string,
): Promise<OrderRecord | null> {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.fulfillmentKickoffId !== claimId) {
        return { abort: null };
      }
      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
        return { abort: null };
      }
      if (current.fulfillmentMode !== 'auto' || current.internalDisposition != null) {
        return { abort: null };
      }
      if (hasMediaBackedCustomStorySource(current)) return { abort: null };
      const cur = current.fulfillmentStatus;
      if (cur && cur !== 'not_started' && !RECOVERABLE_FULFILLMENT_STATUSES.has(cur)) {
        return { abort: null };
      }
      const updated = applyFulfillmentPatchTo(current, {
        fulfillmentStatus: 'generating_story',
        // Keep the run lease/fence through generation. Recovery is allowed only
        // after the lease exceeds the route's maximum execution lifetime.
        fulfillmentKickoffAt: current.fulfillmentKickoffAt,
        fulfillmentKickoffId: claimId,
      });
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

async function updateClaimedFulfillmentState(
  orderId: string,
  claimId: string,
  patch: Partial<OrderRecord>,
): Promise<OrderRecord | null> {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.fulfillmentKickoffId !== claimId) return { abort: null };
      if (
        current.paymentStatus !== 'paid'
        || current.refundedAt
        || current.stripeRefundId
        || current.refundClaimId
        || current.fulfillmentMode !== 'auto'
        || current.internalDisposition != null
      ) return { abort: null };
      const updated = applyFulfillmentPatchTo(current, {
        ...patch,
        // Heartbeat active claims, but allow the owning worker to close its
        // lease atomically at the terminal transition.
        fulfillmentKickoffAt: patch.fulfillmentKickoffId === null
          ? null
          : new Date().toISOString(),
      });
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

async function requireClaimedFulfillmentState(
  orderId: string,
  claimId: string,
  patch: Partial<OrderRecord>,
): Promise<OrderRecord> {
  const updated = await updateClaimedFulfillmentState(orderId, claimId, patch);
  if (!updated) throw new Error('fulfillment_claim_lost_or_policy_blocked');
  return updated;
}

/** Publish a proof only when its bytes still identify the current source. */
async function commitProofPatchIfSourceCurrent(
  orderId: string,
  sourceFingerprint: string,
  patch: Partial<OrderRecord>,
  auditEvent?: NonNullable<OrderRecord['auditEvents']>[number],
  claimId?: string,
): Promise<boolean> {
  return withOrderTransaction(
    orderId,
    (current) => {
      if (claimId && current.fulfillmentKickoffId !== claimId) return { abort: false };
      // Never revive or publish onto an order refunded while bytes rendered.
      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
        return { abort: false };
      }
      if (claimId && (current.fulfillmentMode !== 'auto' || current.internalDisposition != null)) {
        return { abort: false };
      }
      if (hasMediaBackedCustomStorySource(current)) return { abort: false };
      const currentPages = normalizePageArtifactTextLayouts(current.pageArtifacts ?? []);
      const next = applyFulfillmentPatchTo(current, paidFulfillmentPatch(current, {
        ...patch,
        // Preserve current operational page state; normalize only metadata.
        pageArtifacts: currentPages,
        layoutVersion: NEW_PROOF_LAYOUT_VERSION,
        ...(auditEvent ? { auditEvents: [...(current.auditEvents ?? []), auditEvent] } : {}),
      }));
      if (proofSourceFingerprint(next, currentPages) !== sourceFingerprint) {
        return { abort: false };
      }
      // SC1: an approved book is frozen; a print job/attempt is never erased by
      // a publication; and the candidate binding must hold against the proposed
      // record, its current normalized pages and the live namespace.
      if (current.reviewStatus === 'approved') return { abort: false };
      if (current.printJobId || current.printSubmissionAttemptedAt) return { abort: false };
      if (verifyBindingInvariants(next, {
        print: isPrintFormat(next.bookFormat),
        pageImageUrls: pageImageUrlsFromArtifacts(currentPages),
      })) return { abort: false };
      if (next.proofArtifactBinding?.namespace !== resolveBlobNamespaceOrNull()) return { abort: false };
      return { commit: next, result: true };
    },
    { notFound: () => false },
  );
}

function proofReleasePatch(order: OrderRecord): Partial<OrderRecord> {
  return paidFulfillmentPatch(order, {
    customerProofReleasedAt: new Date().toISOString(),
    fulfillmentLastError: null,
  });
}

// ── Default implementations ───────────────────────────────────────────────────

export async function defaultUploadArtifact(orderId: string, buffer: Buffer, filename: string): Promise<string> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (token) {
    const blob = await put(withBlobNamespace(`orders/${orderId}/${filename}`), buffer, {
      access: 'public',
      contentType: 'application/pdf',
      addRandomSuffix: false,
      allowOverwrite: false,
      token,
    });
    return blob.url;
  }
  // Local fallback: write to .data/artifacts/ and return a path-based URL
  const { mkdir, writeFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const dir = path.join(process.cwd(), '.data', 'artifacts', orderId);
  const filePath = path.join(dir, filename);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, buffer, { flag: 'wx' });
  const base = process.env.NEXT_PUBLIC_URL?.replace(/\/$/, '') || 'http://localhost:3000';
  return `${base}/api/order/${orderId}/artifact/${filename}`;
}

function defaultGetBaseUrl(): string {
  return process.env.NEXT_PUBLIC_URL?.replace(/\/$/, '') || 'http://localhost:3000';
}

function md5Hex(buffer: Buffer): string {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function buildProofGeneratedAuditEvent(order: OrderRecord, pageCount: number) {
  return {
    at: new Date().toISOString(),
    type: 'proof_generated' as const,
    meta: {
      bookFormat: order.bookFormat,
      pageCount,
    },
  };
}

/**
 * Run image generation through whichever dep the caller provided. Returns
 * structured per-page results so fulfillment can persist conditioning
 * metadata. When a test only supplied the legacy URL-only `generateImages`,
 * we synthesize a `text_only` GeneratedImageResult per page so downstream
 * code paths stay uniform.
 */
/**
 * Run story generation through whichever dep the caller provided. Returns
 * structured story+meta so fulfillment can persist the StoryMeta record.
 * Tests that only mocked the legacy `generateStory` get a synthetic
 * `template` meta — accurate for those tests since their mocks return a
 * canned StoryContent.
 */
async function runStoryGeneration(
  order: OrderRecord,
  deps: FulfillmentDeps,
): Promise<StoryWithMeta> {
  const result = deps.generateStoryWithMeta
    ? await deps.generateStoryWithMeta(order)
    : deps.generateStory
      ? {
          story: await deps.generateStory(order),
          meta: {
            source: 'template' as const,
            model: 'test_mock_legacy',
            generatedAt: new Date().toISOString(),
            fallbackError: null,
          },
        }
      : await generateStoryWithMeta(order);
  // Single choke point: guarantee valid recommended per-page metadata for every
  // generated story before it seeds artifacts or renders.
  return { ...result, story: withRecommendedPageMetadata(result.story) };
}

async function runImageGeneration(
  imagePrompts: string[],
  order: OrderRecord,
  deps: FulfillmentDeps,
): Promise<GeneratedImageResult[]> {
  if (deps.generateImageResults) {
    return deps.generateImageResults(imagePrompts, order);
  }
  if (deps.generateImages) {
    const urls = await deps.generateImages(imagePrompts, order);
    return urls.map((url, i) => ({
      imageUrl: url ?? null,
      provider: 'fal' as const,
      model: 'fal-ai/flux/schnell',
      promptUsed: imagePrompts[i] ?? '',
      conditioning: 'text_only' as const,
      referencePhotoUrl: null,
      latencyMs: 0,
      error: url ? null : 'no image url returned',
    }));
  }
  // Real default path: explicit reference orders stay photo-conditioned and
  // fail closed if their durable URL is missing; explicit storybook orders
  // use the text-only lane.
  // TODO(voice-beta): when order.voiceBlobUrl is present and a server-flagged
  // transcription path is wired up (HSB_VOICE_TRANSCRIPTION_ENABLED), call the
  // transcription provider here, extract reviewed personalization signals, and feed
  // them into the story planner — NOT into voice cloning. Until then the audio
  // remains optional source material only.
  const referenceImageUrl = getOrderPhotoUrl(order);
  return generateStoryImageResults(imagePrompts, {
    referenceImageUrl,
    referenceImageRequired: orderRequiresReferenceImage(order),
  });
}

// ── Retry wrapper ─────────────────────────────────────────────────────────────

async function runWithRetry(
  orderId: string,
  claimId: string,
  fn: (attempt: number) => Promise<void>,
  deps: Pick<FulfillmentDeps, 'sleep'>,
): Promise<void> {
  const _sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
  let attempt = 0;

  while (attempt < MAX_RETRIES) {
    try {
      await fn(attempt);
      return;
    } catch (err) {
      attempt++;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[fulfillment] orderId=${orderId} attempt=${attempt} error: ${errMsg}`);

      // A replacement owner or a policy/refund transition is authoritative.
      // The old worker must stop without writing diagnostics through a claim it
      // no longer owns and without retrying any external work.
      if (errMsg === 'fulfillment_claim_lost_or_policy_blocked') return;

      // The rendered bytes are bound to an obsolete source snapshot. Retrying
      // the same closure cannot make them current and may replay stale paid
      // state over a concurrent refund, so terminate without another build.
      if (
        errMsg === 'proof_source_changed_during_build'
        || errMsg.startsWith('sc1_terminal:')
        || errMsg.includes('paymentStatus=refunded')
      ) {
        const current = await getOrder(orderId);
        const stillPaid = current?.paymentStatus === 'paid' && !current.refundedAt && !current.stripeRefundId;
        await updateClaimedFulfillmentState(orderId, claimId, {
          ...(stillPaid ? { fulfillmentStatus: 'failed_manual_review' as const } : {}),
          fulfillmentAttempts: attempt,
          fulfillmentLastError: errMsg,
          fulfillmentKickoffId: null,
          fulfillmentKickoffAt: null,
        });
        if (stillPaid && current) {
          sendOperatorFailureAlert(current, errMsg).catch(e =>
            console.error(`[fulfillment] operator alert failed for ${orderId}:`, e),
          );
        }
        return;
      }

      if (attempt >= MAX_RETRIES) {
        await updateClaimedFulfillmentState(orderId, claimId, {
          fulfillmentStatus: 'failed_manual_review',
          fulfillmentAttempts: attempt,
          fulfillmentLastError: errMsg,
          fulfillmentKickoffId: null,
          fulfillmentKickoffAt: null,
        });
        console.error(`[fulfillment] orderId=${orderId} moved to failed_manual_review after ${attempt} attempts`);
        const failedOrder = await getOrder(orderId);
        if (failedOrder) {
          sendOperatorFailureAlert(failedOrder, errMsg).catch(e =>
            console.error(`[fulfillment] operator alert failed for ${orderId}:`, e),
          );
        }
        return;
      }

      await requireClaimedFulfillmentState(orderId, claimId, {
        fulfillmentAttempts: attempt,
        fulfillmentLastError: errMsg,
      });
      await _sleep(backoffMs(attempt));
    }
  }
}

// ── Digital fulfillment ───────────────────────────────────────────────────────

async function runDigitalFulfillment(order: OrderRecord, claimId: string, deps: FulfillmentDeps): Promise<void> {
  const _buildPdf = deps.buildPdf ?? buildPdf;
  const _upload = deps.uploadArtifact ?? defaultUploadArtifact;
  const _getBaseUrl = deps.getBaseUrl ?? defaultGetBaseUrl;

  const { story, meta: storyMeta } = await runStoryGeneration(order, deps);
  // Persist storyMeta as soon as it's known so diagnostics can answer
  // "which story path ran?" even before image gen completes.
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { storyMeta }));

  // Every subsequent updateFulfillmentState in this function is a
  // read-modify-write against blob. If the blob read returns a slightly
  // stale snapshot (taken before the storyMeta write fully landed), the
  // patch merge drops storyMeta — which is exactly what the 2026-05-15
  // Gemini preview proof test reproduced (final persisted storyMeta was
  // null even though it was written here). Carry storyMeta forward in
  // every later patch so the merge is deterministic regardless of
  // blob-read freshness. Defense-in-depth: also carry it through
  // delivery_email_failed so an email-side failure cannot drop it
  // either.
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { fulfillmentStatus: 'generating_images', storyMeta }));
  // Build per-page prompts that LEAD with the frozen character anchor + identity
  // section + continuity rules + quality constraints. Initial generation now
  // goes through buildPagePrompt so it gets the same identity scaffolding the
  // regenerate path has always had.
  const characterAnchor = story.characterDescription ?? null;
  const imagePrompts = story.pages.map((p) =>
    buildPagePrompt({
      basePrompt: p.imagePrompt,
      storyText: p.story,
      order: {
        childName: order.childName,
        childAge: order.childAge,
        characterNotes: order.characterNotes,
        appearanceOptions: order.appearanceOptions,
        photoBlobPath: order.photoBlobPath ?? null,
        theme: order.theme,
      },
      characterAnchor,
      textLayout: p.textLayout,
    }),
  );
  const imageResults = requireCompleteImageResults(
    await runImageGeneration(imagePrompts, order, deps),
    story.pages.length,
    'digital_fulfillment',
  );
  const imageUrls = imageResults.map((r) => r.imageUrl);

  // Seed pageArtifacts so the customer review page can render even before the PDF builds.
  // Persist the LLM's per-page basePrompt AND the frozen character anchor so
  // regenerate can rebuild the same identity scaffolding deterministically.
  // Conditioning metadata (provider/model/conditioning/referencePhotoUrl) flows
  // through from the structured image result so diagnostics can show whether
  // each page was photo-conditioned or text-only.
  const seededPageArtifacts = story.pages.map((page, i): import('./orders.ts').PageArtifact => {
    const result = imageResults[i];
    return {
      pageIndex: i,
      storyText: page.story,
      basePrompt: page.imagePrompt,
      sceneTitle: page.sceneTitle,
      textLayout: page.textLayout ?? null,
      characterAnchor,
      currentImageUrl: result?.imageUrl ?? null,
      acceptedImageUrl: null,
      generationProvider: result?.provider ?? null,
      generationModel: result?.model ?? null,
      generationConditioning: result?.conditioning ?? null,
      regenerateCount: 0,
      accepted: false,
      feedbackHistory: [],
      versionHistory: result?.imageUrl
        ? [
            {
              createdAt: new Date().toISOString(),
              imageUrl: result.imageUrl,
              provider: result.provider,
              model: result.model,
              promptUsed: imagePrompts[i] ?? page.imagePrompt,
              conditioning: result.conditioning ?? null,
              referencePhotoUrl: result.referencePhotoUrl ?? null,
            },
          ]
        : [],
    };
  });

  // Persist pageArtifacts BEFORE the slow PDF build so a serverless timeout
  // during PDF generation doesn't lose the per-page generation evidence.
  // Diagnostics + admin can now inspect what generation produced even if the
  // function dies before the proof PDF is built. The final updateFulfillmentState
  // below re-writes the same array (idempotent) plus the proof URL. storyMeta
  // carried forward to survive stale blob-readback (see comment above).
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { pageArtifacts: seededPageArtifacts, storyMeta }));

  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { fulfillmentStatus: 'building_pdf', storyMeta }));
  // Fail closed BEFORE building/publishing a proof: the story page set must
  // satisfy the book contract (exact count, unique/contiguous indices, story
  // text + illustration on every page). A partial/duplicated set never reaches
  // preview_ready. New proofs use the explicit modern layout discriminator.
  assertStoryPageSet(seededPageArtifacts, order.bookFormat, NEW_PROOF_LAYOUT_VERSION);
  // Include cover image (first imageUrl) + per-page images
  const allUrls: (string | null)[] = [imageUrls[0] ?? null, ...imageUrls];
  const orderForBuild = {
    ...order,
    pageArtifacts: seededPageArtifacts,
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
  };
  // SC1: one bounded acquisition per distinct URL; the renderer consumes owned
  // copies of exactly those bytes (no hidden fetch, no placeholder).
  const sc1Namespace = getBlobNamespace();
  const sc1Reader = deps.readArtifactBytes ?? defaultReadArtifactBytes;
  const frozenInputs = await readRenderImageInputs({ urls: allUrls, orderId: order.id, namespace: sc1Namespace, reader: sc1Reader });
  const proofRenderOptions = strictRenderOptions(frozenInputs);
  const pdfBuffer = await _buildPdf(story, orderForBuild, allUrls, proofRenderOptions);
  assertStrictRenderBuffersUnchanged(frozenInputs, proofRenderOptions);
  await requireClaimedFulfillmentState(order.id, claimId, {});

  const proofVersion = newProofVersion();
  const pdfUrl = await _upload(order.id, pdfBuffer, proofArtifactPath(proofVersion));
  await verifyUploadedArtifact({
    role: 'proof', url: pdfUrl, bytes: pdfBuffer, orderId: order.id, proofVersion, namespace: sc1Namespace, reader: sc1Reader,
  });
  const sourceFingerprint = proofRenderSourceFingerprint({ story, order: orderForBuild, imageUrls: allUrls });
  const proofArtifactBinding = buildProofArtifactBinding({
    producer: 'runDigitalFulfillment',
    proofVersion,
    sourceFingerprint,
    namespace: sc1Namespace,
    renderInputs: frozenInputs.slots,
    proof: { url: pdfUrl, bytes: pdfBuffer },
    interior: null,
  });

  const proofApprovalToken = order.proofApprovalToken ?? crypto.randomBytes(24).toString('hex');
  const reviewUrl = `${_getBaseUrl()}/review/${order.id}?token=${proofApprovalToken}`;
  const proofGeneratedEvent = buildProofGeneratedAuditEvent(order, seededPageArtifacts.length);
  // CRITICAL: include storyMeta explicitly in the final 'complete' patch.
  // The 2026-05-15 Gemini preview proof test showed final persisted
  // storyMeta=null because (a) storyMeta was written in a separate prior
  // patch, and (b) a stale blob-read in this final write merged-in over
  // the storyMeta field. Explicit inclusion makes the merge deterministic.
  const finalDigitalPatch: Partial<OrderRecord> = {
    fulfillmentStatus: 'complete',
    status: 'preview_ready',
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
    storyArtifactUrl: pdfUrl,
    // Identity of the artifact just published. Without these the review
    // surface has a URL it cannot verify, and every proof gate fails closed.
    proofSourceFingerprint: sourceFingerprint,
    proofVersion,
    proofReviewedAt: null,
    proofReviewedVersion: null,
    // SC1: bind this revision; clear stale approval digests and print state
    // (the commit refuses rather than erase a real print job/attempt).
    proofArtifactBinding,
    proofReviewedBindingDigest: null,
    wholeBookApprovedBindingDigest: null,
    printInteriorArtifactUrl: null,
    printInteriorMd5: null,
    printInteriorPageCount: null,
    printInteriorProofVersion: null,
    printCoverArtifactUrl: null,
    printCoverMd5: null,
    printCoverSha256: null,
    printSubmissionAttemptedAt: null,
    printSubmissionProofVersion: null,
    printSubmissionEvidenceDigest: null,
    proofApprovalToken,
    pageArtifacts: seededPageArtifacts,
    printTitle: story.title,
    storyMeta,
    reviewStatus: 'in_review',
    fulfillmentAttempts: 0,
    fulfillmentLastError: null,
  };
  const digitalPublished = await commitProofPatchIfSourceCurrent(
    order.id,
    sourceFingerprint,
    finalDigitalPatch,
    proofGeneratedEvent,
    claimId,
  );
  if (!digitalPublished) throw new Error('proof_source_changed_during_build');

  // Delivery email runs AFTER the artifacts are durably persisted at
  // fulfillmentStatus='complete'. If the email fails (e.g. Resend domain
  // not verified), we record `delivery_email_failed` and keep
  // `storyArtifactUrl` intact. We deliberately do NOT re-throw — that
  // would push the whole order to `failed_manual_review` via runWithRetry
  // and trigger a wasted regeneration of the story + images for an order
  // whose PDF is already correct. Admin's `retryOrderFulfillment` knows
  // how to recover by resending just the email.
  try {
    const emailOrder = await requireClaimedFulfillmentState(order.id, claimId, {});
    const emailResult = await sendDigitalDeliveryEmail(emailOrder, {
      pdfUrl,
      reviewUrl,
      idempotencyKeyBase: `digital-delivery-${order.id}-${proofVersion}`,
    });
    if (!emailResult.skipped) {
      await requireClaimedFulfillmentState(order.id, claimId, {
        ...proofReleasePatch(order),
        fulfillmentKickoffId: null,
        fulfillmentKickoffAt: null,
      });
    } else {
      await requireClaimedFulfillmentState(order.id, claimId, {
        fulfillmentStatus: 'delivery_email_failed',
        fulfillmentLastError: `delivery_email_failed: ${emailResult.reason}`,
        fulfillmentKickoffId: null,
        fulfillmentKickoffAt: null,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[fulfillment] delivery email failed for ${order.id}: ${message}`);
    // Patch only email/fulfillment diagnostics onto the latest versioned record.
    // Never replay proof or page fields captured before the email call: customer
    // review may have committed concurrently while the network request was open.
    await updateClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, {
      fulfillmentStatus: 'delivery_email_failed',
      fulfillmentLastError: `delivery_email_failed: ${message.slice(0, 500)}`,
      fulfillmentKickoffId: null,
      fulfillmentKickoffAt: null,
    }));
  }
}

// ── Print fulfillment ─────────────────────────────────────────────────────────

async function runPrintFulfillment(order: OrderRecord, claimId: string, deps: FulfillmentDeps): Promise<void> {
  const _buildPdf = deps.buildPdf ?? buildPdf;
  const _buildPrintInteriorPdf = deps.buildPrintInteriorPdf ?? buildPrintInteriorPdf;
  const _upload = deps.uploadArtifact ?? defaultUploadArtifact;
  const _getBaseUrl = deps.getBaseUrl ?? defaultGetBaseUrl;

  const { story, meta: storyMeta } = await runStoryGeneration(order, deps);
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { storyMeta }));

  // Mirror of the digital path: carry storyMeta forward in every later
  // patch so a stale blob-read cannot drop it during the proof_ready
  // write. The 2026-05-15 Gemini preview proof test reproduced the
  // dropped-storyMeta failure on the digital path; same risk applies
  // here.
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { fulfillmentStatus: 'generating_images', storyMeta }));
  // Same identity-anchored prompt construction as the digital path — keeps the
  // same child consistent across all pages of the print book.
  const characterAnchor = story.characterDescription ?? null;
  const imagePrompts = story.pages.map((p) =>
    buildPagePrompt({
      basePrompt: p.imagePrompt,
      storyText: p.story,
      order: {
        childName: order.childName,
        childAge: order.childAge,
        characterNotes: order.characterNotes,
        appearanceOptions: order.appearanceOptions,
        photoBlobPath: order.photoBlobPath ?? null,
        theme: order.theme,
      },
      characterAnchor,
      textLayout: p.textLayout,
    }),
  );
  const imageResults = requireCompleteImageResults(
    await runImageGeneration(imagePrompts, order, deps),
    story.pages.length,
    'print_fulfillment',
  );
  const imageUrls = imageResults.map((r) => r.imageUrl);

  // Compute + PERSIST pageArtifacts BEFORE the slow PDF build steps so a
  // serverless timeout during PDF/upload doesn't lose the generation evidence.
  // Without this, classic/premium orders that timed out during _buildPdf
  // ended up permanently stuck at fulfillmentStatus='building_pdf' with
  // pageArtifacts=0 and the runner's catch-block never running.
  const seededPageArtifacts = story.pages.map((page, i): import('./orders.ts').PageArtifact => {
    const result = imageResults[i];
    return {
      pageIndex: i,
      storyText: page.story,
      basePrompt: page.imagePrompt,
      sceneTitle: page.sceneTitle,
      textLayout: page.textLayout ?? null,
      characterAnchor,
      currentImageUrl: result?.imageUrl ?? null,
      acceptedImageUrl: null,
      generationProvider: result?.provider ?? null,
      generationModel: result?.model ?? null,
      generationConditioning: result?.conditioning ?? null,
      regenerateCount: 0,
      accepted: false,
      feedbackHistory: [],
      versionHistory: result?.imageUrl
        ? [
            {
              createdAt: new Date().toISOString(),
              imageUrl: result.imageUrl,
              provider: result.provider,
              model: result.model,
              promptUsed: imagePrompts[i] ?? page.imagePrompt,
              conditioning: result.conditioning ?? null,
              referencePhotoUrl: result.referencePhotoUrl ?? null,
            },
          ]
        : [],
    };
  });
  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { pageArtifacts: seededPageArtifacts, storyMeta }));

  await requireClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, { fulfillmentStatus: 'building_pdf', storyMeta }));
  // Fail closed on a partial/duplicated page set before building the print
  // proof + interior — no preview_ready with an undersized book.
  assertStoryPageSet(seededPageArtifacts, order.bookFormat, NEW_PROOF_LAYOUT_VERSION);
  const allUrls: (string | null)[] = [imageUrls[0] ?? null, ...imageUrls];
  const orderForBuild = {
    ...order,
    pageArtifacts: seededPageArtifacts,
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
  };
  // SC1: one bounded acquisition feeds both renderers with owned copies.
  const sc1Namespace = getBlobNamespace();
  const sc1Reader = deps.readArtifactBytes ?? defaultReadArtifactBytes;
  const frozenInputs = await readRenderImageInputs({ urls: allUrls, orderId: order.id, namespace: sc1Namespace, reader: sc1Reader });
  const proofRenderOptions = strictRenderOptions(frozenInputs);
  const previewBuffer = await _buildPdf(story, orderForBuild, allUrls, proofRenderOptions);
  assertStrictRenderBuffersUnchanged(frozenInputs, proofRenderOptions);
  await requireClaimedFulfillmentState(order.id, claimId, {});
  const interiorRenderOptions = strictRenderOptions(frozenInputs);
  const interiorBuffer = await _buildPrintInteriorPdf(story, orderForBuild, allUrls, interiorRenderOptions);
  assertStrictRenderBuffersUnchanged(frozenInputs, interiorRenderOptions);
  await requireClaimedFulfillmentState(order.id, claimId, {});

  const proofVersion = newProofVersion();
  const proofUrl = await _upload(order.id, previewBuffer, proofArtifactPath(proofVersion));
  await verifyUploadedArtifact({
    role: 'proof', url: proofUrl, bytes: previewBuffer, orderId: order.id, proofVersion, namespace: sc1Namespace, reader: sc1Reader,
  });
  await requireClaimedFulfillmentState(order.id, claimId, {});
  const interiorUrl = await _upload(order.id, interiorBuffer, `interiors/${proofVersion}.pdf`);
  await verifyUploadedArtifact({
    role: 'interior', url: interiorUrl, bytes: interiorBuffer, orderId: order.id, proofVersion, namespace: sc1Namespace, reader: sc1Reader,
  });
  const sourceFingerprint = proofRenderSourceFingerprint({ story, order: orderForBuild, imageUrls: allUrls });

  const proofApprovalToken = crypto.randomBytes(24).toString('hex');
  const baseUrl = _getBaseUrl();
  // Primary CTA — the review surface drives per-page accept, proof ack, and the
  // server-gated whole-book approval. The legacy /api/order/<id>/approve-proof
  // endpoint still exists for backward compatibility but is no longer surfaced
  // to customers.
  const reviewUrl = `${baseUrl}/review/${order.id}?token=${proofApprovalToken}`;
  const interiorPageCount = getPrintInteriorPageCount(story, order);
  const proofArtifactBinding = buildProofArtifactBinding({
    producer: 'runPrintFulfillment',
    proofVersion,
    sourceFingerprint,
    namespace: sc1Namespace,
    renderInputs: frozenInputs.slots,
    proof: { url: proofUrl, bytes: previewBuffer },
    interior: { url: interiorUrl, bytes: interiorBuffer, pageCount: interiorPageCount },
  });

  // seededPageArtifacts was already computed and persisted earlier (before
  // PDF build), so we just re-use it in the final state write below.

  const proofGeneratedEvent = buildProofGeneratedAuditEvent(order, seededPageArtifacts.length);
  // storyMeta included explicitly so the proof_ready merge is
  // deterministic regardless of blob-read freshness.
  const finalPrintProofPatch: Partial<OrderRecord> = {
    fulfillmentStatus: 'proof_ready',
    status: 'preview_ready',
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
    storyArtifactUrl: proofUrl,
    proofSourceFingerprint: sourceFingerprint,
    proofVersion,
    proofReviewedAt: null,
    proofReviewedVersion: null,
    printInteriorArtifactUrl: interiorUrl,
    printInteriorMd5: md5Hex(interiorBuffer),
    printInteriorPageCount: interiorPageCount,
    printInteriorProofVersion: proofVersion,
    printTitle: story.title,
    printCoverArtifactUrl: null,
    printCoverMd5: null,
    printCoverSha256: null,
    printSubmissionAttemptedAt: null,
    printSubmissionProofVersion: null,
    printSubmissionEvidenceDigest: null,
    proofArtifactBinding,
    proofReviewedBindingDigest: null,
    wholeBookApprovedBindingDigest: null,
    pageArtifacts: seededPageArtifacts,
    storyMeta,
    reviewStatus: 'in_review',
    proofApprovalToken,
    fulfillmentAttempts: 0,
    fulfillmentLastError: null,
  };
  const printPublished = await commitProofPatchIfSourceCurrent(
    order.id,
    sourceFingerprint,
    finalPrintProofPatch,
    proofGeneratedEvent,
    claimId,
  );
  if (!printPublished) throw new Error('proof_source_changed_during_build');

  // Mirror of the digital path: proof artifacts are durably persisted at
  // fulfillmentStatus='proof_ready'. If the proof-ready email fails we
  // record `delivery_email_failed` (preserving the artifacts) instead of
  // bubbling up to runWithRetry, which would burn retry attempts on
  // already-correct PDFs and eventually move the order to
  // `failed_manual_review`. Admin can resend the proof email separately.
  try {
    const emailOrder = await requireClaimedFulfillmentState(order.id, claimId, {});
    const emailResult = await sendProofReadyEmail(emailOrder, {
      reviewUrl,
      proofUrl,
      idempotencyKeyBase: `proof-ready-${order.id}-${proofVersion}`,
    });
    if (!emailResult.skipped) {
      await requireClaimedFulfillmentState(order.id, claimId, {
        ...proofReleasePatch(order),
        fulfillmentKickoffId: null,
        fulfillmentKickoffAt: null,
      });
    } else {
      await requireClaimedFulfillmentState(order.id, claimId, {
        fulfillmentStatus: 'delivery_email_failed',
        fulfillmentLastError: `delivery_email_failed: ${emailResult.reason}`,
        fulfillmentKickoffId: null,
        fulfillmentKickoffAt: null,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[fulfillment] proof-ready email failed for ${order.id}: ${message}`);
    // Patch only email/fulfillment diagnostics onto the latest versioned record.
    // The proof/page tuple may have been invalidated by customer review while
    // the email request was in flight and must never be replayed here.
    await updateClaimedFulfillmentState(order.id, claimId, paidFulfillmentPatch(order, {
      fulfillmentStatus: 'delivery_email_failed',
      fulfillmentLastError: `delivery_email_failed: ${message.slice(0, 500)}`,
      fulfillmentKickoffId: null,
      fulfillmentKickoffAt: null,
    }));
  }
}

// ── Print production (post-approval) ──────────────────────────────────────────

// SC1 release helpers (pure CAS predicates stay synchronous and I/O-free).

/** Live namespace (env read only); null when it cannot be resolved. */
function resolveBlobNamespaceOrNull(): string | null {
  try {
    return getBlobNamespace();
  } catch {
    return null;
  }
}

/** Print applicability (existing isPrintFormat) and the record's renderer page URLs. */
function sc1BindingContext(order: OrderRecord): BindingContext {
  return {
    print: isPrintFormat(order.bookFormat),
    pageImageUrls: pageImageUrlsFromArtifacts(order.pageArtifacts ?? []),
  };
}

/** Timing-safe capability equality on UTF-8 bytes. */
function approvalTokenMatches(stored: string | null | undefined, presented: string): boolean {
  if (typeof stored !== 'string' || typeof presented !== 'string') return false;
  const left = Buffer.from(stored);
  const right = Buffer.from(presented);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * E1: read only when a pre-transaction view already passes every earlier claim
 * check, so an invalid token or an existing refusal causes zero artifact reads.
 * The claim CAS re-evaluates everything against the fresh record.
 */
async function readPreclaimEvidence(
  orderId: string,
  token: string,
  deps: FulfillmentDeps,
): Promise<ReleaseArtifactEvidence | null> {
  const view = await getOrder(orderId);
  if (!view || !view.proofApprovalToken || !approvalTokenMatches(view.proofApprovalToken, token)) return null;
  if (view.fulfillmentStatus === 'submitting_to_print' || view.fulfillmentStatus === 'complete' || view.printJobId) return null;
  if (printReleaseRefusal(view, ['proof_ready'])) return null;
  if (bindingRefusal(view, sc1BindingContext(view))) return null;
  return readReleaseArtifactEvidence({
    order: view,
    includeCover: false,
    namespace: resolveBlobNamespaceOrNull(),
    reader: deps.readArtifactBytes ?? defaultReadArtifactBytes,
  });
}

/**
 * SC1 attempt-fence predicates, evaluated after the existing ones inside the
 * fence transaction: bindingRefusal -> evidenceRefusal(E2, served cover) -> E2
 * age -> claimed token -> live namespace === E2 === binding -> expedited facts.
 */
function attemptFenceRefusal(
  current: OrderRecord,
  e2: ReleaseArtifactEvidence,
  args: { claimedToken: string; authorization?: ExpeditedDispatchAuthorization; nowMs: number },
): string | null {
  const context = sc1BindingContext(current);
  const bindingCode = bindingRefusal(current, context);
  if (bindingCode) return bindingCode;
  const evidenceCode = evidenceRefusal(current, e2, { includeCover: true });
  if (evidenceCode) return evidenceCode;
  if (!evidenceAgeWithin(e2, args.nowMs)) return 'artifact_evidence_stale';
  if (!approvalTokenMatches(current.proofApprovalToken, args.claimedToken)) return 'submission_attempt_fence_failed';
  const liveNamespace = resolveBlobNamespaceOrNull();
  const binding = current.proofArtifactBinding as ProofArtifactBindingV1;
  if (liveNamespace === null || liveNamespace !== e2.namespace || e2.namespace !== binding.namespace) {
    return 'artifact_namespace_mismatch';
  }
  if (args.authorization && !expeditedFactsMatchEvidence(args.authorization.artifact, e2)) return 'artifact_bytes_mismatch';
  return null;
}

/**
 * Dependency precedence (ADDENDUM 5.3): injected prepareSubmitPrint, else an
 * injected submitPrint as the post-fence function (no default preparation, no
 * token request), else the default lane transport. The standard default
 * captures only the token here; its body is derived from the fenced record.
 */
async function preparePostFenceSubmit(
  order: OrderRecord,
  authorization: ExpeditedDispatchAuthorization | undefined,
  deps: FulfillmentDeps,
): Promise<(fencedOrder: OrderRecord) => Promise<{ jobId: string }>> {
  const options = authorization ? { authorization } : undefined;
  if (deps.prepareSubmitPrint) return deps.prepareSubmitPrint(order, options);
  if (deps.submitPrint) {
    const submit = deps.submitPrint;
    return (fencedOrder) => submit(fencedOrder, options);
  }
  if (authorization) return (fencedOrder) => submitPrintJob(fencedOrder, { authorization });
  return prepareStandardPrintTransport(order, { fetch: deps.luluFetch });
}

function printReleaseRefusal(
  order: OrderRecord,
  allowedFulfillmentStatuses: readonly string[],
): string | null {
  if (!isPrintFormat(order.bookFormat)) return 'not_print_order';
  if (order.paymentStatus !== 'paid') return 'order_not_paid';
  if (order.refundedAt) return 'order_refunded';
  if (order.refundClaimId) return 'refund_in_progress';
  if (order.printJobId || order.status === 'print_in_production' || order.status === 'shipped') {
    return 'print_already_submitted';
  }
  const fulfillmentStatus = order.fulfillmentStatus ?? 'not_started';
  if (!allowedFulfillmentStatuses.includes(fulfillmentStatus)) return 'proof_not_ready';
  if (order.reviewStatus !== 'approved') return 'whole_book_not_approved';
  if (!order.pageArtifacts?.every((page) => page.accepted && page.acceptedImageUrl)) {
    return 'pages_not_accepted';
  }
  if (validateStoryPageSet(order.pageArtifacts, order.bookFormat, order.layoutVersion)) {
    return 'incomplete_page_set';
  }
  if (!order.storyArtifactUrl || !order.proofVersion || !order.proofSourceFingerprint) {
    return 'proof_unavailable';
  }
  if (order.proofSourceFingerprint !== proofSourceFingerprint(order)) return 'proof_stale';
  if (!order.proofReviewedAt || !order.proofReviewedVersion) return 'proof_ack_missing';
  if (order.proofReviewedVersion !== order.proofVersion) return 'proof_ack_stale';
  if (!order.printInteriorArtifactUrl || !order.printInteriorMd5 || !order.printInteriorPageCount || !order.printTitle) {
    return 'print_artifacts_missing';
  }
  if (!order.printInteriorProofVersion || order.printInteriorProofVersion !== order.proofVersion) {
    return 'print_interior_stale';
  }
  // Standard lane only: the provider needs a recipient name and delivery phone
  // from the order's address. Refuse here, before the cover-dimension call and
  // the print-job POST, rather than ship with a placeholder. The expedited lane
  // carries its contact in the private draft and is decided by its own gate.
  if (preclaimShippingGate(order) === 'standard') {
    const contactRefusal = printDeliveryContactRefusal(order.shippingAddress);
    if (contactRefusal) return contactRefusal;
  }
  return null;
}

async function runPrintProduction(
  order: OrderRecord,
  deps: FulfillmentDeps,
  release: { claimedToken: string },
): Promise<void> {
  const _upload = deps.uploadArtifact ?? defaultUploadArtifact;
  const _calculateCoverDimensions = deps.calculateCoverDimensions ?? calculateCoverDimensions;
  const _buildPrintCoverPdf = deps.buildPrintCoverPdf ?? buildPrintCoverPdf;

  // Defensive print-gate (Plan §6, §9). Until this slice the gate was
  // implied by convention — only approvePrintProof / manuallyApproveProof
  // could reach this function. We now assert the preconditions in code so
  // a future caller cannot silently skip them.
  //   - paymentStatus must be 'paid' (not 'refunded' or anything else)
  //   - fulfillmentStatus must be 'proof_approved' or 'submitting_to_print'
  //     (the latter for retries that re-enter mid-flow)
  //   - the order must not be refunded
  //   - the order must not already be in print/shipped
  const initialRefusal = printReleaseRefusal(order, ['submitting_to_print']);
  if (initialRefusal) throw new Error(`Refusing print: ${initialRefusal}`);
  const initialBindingRefusal = bindingRefusal(order, sc1BindingContext(order));
  if (initialBindingRefusal) throw new Error(`Refusing print: ${initialBindingRefusal}`);
  const sc1Reader = deps.readArtifactBytes ?? defaultReadArtifactBytes;

  let hydratedOrder = order;
  let generatedCover: Buffer | undefined;
  // SC1 cover hydration: reuse only a complete URL + MD5 + SHA-256 tuple (its
  // served bytes are verified at E2). A partial tuple is refused, never
  // regenerated: the flat cover path is exclusive-create and would collide.
  const coverTupleCount = [order.printCoverArtifactUrl, order.printCoverMd5, order.printCoverSha256].filter(Boolean).length;
  if (coverTupleCount !== 0 && coverTupleCount !== 3) throw new Error('Refusing print: artifact_binding_missing');
  if (coverTupleCount === 0) {
    const dims = await _calculateCoverDimensions(order, order.printInteriorPageCount);
    const coverBuffer = await _buildPrintCoverPdf(dims.widthPt, dims.heightPt, order.printTitle, order);
    generatedCover = coverBuffer;
    const safeSlug = coverSafeSlug(order.childName);
    const coverUrl = await _upload(order.id, coverBuffer, `${safeSlug}-cover.pdf`);
    const coverMd5 = md5Hex(coverBuffer);
    const coverSha256 = sha256Hex(coverBuffer);
    const expectedBindingDigest = order.proofArtifactBinding?.bindingDigest ?? null;
    // Conditional cover commit: the claimed revision and binding must still be
    // current, with no attempt/job and no cover tuple written meanwhile.
    const coverCommitted = await withOrderTransaction<OrderRecord | null>(
      order.id,
      (current) => {
        if (
          current.fulfillmentStatus !== 'submitting_to_print'
          || current.paymentStatus !== 'paid'
          || current.refundedAt
          || current.stripeRefundId
          || current.refundClaimId
          || current.proofVersion !== order.proofVersion
          || (current.proofArtifactBinding?.bindingDigest ?? null) !== expectedBindingDigest
          || current.printSubmissionAttemptedAt
          || current.printJobId
          || current.printCoverArtifactUrl
          || current.printCoverMd5
          || current.printCoverSha256
        ) return { abort: null };
        const next = applyFulfillmentPatchTo(current, {
          printCoverArtifactUrl: coverUrl,
          printCoverMd5: coverMd5,
          printCoverSha256: coverSha256,
        });
        return { commit: next, result: next };
      },
      { notFound: () => null },
    );
    if (!coverCommitted) throw new Error('Refusing print: artifact_binding_missing');
    hydratedOrder = coverCommitted;
  }

  // Cover generation is slow. Re-read and re-evaluate the complete gate at the
  // actual irreversible boundary; the durable submitting_to_print state remains
  // the single-flight claim acquired by approvePrintProof's CAS transaction.
  const authoritative = await getOrder(order.id);
  const boundaryRefusal = authoritative
    ? printReleaseRefusal(authoritative, ['submitting_to_print'])
    : 'order_not_found';
  if (boundaryRefusal) throw new Error(`Refusing print: ${boundaryRefusal}`);
  const boundaryBindingRefusal = bindingRefusal(authoritative!, sc1BindingContext(authoritative!));
  if (boundaryBindingRefusal) throw new Error(`Refusing print: ${boundaryBindingRefusal}`);
  if (preclaimShippingGate(order) !== 'standard' && (
    authoritative!.proofVersion !== order.proofVersion || authoritative!.proofSourceFingerprint !== order.proofSourceFingerprint ||
    authoritative!.printInteriorArtifactUrl !== order.printInteriorArtifactUrl || authoritative!.printInteriorMd5 !== order.printInteriorMd5 ||
    (generatedCover && (authoritative!.printCoverArtifactUrl !== hydratedOrder.printCoverArtifactUrl || authoritative!.printCoverMd5 !== hydratedOrder.printCoverMd5))
  )) throw new Error('shipping_hold:dispatch_artifact_drift');

  // Persist the ambiguity fence BEFORE the irreversible POST. A crash or lost
  // response after this write must require provider reconciliation, never an
  // ordinary retry that could create a second physical print job.
  const preflight = await prepareProductionDispatch(authoritative!, generatedCover, { readArtifactBytes: deps.readArtifactBytes });
  if (preflight.kind === 'hold') throw new Error(`shipping_hold:${preflight.reason}`);
  const authorization = preflight.kind === 'authorized' ? preflight.authorization : undefined;
  const expectedProofVersion = authoritative!.proofVersion;
  // SC1: all cover work is done. Prepare the post-fence submit (standard lane:
  // token only), then read E2 (served proof, interior, cover and page images).
  // E2 is frozen and never refreshed inside a transaction retry.
  const postFence = await preparePostFenceSubmit(authoritative!, authorization, deps);
  const e2 = await readReleaseArtifactEvidence({
    order: authoritative!,
    includeCover: true,
    namespace: resolveBlobNamespaceOrNull(),
    reader: sc1Reader,
  });
  const fence: { refusal: string | null } = { refusal: null };
  const submissionOrder = await withOrderTransaction<OrderRecord | null>(
    order.id,
    (current) => {
      fence.refusal = null;
      const refusal = printReleaseRefusal(current, ['submitting_to_print']);
      if (
        refusal ||
        current.proofVersion !== expectedProofVersion ||
        current.printInteriorProofVersion !== expectedProofVersion ||
        current.printSubmissionAttemptedAt ||
        (authorization ? !productionAuthorizationMatches(authorization, current) : preclaimShippingGate(current) !== 'standard')
      ) {
        return { abort: null };
      }
      const sc1Refusal = attemptFenceRefusal(current, e2, {
        claimedToken: release.claimedToken,
        authorization,
        nowMs: Date.now(),
      });
      if (sc1Refusal) {
        fence.refusal = sc1Refusal;
        return { abort: null };
      }
      const next = {
        ...current,
        printSubmissionAttemptedAt: new Date().toISOString(),
        printSubmissionProofVersion: expectedProofVersion,
        printSubmissionEvidenceDigest: releaseEvidenceDigest(e2),
        updatedAt: new Date().toISOString(),
      };
      return { commit: next, result: next };
    },
    { notFound: () => null },
  );
  if (!submissionOrder) throw new Error(`Refusing print: ${fence.refusal ?? 'submission_attempt_fence_failed'}`);
  const expectedSubmissionAt = submissionOrder.printSubmissionAttemptedAt;

  // The only await between the committed fence and the provider POST.
  const result = await postFence(submissionOrder);

  const afterPrint = await withOrderTransaction<OrderRecord | null>(
    order.id,
    (current) => {
      if (
        current.fulfillmentStatus !== 'submitting_to_print'
        || current.paymentStatus !== 'paid'
        || current.refundedAt
        || current.stripeRefundId
        || current.refundClaimId
        || current.printSubmissionAttemptedAt !== expectedSubmissionAt
        || current.printSubmissionProofVersion !== expectedProofVersion
        || (current.printJobId != null && current.printJobId !== result.jobId)
      ) return { abort: null };
      const next: OrderRecord = {
        ...current,
        fulfillmentStatus: 'complete',
        status: 'print_in_production',
        printJobId: result.jobId,
        fulfillmentLastError: null,
        updatedAt: new Date().toISOString(),
      };
      return { commit: next, result: next };
    },
    { notFound: () => null },
  );
  if (!afterPrint) throw new Error('print_job_binding_requires_reconciliation');

  await sendLifecycleEmail(afterPrint);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Entry point called from Stripe webhook after payment confirmed.
 * Fire-and-forget: errors are captured on the order record.
 */
/**
 * Rebuild the proof PDF from the latest accepted/current per-page images.
 * Call this after the customer approves the whole book OR (optionally) after
 * any individual regenerate to keep the proof URL fresh.
 */
/**
 * Stable fingerprint of the page set a proof PDF was rendered from.
 *
 * Derived from `imageUrlForPage` — the SAME helper `pageImageUrlsFromArtifacts`
 * feeds the renderer — so the fingerprint and the rendered output cannot drift.
 * Covers everything the PDF actually renders: page order, story text, and the
 * effective image URL per page. Delimiters are escapes, never raw bytes, so the
 * source stays plain ASCII while the encoding remains injective.
 *
 * Rendering is slow and necessarily happens outside any transaction; this is
 * what binds a produced artifact to the exact state it came from, so a caller
 * can refuse to publish a proof whose source moved underneath it.
 */
export function proofSourceFingerprint(
  order: Pick<OrderRecord, 'id' | 'childName' | 'bookFormat' | 'printTitle' | 'pageArtifacts' | 'layoutVersion'>,
  pages: PageArtifact[] = order.pageArtifacts ?? [],
): string | null {
  const story = proofStoryFromPageArtifacts(order, pages);
  if (!story) return null;
  const pageUrls = pageImageUrlsFromArtifacts(pages);
  return proofRenderSourceFingerprint({
    story,
    order,
    imageUrls: [pageUrls[0] ?? null, ...pageUrls],
  });
}

/**
 * Fail-closed discriminated union. A successful build ALWAYS carries the URL,
 * the source fingerprint and the version; there is no shape in which a caller
 * receives `ok: true` with a missing field, and the producer validates this at
 * RUNTIME rather than trusting the type checker.
 */
export type ProofBuildSuccess = {
  ok: true;
  proofUrl: string;
  sourceFingerprint: string;
  proofVersion: string;
  printInteriorArtifactUrl?: string;
  printInteriorMd5?: string;
  printInteriorPageCount?: number;
  printInteriorProofVersion?: string;
  printTitle?: string;
  /** SC1: byte binding of exactly these artifacts; required at runtime. */
  binding?: ProofArtifactBindingV1;
};

export type ProofBuildResult =
  | ProofBuildSuccess
  | { ok: false; error: string };

/** Runtime validation of a claimed-successful build. Never trust the type. */
export function isUsableProofBuild(
  result: ProofBuildResult | null | undefined,
): result is ProofBuildSuccess {
  if (!result || result.ok !== true) return false;
  const r = result as { proofUrl?: unknown; sourceFingerprint?: unknown; proofVersion?: unknown };
  return (
    typeof r.proofUrl === 'string' && r.proofUrl.length > 0 &&
    typeof r.sourceFingerprint === 'string' && r.sourceFingerprint.length > 0 &&
    typeof r.proofVersion === 'string' && r.proofVersion.length > 0 &&
    // SC1: a build without a self-consistent byte binding is not usable.
    proofBuildBindingConsistent(result, false)
  );
}

/** Print proof publication is atomic across customer proof and print interior. */
export function isUsablePrintProofBuild(
  result: ProofBuildResult | null | undefined,
): result is ProofBuildSuccess {
  if (!isUsableProofBuild(result)) return false;
  return (
    typeof result.printInteriorArtifactUrl === 'string' && result.printInteriorArtifactUrl.length > 0 &&
    typeof result.printInteriorMd5 === 'string' && result.printInteriorMd5.length > 0 &&
    typeof result.printInteriorPageCount === 'number' && result.printInteriorPageCount > 0 &&
    result.printInteriorProofVersion === result.proofVersion &&
    typeof result.printTitle === 'string' && result.printTitle.length > 0 &&
    proofBuildBindingConsistent(result, true)
  );
}

/** Opaque, collision-resistant revision id for one proof artifact. */
export function newProofVersion(): string {
  return `pv_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}`;
}

/** Immutable customer-proof path bound one-to-one to a proof revision. */
export function proofArtifactPath(proofVersion: string): string {
  return `proofs/${proofVersion}.pdf`;
}

/**
 * Render + upload a proof PDF to an IMMUTABLE, version-keyed path and persist
 * NOTHING.
 *
 * Each build lands at `orders/{orderId}/proofs/{proofVersion}.pdf`, so the
 * persisted `storyArtifactUrl` identifies the exact artifact by itself: a
 * reload, a reopen or a shared link always resolves to the bytes that were
 * acknowledged. Nothing overwrites a previously published proof, so no cache
 * buster or session-local nonce is ever load-bearing.
 *
 * Persisting the URL is the caller's responsibility and must go through a
 * conditional commit that re-checks `sourceFingerprint` against current pages.
 */
export async function buildProofArtifactFromPageArtifacts(
  orderId: string,
  deps: FulfillmentDeps = {},
): Promise<ProofBuildResult> {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, error: 'order_not_found' };
  if (hasMediaBackedCustomStorySource(order)) {
    return { ok: false, error: 'media_story_manual_review_required' };
  }
  if (!order.pageArtifacts || order.pageArtifacts.length === 0) {
    return { ok: false, error: 'no_page_artifacts' };
  }

  const _buildPdf = deps.buildPdf ?? buildPdf;
  const _buildPrintInteriorPdf = deps.buildPrintInteriorPdf ?? buildPrintInteriorPdf;
  const _upload = deps.uploadArtifact ?? defaultUploadArtifact;
  // Legacy records can predate per-page layout metadata. Normalize the exact
  // source used by every downstream validation/render/fingerprint operation.
  const pages = normalizePageArtifactTextLayouts(order.pageArtifacts);
  const proofVersion = newProofVersion();

  if (validateStoryPageSet(pages, order.bookFormat, NEW_PROOF_LAYOUT_VERSION)) {
    return { ok: false, error: 'incomplete_page_set' };
  }

  const story = proofStoryFromPageArtifacts(order, pages);
  if (!story) return { ok: false, error: 'page_artifacts_incomplete' };

  const pageUrls = pageImageUrlsFromArtifacts(pages);
  const allUrls: (string | null)[] = [pageUrls[0] ?? null, ...pageUrls];
  // The renderer and fingerprint see the same normalized modern source.
  const orderForBuild = { ...order, pageArtifacts: pages, layoutVersion: NEW_PROOF_LAYOUT_VERSION };
  const sourceFingerprint = proofRenderSourceFingerprint({ story, order: orderForBuild, imageUrls: allUrls });

  let candidate: ProofBuildSuccess;
  try {
    // SC1: one bounded acquisition per distinct URL feeds both renderers.
    const sc1Namespace = getBlobNamespace();
    const sc1Reader = deps.readArtifactBytes ?? defaultReadArtifactBytes;
    const frozenInputs = await readRenderImageInputs({ urls: allUrls, orderId: order.id, namespace: sc1Namespace, reader: sc1Reader });
    const proofRenderOptions = strictRenderOptions(frozenInputs);
    const pdfBuffer = await _buildPdf(story, orderForBuild, allUrls, proofRenderOptions);
    assertStrictRenderBuffersUnchanged(frozenInputs, proofRenderOptions);
    const afterProofRender = await getOrder(order.id);
    if (!afterProofRender) return { ok: false, error: 'order_not_found' };
    if (hasMediaBackedCustomStorySource(afterProofRender)) {
      return { ok: false, error: 'media_story_manual_review_required' };
    }
    // Immutable, version-keyed path. Never reuses a published proof path.
    const proofUrl = await _upload(order.id, pdfBuffer, proofArtifactPath(proofVersion));
    await verifyUploadedArtifact({
      role: 'proof', url: proofUrl, bytes: pdfBuffer, orderId: order.id, proofVersion, namespace: sc1Namespace, reader: sc1Reader,
    });
    candidate = { ok: true, proofUrl, sourceFingerprint, proofVersion };
    let interiorForBinding: { url: string; bytes: Buffer; pageCount: number } | null = null;
    if (isPrintFormat(order.bookFormat)) {
      const interiorRenderOptions = strictRenderOptions(frozenInputs);
      const interiorBuffer = await _buildPrintInteriorPdf(story, orderForBuild, allUrls, interiorRenderOptions);
      assertStrictRenderBuffersUnchanged(frozenInputs, interiorRenderOptions);
      const afterInteriorRender = await getOrder(order.id);
      if (!afterInteriorRender) return { ok: false, error: 'order_not_found' };
      if (hasMediaBackedCustomStorySource(afterInteriorRender)) {
        return { ok: false, error: 'media_story_manual_review_required' };
      }
      candidate.printInteriorArtifactUrl = await _upload(
        order.id,
        interiorBuffer,
        `interiors/${proofVersion}.pdf`,
      );
      candidate.printInteriorMd5 = md5Hex(interiorBuffer);
      candidate.printInteriorPageCount = getPrintInteriorPageCount(story, orderForBuild);
      candidate.printInteriorProofVersion = proofVersion;
      candidate.printTitle = story.title;
      const interiorUrlForBinding = candidate.printInteriorArtifactUrl ?? '';
      await verifyUploadedArtifact({
        role: 'interior', url: interiorUrlForBinding, bytes: interiorBuffer, orderId: order.id, proofVersion, namespace: sc1Namespace, reader: sc1Reader,
      });
      interiorForBinding = {
        url: interiorUrlForBinding,
        bytes: interiorBuffer,
        pageCount: candidate.printInteriorPageCount ?? 0,
      };
    }
    candidate.binding = buildProofArtifactBinding({
      producer: 'buildProofArtifactFromPageArtifacts',
      proofVersion,
      sourceFingerprint,
      namespace: sc1Namespace,
      renderInputs: frozenInputs.slots,
      proof: { url: proofUrl, bytes: pdfBuffer },
      interior: interiorForBinding,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // Fail closed: an upload that produced no usable URL — or any other way of
  // ending up without all three identity fields — is NOT a successful build.
  if (!isUsableProofBuild(candidate)) {
    return { ok: false, error: 'proof_build_incomplete' };
  }
  if (isPrintFormat(order.bookFormat) && !isUsablePrintProofBuild(candidate)) {
    return { ok: false, error: 'print_proof_build_incomplete' };
  }
  return candidate;
}

/**
 * Rebuild the proof and persist it only when its source still matches the
 * current transactional record. Older callers use this path directly, so it
 * independently rejects stale build snapshots.
 */
export async function rebuildProofFromPageArtifacts(
  orderId: string,
  deps: FulfillmentDeps = {},
): Promise<{ ok: boolean; proofUrl?: string; error?: string }> {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, error: 'Order not found' };
  if (!order.pageArtifacts || order.pageArtifacts.length === 0) {
    return { ok: false, error: 'Order has no page artifacts to rebuild from' };
  }

  const built = await buildProofArtifactFromPageArtifacts(orderId, deps);
  if (built.ok !== true) return { ok: false, error: built.error };

  // Prove the build snapshot was internally coherent before checking it
  // against the current transactional record below.
  const normalizedPages = normalizePageArtifactTextLayouts(order.pageArtifacts);
  const normalizedOrder = {
    ...order,
    pageArtifacts: normalizedPages,
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
  };
  if (proofSourceFingerprint(normalizedOrder, normalizedPages) !== built.sourceFingerprint) {
    return { ok: false, error: 'proof_source_changed_during_rebuild' };
  }

  // Stale-ack invalidation: a new PDF has not been acknowledged. The identity
  // fields move with the URL, so no record can carry a proof without one.
  const rebuiltPublished = await commitProofPatchIfSourceCurrent(order.id, built.sourceFingerprint, {
    pageArtifacts: normalizedPages,
    layoutVersion: NEW_PROOF_LAYOUT_VERSION,
    storyArtifactUrl: built.proofUrl,
    proofSourceFingerprint: built.sourceFingerprint,
    proofVersion: built.proofVersion,
    proofReviewedAt: null,
    proofReviewedVersion: null,
    // SC1: the binding moves with the revision; both approval digests clear.
    proofArtifactBinding: built.binding ?? null,
    proofReviewedBindingDigest: null,
    wholeBookApprovedBindingDigest: null,
    ...(isPrintFormat(order.bookFormat) && isUsablePrintProofBuild(built)
      ? {
          printInteriorArtifactUrl: built.printInteriorArtifactUrl,
          printInteriorMd5: built.printInteriorMd5,
          printInteriorPageCount: built.printInteriorPageCount,
          printInteriorProofVersion: built.printInteriorProofVersion,
          printTitle: built.printTitle,
          printCoverArtifactUrl: null,
          printCoverMd5: null,
          printCoverSha256: null,
          printSubmissionAttemptedAt: null,
          printSubmissionProofVersion: null,
          printSubmissionEvidenceDigest: null,
        }
      : {}),
  });
  if (!rebuiltPublished) return { ok: false, error: 'proof_source_changed_during_rebuild' };
  return { ok: true, proofUrl: built.proofUrl };
}

export interface TriggerFulfillmentOptions {
  /**
   * Confirm-paid readback policy. The kickoff polls `getOrder` until it
   * observes `paymentStatus === 'paid'`. If the persistence backend
   * never converges, returns `not_paid_yet` — caller decides whether
   * to retry. Default is tight (3 × 100ms doubling = ~700ms) so the
   * caller's bounded retry loop owns the total wait budget.
   */
  readbackMaxAttempts?: number;
  readbackInitialDelayMs?: number;
}

/**
 * Discriminated result from `triggerFulfillment`. Used by the kickoff
 * helper to decide whether to retry, dedupe, or stop. The previous
 * void/log-only contract caused the 2026-05-08 race: the closure-local
 * `ran=true` was set when the scheduler fired (regardless of whether
 * fulfillment actually started), so a refused-because-not-paid-yet
 * call permanently blocked the fallback scheduler.
 *
 * Helper dedupe rule:
 *   - `started` / `skipped_already_running` / `skipped_already_complete`:
 *     real outcome — DO NOT fall through to a fallback scheduler.
 *   - `not_paid_yet`: persistence hasn't converged — CALLER MAY RETRY
 *     either via the fallback scheduler or a bounded retry loop.
 *   - `not_found`: order does not exist; not retryable.
 *
 * `runWithRetry` catches its own errors internally (moves the order to
 * failed_manual_review and returns), so no 'error' status propagates
 * out of triggerFulfillment.
 */
export type TriggerResult =
  | { status: 'started' }
  | { status: 'skipped_already_running'; fulfillmentStatus: string }
  | { status: 'skipped_already_complete'; fulfillmentStatus: string }
  | { status: 'not_paid_yet'; attempts: number }
  | { status: 'not_found' };

const DEFAULT_READBACK_MAX_ATTEMPTS = 3;
const DEFAULT_READBACK_INITIAL_DELAY_MS = 100;

/**
 * Re-read the order from authoritative persistence and only return a
 * confirmed-paid record. Returns null if the readback never converges
 * to `paymentStatus === 'paid'`, which triggers a fail-closed skip in
 * the caller. This is the gate that prevents digital generation from
 * running against a still-pending payment record.
 *
 * The webhook-triggered case ALSO has a non-empty `stripeSessionId`
 * by the time it gets here (the webhook awaited the payment write
 * before scheduling fulfillment). Admin-triggered retries may have
 * paymentStatus='paid' without a Stripe session id, which is valid —
 * we don't gate on stripeSessionId here.
 */
interface ReadbackResult {
  order: OrderRecord | null;
  attempts: number;
  notFound: boolean;
}

async function readbackUntilPaid(
  orderId: string,
  opts: TriggerFulfillmentOptions = {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise(r => setTimeout(r, ms)),
): Promise<ReadbackResult> {
  const maxAttempts = opts.readbackMaxAttempts ?? DEFAULT_READBACK_MAX_ATTEMPTS;
  const initialDelay = opts.readbackInitialDelayMs ?? DEFAULT_READBACK_INITIAL_DELAY_MS;
  let attempts = 0;
  let lastSeen: OrderRecord | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    attempts++;
    const versioned = await readOrderVersioned(orderId, { preferRecentCommit: true });
    const order = versioned?.order ?? null;
    lastSeen = order ?? lastSeen;
    if (order && order.paymentStatus === 'paid') {
      return { order, attempts, notFound: false };
    }
    if (attempt < maxAttempts - 1) {
      await sleep(initialDelay * (2 ** attempt));
    }
  }
  // Distinguish "order doesn't exist at all" from "order exists but
  // paymentStatus hasn't converged to paid". Caller's retry policy
  // depends on the difference.
  if (!lastSeen) return { order: null, attempts, notFound: true };
  return { order: null, attempts, notFound: false };
}

export async function triggerFulfillment(
  orderId: string,
  deps: FulfillmentDeps = {},
  opts: TriggerFulfillmentOptions = {},
): Promise<TriggerResult> {
  // Observable entry: this single line is the proof-of-life that
  // triggerFulfillment was actually called from a deferred kickoff.
  // If you ever see a paid order stuck at not_started with no
  // [fulfillment] entered line in the log, the kickoff scheduler
  // (see fulfillment-kickoff.ts) failed before getting here.
  console.log(`[fulfillment] entered for ${orderId}`);

  // Confirm authoritative paid state before doing ANY work. Read-after-
  // write inconsistency on the persistence backend cannot trick us into
  // running fulfillment on a non-paid order (the 2026-05-08 retest
  // reproduced exactly that — pages generated, paymentStatus stuck
  // pending). If we never see a confirmed-paid record, return
  // not_paid_yet so the caller can retry on a wider budget.
  const readback = await readbackUntilPaid(orderId, opts, deps.sleep);
  if (readback.notFound) {
    console.error(`[fulfillment] order ${orderId} not found in persistence — refusing`);
    return { status: 'not_found' };
  }
  if (!readback.order) {
    console.warn(
      `[fulfillment] order ${orderId} payment not confirmed after ${readback.attempts} readback attempt(s) (paymentStatus !== 'paid') — caller may retry`,
    );
    return { status: 'not_paid_yet', attempts: readback.attempts };
  }
  const order = readback.order;
  if (hasMediaBackedCustomStorySource(order)) {
    console.warn(`[fulfillment] order ${orderId} has media-backed story source — manual fulfillment required`);
    return {
      status: 'skipped_already_running',
      fulfillmentStatus: 'media_story_manual_review_required',
    };
  }
  console.log(
    `[fulfillment] order ${orderId} confirmed paid after ${readback.attempts} readback attempt(s) (stripeSessionId=${order.stripeSessionId ? 'present' : 'absent'}, fulfillmentStatus=${order.fulfillmentStatus ?? 'unset'})`,
  );

  const claim = await claimFulfillmentKickoff(orderId);
  if (claim.kind === 'not_found') {
    console.error(`[fulfillment] order ${orderId} disappeared before kickoff claim — refusing`);
    return { status: 'not_found' };
  }
  if (claim.kind === 'payment_no_longer_paid') {
    console.warn(`[fulfillment] order ${orderId} is no longer paid at kickoff claim time — refusing`);
    return { status: 'skipped_already_complete', fulfillmentStatus: 'payment_not_paid' };
  }
  if (claim.kind === 'policy_not_auto') {
    console.warn(`[fulfillment] order ${orderId} is not explicitly auto-fulfillable — refusing`);
    return { status: 'skipped_already_running', fulfillmentStatus: 'policy_not_auto' };
  }
  if (claim.kind === 'media_story_manual_review_required') {
    console.warn(`[fulfillment] order ${orderId} gained media-backed story source before kickoff claim — refusing`);
    return {
      status: 'skipped_already_running',
      fulfillmentStatus: 'media_story_manual_review_required',
    };
  }
  if (claim.kind === 'skipped_already_complete') {
    console.warn(`[fulfillment] order ${orderId} already has fulfillmentStatus=${claim.fulfillmentStatus} — skipping (complete)`);
    return { status: 'skipped_already_complete', fulfillmentStatus: claim.fulfillmentStatus };
  }
  if (claim.kind === 'skipped_already_running') {
    console.warn(`[fulfillment] order ${orderId} already has fulfillmentStatus=${claim.fulfillmentStatus} or a live kickoff claim — skipping (in progress)`);
    return { status: 'skipped_already_running', fulfillmentStatus: claim.fulfillmentStatus };
  }

  const startedOrder = await startClaimedFulfillment(orderId, claim.claimId);
  if (!startedOrder) {
    console.warn(`[fulfillment] order ${orderId} lost kickoff claim before start boundary — skipping`);
    return { status: 'skipped_already_running', fulfillmentStatus: 'not_started' };
  }

  const isDigital = !isPrintFormat(startedOrder.bookFormat);
  console.log(`[fulfillment] starting ${isDigital ? 'digital' : 'print'} run for ${orderId}`);
  const run = isDigital
    ? (_attempt: number) => runDigitalFulfillment(startedOrder, claim.claimId, deps)
    : (_attempt: number) => runPrintFulfillment(startedOrder, claim.claimId, deps);

  await runWithRetry(orderId, claim.claimId, run, deps);
  console.log(`[fulfillment] runWithRetry returned for ${orderId}`);
  return { status: 'started' };
}

/**
 * Called when customer clicks the approval link in their proof email.
 */
export async function approvePrintProof(
  orderId: string,
  token: string,
  deps: FulfillmentDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  type ClaimResult = { claimed: true; order: OrderRecord } | { claimed: false; ok: boolean; error?: string };
  // SC1 E1: bounded pre-claim evidence, read outside the transaction and frozen.
  const e1 = await readPreclaimEvidence(orderId, token, deps);
  let claim: ClaimResult;
  try {
    claim = await withOrderTransaction<ClaimResult>(
      orderId,
      (order) => {
        if (!order.proofApprovalToken) {
          return { abort: { claimed: false, ok: false, error: 'No proof pending approval' } };
        }
        const storedToken = order.proofApprovalToken;
        const tokensMatch =
          storedToken.length === token.length &&
          crypto.timingSafeEqual(Buffer.from(storedToken), Buffer.from(token));
        if (!tokensMatch) {
          return { abort: { claimed: false, ok: false, error: 'Invalid approval token' } };
        }
        // A committed claim or completed job is idempotent: the contender must
        // not submit, but the operator action need not surface as an error.
        if (
          order.fulfillmentStatus === 'submitting_to_print' ||
          order.fulfillmentStatus === 'complete' ||
          order.printJobId
        ) {
          return { abort: { claimed: false, ok: true } };
        }
        const refusal = printReleaseRefusal(order, ['proof_ready']);
        if (refusal) return { abort: { claimed: false, ok: false, error: refusal } };
        // SC1: binding checks, then E1 evidence checks, before the shipping hold.
        const sc1BindingCode = bindingRefusal(order, sc1BindingContext(order));
        if (sc1BindingCode) return { abort: { claimed: false, ok: false, error: sc1BindingCode } };
        if (!e1) return { abort: { claimed: false, ok: false, error: 'print_release_busy' } };
        const sc1EvidenceCode = evidenceRefusal(order, e1, { includeCover: false });
        if (sc1EvidenceCode) return { abort: { claimed: false, ok: false, error: sc1EvidenceCode } };

        if (preclaimShippingGate(order) === 'hold') {
          const read = readOrderInitialShipping(order);
          const reason = read.kind === 'malformed' ? 'metadata_malformed' : read.kind === 'present' ? read.settlement.reason ?? 'refund_or_terminal' : 'metadata_malformed';
          const next: OrderRecord = { ...order, fulfillmentStatus: 'failed_manual_review',
            fulfillmentLastError: `shipping_hold:${reason}`, updatedAt: new Date().toISOString() };
          return { commit: next, result: { claimed: false, ok: false, error: 'shipping_hold' } };
        }
        const claimedOrder: OrderRecord = {
          ...order,
          fulfillmentStatus: 'submitting_to_print',
          proofApprovedAt: order.proofApprovedAt ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        return {
          commit: claimedOrder,
          result: { claimed: true, order: claimedOrder },
        };
      },
      { notFound: () => ({ claimed: false, ok: false, error: 'Order not found' }) },
    );
  } catch (error) {
    if (error instanceof OrderVersionConflictError) {
      return { ok: false, error: 'print_release_busy' };
    }
    throw error;
  }

  if (!claim.claimed && 'ok' in claim) {
    return { ok: claim.ok, ...(claim.error ? { error: claim.error } : {}) };
  }
  if (!('order' in claim)) return { ok: false, error: 'print_release_busy' };

  // No automatic retry around an irreversible provider call. Retrying after an
  // ambiguous response can create a second physical job. A failure is parked
  // for explicit reconciliation against the durable submitting_to_print claim.
  try {
    await runPrintProduction(claim.order, deps, { claimedToken: token });
    return { ok: true };
  } catch (error) {
    const expedited = readOrderInitialShipping(claim.order).kind !== 'absent';
    const raw = error instanceof Error ? error.message : '';
    // Never persist provider echoes/contact/transport exceptions on the public order.
    const message = expedited
      ? (/^shipping_hold:(dispatch_[a-z_]+|metadata_malformed|refund_or_terminal)$/.test(raw) ? raw : 'shipping_dispatch_requires_operator_review')
      : error instanceof Error ? error.message : String(error);
    const current = await getOrder(orderId, expedited ? { logFailures: false } : {});
    const ambiguous = Boolean(current?.printSubmissionAttemptedAt);
    await withOrderTransaction(
      orderId,
      (fresh) => {
        if (fresh.printJobId || fresh.fulfillmentStatus !== 'submitting_to_print') {
          return { abort: null };
        }
        // Standard-lane detail is a fixed refusal code or a Lulu phase/HTTP class:
        // provider and transport text can echo the delivery contact.
        const detail = expedited || /^(?:Refusing print: (?:not_print_order|order_not_paid|order_refunded|refund_in_progress|print_already_submitted|proof_not_ready|whole_book_not_approved|pages_not_accepted|incomplete_page_set|proof_unavailable|proof_stale|proof_ack_missing|proof_ack_stale|print_artifacts_missing|print_interior_stale|shipping_address_missing|shipping_contact_missing|order_not_found|submission_attempt_fence_failed|binding_missing|binding_corrupt|artifact_binding_missing|artifact_bytes_mismatch|artifact_unreadable|artifact_oversize|artifact_unsupported_scheme|artifact_namespace_mismatch|artifact_evidence_deadline|artifact_evidence_stale)|print_job_binding_requires_reconciliation|Lulu (?:auth failed [1-5]\d\d|auth unavailable|API error [1-5]\d\d|print-job transport failed|print-job response unreadable|API success response missing print job id; outcome requires reconciliation))$/.test(message)
          ? message
          : 'print_error_detail_withheld';
        const next: OrderRecord = {
          ...fresh,
          fulfillmentStatus: ambiguous ? 'submitting_to_print' : 'failed_manual_review',
          fulfillmentLastError: ambiguous
            ? `print_submission_ambiguous: ${detail.slice(0, 500)}`
            : `print_submission_failed_before_attempt: ${detail.slice(0, 500)}`,
          updatedAt: new Date().toISOString(),
        };
        return { commit: next, result: next };
      },
      { notFound: () => null },
    );
    return { ok: false, error: ambiguous ? 'print_submission_ambiguous' : 'print_submission_failed' };
  }
}
