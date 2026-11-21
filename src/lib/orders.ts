import { link, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';

import { applyBlobNamespace, BlobNamespaceError, getBlobNamespace, withBlobNamespace } from './blob-namespace.ts';
import { normalizeEtag, normalizeEtagForIfMatch } from './blob-etag.ts';
// HISTORY_FOUNDATION_ADDITIVE_START_IMPORT
import {
  isConfirmationEmailStateValue,
  isPermittedConfirmationStateEdge,
  validateConfirmationLedgerAppend,
} from './confirmation-email-state.ts';
// HISTORY_FOUNDATION_ADDITIVE_END_IMPORT
import {
  BlobNotFoundError,
  BlobPreconditionFailedError,
  del,
  get,
  list,
  put,
} from '@vercel/blob';

import type { ConfirmationEmailEnvelopeV1 } from './confirmation-email-envelope.ts';
// A3-3: a RUNTIME import, unlike the two type-only L-4 foundation imports
// below. The public-store write boundary has to actually run the ref validator,
// so this is the one confirmation module `orders.ts` executes rather than
// merely describes.
import {
  materializeConfirmationEmailEnvelopeRef,
  validateConfirmationEmailEnvelopeRef,
  type ConfirmationEmailEnvelopeRefV1,
} from './confirmation-envelope-ref.ts';
import type {
  ConfirmationEmailAttemptRecord,
  ConfirmationEmailHoldReason,
  ConfirmationEmailState,
} from './confirmation-email-state.ts';
import type { AttributionState } from './attribution-contract.ts';
import type { CheckoutTracking } from './checkout-tracking.ts';
import type { CustomerQueueStatus } from './order-queue.ts';
import type { FulfillmentStatus, LayoutVersion, PageTextLayout, ProofCardOverride, VoiceTranscriptMeta } from './fulfillment-types.ts';
import type { GuidedReferencePhotoRecord } from './guided-photo-capture.ts';
import type { CustomStoryBrief, ValidationResult } from './custom-story/index.ts';
import { finalizationFingerprint, parseSelectionEntry, type FinalizedSelectionEntry } from './checkout-intake.ts';
import { parseBlobToken } from './checkout-blob-identity.ts';
import type { InitialShippingOrderMetadataV1, InitialShippingSettlementV1 } from './initial-shipping-contract.ts';
import { validateOrderPhotoFile } from './photo-file-validation.ts';
import { PRINT_TIMING_AFTER_APPROVAL, PROOF_TURNAROUND_PHRASE } from './proof-turnaround.ts';
import { classifyStoryAttachment } from './story-attachment.ts';
import { STORY_MEDIA_MAX_BYTES } from './story-media-size.ts';
import {
  classifyOrderMediaLane,
  storyMediaPrivateToken,
  storyMediaPrivateTokenProblem,
  type OrderMediaLane,
} from './story-media-store.ts';
export type { FulfillmentStatus, LayoutVersion, PageTextLayout, VoiceTranscriptMeta };
export { normalizeEtag, normalizeEtagForIfMatch } from './blob-etag.ts';

export type OrderStatus = 'order_received' | 'preview_ready' | 'print_in_production' | 'shipped';
export type BookFormat = 'digital' | 'classic' | 'premium';
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'partially_refunded' | 'refunded';
export type InternalOrderDisposition =
  | 'abandoned_internal_test'
  | 'superseded_internal_smoke';

/**
 * Durable authority for private checkout-intake media selected by an order.
 * The upload capability is intentionally absent: it is authentication material,
 * not part of the order contract.
 */
export interface CheckoutIntakeBinding {
  intakeId: string;
  fingerprint: string;
  /** SHA-256 of the canonical immutable durable order projection. */
  orderContractDigest: string;
  selection: FinalizedSelectionEntry[];
}

/** Durable deletion authority for media selected from a checkout intake. */
export interface CheckoutIntakeMediaRetention {
  status: 'active' | 'cleanup_claimed' | 'reclaimed';
  activatedAt: string;
  cleanupClaimedAt?: string | null;
  reclaimedAt?: string | null;
}

export const CHECKOUT_INTAKE_MEDIA_ABANDONMENT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A provider Checkout Session that was created but not (yet) bound.
 *
 * Written create-only, immediately after a successful provider create and
 * BEFORE anything else may fail. It confers no authority by itself — it cannot
 * be paid against, and releasing its URL still requires a current exact lease
 * and an exact bind. Its whole job is to stop a later retry from minting a
 * SECOND payable Session once the provider's idempotency retention lapses.
 *
 * Bound to order identity (`checkoutAttemptId` + `checkoutFingerprint`) rather
 * than to a lease: the worker that created the Session may well have lost the
 * lease, and the retry that resumes it legitimately holds a different one.
 *
 * It IS bound to a supersession generation, because that is what identity alone
 * cannot express. The attempt id survives supersession by design — the browser
 * keeps sending it — so without `checkoutSessionAttempt` a candidate written
 * under attempt 0 reads as the current candidate of attempt 1, and a worker
 * that outlived the retirement of its own Session could have it bound and its
 * URL released. The generation is what retires evidence along with the Session
 * it describes.
 */
export interface CheckoutSessionCandidate {
  stripeSessionId: string;
  checkoutAttemptId: string;
  checkoutFingerprint: string;
  /** The supersession generation this Session was created under. */
  checkoutSessionAttempt: number;
  recordedAt: string;
}

/** Provider Checkout Session ids. Deliberately narrow — a candidate that does
 *  not match is unusable evidence and must fail closed, never be "fixed up". */
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,255}$/;

/**
 * How many times one order may supersede a dead provider Session.
 *
 * This is the hard ceiling on how many payable Sessions can ever exist for a
 * single order: at most `LIMIT + 1`. Supersession is the only mechanism that
 * can mint a second Session, so bounding it bounds the blast radius of any
 * provider that misreports status.
 */
export const CHECKOUT_SESSION_SUPERSEDE_LIMIT = 3;

/**
 * The provider idempotency key for one exact attempt of one exact order.
 *
 * Attempt 0 keeps the historical key verbatim, so orders created before
 * supersession existed keep colliding onto their original Session. Every later
 * attempt gets its own key: distinct, so a legitimate replacement is not
 * silently deduplicated onto the dead Session it is replacing.
 *
 * The key is a second line of defence and never the first. What actually holds
 * "one create per generation" is the durable provisioning marker, which is
 * create-only and outlives any retention window the provider offers — see
 * `beginCheckoutSessionProvisioning`.
 */
export function checkoutProviderIdempotencyKey(orderId: string, attempt?: number | null): string {
  const n = typeof attempt === 'number' && Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
  return n === 0 ? `hsb_checkout_${orderId}` : `hsb_checkout_${orderId}_r${n}`;
}

/**
 * Durable evidence that a provider create was ENTERED for one exact attempt.
 *
 * The candidate above covers everything after the provider answers. Nothing
 * covered the window BEFORE it — and that window contains a network call, so it
 * can outlive the lease that authorised it. To abandoned-media cleanup an order
 * in that window is indistinguishable from a dead one: pending, no bound
 * Session, no candidate (there cannot be one yet), lease expired. Cleanup used
 * to delete the buyer's private media there, and the candidate write that
 * followed then failed closed against the claimed retention — leaving a payable
 * Session at the provider with nothing behind it.
 *
 * So this marker is committed BEFORE the provider is asked for anything, under
 * the exact live lease, and it makes the order undeletable until the attempt it
 * names is resolved — by the bind that succeeds, or by the supersession that
 * retires the whole attempt. Unlike the lease it has no expiry: the whole point
 * is that it must outlive the lease that wrote it.
 *
 * It confers NO authority. It cannot be paid against, and releasing a URL still
 * requires a current exact lease and an exact bind.
 */
export interface CheckoutSessionProvisioning {
  checkoutAttemptId: string;
  checkoutFingerprint: string;
  /** The supersession generation this create belongs to. */
  checkoutSessionAttempt: number;
  /** Deterministic, and redundant by construction — see the parser. */
  idempotencyKey: string;
  startedAt: string;
}

export type CheckoutSessionCandidateState =
  | { status: 'absent' }
  | { status: 'resumable'; candidate: CheckoutSessionCandidate }
  | { status: 'invalid' };

export type CheckoutSessionProvisioningState =
  | { status: 'absent' }
  | { status: 'in_flight'; provisioning: CheckoutSessionProvisioning }
  | { status: 'invalid' };

/**
 * Classify an order's durable unbound-Session evidence.
 *
 * Tri-state on purpose. "Absent" and "invalid" must never collapse together:
 * absent means there is nothing to resume (so creating is correct), while
 * invalid means the record carries evidence this code cannot account for (so
 * creating would risk a second payable Session and must be refused).
 *
 * A bound `stripeSessionId` together with ANY candidate is invalid whatever
 * the ids are. Binding consumes its own candidate in the same commit, so the
 * two can never legitimately coexist; seeing both means either a corrupted
 * record or a writer this code does not know about, and releasing the bound
 * Session's URL on that basis would be releasing a URL we cannot account for.
 *
 * Three generation rules, all of them about the same failure — evidence that
 * outlived the attempt it describes:
 *
 *  - the candidate must name the attempt generation this order is CURRENTLY on.
 *    Supersession retires a generation wholesale, and a candidate written under
 *    a retired one is a Session this order has already replaced;
 *  - it may never name a Session in `supersededCheckoutSessionIds`. That list is
 *    the durable record of Sessions this order has retired; resuming one would
 *    hand the buyer a link to a Session we ourselves declared dead, and could
 *    put a second payable Session behind the same order;
 *  - the provisioning marker, when present, is parsed too. The two describe one
 *    provider call each and are pinned to the same current generation, so a
 *    record whose marker is unaccountable makes its candidate unaccountable as
 *    well rather than half-readable.
 */
export function readCheckoutSessionCandidate(order: OrderRecord): CheckoutSessionCandidateState {
  const candidate = order.checkoutSessionCandidate;
  if (candidate === null || candidate === undefined) return { status: 'absent' };
  if (typeof order.stripeSessionId === 'string' && order.stripeSessionId.length > 0) {
    return { status: 'invalid' };
  }
  if (typeof candidate !== 'object' || Array.isArray(candidate)) return { status: 'invalid' };
  const value = candidate as unknown as Record<string, unknown>;
  if (!exactObjectKeys(value, [
    'stripeSessionId', 'checkoutAttemptId', 'checkoutFingerprint', 'checkoutSessionAttempt', 'recordedAt',
  ])
    || typeof value.stripeSessionId !== 'string'
    || !CHECKOUT_SESSION_ID.test(value.stripeSessionId)
    || typeof order.checkoutAttemptId !== 'string'
    || value.checkoutAttemptId !== order.checkoutAttemptId
    || typeof order.checkoutFingerprint !== 'string'
    || value.checkoutFingerprint !== order.checkoutFingerprint
    || !checkoutSessionAttemptStateValid(order)
    || value.checkoutSessionAttempt !== (order.checkoutSessionAttempt ?? 0)
    || (order.supersededCheckoutSessionIds ?? []).includes(value.stripeSessionId)
    || readCheckoutSessionProvisioning(order).status === 'invalid'
    || !canonicalIso(value.recordedAt)) return { status: 'invalid' };
  return { status: 'resumable', candidate: candidate as CheckoutSessionCandidate };
}

/**
 * Classify an order's durable pre-provider provisioning evidence.
 *
 * Tri-state for the same reason the candidate is: absent means "no provider
 * call was ever entered for the current attempt, so the media behind this order
 * is genuinely unclaimed"; invalid means "this record carries evidence about a
 * provider call that this code cannot account for", and answering that with
 * "absent" is how the media gets deleted or a second Session gets minted.
 *
 * Strict symmetry with the writer below:
 *  - a bound `stripeSessionId` together with a marker is impossible state. The
 *    bind retires the marker in the same commit, so seeing both means either
 *    corruption or a writer this code does not know about;
 *  - the marker must name THIS order's attempt id and fingerprint;
 *  - it must name the CURRENT supersession generation. A marker left behind by
 *    a retired attempt is stale evidence, not live evidence;
 *  - the idempotency key is stored and re-derived rather than trusted, so a
 *    record can never steer a create onto a key this code would not have chosen.
 */
export function readCheckoutSessionProvisioning(order: OrderRecord): CheckoutSessionProvisioningState {
  const provisioning = order.checkoutSessionProvisioning;
  if (provisioning === null || provisioning === undefined) return { status: 'absent' };
  if (typeof order.stripeSessionId === 'string' && order.stripeSessionId.length > 0) {
    return { status: 'invalid' };
  }
  if (typeof provisioning !== 'object' || Array.isArray(provisioning)) return { status: 'invalid' };
  const value = provisioning as unknown as Record<string, unknown>;
  if (!exactObjectKeys(value, [
    'checkoutAttemptId', 'checkoutFingerprint', 'checkoutSessionAttempt', 'idempotencyKey', 'startedAt',
  ])
    || typeof order.checkoutAttemptId !== 'string'
    || value.checkoutAttemptId !== order.checkoutAttemptId
    || typeof order.checkoutFingerprint !== 'string'
    || value.checkoutFingerprint !== order.checkoutFingerprint
    || !checkoutSessionAttemptStateValid(order)
    || value.checkoutSessionAttempt !== (order.checkoutSessionAttempt ?? 0)
    || value.idempotencyKey !== checkoutProviderIdempotencyKey(
      order.id,
      order.checkoutSessionAttempt ?? 0,
    )
    || !canonicalIso(value.startedAt)) return { status: 'invalid' };
  return { status: 'in_flight', provisioning: provisioning as CheckoutSessionProvisioning };
}

/** Any durable sign that a provider Session may already exist for this order. */
export function hasCheckoutProviderEvidence(order: OrderRecord): boolean {
  return (order.stripeSessionId !== null && order.stripeSessionId !== undefined)
    || (order.checkoutSessionCandidate !== null && order.checkoutSessionCandidate !== undefined)
    || (order.checkoutSessionProvisioning !== null && order.checkoutSessionProvisioning !== undefined);
}

/**
 * Validate the durable provider-attempt bookkeeping.
 *
 * `checkoutSessionAttempt` and `supersededCheckoutSessionIds` move together —
 * one supersession appends exactly one id and bumps the counter by exactly
 * one — so their lengths must agree. A record where they disagree cannot be
 * used to choose an idempotency key, and choosing wrongly mints money.
 */
export function checkoutSessionAttemptStateValid(order: OrderRecord): boolean {
  const attempt = order.checkoutSessionAttempt;
  const superseded = order.supersededCheckoutSessionIds;
  if (attempt === null || attempt === undefined) {
    return superseded === null || superseded === undefined
      || (Array.isArray(superseded) && superseded.length === 0);
  }
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > CHECKOUT_SESSION_SUPERSEDE_LIMIT) return false;
  const ids = superseded ?? [];
  if (!Array.isArray(ids) || ids.length !== attempt) return false;
  if (!ids.every((id) => typeof id === 'string' && CHECKOUT_SESSION_ID.test(id))) return false;
  return new Set(ids).size === ids.length;
}

export interface ShippingAddress {
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  zip: string;
  country: string;
}

export interface OrderInput {
  childName: string;
  childAge?: string;
  /** Optional customer-selected pronouns for prose generation. Legacy orders infer from notes. */
  childPronouns?: 'he/him' | 'she/her' | 'they/them' | string | null;
  // ── Fully-custom hero contract (Phase A, additive + backward compatible) ────
  //
  // These optional fields let checkout describe WHO the book is about beyond a
  // single child. They are groundwork: `childName` remains the authoritative
  // legacy hero field and is always populated (derived from `heroName` when a
  // caller only sends the new shape). Downstream story/admin/email paths keep
  // reading `childName` unchanged. Non-child hero TYPES are NOT enabled in the
  // Phase-A checkout UI — the story generator still frames the hero as a child
  // — so `heroType` defaults to 'child'. See heroDisplayName()/heroDescriptor()
  // in story-generator.ts and docs/plans/2026-07-06-fully-custom-checkout.md.
  /** Canonical hero display name. Falls back to childName when absent. */
  heroName?: string | null;
  /** Hero kind. Phase A only ships 'child'; other values are schema groundwork. */
  heroType?: 'child' | 'parent' | 'grandparent' | 'sibling' | 'pet' | 'whole-family' | 'other' | string | null;
  /** Free-text life stage, e.g. "6 years old", "grandpa", "adult", "family dog". */
  heroAgeOrStage?: string | null;
  /** Who the finished book is for (may differ from the hero). */
  recipientName?: string | null;
  /** Relationship of hero to recipient, e.g. "Grandpa to Emma". */
  recipientRelationship?: string | null;
  /** Narrative stance groundwork: 'hero' (default) / 'recipient' / 'family'. */
  storyPerspective?: string | null;
  /** Multi-person disambiguation for the MAIN hero photo (text MVP). */
  heroPhotoFocusLabel?: string | null;
  /** Where the hero is in a multi-person photo, e.g. "center", "left". */
  heroPhotoCropHint?: string | null;
  theme?: string;
  lesson?: string;
  occasion?: string;
  giftMessage?: string;
  characterNotes?: string;
  /** Buyer-typed Custom Story source text, kept separate from appearance notes. */
  customStoryText?: string;
  familyCharacters?: FamilyCharacterInput[] | string | null;
  appearanceOptions?: string;
  bookFormat: string;
  email: string;
  photoFileName?: string | null;
  photoBlobPath?: string | null;
  /**
   * Absolute, fetchable URL for the uploaded customer photo. Returned by
   * Vercel Blob's put() at upload time and persisted alongside photoBlobPath
   * so the FAL image-edit provider can use the photo as image_urls input
   * without needing to reconstruct a URL from HSB_PUBLIC_BLOB_BASE.
   *
   * Optional for backward compatibility with orders created before this
   * field was persisted — those still resolve via HSB_PUBLIC_BLOB_BASE.
   */
  photoBlobUrl?: string | null;
  /** Optional parent-approved child/hero guided still reference photos. */
  guidedReferencePhotos?: GuidedReferencePhotoRecord[];
  // Optional child-voice-note beta (NEXT_PUBLIC_HSB_VOICE_BETA). The audio is
  // NOT used for voice cloning; it's stored as inspiration/source material for
  // later operator-reviewed story personalization.
  // The original client filename is intentionally neither accepted nor
  // persisted: recording-app filenames can contain names, dates, and places.
  voiceBlobPath?: string | null;
  voiceBlobUrl?: string | null;
  voiceConsentAt?: string | null;
  voiceSource?: 'recorded' | 'uploaded' | null;
  /** Optional written/PDF/Word story inspiration, kept separate from voice metadata. */
  documentBlobPath?: string | null;
  documentBlobUrl?: string | null;
  documentConsentAt?: string | null;
  documentSource?: 'uploaded' | null;
  /**
   * Transcription metadata for the optional consented voice note. Populated
   * during checkout only when HSB_VOICE_TRANSCRIPTION_ENABLED is on; null
   * otherwise. The audio is used for transcription + story inspiration ONLY,
   * never for voice cloning.
   */
  voiceTranscript?: VoiceTranscriptMeta | null;
  /** Sanitized, operator-approved custom-story brief. Never raw transcript/audio. */
  customStoryBrief?: CustomStoryBrief | null;
  /** Latest fail-closed validation result for the sanitized custom-story brief. */
  customStoryValidation?: ValidationResult | null;
  /** Sanitized private tester/source tracking from normal checkout URL params. */
  checkoutTracking?: CheckoutTracking | null;
  /** Validated first / last non-direct campaign touch (attribution-contract.ts). */
  checkoutAttribution?: AttributionState | null;
  /** Lossless binding to the exact private intake tuple committed with this order. */
  checkoutIntake?: CheckoutIntakeBinding | null;
  /** Private intake references are not fetchable/public Blob URLs. */
  primaryHeroIntakeMedia?: FinalizedSelectionEntry | null;
  guidedStillIntakeMedia?: FinalizedSelectionEntry[];
  voiceIntakeMedia?: FinalizedSelectionEntry | null;
  documentIntakeMedia?: FinalizedSelectionEntry | null;
}

export type ReviewStatus =
  | 'not_started'
  | 'in_review'
  | 'customer_changes_requested'
  | 'approved';

export type CustomerPageReviewStatus =
  | 'pending'
  | 'approved'
  | 'changes_requested'
  | 'resolved';

export type ChangeLifecycleStatus =
  | 'triage'
  | 'illustrator'
  | 'qa'
  | 'ready_for_customer'
  | 'resolved';

export interface CustomerRequestedChange {
  requestedAt: string;
  note: string;
  lifecycleStatus: ChangeLifecycleStatus;
  updatedAt?: string | null;
}

export interface PageFeedbackEntry {
  createdAt: string;
  rawText: string;
  tags: string[];
  providerTried?: 'openai' | 'fal' | 'fal_edit' | 'gemini' | null;
  resultImageUrl?: string | null;
  success: boolean;
}

export interface PageVersionEntry {
  createdAt: string;
  imageUrl: string | null;
  provider: 'openai' | 'fal' | 'fal_edit' | 'gemini';
  model: string;
  promptUsed: string;
  /** Whether this version came from a text-only or photo-conditioned call.
   *  Optional for backward compatibility with versions written before the
   *  conditioning lane existed. */
  conditioning?: 'text_only' | 'photo_edit' | null;
  /** When conditioning='photo_edit', the customer photo URL passed to the
   *  provider. */
  referencePhotoUrl?: string | null;
}

export type ReviewAuditEventType =
  | 'page_accept_rejected'
  | 'page_regenerate_rejected'
  | 'customer_text_change_requested'
  | 'customer_text_change_resolved'
  | 'review_link_prepared'
  | 'proof_invalidated'
  | 'proof_published'
  | 'proof_generated'
  | 'proof_rebuilt'
  | 'proof_release_blocked'
  | 'proof_release_override_recorded'
  | 'proof_review_acknowledged'
  | 'page_regenerated'
  | 'page_accepted'
  | 'page_changes_requested'
  | 'whole_book_approved'
  | 'whole_book_approval_rejected'
  | 'print_upgrade_paid'
  | 'print_upgrade_settlement_conflict'
  // PRINT_COMMERCE_ADDITIVE_START_EVENTS
  | 'print_upgrade_offer_prepared'
  | 'print_upgrade_offer_revoked'
  | 'print_upgrade_quote_issued'
  | 'print_upgrade_quote_unavailable'
  | 'print_upgrade_checkout_opened'
  | 'print_upgrade_checkout_create_failed'
  | 'print_upgrade_checkout_expired'
  | 'print_upgrade_at_cost_paid'
  // PRINT_COMMERCE_ADDITIVE_END_EVENTS
  | 'payment_settlement_conflict'
  | 'payment_terminal_state_recorded'
  | 'refund_issued'
  | 'refund_refused'
  | 'internal_disposition_marked'
  | 'page_layout_override_applied'
  | 'page_layout_override_reset'
  | 'layout_help_requested'
  | 'confirmation_snapshotted'
  | 'confirmation_dispatch_intent'
  | 'confirmation_accepted'
  | 'confirmation_held'
  | 'confirmation_reconciled'
  | 'confirmation_owner_resend'
  | 'confirmation_payload_purged';

export interface ReviewAuditEvent {
  /** ISO timestamp the event was recorded. */
  at: string;
  type: ReviewAuditEventType;
  /** 0-indexed page (when applicable). */
  pageIndex?: number | null;
  /** Short stable reason code (e.g. 'pages_not_accepted', 'proof_ack_missing'). */
  reason?: string | null;
  /** Free-form, sanitized metadata. Keep small. */
  meta?: Record<string, string | number | boolean | null> | null;
}

export interface PrivateArtifactRetentionMetadata {
  createdAt: string;
  retentionUntil: string;
  deletionRequestedAt?: string | null;
}

export interface PrivateArtifactMetadata extends PrivateArtifactRetentionMetadata {
  pathname: string;
  sha256: string;
  contentType: string;
  bytes: number;
}

export interface ProofReleaseOverride {
  /** ISO timestamp this override/spot-check was recorded. */
  recordedAt: string;
  /** Bounded internal operator identifier, not customer-facing. */
  recordedBy: string;
  /** Short reason explaining why automated checks were insufficient. */
  reason: string;
  /** Scope of the override. */
  scope:
    | 'story_source'
    | 'art_direction'
    | 'story_source_and_art_direction'
    | 'full_proof_release';
  /** Optional ISO expiry for temporary launch overrides. */
  expiresAt?: string | null;
}

export interface PageArtifact {
  pageIndex: number;
  storyText: string;
  basePrompt: string;
  /** PDF-rendered story heading, persisted so proof identity is recomputable. */
  sceneTitle?: string;
  /** Frozen story-level character description used as the first section of
   *  every page prompt (initial AND regenerate). This is the single anchor
   *  that keeps the same child visually consistent across all pages of one
   *  story. Set once at fulfillment time from StoryContent.characterDescription
   *  and never edited. Optional for backward compatibility with older orders. */
  characterAnchor?: string | null;
  currentImageUrl: string | null;
  acceptedImageUrl?: string | null;
  generationProvider?: 'openai' | 'fal' | 'fal_edit' | 'gemini' | null;
  generationModel?: string | null;
  /** Whether the CURRENT image on this page used text-only or photo-conditioned
   *  generation. Refreshed every regenerate. Null when no image yet. */
  generationConditioning?: 'text_only' | 'photo_edit' | null;
  regenerateCount: number;
  accepted: boolean;
  /** Customer-facing review state for this page/spread. Optional so older
   *  proof artifacts continue to load unchanged. */
  customerReviewStatus?: CustomerPageReviewStatus | null;
  /** Latest customer-requested change note. This records review intent only;
   *  it does not trigger image providers or fulfillment by itself. */
  customerRequestedChange?: CustomerRequestedChange | null;
  feedbackHistory: PageFeedbackEntry[];
  versionHistory: PageVersionEntry[];
  /** Optional picture-book text layout persisted on newer generated/rebuilt pages.
   *  Legacy orders may omit it, so scripts should provide a fallback when needed. */
  textLayout?: PageTextLayout | null;
  /** Proof-only positioned text-card override authored via the customer layout
   *  editor. When present the customer-review PDF draws an over-art card for
   *  this page; the print master ignores it. Its geometry + resolved color fold
   *  into the proof fingerprint, so setting/clearing it invalidates any cached
   *  proof. Optional for backward compatibility. */
  proofCardOverride?: ProofCardOverride | null;
  /** Optional server-only private-review artifact backing the tokenless proxy URL. */
  privateReviewAsset?: PrivateArtifactMetadata | null;

  /** Internal-only flag set by an operator from the admin page-review grid
   *  to mark this page as needing a targeted regeneration in a later pass.
   *  Never surfaced to the customer. Optional for backward compatibility
   *  with orders created before the review grid existed. */
  targetedRegenNeeded?: boolean;
  /** Internal-only free-form note attached by an operator from the admin
   *  page-review grid. Capped at 500 characters by applyPageReviewPatch.
   *  Never surfaced to the customer. Optional for backward compatibility. */
  reviewerNotes?: string | null;
  /** ISO timestamp the operator last touched this page in the review
   *  grid. Helpful for spotting stale reviews. Optional. */
  reviewedAt?: string | null;
}

/**
 * Fulfillment routing intent. Set EXPLICITLY by the creating workflow — never
 * defaulted, never inferred from product type or payment state. `'auto'` = the
 * order is expected to auto-fulfill after the paid webhook (and is therefore a
 * candidate for stranded-order detection); `'manual_hold'` = produced on the
 * manual path and must never be treated as stranded. Legacy orders (and any
 * order whose workflow did not set this) are `undefined` and MUST fail closed.
 */
export type FulfillmentMode = 'auto' | 'manual_hold';

export interface OrderRecord extends OrderInput {
  initialShipping?: InitialShippingOrderMetadataV1;
  initialShippingSettlement?: InitialShippingSettlementV1;
  id: string;
  checkoutAttemptId?: string | null;
  checkoutFingerprint?: string | null;
  /** PII-free SHA-256 key for the atomic semantic checkout-intent claim. */
  checkoutIntentFingerprint?: string | null;
  /** Exact claim generation required to release this order's semantic intent. */
  checkoutIntentClaimGeneration?: number | null;
  checkoutLeaseId?: string | null;
  checkoutLeaseExpiresAt?: string | null;
  /** Bounded retention lifecycle for media referenced by checkoutIntake. */
  checkoutIntakeMediaRetention?: CheckoutIntakeMediaRetention | null;
  /** Create-only evidence of a provider Session created but not yet bound.
   *  Cleared atomically by the bind that consumes it. See
   *  CheckoutSessionCandidate — it is NOT a payment or authority field. */
  checkoutSessionCandidate?: CheckoutSessionCandidate | null;
  /** Durable evidence that a provider create was entered for the current
   *  attempt and may not have answered yet. Retires with the attempt — cleared
   *  by the bind that succeeds or the supersession that replaces it. See
   *  CheckoutSessionProvisioning; it is NOT an authority field either. */
  checkoutSessionProvisioning?: CheckoutSessionProvisioning | null;
  /** How many provider Sessions this order has superseded. Selects the
   *  idempotency key; absent/0 means the original, historical key. */
  checkoutSessionAttempt?: number | null;
  /** The exact provider Session ids this order has superseded, oldest first.
   *  Append-only, bounded by CHECKOUT_SESSION_SUPERSEDE_LIMIT, and the audit
   *  trail reconciliation needs to prove no superseded Session was ever paid. */
  supersededCheckoutSessionIds?: string[] | null;
  /** Non-PII compatibility signal derived while reading retired legacy data. */
  legacyVoiceUploadPresent?: boolean;
  bookFormat: BookFormat;
  formatLabel: string;
  priceCents: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  /**
   * Authoritative ISO timestamp of the Stripe webhook's transition to
   * paymentStatus='paid'. Written once, idempotently, only by updateOrderPayment
   * on that transition; preserved across replays and later updates. Never derived
   * from updatedAt or any scan clock. Absent on legacy/unpaid orders.
   */
  paidAt?: string | null;
  /** Exact Stripe Checkout amount_total accepted for the original order. */
  settledAmountCents?: number | null;
  /** Fulfillment routing intent — see FulfillmentMode. Undefined = fail closed. */
  fulfillmentMode?: FulfillmentMode;
  stripeSessionId?: string | null;
  /** Exact Stripe PaymentIntent accepted with the bound Checkout Session. */
  stripePaymentIntentId?: string | null;
  shippingAddress?: ShippingAddress | null;
  fulfillmentStatus?: FulfillmentStatus;
  /** Durable kickoff-claim timestamp for fulfillment start dedupe/recovery. */
  fulfillmentKickoffAt?: string | null;
  /** Opaque kickoff-claim ownership token paired with fulfillmentKickoffAt. */
  fulfillmentKickoffId?: string | null;
  fulfillmentAttempts?: number;
  fulfillmentLastError?: string | null;
  storyArtifactUrl?: string | null;
  privateStoryArtifact?: PrivateArtifactMetadata | null;
  /** Persisted record of how the story was generated (template/openai/etc).
   *  Recorded by fulfillment once; optional for backward compatibility with older orders. */
  storyMeta?: import('./fulfillment-types.ts').StoryMeta | null;
  /** Optional read-only art-direction packet persisted by the art-direction
   *  pipeline. Admin diagnostics may display bounded summaries from it, but
   *  fulfillment/proof state must not depend on this field until the gated
   *  state-machine work lands. */
  artDirectionPacket?: unknown | null;
  /** Optional persisted storyboard validation from the art-direction pipeline.
   *  Diagnostics recompute when absent so legacy orders remain readable. */
  artDirectionValidation?: unknown | null;
  artDirectionGeneratedAt?: string | null;
  artDirectionHumanReviewStatus?: 'not_started' | 'needs_review' | 'approved' | 'rejected' | string | null;
  artDirectionHumanReviewNotes?: string | null;
  /** Internal-only proof release override. Honored only when accompanied by a
   * matching proof_release_override_recorded audit event. */
  proofReleaseOverride?: ProofReleaseOverride | null;
  printInteriorArtifactUrl?: string | null;
  printInteriorMd5?: string | null;
  printInteriorPageCount?: number | null;
  /** Exact proof revision whose accepted pages produced the print interior. */
  printInteriorProofVersion?: string | null;
  printCoverArtifactUrl?: string | null;
  printCoverMd5?: string | null;
  printTitle?: string | null;
  proofApprovalToken?: string | null;
  proofApprovalTokenHash?: string | null;
  proofApprovalTokenExpiresAt?: string | null;
  proofApprovedAt?: string | null;
  /** ISO timestamp print was approved for production; optional for legacy/ops records. */
  printApprovedAt?: string | null;
  /** ISO timestamp print handoff was submitted; optional for legacy/ops records. */
  printSubmittedAt?: string | null;
  /** ISO timestamp QA passed the order for customer proof/release; optional for legacy/ops records. */
  qaPassAt?: string | null;
  /** Current QA state for ops dashboards; optional for legacy/ops records. */
  qaStatus?: string | null;
  /** Manual intervention flag used by recovery dashboards; optional for legacy/ops records. */
  manualInterventionRequired?: boolean | null;
  /** Short QA/manual-review blocker reason; optional for legacy/ops records. */
  qaBlockedReason?: string | null;
  /** ISO timestamp a proof email/release was sent or manually overridden. Optional for legacy orders. */
  customerProofReleasedAt?: string | null;
  /** ISO timestamp the customer ticked the "I reviewed the full proof PDF"
   *  acknowledgment on /review. Required server-side before approveWholeBook. */
  proofReviewedAt?: string | null;
  /**
   * Identity of the exact proof artifact currently persisted at
   * `storyArtifactUrl`. All three move together, and a rendered-content
   * mutation clears them together with the acknowledgment.
   *
   * `proofSourceFingerprint` is the fingerprint of the page set the PDF was
   * rendered from; `proofVersion` names the immutable artifact.
   * `proofReviewedVersion` records WHICH revision the customer acknowledged, so
   * an acknowledgment of revision X can never approve revision Y.
   *
   * Nullable for backward compatibility with records written before this
   * existed; a null fingerprint or version fails closed at every gate.
   */
  proofSourceFingerprint?: string | null;
  proofVersion?: string | null;
  proofReviewedVersion?: string | null;
  /**
   * How this book's story pages are laid out/rendered. Explicit and durable:
   * new/regenerated proofs set it; absence marks an unmarked historical order
   * treated as legacy at read time (never rewritten). Modern books fail closed
   * on missing/invalid per-page layout metadata; legacy books do not.
   */
  layoutVersion?: LayoutVersion | null;
  printJobId?: string | null;
  printJobStatus?: string | null;
  /** Durable pre-POST fence. Once set, ordinary retry is forbidden until the
   * provider is reconciled because the first response may have been lost. */
  printSubmissionAttemptedAt?: string | null;
  printSubmissionProofVersion?: string | null;
  /** SC1: byte binding of the published proof revision. Written only by the
   * conditional commit that publishes proofVersion; absent and null both mean
   * unbound and fail closed. */
  proofArtifactBinding?: ProofArtifactBindingV1 | null;
  /** SC1: binding digest acknowledged together with proofReviewedVersion. */
  proofReviewedBindingDigest?: string | null;
  /** SC1: binding digest recorded in the whole-book approval commit. */
  wholeBookApprovedBindingDigest?: string | null;
  /** SC1: SHA-256 of the exact generated cover bytes (moves with printCoverMd5). */
  printCoverSha256?: string | null;
  /** SC1: digest of the frozen pre-fence evidence (moves with printSubmissionAttemptedAt).
   * Pre-fence evidence only; it is not a statement about later provider fetches. */
  printSubmissionEvidenceDigest?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  shippedAt?: string | null;
  deliveryExpectation: string;
  /** Per-page review state. Optional for backward compatibility with old orders. */
  reviewStatus?: ReviewStatus;
  /** Internal-only archival/disposition marker for stale smoke/test orders.
   *  This is deliberately separate from customer-facing order/payment state. */
  internalDisposition?: InternalOrderDisposition | null;
  internalDispositionNote?: string | null;
  internalDispositionAt?: string | null;
  pageArtifacts?: PageArtifact[];
  /** Private F&F/pilot checkout tracking captured from ?cohort= and ?invite=. */
  checkoutTracking?: CheckoutTracking | null;
  /** Bounded campaign attribution validated at checkout; absent on orders that
   *  carried none. Describes the visit, never the purchased book, so it is in
   *  no checkout identity, fingerprint, or contract digest. */
  checkoutAttribution?: AttributionState | null;
  /** Internal manual-queue + customer-status tracking for F&F/concierge orders.
   *  All additive + optional; legacy AND new orders default to null. Populated by
   *  ops tooling only — never by automated fulfillment. See lib/order-queue.ts. */
  manualQueueEnteredAt?: string | null;
  customerQueueStatus?: CustomerQueueStatus | null;
  lastQueueStatusUpdateAt?: string | null;
  /** Internal-only free-text note for ops; not shown to customers. */
  queueStatusNote?: string | null;
  /** Append-only audit log of review/approval events. Optional on legacy orders. */
  auditEvents?: ReviewAuditEvent[];
  /** Pre-print refund state. Set when admin issues a Stripe refund for an
   *  order that has not yet printed/shipped. Once set, no print operation
   *  may run on this order. */
  refundedAt?: string | null;
  refundReason?: string | null;
  /** Stripe refund id (re_...) when the refund was actually executed
   *  through the processor. Null on legacy orders or refunds that fell
   *  back to manual processing. */
  stripeRefundId?: string | null;
  /** Cumulative amount Stripe reports refunded for partial/full refund events. */
  stripeRefundedAmountCents?: number | null;
  /** Durable single-flight owner for an operator-triggered customer email. */
  emailResendClaimId?: string | null;
  emailResendClaimKind?: 'digital_delivery' | 'proof_ready' | 'shipped' | 'order_confirmation' | null;
  emailResendClaimArtifact?: string | null;
  emailResendClaimAt?: string | null;
  /** Durable receipt that the shipped lifecycle email was accepted by Resend. */
  shippedEmailSentAt?: string | null;
  /** Durable receipt that the initial paid-order confirmation was accepted. */
  confirmationEmailSentAt?: string | null;
  /** Immutable provider identity for the paid-order confirmation email.
   *
   *  Resend rejects reuse of an idempotency key whose request body has changed,
   *  so the sender and the key are one indivisible identity: sharing a key
   *  across a sender fallback makes the fallback permanently unrejectable, and
   *  splitting the key by sender makes a configuration change a second way to
   *  accept the same email. Both are chosen exactly once, inside the
   *  confirmation claim transaction, and are never rewritten automatically —
   *  not by a retry, not by a stale-claim takeover, not by an operator changing
   *  `HSB_EMAIL_FROM`. Moving them is a separately reviewed migration. */
  confirmationEmailFrom?: string | null;
  confirmationEmailIdempotencyKey?: string | null;
  /** Durable confirmation transition state (L-4). Additive and optional: a
   *  record written before this existed carries none, and is classified on
   *  first touch rather than assumed to be anything. */
  confirmationEmailState?: ConfirmationEmailState | null;
  /** RETIRED (L-4 Slice A3-3). The A1 inline envelope carried the six provider
   *  request fields on the public order record. A3 never writes it again: the
   *  frozen request lives in the dedicated private store and the record carries
   *  `confirmationEmailEnvelopeRef` instead. The declaration stays so a legacy
   *  or hand-edited record that still carries the field remains describable —
   *  `assertNoConfirmationRequestBytes` refuses such a record on every write
   *  path, and `scrubRetiredPrivateFields` deletes it on every read path. */
  confirmationEmailEnvelope?: ConfirmationEmailEnvelopeV1 | null;
  /** Non-PII pointer to the frozen envelope in the dedicated private store
   *  (L-4 Slice A3-3). Integrity metadata, a non-secret provider binding label
   *  and the store key — never request bytes, never the idempotency key, never
   *  a URL or a token. Validated on every public-store write. */
  confirmationEmailEnvelopeRef?: ConfirmationEmailEnvelopeRefV1 | null;
  /** WRITE-ONCE. The earliest instant any dispatch intent was durably recorded
   *  for this order. Never cleared by a release, a receipt, a takeover, a
   *  purge, or a reconciliation; the only legal write is null -> instant. */
  confirmationEmailFirstDispatchIntentAt?: string | null;
  /** Identity of the attempt that currently holds dispatch intent. */
  confirmationEmailAttemptId?: string | null;
  /** Local wall-clock ceiling for the attempt holding dispatch intent. */
  confirmationEmailDispatchDeadlineAt?: string | null;
  /** Provider acceptance evidence. */
  confirmationEmailProviderMessageId?: string | null;
  confirmationEmailAcceptedAt?: string | null;
  /** Bounded append-only attempt history; see the attempt-history cap. */
  confirmationEmailAttempts?: readonly ConfirmationEmailAttemptRecord[] | null;
  /** Set only while the record is held for reconciliation. */
  confirmationEmailHoldReason?: ConfirmationEmailHoldReason | null;
  // HISTORY_FOUNDATION_ADDITIVE_START_FIELDS
  /** History R2: once present, canonical-JSON equal forever. No producer yet. */
  confirmationEmailRequestBinding?: Readonly<Record<string, unknown>> | null;
  /** History R3: append-only fact ledger (prefix extension, cap 32). No producer yet. */
  confirmationEmailDispatchLedger?: ReadonlyArray<Readonly<Record<string, unknown>>> | null;
  // HISTORY_FOUNDATION_ADDITIVE_END_FIELDS
  /** Retention legal hold on the frozen envelope (L-4 Slice A3-7). DECLARED
   *  ONLY: nothing writes it and no write path validates it until owner
   *  decision OD-3 settles who may set it. While present — any value, past or
   *  future — the inert retention planner refuses purge. */
  confirmationEmailRetentionHoldUntil?: string | null;
  /** Durable pre-provider refund fence and reconciliation identity. */
  refundClaimId?: string | null;
  refundClaimAt?: string | null;
  refundPaymentIntent?: string | null;
  /** Optional digital-to-print upgrade state. Admin/internal-only until a
   *  customer explicitly pays a separate upgrade checkout; never by itself
   *  releases a proof or submits a print job. */
  printUpgradeStatus?: PrintUpgradeStatus | null;
  printUpgradeSourceFormat?: BookFormat | null;
  printUpgradeTargetFormat?: BookFormat | null;
  printUpgradeAmountCents?: number | null;
  printUpgradeStripeSessionId?: string | null;
  printUpgradePaidAt?: string | null;
  printUpgradeOfferedAt?: string | null;
  printUpgradePrintProvider?: 'rpi' | 'lulu' | string | null;
  // PRINT_COMMERCE_ADDITIVE_START_FIELDS
  /** Customer-facing at-cost digital-to-print upgrade (see
   *  print-upgrade-offer.ts / print-upgrade-quote.ts / print-upgrade-checkout.ts).
   *  All additive and optional. The offer carries only a token HASH; quotes are
   *  bounded and bound to the offer; the lock is the exact price the open
   *  Stripe Checkout Session was created for and the only amount the webhook
   *  may settle against. None of these release a proof or submit a print job. */
  printUpgradeOffer?: PrintUpgradeOfferV1 | null;
  printUpgradeQuotes?: PrintUpgradeQuoteV1[] | null;
  printUpgradeLock?: PrintUpgradeLockV1 | null;
  /** Settled print purchases remain distinct from the original story order. */
  printCopyPurchases?: PrintCopyPurchaseV1[] | null;
  // PRINT_COMMERCE_ADDITIVE_END_FIELDS
  createdAt: string;
  updatedAt: string;
}

// PRINT_COMMERCE_ADDITIVE_START_TYPES
/** One-use, order-bound, expiring customer chooser capability. */
export interface PrintUpgradeOfferV1 {
  version: 1;
  offerId: string;
  purchaseKind: 'upgrade' | 'extra_copy';
  /** SHA-256 hex of the bearer token. The token itself is never stored. */
  tokenHash: string;
  issuedAt: string;
  expiresAt: string;
  /** Set exactly once, by the settlement that consumed the offer. */
  consumedAt?: string | null;
  revokedAt?: string | null;
  revokedReason?: string | null;
  /** Operator-verified approved digital content this offer prints from. */
  approvedSource: { sha256: string; pageCount: number; label: string | null };
  /** If the order has a native proof revision, changing it invalidates this offer. */
  approvedProofVersion: string | null;
  approvedProofAt: string | null;
  /** Interior page counts the provider is quoted for, per target format. */
  quotePageCounts: { classic: number; premium: number };
  provider: 'lulu';
}

/** A provider cost quote for one target format and one destination. */
export interface PrintUpgradeQuoteV1 {
  version: 1;
  quoteId: string;
  quantity: number;
  offerId: string;
  targetFormat: Extract<BookFormat, 'classic' | 'premium'>;
  provider: 'lulu';
  podPackageId: string;
  shippingLevel: string;
  pageCount: number;
  currency: 'usd';
  /** Exact provider-derived components in integer cents. */
  printCents: number;
  shippingCents: number;
  fulfillmentCents: number;
  taxCents: number;
  totalCents: number;
  /** Operator-verified delivery window; absent blocks payable checkout. */
  estimatedDeliveryStart: string | null;
  estimatedDeliveryEnd: string | null;
  /** Destination the provider priced; shipped to exactly this address. */
  shippingAddress: ShippingAddress & { name: string };
  issuedAt: string;
  expiresAt: string;
}

/** The price-locked binding between one quote and one Stripe Checkout Session. */
export interface PrintUpgradeLockV1 {
  version: 1;
  quoteId: string;
  purchaseKind: 'upgrade' | 'extra_copy';
  quantity: number;
  approvedSourceSha256: string;
  offerId: string;
  targetFormat: Extract<BookFormat, 'classic' | 'premium'>;
  /** The ONLY amount the webhook may settle this upgrade against. */
  totalCents: number;
  currency: 'usd';
  /** `provisioning` = provider create entered, not yet bound; `open` = payable;
   *  `expired` = Session expired unpaid; `paid` = settled by the signed webhook. */
  status: 'provisioning' | 'open' | 'expired' | 'paid';
  /** Null only while provisioning. */
  stripeSessionId: string | null;
  checkoutUrl: string | null;
  /** Provider-side idempotency key used to create (or re-create) the Session. */
  idempotencyKey: string;
  recipientName: string;
  openedAt: string;
  /** Local expiry mirrored into the Session's `expires_at`. */
  expiresAt: string;
  paidAt?: string | null;
  stripePaymentIntentId?: string | null;
  /** Session ids earlier locks on this offer superseded after expiring unpaid. */
  supersededStripeSessionIds?: string[] | null;
}

export interface PrintCopyPurchaseV1 {
  version: 1;
  kind: 'upgrade' | 'extra_copy';
  offerId: string;
  quoteId: string;
  approvedSourceSha256: string;
  approvedProofVersion: string | null;
  approvedProofAt: string | null;
  targetFormat: Extract<BookFormat, 'classic' | 'premium'>;
  quantity: number;
  totalCents: number;
  currency: 'usd';
  stripeSessionId: string;
  stripePaymentIntentId: string | null;
  shippingAddress: ShippingAddress & { name: string };
  estimatedDeliveryStart: string;
  estimatedDeliveryEnd: string;
  paidAt: string;
  printJobId: string | null;
  printStatus: 'awaiting_files' | 'ready_for_print' | 'submitted' | 'shipped';
}
/**
 * Delivery contact (2026-10-29). Declaration-merged onto `ShippingAddress`
 * so the frozen base declaration above stays byte-identical. Both fields are
 * collected by Stripe hosted Checkout for standard print formats and copied
 * here by the signed webhook; `null` means never collected — nothing
 * downstream invents them, and print release refuses until an operator
 * records the contact.
 */
export interface ShippingAddress {
  /** Recipient name as Stripe collected it with the address. */
  name?: string | null;
  /** Delivery phone (E.164 when Stripe supplied it). Required by the print provider. */
  phone?: string | null;
}
// PRINT_COMMERCE_ADDITIVE_END_TYPES

export type PrintUpgradeStatus =
  | 'pending'
  | 'cancelled'
  | 'offered'
  | 'checkout_open'
  | 'paid'
  | 'proof_required'
  | 'print_pending'
  | 'declined'
  | 'expired';

export type FamilyCharacterRole =
  | 'co-hero'
  | 'dad'
  | 'mom'
  | 'parent'
  | 'sibling'
  | 'grandparent'
  | 'pet'
  | 'whole-family'
  | 'other';

export type CharacterLikenessIntent = 'reference' | 'storybook';
export type CharacterMustInclude =
  | 'glasses'
  | 'hearing-aid'
  | 'wheelchair'
  | 'head-covering'
  | 'braces'
  | 'custom-detail';

export interface FamilyCharacterInput {
  role?: FamilyCharacterRole | string | null;
  name?: string | null;
  relationshipLabel?: string | null;
  pronouns?: string | null;
  notes?: string | null;
  isGiftRecipient?: boolean | null;
  appearsInStory?: boolean | null;
  photoFileName?: string | null;
  photoBlobPath?: string | null;
  photoBlobUrl?: string | null;
  likenessIntent?: CharacterLikenessIntent | string | null;
  mustInclude?: CharacterMustInclude[] | string[] | null;
  mustIncludeOther?: string | null;
  /** Phase-A photo-assignment MVP: who to use from a multi-person photo. */
  focusPersonLabel?: string | null;
  /** Where that person sits in the photo, e.g. "center", "top-left". */
  cropHint?: string | null;
  /** Exact private intake tuple entry; never reinterpret pathname as a URL. */
  checkoutIntakeMedia?: FinalizedSelectionEntry | null;
}

export interface FamilyCharacter {
  role: FamilyCharacterRole;
  name: string;
  relationshipLabel: string;
  pronouns: string;
  notes: string;
  isGiftRecipient: boolean;
  appearsInStory: boolean;
  photoFileName: string | null;
  photoBlobPath: string | null;
  photoBlobUrl: string | null;
  likenessIntent: CharacterLikenessIntent;
  mustInclude: CharacterMustInclude[];
  mustIncludeOther: string;
  focusPersonLabel: string | null;
  cropHint: string | null;
  /** Exact private intake tuple entry; never reinterpret pathname as a URL. */
  checkoutIntakeMedia?: FinalizedSelectionEntry | null;
}

export function isPrintFormat(bookFormat: string): boolean {
  return bookFormat === 'classic' || bookFormat === 'premium';
}

/**
 * Single source of truth for the number of REAL illustrated story pages
 * a given book format gets (Plan slice 1 — print redesign).
 *
 * Distinct from `getMinimumTotalPages` in pdf-builder.ts: that one is
 * the Lulu-required interior minimum (story + filler + cover/back).
 * This helper is the *story-content* length the story generator and any
 * downstream renderer should target. Filler/keepsake logic is unaffected
 * for now — later slices will retire it.
 *
 *   digital  -> 24
 *   classic  -> 24
 *   premium  -> 32
 */
export function getStoryPageCount(bookFormat: string): number {
  if (bookFormat === 'digital') return 24;
  if (bookFormat === 'classic') return 24;
  if (bookFormat === 'premium') return 32;
  return 6;
}

const FAMILY_CHARACTER_MAX_COUNT = 4;
const FAMILY_CHARACTER_MAX_FIELD = 80;
const FAMILY_CHARACTER_MAX_NOTES = 180;
const FAMILY_CHARACTER_ROLES = new Set<FamilyCharacterRole>([
  'co-hero',
  'dad',
  'mom',
  'parent',
  'sibling',
  'grandparent',
  'pet',
  'whole-family',
  'other',
]);
const CHARACTER_MUST_INCLUDE = new Set<CharacterMustInclude>([
  'glasses',
  'hearing-aid',
  'wheelchair',
  'head-covering',
  'braces',
  'custom-detail',
]);

function sanitizeMustInclude(value: unknown): CharacterMustInclude[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((item) => cleanShortText(item, 40).toLowerCase())
        .filter((item): item is CharacterMustInclude =>
          CHARACTER_MUST_INCLUDE.has(item as CharacterMustInclude),
        ),
    ),
  ).slice(0, CHARACTER_MUST_INCLUDE.size);
}

function cleanShortText(value: unknown, max = FAMILY_CHARACTER_MAX_FIELD): string {
  return String(value ?? '')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function normalizeFamilyRole(role: unknown): FamilyCharacterRole {
  const value = cleanShortText(role).toLowerCase();
  return FAMILY_CHARACTER_ROLES.has(value as FamilyCharacterRole)
    ? (value as FamilyCharacterRole)
    : 'other';
}

function parseFamilyCharacters(input: OrderInput['familyCharacters']): FamilyCharacterInput[] {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (typeof input !== 'string') return [];
  try {
    const parsed = JSON.parse(input);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function sanitizeFamilyCharacters(input: OrderInput['familyCharacters']): FamilyCharacter[] {
  return parseFamilyCharacters(input)
    .slice(0, FAMILY_CHARACTER_MAX_COUNT)
    .map((character) => {
      const role = normalizeFamilyRole(character?.role);
      const name = cleanShortText(character?.name);
      const relationshipLabel =
        cleanShortText(character?.relationshipLabel) ||
        (role === 'whole-family' ? 'whole family' : role);
      const notes = cleanShortText(character?.notes, FAMILY_CHARACTER_MAX_NOTES);
      const pronouns = cleanShortText(character?.pronouns, 32);
      const photoFileName = cleanShortText(character?.photoFileName, 120) || null;
      const photoBlobPath = cleanShortText(character?.photoBlobPath, 500) || null;
      const photoBlobUrl = cleanShortText(character?.photoBlobUrl, 500) || null;
      const likenessIntent: CharacterLikenessIntent =
        photoFileName || photoBlobPath || photoBlobUrl ? 'reference' : 'storybook';
      return {
        role,
        name,
        relationshipLabel,
        pronouns,
        notes,
        isGiftRecipient: Boolean(character?.isGiftRecipient),
        appearsInStory: character?.appearsInStory === false ? false : true,
        photoFileName,
        photoBlobPath,
        photoBlobUrl,
        likenessIntent,
        mustInclude: sanitizeMustInclude(character?.mustInclude),
        mustIncludeOther: cleanShortText(character?.mustIncludeOther, 80),
        focusPersonLabel: cleanShortText(character?.focusPersonLabel, 120) || null,
        cropHint: cleanShortText(character?.cropHint, 40) || null,
      };
    })
    .filter((character) =>
      Boolean(character.name || character.relationshipLabel || character.notes),
    );
}

export const PAGE_REVIEW_NOTES_MAX_LENGTH = 500;

export interface PageReviewPatch {
  targetedRegenNeeded?: boolean;
  reviewerNotes?: string | null;
}

export type ApplyPageReviewPatchResult =
  | { ok: true; order: OrderRecord; page: PageArtifact }
  | { ok: false; status: number; error: string };

/**
 * Pure: apply an internal-only review patch (targetedRegenNeeded /
 * reviewerNotes) to a single page on an OrderRecord and return a NEW
 * OrderRecord with the updated page. Bumps `updatedAt` on the order
 * and `reviewedAt` on the page whenever any field actually changes.
 *
 * Caller is responsible for persistence. Pure so it's trivially
 * testable without I/O.
 */
export function applyPageReviewPatch(
  order: OrderRecord,
  pageIndex: number,
  patch: PageReviewPatch,
  now: string,
): ApplyPageReviewPatchResult {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    return { ok: false, status: 400, error: 'pageIndex must be a non-negative integer' };
  }
  const artifacts = order.pageArtifacts ?? [];
  const idx = artifacts.findIndex((p) => p.pageIndex === pageIndex);
  if (idx === -1) {
    return { ok: false, status: 404, error: `no page artifact at index ${pageIndex}` };
  }

  const current = artifacts[idx];
  const next: PageArtifact = { ...current };
  let changed = false;

  if (Object.prototype.hasOwnProperty.call(patch, 'targetedRegenNeeded')) {
    const flag = Boolean(patch.targetedRegenNeeded);
    if (Boolean(current.targetedRegenNeeded) !== flag) {
      next.targetedRegenNeeded = flag;
      changed = true;
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'reviewerNotes')) {
    const raw = patch.reviewerNotes;
    const normalized =
      raw === null || raw === undefined
        ? null
        : String(raw).trim().slice(0, PAGE_REVIEW_NOTES_MAX_LENGTH);
    const currentValue = current.reviewerNotes ?? null;
    const nextValue = normalized && normalized.length > 0 ? normalized : null;
    if (currentValue !== nextValue) {
      next.reviewerNotes = nextValue;
      changed = true;
    }
  }

  if (!changed) {
    return { ok: true, order, page: current };
  }

  next.reviewedAt = now;
  const nextArtifacts = [...artifacts];
  nextArtifacts[idx] = next;
  const nextOrder: OrderRecord = {
    ...order,
    pageArtifacts: nextArtifacts,
    updatedAt: now,
  };
  return { ok: true, order: nextOrder, page: next };
}

interface CreateOrderOptions {
  now?: string;
  id?: string;
  /**
   * Fulfillment routing intent, supplied by the creating WORKFLOW (not the
   * customer form). Pass-through only: when omitted the order's fulfillmentMode
   * stays undefined and fails closed. Current authorized creation workflows
   * explicitly pass `manual_hold`; any future `auto` workflow requires a
   * separate product/policy decision.
   */
  fulfillmentMode?: FulfillmentMode;
}

const FORMAT_META: Record<BookFormat, { label: string; priceCents: number }> = {
  digital: { label: 'Digital proof', priceCents: 1900 },
  classic: { label: 'Classic softcover', priceCents: 3900 },
  premium: { label: 'Premium hardcover', priceCents: 6400 },
};

export function getBookFormatMeta(bookFormat: BookFormat): { label: string; priceCents: number } {
  return FORMAT_META[bookFormat];
}

/**
 * Vercel Blob access mode for order JSON + photo writes/reads.
 *
 * Defaults to `'public'` because that's how the production store is provisioned
 * (the prod token rejects `private` writes with `BlobError: Cannot use private
 * access on a public store`). Override with `HSB_BLOB_ACCESS_MODE=private`
 * once a private store is provisioned.
 *
 * Privacy note: when access is `public`, the blob URLs are unguessable
 * (orderId is a 16-char random hex; photo path is `orders/<id>/photo-...`)
 * but not authenticated. Treat URLs as bearer credentials — log them only
 * where appropriate. Do not embed them in public surfaces.
 */
export type BlobAccessMode = 'public' | 'private';
export function getBlobAccessMode(): BlobAccessMode {
  const env = process.env.HSB_BLOB_ACCESS_MODE;
  if (env === 'private') return 'private';
  if (env === 'public') return 'public';
  return 'public';
}

/**
 * Sanitize a Blob-related error message before persisting/logging it.
 *
 * Belt-and-suspenders against accidentally surfacing a token value in an
 * error string. `@vercel/blob` does not normally echo the token, but the
 * underlying `fetch` Response.statusText is operator-visible and we
 * persist parts of error messages into order records via
 * fulfillmentLastError. Strip anything that looks like a token before it
 * leaves this module.
 */
function sanitizeBlobErrorMessage(message: string): string {
  return message
    .replace(/(vercel_blob_rw|rw_)[A-Za-z0-9_-]{8,}/gi, '$1[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|key)=)[^\s&]+/gi, '$1[redacted]')
    .slice(0, 500);
}

/**
 * Read the text body of a single Blob.
 *
 * Strategy when `getBlobAccessMode() === 'public'`:
 *   1. If a public URL is available, try the unauthenticated `fetch` first
 *      (no SDK overhead, no list call).
 *   2. If that returns 404, the blob is genuinely absent — return null.
 *   3. If it returns ANY other non-OK status (notably 403, which the
 *      2026-05-15 Rex proof rerun hit mid-fulfillment) AND we have a
 *      blob token, fall back to the authenticated SDK `get()`. Vercel
 *      Blob's public-read can throttle / cache-miss / 403 transiently,
 *      and order-JSON reads must not fail in that window when we have
 *      a token that authoritatively can read the object.
 *   4. If `get()` itself fails or there is no token to retry with,
 *      surface a sanitized error so callers can decide (production
 *      callers re-throw; dev callers may fall back to filesystem).
 *
 * Private-access mode goes straight to the SDK `get()` as before.
 *
 * This function never logs the token.
 */
export async function readBlobText(input: {
  pathname: string;
  url?: string | null;
  token: string;
}): Promise<string | null> {
  const access = getBlobAccessMode();

  if (access === 'public') {
    const url = input.url;
    let publicFetchError: { status: number; statusText: string } | null = null;
    if (url) {
      const bust = `ts=${Date.now()}`;
      const separator = url.includes('?') ? '&' : '?';
      const response = await fetch(`${url}${separator}${bust}`, { cache: 'no-store' });
      if (response.status === 404) return null;
      if (response.ok) {
        return await response.text();
      }
      publicFetchError = { status: response.status, statusText: response.statusText };
    }

    // Authenticated fallback: the public URL is unavailable, throttled, or
    // permission-denied. Use the SDK with the token. This is the path the
    // Rex 2026-05-15 rerun needed — the public blob returned 403 mid-run
    // even though the token-authenticated read would have worked.
    if (input.token) {
      try {
        const result = await get(input.pathname, {
          access: 'public',
          token: input.token,
          useCache: false,
        });
        if (!result || !result.stream) {
          // SDK returned no object — treat as 404 absence.
          return null;
        }
        return await new Response(result.stream).text();
      } catch (err) {
        const sdkMsg = err instanceof Error ? err.message : String(err);
        const sanitized = sanitizeBlobErrorMessage(sdkMsg);
        if (publicFetchError) {
          throw new Error(
            `Blob read failed: public fetch ${publicFetchError.status} ${publicFetchError.statusText.trim()}, authenticated fallback also failed: ${sanitized}`.trim(),
          );
        }
        throw new Error(`Authenticated blob fetch failed: ${sanitized}`.trim());
      }
    }

    // No token to retry with — surface the original public-fetch error.
    if (publicFetchError) {
      throw new Error(
        `Public blob fetch failed: ${publicFetchError.status} ${publicFetchError.statusText}`.trim(),
      );
    }
    return null;
  }

  // Private-access path: always SDK with token.
  try {
    const result = await get(input.pathname, {
      access,
      token: input.token,
      useCache: false,
    });
    if (!result || !result.stream) {
      return null;
    }
    return await new Response(result.stream).text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Private blob fetch failed: ${sanitizeBlobErrorMessage(msg)}`.trim());
  }
}

function normalizeFormat(bookFormat: string): BookFormat {
  if (bookFormat === 'digital' || bookFormat === 'classic' || bookFormat === 'premium') {
    return bookFormat;
  }

  return 'classic';
}

export function buildDeliveryExpectation(bookFormat: string): string {
  const format = normalizeFormat(bookFormat);

  if (format === 'digital') {
    return `Digital proof ${PROOF_TURNAROUND_PHRASE}; the full high-resolution PDF comes with it, and you approve when it is right.`;
  }

  if (format === 'premium') {
    return `Digital proof ${PROOF_TURNAROUND_PHRASE}. ${PRINT_TIMING_AFTER_APPROVAL} Free US shipping is included.`;
  }

  return `Digital proof ${PROOF_TURNAROUND_PHRASE}. ${PRINT_TIMING_AFTER_APPROVAL} Free US shipping is included.`;
}

/**
 * Digital delivery expectations this codebase has persisted onto order records
 * and no longer tells the truth about. Both are proven from the history of
 * `buildDeliveryExpectation` in this file:
 *
 *   - "…final PDF delivered after approval." — 21 commits. False: the digital
 *     path emails the PDF once the build completes, before approval.
 *   - "PDF by email in ~15 minutes" — 15 commits. False: a minutes-scale SLA
 *     that no longer reflects the queue and was never re-approved.
 *
 * `PROOF_TURNAROUND_WINDOW` has only ever been "2–3 business days", so the
 * templated and literal forms of the first string resolve identically and this
 * set is exhaustive for the digital branch.
 */
const DEPRECATED_DIGITAL_EXPECTATIONS: ReadonlySet<string> = new Set([
  'Digital proof usually ready in 2–3 business days; final PDF delivered after approval.',
  'PDF by email in ~15 minutes',
]);

/**
 * Read-time normalization for `order.deliveryExpectation`.
 *
 * Old records keep their stored bytes — nothing here writes, and there is no
 * backfill — but a customer-rendered surface must not repeat a promise we now
 * know is false. Only the exact deprecated digital strings above are replaced;
 * every current value, every print-format value, and anything unrecognized is
 * passed through untouched. A missing or non-string value yields '' so a
 * surface renders nothing rather than inventing an expectation.
 *
 * Use this on customer-rendered paths only (status page, customer order route,
 * confirmation email). Internal diagnostics and audit exports keep raw bytes.
 */
export function renderDeliveryExpectation(stored: string | null | undefined): string {
  if (typeof stored !== 'string') return '';
  if (DEPRECATED_DIGITAL_EXPECTATIONS.has(stored.trim())) return buildDeliveryExpectation('digital');
  return stored;
}

export function createOrderRecord(input: OrderInput, options: CreateOrderOptions = {}): OrderRecord {
  const format = normalizeFormat(input.bookFormat);
  const meta = FORMAT_META[format];
  const now = options.now ?? new Date().toISOString();

  // Fully-custom hero contract (backward compatible). childName stays the
  // authoritative legacy field: derive it from heroName only when a caller
  // sends the new shape without childName, and always keep heroName populated
  // (defaulting to childName) so downstream code can read either.
  const heroNameInput = (input.heroName ?? '').trim();
  const childNameInput = (input.childName ?? '').trim();
  const resolvedChildName = childNameInput || heroNameInput;
  const resolvedHeroName = heroNameInput || childNameInput;
  const heroType = (input.heroType ?? '').trim() || 'child';

  return {
    id: options.id ?? `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    childName: resolvedChildName,
    heroName: resolvedHeroName || null,
    heroType,
    heroAgeOrStage: input.heroAgeOrStage?.trim() || null,
    recipientName: input.recipientName?.trim() || null,
    recipientRelationship: input.recipientRelationship?.trim() || null,
    storyPerspective: input.storyPerspective?.trim() || null,
    heroPhotoFocusLabel: input.heroPhotoFocusLabel?.trim() || null,
    heroPhotoCropHint: input.heroPhotoCropHint?.trim() || null,
    childAge: input.childAge?.trim() || '',
    childPronouns: input.childPronouns?.trim() === 'he/him' || input.childPronouns?.trim() === 'she/her' || input.childPronouns?.trim() === 'they/them'
      ? input.childPronouns.trim() as 'he/him' | 'she/her' | 'they/them'
      : '',
    theme: input.theme?.trim() || '',
    lesson: input.lesson?.trim() || '',
    occasion: input.occasion?.trim() || '',
    giftMessage: input.giftMessage?.trim() || '',
    characterNotes: input.characterNotes?.trim() || '',
    customStoryText: input.customStoryText?.trim().slice(0, 1200) || '',
    familyCharacters: sanitizeFamilyCharacters(input.familyCharacters),
    appearanceOptions: input.appearanceOptions?.trim() || '',
    bookFormat: format,
    formatLabel: meta.label,
    priceCents: meta.priceCents,
    email: input.email.trim().toLowerCase(),
    photoFileName: input.photoFileName?.trim() || null,
    photoBlobPath: input.photoBlobPath?.trim() || null,
    photoBlobUrl: input.photoBlobUrl?.trim() || null,
    voiceBlobPath: input.voiceBlobPath?.trim() || null,
    voiceBlobUrl: input.voiceBlobUrl?.trim() || null,
    voiceConsentAt: input.voiceConsentAt?.trim() || null,
    voiceSource:
      input.voiceSource === 'recorded' || input.voiceSource === 'uploaded'
        ? input.voiceSource
        : null,
    documentBlobPath: input.documentBlobPath?.trim() || null,
    documentBlobUrl: input.documentBlobUrl?.trim() || null,
    documentConsentAt: input.documentConsentAt?.trim() || null,
    documentSource: input.documentSource === 'uploaded' ? 'uploaded' : null,
    // Transcription is produced after createOrderRecord (post voice-upload),
    // so this is normally null here and set later in the persist call. We
    // still pass it through when supplied so the field round-trips cleanly.
    voiceTranscript: input.voiceTranscript ?? null,
    customStoryBrief: input.customStoryBrief ?? null,
    customStoryValidation: input.customStoryValidation ?? null,
    checkoutTracking: input.checkoutTracking ?? null,
    // Only present when checkout carried a validated state, so every other
    // record keeps its exact pre-existing shape.
    ...(input.checkoutAttribution ? { checkoutAttribution: input.checkoutAttribution } : {}),
    // Internal queue/status tracking starts empty; ops tooling populates it later.
    manualQueueEnteredAt: null,
    customerQueueStatus: null,
    lastQueueStatusUpdateAt: null,
    queueStatusNote: null,
    status: 'order_received',
    paymentStatus: 'pending',
    // Explicit workflow intent only; no default. Undefined ⇒ fail closed.
    ...(options.fulfillmentMode ? { fulfillmentMode: options.fulfillmentMode } : {}),
    stripeSessionId: null,
    shippingAddress: null,
    deliveryExpectation: buildDeliveryExpectation(format),
    createdAt: now,
    updatedAt: now,
  };
}

function getBlobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN;
}

// ── Blob namespace isolation ─────────────────────────────────────────────────
//
// Moved to ./blob-namespace.ts so subsystems that must not import this module
// (checkout intake, the checkout abuse guard) can share the SAME primitive
// rather than reimplementing it. Re-exported here because every existing
// caller imports it from `orders.ts`.
// Imported (not just re-exported) because this module calls it internally: a
// bare `export ... from` does not bind the name in this scope.
export { BlobNamespaceError, getBlobNamespace, withBlobNamespace };

/**
 * Custom error thrown when an order cannot be durably persisted in a
 * production-like environment. Callers (notably /api/order) MUST treat this
 * as fatal and abort BEFORE creating a Stripe Checkout Session — otherwise
 * the customer pays for an order the system cannot find later.
 */
export class OrderPersistenceError extends Error {
  readonly orderId: string;
  readonly cause?: unknown;
  constructor(orderId: string, message: string, cause?: unknown) {
    super(message);
    this.name = 'OrderPersistenceError';
    this.orderId = orderId;
    this.cause = cause;
  }
}

/**
 * Production-like = any environment where ephemeral tmpfs is unsafe for order
 * persistence: Vercel (always), explicit production NODE_ENV, or an explicit
 * opt-in via HSB_REQUIRE_DURABLE_PERSISTENCE.
 *
 * Tests can opt out by setting HSB_REQUIRE_DURABLE_PERSISTENCE=false.
 */
export function requiresDurablePersistence(): boolean {
  if (process.env.HSB_REQUIRE_DURABLE_PERSISTENCE === 'true') return true;
  if (process.env.HSB_REQUIRE_DURABLE_PERSISTENCE === 'false') return false;
  if (process.env.VERCEL) return true;
  if (process.env.NODE_ENV === 'production') return true;
  return false;
}

function getOrderStoreDir() {
  // Explicit override always wins (used by tests and the recovery script).
  if (process.env.HSB_ORDER_STORE_DIR) return process.env.HSB_ORDER_STORE_DIR;
  // Vercel still needs a writable scratch dir for the tiny number of legitimate
  // local-only call sites (e.g., the recovery script running during a one-off
  // job). Live persistence MUST go through blob — see persistOrder().
  // Static paths only. Dynamic FS roots (os.tmpdir(), process.cwd()) made
  // Turbopack's NFT pull the whole project into every function bundle and
  // exceed Vercel's deploy upload limit. On Vercel/Linux os.tmpdir() is always
  // '/tmp'; for local dev a relative path resolves against CWD at call time.
  if (process.env.VERCEL) return '/tmp/hsb/orders';
  return '.data/orders';
}

function getOrderBlobPath(orderId: string) {
  return withBlobNamespace(`orders/${orderId}.json`);
}

/**
 * Prefix used by listOrders/getOrder for blob list calls. Honors namespace
 * isolation, so a Preview deployment listing "orders/" actually lists
 * "preview/orders/" — guaranteeing Preview cannot see Production records.
 */
function getOrdersListPrefix() {
  return withBlobNamespace('orders/');
}

/**
 * Resolve the customer photo URL the FAL image-edit provider should fetch.
 *
 * Resolution order (first match wins):
 *   1. order.photoBlobUrl — the absolute URL Vercel Blob returned at upload
 *      time. Set on every order created after this field landed; durable.
 *   2. order.photoBlobPath if it is already an absolute URL (recovery flows
 *      sometimes store a full URL there).
 *   3. Reconstruct from process.env.HSB_PUBLIC_BLOB_BASE + photoBlobPath
 *      (legacy path for orders persisted before photoBlobUrl was added).
 *   4. Otherwise null — the orchestrator decides whether this is an explicit
 *      storybook lane or a missing-reference failure from persisted order intent.
 *
 * Returning null is by design: it signals "we cannot photo-condition this
 * order safely" rather than fabricating a URL the FAL provider would 404 on.
 */
export function getOrderPhotoUrl(
  order: Pick<OrderRecord, 'photoBlobPath' | 'photoBlobUrl'>,
): string | null {
  // 1. Persisted absolute URL — the durable, env-independent path.
  const persistedUrl = order.photoBlobUrl?.trim();
  if (persistedUrl) return persistedUrl;

  const blobPath = order.photoBlobPath?.trim();
  if (!blobPath) return null;

  // 2. photoBlobPath itself is absolute (recovery flows).
  if (/^https?:\/\//i.test(blobPath)) return blobPath;

  // 3. Legacy reconstruction via env override.
  const explicit = process.env.HSB_PUBLIC_BLOB_BASE?.replace(/\/$/, '');
  if (explicit) return `${explicit}/${blobPath}`;

  // 4. No way to resolve — caller must consult orderRequiresReferenceImage.
  return null;
}

/** True when the persisted order contract says customer-photo conditioning is required. */
export function orderRequiresReferenceImage(
  order: Pick<OrderRecord, 'photoFileName' | 'photoBlobPath' | 'photoBlobUrl'>,
): boolean {
  return Boolean(
    order.photoFileName?.trim() ||
      order.photoBlobPath?.trim() ||
      order.photoBlobUrl?.trim(),
  );
}

/**
 * Result of uploadOrderPhoto. The `url` is the absolute, fetchable Vercel
 * Blob URL — persist it on OrderRecord.photoBlobUrl so downstream code
 * (FAL image-edit) does not need HSB_PUBLIC_BLOB_BASE to reconstruct it.
 */
export interface UploadedPhotoRef {
  pathname: string;
  url: string;
}

/** Maximum accepted size for an attached child-voice note, in bytes (15 MB). */
export const MAX_VOICE_BYTES = STORY_MEDIA_MAX_BYTES.audio;

/** Result of uploadOrderVoice. Mirrors UploadedPhotoRef. */
export interface UploadedVoiceRef {
  pathname: string;
  url: string;
}

/** Derive only an allowlisted extension; the original name is never persisted. */
export function documentExtensionForFile(file: Pick<File, 'type' | 'name'>): 'txt' | 'pdf' | 'doc' | 'docx' {
  const classification = classifyStoryAttachment(file);
  if (classification.kind === 'document') {
    return classification.extension as 'txt' | 'pdf' | 'doc' | 'docx';
  }
  throw new Error('Unsupported or contradictory customer document type');
}

/**
 * Resolve the credential customer story media must be written with.
 *
 * Story media lives in its OWN private Blob store, addressed by an explicit
 * `HSB_PRIVATE_READ_WRITE_TOKEN`. It is NOT the ambient order/photo store and
 * NOT governed by `HSB_BLOB_ACCESS_MODE`: that global also governs order JSON
 * and hero photos, and the Production order store is public and rejects a
 * private write. See `./story-media-store.ts`.
 *
 * Throws before any SDK call when the private credential is missing or names
 * the same store as the public one — so a misconfiguration fails checkout
 * closed BEFORE Stripe rather than putting consented child audio in a public
 * store. The message never contains a token value.
 */
export function assertPrivateStorySourceStorage(
  orderId: string,
): { access: 'private'; token: string } {
  const token = storyMediaPrivateToken();
  if (!token) {
    throw new OrderPersistenceError(
      orderId,
      `Private Blob storage is required for customer voice notes and story documents: ${storyMediaPrivateTokenProblem()}`,
    );
  }
  return { access: 'private', token };
}

export async function uploadOrderVoice(
  orderId: string,
  file: File,
  checkoutLeaseId?: string,
): Promise<UploadedVoiceRef | null> {
  const classification = classifyStoryAttachment(file);
  if (classification.kind !== 'audio') {
    throw new OrderPersistenceError(orderId, 'Unsupported or contradictory customer voice upload type');
  }
  if (typeof file.arrayBuffer !== 'function') {
    return null;
  }

  // Local dev with no private story-media store: explicit, expected behavior.
  // Production-like envs fall through to the assertion below, which throws.
  if (!storyMediaPrivateToken() && !requiresDurablePersistence()) {
    return null;
  }

  const { access, token } = assertPrivateStorySourceStorage(orderId);

  // Never derive durable identifiers from the caller-controlled filename.
  const assetId = crypto.randomBytes(12).toString('base64url');
  const scope = checkoutMediaScope(checkoutLeaseId);
  const pathname = withBlobNamespace(`orders/${orderId}/${scope}voice-${assetId}.${classification.extension}`);
  const buffer = Buffer.from(await file.arrayBuffer());

  try {
    const blob = await put(pathname, buffer, {
      access,
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: classification.mimeType,
      token,
    });
    return { pathname: blob.pathname, url: blob.url };
  } catch (err) {
    if (requiresDurablePersistence()) {
      console.error(
        `[orders] uploadOrderVoice: blob put failed in production-like env (orderId=${orderId}, pathname=${pathname}):`,
        err,
      );
      throw new OrderPersistenceError(
        orderId,
        'Customer voice note upload to durable storage failed',
        err,
      );
    }
    console.warn(`[orders] uploadOrderVoice blob put failed in dev for ${orderId}:`, err);
    return null;
  }
}

/** Maximum accepted size for a written/PDF/Word story attachment (10 MB). */
export const MAX_DOCUMENT_BYTES = STORY_MEDIA_MAX_BYTES.document;

/** Store a document in a dedicated namespace; never retain its original filename. */
export async function uploadOrderDocument(
  orderId: string,
  file: File,
  checkoutLeaseId?: string,
): Promise<UploadedVoiceRef | null> {
  const classification = classifyStoryAttachment(file);
  if (classification.kind !== 'document') {
    throw new OrderPersistenceError(orderId, 'Unsupported or contradictory customer document upload type');
  }
  if (file.size > MAX_DOCUMENT_BYTES) {
    throw new OrderPersistenceError(orderId, 'Customer document upload exceeds the size limit');
  }

  if (typeof file.arrayBuffer !== 'function') return null;

  // Same contract as uploadOrderVoice: dev without the private store is a
  // silent no-op, production-like is a hard stop before Stripe.
  if (!storyMediaPrivateToken() && !requiresDurablePersistence()) return null;

  const { access, token } = assertPrivateStorySourceStorage(orderId);

  const assetId = crypto.randomBytes(12).toString('base64url');
  const scope = checkoutMediaScope(checkoutLeaseId);
  const pathname = withBlobNamespace(`orders/${orderId}/${scope}document-${assetId}.${documentExtensionForFile(file)}`);
  const buffer = Buffer.from(await file.arrayBuffer());

  try {
    const blob = await put(pathname, buffer, {
      access,
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: classification.mimeType,
      token,
    });
    return { pathname: blob.pathname, url: blob.url };
  } catch (err) {
    if (requiresDurablePersistence()) {
      console.error(
        `[orders] uploadOrderDocument: blob put failed in production-like env (orderId=${orderId}, pathname=${pathname}):`,
        err,
      );
      throw new OrderPersistenceError(
        orderId,
        'Customer document upload to durable storage failed',
        err,
      );
    }
    console.warn(`[orders] uploadOrderDocument blob put failed in dev for ${orderId}:`, err);
    return null;
  }
}

async function uploadOrderPhotoAtPath(
  orderId: string,
  file: File,
  pathnameForSafeName: (safeName: string) => string,
): Promise<UploadedPhotoRef | null> {
  const token = getBlobToken();

  if (typeof file.arrayBuffer !== 'function') {
    return null;
  }

  if (!token) {
    // In production-like envs, missing the blob token for an actual customer
    // photo upload is a hard failure — we'd otherwise drop the photo silently.
    if (requiresDurablePersistence()) {
      console.error(
        `[orders] uploadOrderPhoto: BLOB_READ_WRITE_TOKEN is not set in a production-like environment (orderId=${orderId}). Refusing to drop customer photo silently.`,
      );
      throw new OrderPersistenceError(
        orderId,
        'BLOB_READ_WRITE_TOKEN missing in production — cannot durably store customer photo',
      );
    }
    // Local dev with no blob token: explicit, expected behavior.
    return null;
  }

  const validation = await validateOrderPhotoFile(file);
  if (!validation.ok) return null;

  // Never reuse caller-controlled bytes, filename, or content type in public
  // Blob storage. Validation above fully decodes and re-encodes one canonical
  // metadata-free JPEG before returning these bytes.
  const safeName = `upload.${validation.extension}`;

  const pathname = withBlobNamespace(pathnameForSafeName(safeName));
  const buffer = validation.normalizedBytes;

  try {
    const blob = await put(pathname, buffer, {
      access: getBlobAccessMode(),
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: validation.contentType,
      token,
    });
    return { pathname: blob.pathname, url: blob.url };
  } catch (err) {
    if (requiresDurablePersistence()) {
      console.error(
        `[orders] uploadOrderPhoto: blob put failed in production-like env (orderId=${orderId}, pathname=${pathname}):`,
        err,
      );
      throw new OrderPersistenceError(
        orderId,
        'Customer photo upload to durable storage failed',
        err,
      );
    }
    // Local dev: surface the error without crashing checkout — caller decides.
    console.warn(`[orders] uploadOrderPhoto blob put failed in dev for ${orderId}:`, err);
    return null;
  }
}

function checkoutMediaScope(checkoutLeaseId?: string): string {
  if (!checkoutLeaseId) return '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutLeaseId)) {
    throw new OrderPersistenceError('unknown', 'invalid_checkout_media_scope');
  }
  return `checkout-${checkoutLeaseId}/`;
}

export async function uploadOrderPhoto(
  orderId: string,
  file: File,
  checkoutLeaseId?: string,
): Promise<UploadedPhotoRef | null> {
  const scope = checkoutMediaScope(checkoutLeaseId);
  return uploadOrderPhotoAtPath(orderId, file, (safeName) => `orders/${orderId}/${scope}photo-${safeName}`);
}

export async function uploadOrderSupportingPhoto(
  orderId: string,
  index: number,
  file: File,
  checkoutLeaseId?: string,
): Promise<UploadedPhotoRef | null> {
  const safeIndex = Number.isInteger(index) && index >= 0 ? index + 1 : 1;
  const scope = checkoutMediaScope(checkoutLeaseId);
  return uploadOrderPhotoAtPath(
    orderId,
    file,
    (safeName) => `orders/${orderId}/${scope}supporting-${safeIndex}-photo-${safeName}`,
  );
}

export interface OrderMediaRollbackDeps {
  deleteBlob?: (pathname: string, lane: OrderMediaLane) => Promise<void>;
}

/**
 * Delete media uploaded during a checkout that failed before its final order
 * record was persisted. Each object gets one retry before the failure is
 * surfaced.
 *
 * A single failed checkout can straddle BOTH stores — hero and supporting
 * photos in the public order store, voice and document in the private
 * story-media store — and a Blob token can only delete from the store it is
 * scoped to. So each path is classified into its lane and deleted with that
 * lane's credential.
 *
 * Classification is fail-closed and namespace-constrained: a path must sit
 * directly under this order's `orders/<id>/[checkout-<lease>/]` prefix AND
 * match one of the exact names the uploaders produce
 * (`classifyOrderMediaLane`). Anything else is refused before a single delete
 * — otherwise a caller could choose both the object AND the credential it is
 * deleted with, which is a strictly worse primitive than the arbitrary-path
 * deletion the prefix check already prevented.
 */
export async function rollbackOrderMediaUploads(
  orderId: string,
  pathnames: readonly string[],
  checkoutLeaseId?: string,
  deps: OrderMediaRollbackDeps = {},
): Promise<number> {
  const uniquePaths = [...new Set(pathnames.filter(Boolean))];
  if (uniquePaths.length === 0) return 0;

  const scope = checkoutMediaScope(checkoutLeaseId);
  const expectedPrefix = withBlobNamespace(`orders/${orderId}/${scope}`);
  const laneByPath = new Map<string, OrderMediaLane>();
  for (const pathname of uniquePaths) {
    const lane = pathname.startsWith(expectedPrefix)
      ? classifyOrderMediaLane(pathname.slice(expectedPrefix.length))
      : null;
    if (!lane) {
      throw new OrderPersistenceError(
        orderId,
        `Refusing checkout-media rollback outside the order namespace: ${pathname}`,
      );
    }
    laneByPath.set(pathname, lane);
  }

  const tokenForLane: Record<OrderMediaLane, string | undefined> = {
    public: getBlobToken(),
    private: storyMediaPrivateToken() ?? undefined,
  };
  let deleteBlob = deps.deleteBlob;
  if (!deleteBlob) {
    const missing = [...new Set(laneByPath.values())].filter((lane) => !tokenForLane[lane]);
    if (missing.length > 0) {
      if (requiresDurablePersistence()) {
        throw new OrderPersistenceError(
          orderId,
          `Blob credential missing in production — cannot roll back uploaded customer media (${missing.sort().join(', ')} store)`,
        );
      }
      return 0;
    }
    deleteBlob = async (pathname: string, lane: OrderMediaLane) => {
      await del(pathname, { token: tokenForLane[lane]! });
    };
  }

  const failures: Array<{ pathname: string; cause: unknown }> = [];
  for (const [pathname, lane] of laneByPath) {
    let deleted = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !deleted; attempt += 1) {
      try {
        await deleteBlob(pathname, lane);
        deleted = true;
      } catch (error) {
        lastError = error;
      }
    }
    if (!deleted) failures.push({ pathname, cause: lastError });
  }

  if (failures.length > 0) {
    throw new OrderPersistenceError(
      orderId,
      `Customer media rollback failed for ${failures.length} Blob object(s)`,
      failures,
    );
  }
  return uniquePaths.length;
}

/** The retired A1 inline field, named once so the guard and the scrub agree. */
const CONFIRMATION_ENVELOPE_RETIRED_INLINE_FIELD = 'confirmationEmailEnvelope';

/** The A3-3 record-level ref field. */
const CONFIRMATION_ENVELOPE_REF_FIELD = 'confirmationEmailEnvelopeRef';

function scrubRetiredPrivateFields(order: OrderRecord): OrderRecord {
  const sanitized = { ...order } as OrderRecord & Record<string, unknown>;
  // Legacy records can still carry the removed original voice filename. Derive
  // only a non-PII presence signal, then delete the value before generic order
  // code can copy, log, render, or persist it again.
  const retiredVoiceName = sanitized['voiceFileName'];
  if (typeof retiredVoiceName === 'string' && retiredVoiceName.trim()) {
    sanitized.legacyVoiceUploadPresent = true;
  }
  delete sanitized['voiceFileName'];
  // A3-3. The retired A1 inline envelope carried the six provider request
  // fields. Deleting it HERE covers the read path — every order-record
  // deserialization in this module goes through `parseOrderRecord`, which calls
  // this — so a legacy or hand-edited record cannot bring request bytes back
  // into memory and from there into a DTO, a log line or a response body.
  //
  // No presence signal is derived, unlike the voice filename above: a flag
  // would be a new record field, and nothing in A3 needs to know.
  //
  // The write paths never rely on this. `assertNoConfirmationRequestBytes` runs
  // BEFORE this function on all three of them and throws, so a write cannot be
  // quietly repaired into looking successful. Read repairs and stays usable;
  // write refuses and stays honest.
  delete sanitized[CONFIRMATION_ENVELOPE_RETIRED_INLINE_FIELD];
  return sanitized;
}

/**
 * The fail-closed backstop at the public-store boundary (architecture §2.6).
 *
 * Called from `persistOrderUnsafe`, `persistNewOrder` and
 * `commitOrderConditional` — each one before its own scrub and before any store
 * I/O. It refuses a record that:
 *
 *   - carries the retired inline `confirmationEmailEnvelope` AT ALL, or
 *   - carries a `confirmationEmailEnvelopeRef` that is not a structurally valid
 *     ref for this order under this deployment's Blob namespace.
 *
 * It THROWS. It deliberately does not strip and continue: the independent
 * privacy review's requirement is explicit — "do not silently drop the envelope
 * and report a successful snapshot" — and a silent strip would let an order
 * report itself persisted while the frozen request a later dispatch depends on
 * had vanished.
 *
 * Presence beats truthiness. `confirmationEmailEnvelope: undefined` and
 * `: null` are still keys on the object, and a writer that produced either came
 * from before this boundary existed; `in` is used rather than `Object.hasOwn` so
 * a value reached through the prototype chain is refused too.
 *
 * No message here quotes a record value. Every refusal is a fixed string plus a
 * closed problem code, because an `OrderPersistenceError` message is routinely
 * handed to a log sink and the thing being refused may be customer content.
 */
export function assertNoConfirmationRequestBytes(order: OrderRecord, boundNamespace?: string): void {
  if (order === null || typeof order !== 'object') {
    throw new OrderPersistenceError('unknown', 'confirmation_envelope_boundary:record_not_object');
  }
  const candidate = order as OrderRecord & Record<string, unknown>;
  const orderId = typeof candidate.id === 'string' ? candidate.id : 'unknown';

  if (CONFIRMATION_ENVELOPE_RETIRED_INLINE_FIELD in candidate) {
    throw new OrderPersistenceError(
      orderId,
      'confirmation_envelope_boundary:retired_inline_envelope_present',
    );
  }

  const ref = candidate[CONFIRMATION_ENVELOPE_REF_FIELD];
  // Absent and explicitly-null are both "this order has no frozen envelope",
  // which is every order in the system today and the overwhelmingly common case
  // afterwards. Only a present value is validated.
  if (ref === undefined || ref === null) return;

  // The namespace is resolved here rather than baked into the ref's validator so
  // there is exactly one namespace rule in the process. A misconfigured
  // namespace throws `BlobNamespaceError` out of this call, which is the same
  // fail-closed outcome `getOrderBlobPath` already produces for the record
  // itself — a deployment that cannot say which keyspace it owns must not write.
  const problem = validateConfirmationEmailEnvelopeRef(ref, {
    orderId,
    namespace: boundNamespace ?? getBlobNamespace(),
  });
  if (problem) {
    throw new OrderPersistenceError(orderId, `confirmation_envelope_boundary:${problem}`);
  }
}

/**
 * Replace the ref on an already-scrubbed write copy with a fresh validated
 * literal, or throw. Called by all three writers AFTER the scrub and before
 * serialization.
 *
 * `assertNoConfirmationRequestBytes` decides about the raw argument; this
 * decides about the bytes. They are different objects: the scrub re-reads
 * every member, so an accessor-backed ref can answer the two reads
 * differently, and even a ref read once can be a proxy whose [[Get]] hands
 * `JSON.stringify` a `toJSON` no inspection sees. So the ref is re-validated on
 * the copy and swapped for the materialized literal, whose ten members are the
 * primitives just validated. What reaches the store is that literal and never
 * the caller's object.
 *
 * `write` is the scrub's own spread copy, so reading its ref is a plain data
 * read and the assignment mutates nothing the caller holds. Refusal throws with
 * the same fixed-string-plus-code message as the boundary, for the same reason.
 */
function sealConfirmationEnvelopeRefForWrite(write: OrderRecord, boundNamespace?: string): void {
  const candidate = write as OrderRecord & Record<string, unknown>;
  const ref = candidate[CONFIRMATION_ENVELOPE_REF_FIELD];
  if (ref === undefined || ref === null) return;
  const orderId = typeof candidate.id === 'string' ? candidate.id : 'unknown';
  const result = materializeConfirmationEmailEnvelopeRef(ref, {
    orderId,
    namespace: boundNamespace ?? getBlobNamespace(),
  });
  if ('problem' in result) {
    throw new OrderPersistenceError(orderId, `confirmation_envelope_boundary:${result.problem}`);
  }
  candidate[CONFIRMATION_ENVELOPE_REF_FIELD] = result.ref;
}

function exactObjectKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function canonicalIso(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(',')}}`;
}

export function checkoutIntakeOrderContractDigest(order: OrderRecord): string | null {
  try {
    // Explicit immutable allowlist. Payment, checkout lease, fulfillment,
    // review, email, refund, and print lifecycle fields are CAS-controlled and
    // intentionally absent so the digest remains valid after legitimate state
    // transitions.
    const projection = JSON.parse(JSON.stringify({
      id: order.id,
      checkoutAttemptId: order.checkoutAttemptId,
      checkoutFingerprint: order.checkoutFingerprint,

      fulfillmentMode: order.fulfillmentMode,
      childName: order.childName,
      childAge: order.childAge,
      childPronouns: order.childPronouns,
      heroName: order.heroName,
      heroType: order.heroType,
      heroAgeOrStage: order.heroAgeOrStage,
      recipientName: order.recipientName,
      recipientRelationship: order.recipientRelationship,
      storyPerspective: order.storyPerspective,
      heroPhotoFocusLabel: order.heroPhotoFocusLabel,
      heroPhotoCropHint: order.heroPhotoCropHint,
      theme: order.theme,
      lesson: order.lesson,
      occasion: order.occasion,
      giftMessage: order.giftMessage,
      characterNotes: order.characterNotes,
      customStoryText: order.customStoryText,
      familyCharacters: order.familyCharacters,
      appearanceOptions: order.appearanceOptions,
      bookFormat: order.bookFormat,
      formatLabel: order.formatLabel,
      priceCents: order.priceCents,
      email: order.email,
      photoFileName: order.photoFileName,
      photoBlobPath: order.photoBlobPath,
      photoBlobUrl: order.photoBlobUrl,
      guidedReferencePhotos: order.guidedReferencePhotos,
      voiceBlobPath: order.voiceBlobPath,
      voiceBlobUrl: order.voiceBlobUrl,
      voiceConsentAt: order.voiceConsentAt,
      voiceSource: order.voiceSource,
      voiceTranscript: order.voiceTranscript,
      customStoryBrief: order.customStoryBrief,
      customStoryValidation: order.customStoryValidation,
      checkoutTracking: order.checkoutTracking,
      checkoutIntake: order.checkoutIntake,
      primaryHeroIntakeMedia: order.primaryHeroIntakeMedia,
      guidedStillIntakeMedia: order.guidedStillIntakeMedia,
      voiceIntakeMedia: order.voiceIntakeMedia,
      documentIntakeMedia: order.documentIntakeMedia,
      deliveryExpectation: order.deliveryExpectation,
    })) as Record<string, unknown>;
    if (projection.checkoutIntake && typeof projection.checkoutIntake === 'object'
      && !Array.isArray(projection.checkoutIntake)) {
      delete (projection.checkoutIntake as Record<string, unknown>).orderContractDigest;
    }
    return crypto.createHash('sha256').update(stableJson(projection)).digest('hex');
  } catch {
    return null;
  }
}

function assertCheckoutIntakeOrderContract(order: OrderRecord, boundNamespace?: string): void {
  // Provider-Session bookkeeping is validated for EVERY order, legacy public
  // path included, and BEFORE the no-intake early return below. A malformed
  // candidate must not degrade to "absent": absent means "no Session exists,
  // creating one is correct", and reading corruption that way is how an order
  // gets a second payable Session or has its private media deleted under a
  // live one. Unreadable is the only safe reading of unaccountable evidence.
  if (order.checkoutSessionCandidate !== null && order.checkoutSessionCandidate !== undefined
    && readCheckoutSessionCandidate(order).status !== 'resumable') {
    throw new Error('invalid checkout session candidate');
  }
  if (order.checkoutSessionProvisioning !== null && order.checkoutSessionProvisioning !== undefined
    && readCheckoutSessionProvisioning(order).status !== 'in_flight') {
    throw new Error('invalid checkout session provisioning evidence');
  }
  if (!checkoutSessionAttemptStateValid(order)) {
    throw new Error('invalid checkout session attempt state');
  }

  const binding = order.checkoutIntake;
  const retention = order.checkoutIntakeMediaRetention;
  const familyCharacters = Array.isArray(order.familyCharacters) ? order.familyCharacters : [];
  const projected = [
    order.primaryHeroIntakeMedia,
    order.guidedStillIntakeMedia,
    order.voiceIntakeMedia,
    order.documentIntakeMedia,
    ...familyCharacters.map((character) => character.checkoutIntakeMedia),
  ].some((value) => value !== null && value !== undefined && (!Array.isArray(value) || value.length > 0));

  if (binding == null) {
    if (retention != null || projected) throw new Error('invalid checkout intake order contract');
    return;
  }
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || !exactObjectKeys(binding as unknown as Record<string, unknown>, [
      'intakeId', 'fingerprint', 'orderContractDigest', 'selection',
    ])
    || !/^intake_[a-f0-9]{32}$/.test(binding.intakeId)
    || !/^[a-f0-9]{64}$/.test(binding.fingerprint)
    || !/^[a-f0-9]{64}$/.test(binding.orderContractDigest)
    || !Array.isArray(binding.selection)
    || binding.selection.length > 16) throw new Error('invalid checkout intake order contract');

  const namespace = boundNamespace ?? getBlobNamespace();
  const selection = binding.selection.map((entry) => parseSelectionEntry(entry, binding.intakeId, namespace));
  const slots = new Set<string>();
  const assets = new Set<string>();
  const familyIndexes = new Set<number>();
  for (const entry of selection) {
    if (slots.has(entry.slotKey) || assets.has(entry.assetId)) throw new Error('invalid checkout intake order contract');
    slots.add(entry.slotKey);
    assets.add(entry.assetId);
    if (entry.familyCharacterIndex !== null) {
      if (familyIndexes.has(entry.familyCharacterIndex)) throw new Error('invalid checkout intake order contract');
      familyIndexes.add(entry.familyCharacterIndex);
    }
  }
  if (binding.fingerprint !== finalizationFingerprint(binding.intakeId, selection)) {
    throw new Error('invalid checkout intake order contract');
  }
  if (checkoutIntakeOrderContractDigest(order) !== binding.orderContractDigest) {
    throw new Error('invalid checkout intake order contract');
  }

  const byCategory = (category: FinalizedSelectionEntry['category']) =>
    selection.filter((entry) => entry.category === category);
  const primary = byCategory('primary_hero_photo');
  const family = byCategory('family_pet_reference');
  const guided = byCategory('guided_still').sort((a, b) => (a.guidedStillIndex ?? -1) - (b.guidedStillIndex ?? -1));
  const voice = byCategory('voice_inspiration');
  const document = byCategory('document_inspiration');
  if (primary.length > 1 || voice.length > 1 || document.length > 1
    || (voice.length > 0 && document.length > 0)
    || !sameJson(order.primaryHeroIntakeMedia ?? null, primary[0] ?? null)
    || !sameJson(order.guidedStillIntakeMedia ?? [], guided)
    || !sameJson(order.voiceIntakeMedia ?? null, voice[0] ?? null)
    || !sameJson(order.documentIntakeMedia ?? null, document[0] ?? null)
    || order.photoBlobPath != null || order.photoBlobUrl != null
    || order.voiceBlobPath != null || order.voiceBlobUrl != null) {
    throw new Error('invalid checkout intake order contract');
  }

  const familyProjected = familyCharacters
    .map((character) => character.checkoutIntakeMedia ?? null)
    .filter((entry): entry is FinalizedSelectionEntry => entry !== null);
  if (familyProjected.length !== family.length) throw new Error('invalid checkout intake order contract');
  for (const entry of family) {
    if (entry.familyCharacterIndex === null
      || !sameJson(familyCharacters[entry.familyCharacterIndex]?.checkoutIntakeMedia ?? null, entry)) {
      throw new Error('invalid checkout intake order contract');
    }
  }

  if (!retention || typeof retention !== 'object' || Array.isArray(retention)
    || !canonicalIso(retention.activatedAt)) throw new Error('invalid checkout intake media retention');
  const retentionKeys = retention.status === 'active'
    ? ['status', 'activatedAt']
    : retention.status === 'cleanup_claimed'
      ? ['status', 'activatedAt', 'cleanupClaimedAt']
      : retention.status === 'reclaimed'
        ? ['status', 'activatedAt', 'cleanupClaimedAt', 'reclaimedAt']
        : [];
  if (retentionKeys.length === 0
    || !exactObjectKeys(retention as unknown as Record<string, unknown>, retentionKeys)
    || (retention.status !== 'active' && !canonicalIso(retention.cleanupClaimedAt))
    || (retention.status === 'reclaimed' && !canonicalIso(retention.reclaimedAt))
    || Date.parse(retention.activatedAt) > Date.parse(order.updatedAt)
    || (retention.cleanupClaimedAt && Date.parse(retention.cleanupClaimedAt) < Date.parse(retention.activatedAt))
    || (retention.reclaimedAt && Date.parse(retention.reclaimedAt) < Date.parse(retention.cleanupClaimedAt ?? ''))) {
    throw new Error('invalid checkout intake media retention');
  }
  order.checkoutIntake = { ...binding, selection };
}

function parseOrderRecord(serialized: string, boundNamespace?: string): OrderRecord {
  const order = scrubRetiredPrivateFields(JSON.parse(serialized) as OrderRecord);
  assertCheckoutIntakeOrderContract(order, boundNamespace);
  return order;
}

export async function persistOrder(order: OrderRecord) {
  // W1 (history_enforcement r3/r4): a versioned upsert through the adapter.
  // No outer unconditional claim/eviction any more — each attempt claims its
  // own generation, publishes on a landed CAS, retracts on a proven no-write
  // and evicts only on an uncertain outcome.
  return persistOrderUnsafe(order);
}

async function persistOrderUnsafe(order: OrderRecord) {
  // A3-3: before the scrub, and before anything reads a credential or touches
  // the store. Refusing on the RAW argument is the point — the scrub below would
  // delete the retired inline envelope, and a write that repaired itself would
  // report success for a record whose request bytes had silently vanished.
  assertNoConfirmationRequestBytes(order);
  const sanitized = scrubRetiredPrivateFields(order);
  sealConfirmationEnvelopeRefForWrite(sanitized);
  assertCheckoutIntakeOrderContract(sanitized);
  const serialized = JSON.stringify(sanitized, null, 2);
  // resolveOrderStoreAdapter keeps the production BLOB_READ_WRITE_TOKEN hard
  // fail. The blind put / local writeFile are gone from the record path.
  // The W1 hard fail keeps naming the order it refused (not 'unknown').
  if (orderStoreAdapterFactoryOverride === null && !getBlobToken() && requiresDurablePersistence()) {
    console.error(
      `[orders] persistOrder: BLOB_READ_WRITE_TOKEN is not set in a production-like environment (orderId=${order.id}). Refusing silent tmp fallback.`,
    );
    throw new OrderPersistenceError(
      order.id,
      'BLOB_READ_WRITE_TOKEN missing in production — cannot durably persist order',
    );
  }
  const adapter = resolveOrderStoreAdapter();
  const pathname = getOrderBlobPath(order.id);

  for (let attempt = 1; attempt <= ORDER_TRANSACTION_MAX_ATTEMPTS; attempt += 1) {
    const raw = await adapter.readVersioned(pathname);
    if (raw === null) {
      // R7 on the empty preimage, before any claim or adapter mutation.
      assertConfirmationHistoryPreserved(order.id, null, serialized);
      let mayHaveWritten = true;
      try {
        const created = await adapter.createIfAbsent(pathname, serialized);
        if (created.ok) return sanitized;
        if ('reason' in created && created.reason === 'exists') {
          mayHaveWritten = false;
          continue; // lost the create race: re-read and take the CAS branch
        }
        throw new OrderPersistenceError(order.id, 'Durable order persistence failed (create refused)');
      } finally {
        if (mayHaveWritten) forgetRecentConditionalCommit(order.id, beginOrderWrite(order.id));
      }
    }
    const generation = beginOrderWrite(order.id);
    try {
      assertConfirmationHistoryPreserved(order.id, raw.body, serialized);
    } catch (error) {
      // R8 path 1: a history refusal is a proven no-write — retract only.
      // Any other error (an unprojectable whole preimage) keeps ordinary eviction.
      if (error instanceof ConfirmationHistoryRefusal) retractOrderWrite(order.id, generation);
      else forgetRecentConditionalCommit(order.id, generation);
      throw error;
    }
    try {
      // SC1: a whole-record overwrite may not change the proof group.
      assertProofGroupPreserved(order.id, raw.body, serialized);
    } catch (error) {
      // A proof-group refusal is a proven no-write: retract only.
      if (error instanceof ProofGroupRefusal) retractOrderWrite(order.id, generation);
      else forgetRecentConditionalCommit(order.id, generation);
      throw error;
    }
    let result: ConditionalCommitResult;
    try {
      result = await adapter.replaceIfVersion(pathname, serialized, raw.version);
    } catch (error) {
      forgetRecentConditionalCommit(order.id, generation);
      throw error;
    }
    if (result.ok) {
      publishConditionalCommit(order.id, serialized, result.version, generation);
      return sanitized;
    }
    retractOrderWrite(order.id, generation);
  }
  throw new OrderVersionConflictError(order.id, ORDER_TRANSACTION_MAX_ATTEMPTS);
}

/**
 * Controls only this boundary's diagnostic logging. Errors still reject and
 * successful/missing reads are unchanged. Most callers keep the historical
 * diagnostics; privacy-sensitive routes can contain failures at a sanitized
 * boundary without printing provider exception material.
 */
export interface OrderReadLoggingPolicy {
  logFailures?: boolean;
}

export async function getOrder(
  orderId: string,
  loggingPolicy: OrderReadLoggingPolicy = {},
) {
  const token = getBlobToken();
  const requireDurable = requiresDurablePersistence();
  const logFailures = loggingPolicy.logFailures !== false;

  if (token) {
    try {
      if (getBlobAccessMode() === 'public') {
        const { blobs } = await list({ prefix: getOrderBlobPath(orderId), token });
        const blob = blobs.find((b) => b.pathname === getOrderBlobPath(orderId));
        if (!blob?.url) return null;
        const text = await readBlobText({ pathname: blob.pathname, url: blob.url, token });
        return text ? parseOrderRecord(text) : null;
      }

      const text = await readBlobText({ pathname: getOrderBlobPath(orderId), token });
      return text ? parseOrderRecord(text) : null;
    } catch (err) {
      if (requireDurable) {
        // In production, blob errors must NOT silently fall back to ephemeral
        // disk — that's how the webhook reads from a different store than
        // persistOrder() wrote to. Re-throw so the caller can log + 500.
        if (logFailures) {
          console.error(
            `[orders] getOrder: blob read failed in production-like env (orderId=${orderId}):`,
            err,
          );
        }
        throw err;
      }
      if (logFailures) {
        console.warn(`[orders] getOrder blob read failed in dev for ${orderId}:`, err);
      }
      // dev: fall through to filesystem
    }
  } else if (requireDurable) {
    if (logFailures) {
      console.error(
        `[orders] getOrder: BLOB_READ_WRITE_TOKEN is not set in a production-like environment (orderId=${orderId}).`,
      );
    }
    throw new OrderPersistenceError(
      orderId,
      'BLOB_READ_WRITE_TOKEN missing in production — cannot read order',
    );
  }

  try {
    const file = await readFile(`${getOrderStoreDir()}/${orderId}.json`, 'utf8');
    return parseOrderRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

export async function getOrderAuthoritative(
  orderId: string,
  deps: PublicVersionedReadDeps = {},
) {
  const token = getBlobToken();
  const requireDurable = requiresDurablePersistence();

  if (token) {
    try {
      if (getBlobAccessMode() === 'public') {
        const raw = await readAuthoritativeOrderBlobVersioned(getOrderBlobPath(orderId), token, deps);
        return raw ? parseOrderRecord(raw.body) : null;
      }
      const versioned = await readOrderVersioned(orderId);
      return versioned?.order ?? null;
    } catch (err) {
      if (requireDurable) {
        console.error(
          `[orders] getOrderAuthoritative: blob read failed in production-like env (orderId=${orderId}):`,
          err,
        );
        throw err;
      }
      console.warn(`[orders] getOrderAuthoritative blob read failed in dev for ${orderId}:`, err);
    }
  } else if (requireDurable) {
    console.error(
      `[orders] getOrderAuthoritative: BLOB_READ_WRITE_TOKEN is not set in a production-like environment (orderId=${orderId}).`,
    );
    throw new OrderPersistenceError(
      orderId,
      'BLOB_READ_WRITE_TOKEN missing in production — cannot read order authoritatively',
    );
  }

  try {
    const file = await readFile(`${getOrderStoreDir()}/${orderId}.json`, 'utf8');
    return parseOrderRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

export async function listOrders(): Promise<OrderRecord[]> {
  const token = getBlobToken();

  if (token) {
    try {
      const { blobs } = await list({ prefix: getOrdersListPrefix(), token });
      const orders: OrderRecord[] = [];
      for (const blob of blobs) {
        if (!blob.pathname.endsWith('.json')) continue;
        try {
          const text = await readBlobText({ pathname: blob.pathname, url: blob.url, token });
          if (!text) continue;
          orders.push(parseOrderRecord(text));
        } catch {
          // skip corrupt/unreadable blobs
        }
      }
      return orders;
    } catch {
      // fall through to filesystem fallback
    }
  }

  const dir = getOrderStoreDir();
  try {
    const files = await readdir(dir);
    const orders: OrderRecord[] = [];
    for (const file of files.filter(f => f.endsWith('.json'))) {
      try {
        const text = await readFile(`${dir}/${file}`, 'utf8');
        orders.push(parseOrderRecord(text));
      } catch {
        // skip corrupt files
      }
    }
    return orders;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The slice of a Blob listing this enumeration actually consumes: one page of
 *  pathnames plus its pagination cursor.
 *
 *  Declared as `typeof list` this injection point asked for the SDK's generic
 *  folded/expanded result, which no concrete object can inhabit — a caller
 *  could only satisfy it by asserting its way past the compiler. The real
 *  `list` still satisfies this narrower shape, so the default is unchanged. */
export type OrderBlobListPage = {
  blobs: Array<{ pathname: string }>;
  hasMore: boolean;
  cursor?: string;
};

export type OrderBlobListImpl = (
  options: { prefix: string; token: string; cursor?: string },
) => Promise<OrderBlobListPage>;

/** Strict durable enumeration for recovery/cron paths.
 * Never falls back to ephemeral storage in production-like environments and
 * re-reads every listed order through the authoritative version-bound path. */
export async function listOrdersAuthoritative(deps: {
  listImpl?: OrderBlobListImpl;
  getOrderImpl?: typeof getOrderAuthoritative;
} = {}): Promise<OrderRecord[]> {
  const token = getBlobToken();
  if (!token) {
    if (requiresDurablePersistence()) {
      throw new OrderPersistenceError(
        'fulfillment-sweep',
        'BLOB_READ_WRITE_TOKEN missing in production — cannot enumerate orders authoritatively',
      );
    }
    return listOrders();
  }

  const listImpl = deps.listImpl ?? list;
  const getOrderImpl = deps.getOrderImpl ?? getOrderAuthoritative;
  const orders: OrderRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const page = await listImpl({
      prefix: getOrdersListPrefix(),
      token,
      ...(cursor ? { cursor } : {}),
    });
    for (const blob of page.blobs) {
      if (!blob.pathname.endsWith('.json')) continue;
      const orderId = blob.pathname.slice(getOrdersListPrefix().length, -'.json'.length);
      if (!orderId || orderId.includes('/')) continue;
      const order = await getOrderImpl(orderId);
      if (order) orders.push(order);
    }
    cursor = page.hasMore ? page.cursor : undefined;
    if (page.hasMore && !cursor) {
      throw new OrderPersistenceError(
        'fulfillment-sweep',
        'Blob listing reported hasMore without a cursor',
      );
    }
    if (cursor && seenCursors.has(cursor)) {
      throw new OrderPersistenceError(
        'fulfillment-sweep',
        'Blob listing repeated a cursor',
      );
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return orders;
}

export function isOrderStatus(value: string): value is OrderStatus {
  return ['order_received', 'preview_ready', 'print_in_production', 'shipped'].includes(value);
}

export async function updateOrderStatus(orderId: string, status: OrderStatus) {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      const updated: OrderRecord = {
        ...current,
        status,
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

type FulfillmentPatch = Partial<Pick<
  OrderRecord,
  | 'fulfillmentStatus'
  | 'fulfillmentKickoffAt'
  | 'fulfillmentKickoffId'
  | 'fulfillmentAttempts'
  | 'fulfillmentLastError'
  | 'storyArtifactUrl'
  | 'privateStoryArtifact'
  | 'layoutVersion'
  | 'storyMeta'
  | 'printInteriorArtifactUrl'
  | 'printInteriorMd5'
  | 'printInteriorPageCount'
  | 'printInteriorProofVersion'
  | 'printCoverArtifactUrl'
  | 'printCoverMd5'
  | 'printSubmissionAttemptedAt'
  | 'printSubmissionProofVersion'
  | 'printSubmissionEvidenceDigest'
  | 'printCoverSha256'
  | 'proofArtifactBinding'
  | 'proofReviewedBindingDigest'
  | 'wholeBookApprovedBindingDigest'
  | 'printTitle'
  | 'proofApprovalToken'
  | 'proofApprovalTokenHash'
  | 'proofApprovalTokenExpiresAt'
  | 'proofApprovedAt'
  | 'customerProofReleasedAt'
  | 'proofReviewedAt'
  | 'proofSourceFingerprint'
  | 'proofVersion'
  | 'proofReviewedVersion'
  | 'printJobId'
  | 'printJobStatus'
  | 'trackingNumber'
  | 'trackingUrl'
  | 'shippedAt'
  | 'status'
  | 'reviewStatus'
  | 'internalDisposition'
  | 'internalDispositionNote'
  | 'internalDispositionAt'
  | 'pageArtifacts'
  | 'auditEvents'
  | 'paymentStatus'
  | 'stripeSessionId'
  | 'shippingAddress'
  | 'refundedAt'
  | 'refundReason'
  | 'stripeRefundId'
  | 'emailResendClaimId'
  | 'emailResendClaimKind'
  | 'emailResendClaimArtifact'
  | 'emailResendClaimAt'
  | 'refundClaimId'
  | 'refundClaimAt'
  | 'refundPaymentIntent'
>>;

const PAYMENT_GATED_FULFILLMENT_STATUSES: FulfillmentStatus[] = [
  'generating_story',
  'generating_images',
  'building_pdf',
  'proof_ready',
  'proof_approved',
  'submitting_to_print',
  'complete',
  // delivery_email_failed implies artifacts already persisted under a
  // paid record. Treat any write to that status the same as the other
  // post-payment states.
  'delivery_email_failed',
];

function patchRequiresPaidOrder(patch: FulfillmentPatch): boolean {
  if (patch.storyArtifactUrl !== undefined) return true;
  if (patch.privateStoryArtifact !== undefined) return true;
  if (patch.pageArtifacts !== undefined) return true;
  if (patch.printInteriorArtifactUrl !== undefined) return true;
  if (patch.printCoverArtifactUrl !== undefined) return true;
  if (patch.proofApprovalToken !== undefined) return true;
  if (patch.proofApprovalTokenHash !== undefined) return true;
  if (patch.proofApprovalTokenExpiresAt !== undefined) return true;
  if (patch.customerProofReleasedAt !== undefined) return true;
  if (patch.printJobId !== undefined) return true;
  if (patch.status === 'preview_ready' || patch.status === 'print_in_production' || patch.status === 'shipped') return true;
  if (patch.fulfillmentStatus && PAYMENT_GATED_FULFILLMENT_STATUSES.includes(patch.fulfillmentStatus)) return true;
  return false;
}

export async function updateFulfillmentState(
  orderId: string,
  patch: FulfillmentPatch,
  existingOrder?: OrderRecord,
): Promise<OrderRecord | null> {
  // Fulfillment and customer review share one order record. Every merge must
  // therefore use the same versioned transaction boundary; an unconditional
  // read-merge-persist can overwrite a concurrent accept/regenerate/wording CAS.
  // `existingOrder` remains in the public signature for compatibility, but is
  // intentionally not trusted as a commit base because it may already be stale.
  void existingOrder;
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (
        current.refundClaimId
        && patch.refundedAt === undefined
        && patch.stripeRefundId === undefined
      ) {
        return { abort: null };
      }
      if (
        current.emailResendClaimId
        && (patch.internalDisposition !== undefined || patch.refundedAt !== undefined || patch.stripeRefundId !== undefined)
      ) {
        return { abort: null };
      }
      const effectivePaymentStatus = patch.paymentStatus ?? current.paymentStatus;
      if (patchRequiresPaidOrder(patch) && effectivePaymentStatus !== 'paid') {
        throw new Error(
          `[orders] Refusing fulfillment mutation for ${orderId}: paymentStatus=${effectivePaymentStatus}`,
        );
      }
      const updated: OrderRecord = {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

/** Explicit operator transition from a paid, undisposed order back to auto. */
export async function prepareOrderForAdminFulfillmentRetry(
  orderId: string,
  eligible?: (order: OrderRecord) => boolean,
): Promise<OrderRecord | null> {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      // This low-level exported mutation boundary is fail-closed. Callers must
      // supply the current release policy; omitting it can never opt an order
      // back into automatic fulfillment.
      if (!eligible || !eligible(current)) return { abort: null };
      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {
        return { abort: null };
      }
      if (current.internalDisposition != null) return { abort: null };
      const status = current.fulfillmentStatus ?? 'not_started';
      if (!['not_started', 'failed_manual_review'].includes(status)) return { abort: null };
      if (
        current.fulfillmentKickoffId
        || current.printSubmissionAttemptedAt
        || current.printJobId
        || current.status === 'print_in_production'
        || current.status === 'shipped'
      ) return { abort: null };
      const updated: OrderRecord = {
        ...current,
        fulfillmentMode: 'auto',
        fulfillmentStatus: 'not_started',
        fulfillmentKickoffAt: null,
        fulfillmentKickoffId: null,
        fulfillmentAttempts: 0,
        fulfillmentLastError: null,
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

/**
 * Append-only audit log helper. Every review/approval event flows through here
 * so the trail is in one place. Read-modify-write on the order record — same
 * pattern as updateFulfillmentState. Returns the updated order, or null if the
 * order does not exist (caller decides whether that's an error).
 */
export async function appendAuditEvent(
  orderId: string,
  event: Omit<ReviewAuditEvent, 'at'> & { at?: string },
  existingOrder?: OrderRecord,
): Promise<OrderRecord | null> {
  // A caller-held record can already be stale even when its id matches. Append
  // against the versioned current record so audit writes cannot erase review CAS.
  void existingOrder;
  const entry: ReviewAuditEvent = {
    at: event.at ?? new Date().toISOString(),
    type: event.type,
    ...(event.pageIndex != null ? { pageIndex: event.pageIndex } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.meta ? { meta: event.meta } : {}),
  };
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      const updated: OrderRecord = {
        ...current,
        auditEvents: [...(current.auditEvents ?? []), entry],
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}


// ── Guarded commit: optimistic CAS on the order record ──────────────────────
//
// CONCURRENCY MODEL
// -----------------
// The order-record ETag/ifMatch compare-and-swap is the ONLY correctness
// boundary for customer review mutations. There is deliberately no distributed
// lock: a list-derived generation lock can split-brain (generation 1 cleaned,
// generation 2 live, an eventually-consistent list hides generation 2, a
// contender recreates generation 1), and a lock cannot fence a durable write
// anyway — a holder can pause past its lease and resume after someone else
// committed.
//
// Instead every mutation is: read the order WITH its version → recompute the
// entire mutation against that record → write back only if the stored version
// is still exactly that token → on conflict, retry from a fresh read (bounded).
//
//   * Vercel Blob : put(..., { ifMatch: <etag> }); get() returns body + etag in
//                   ONE call, so the version always describes the bytes read.
//   * local FS    : an exclusive link()-claim keyed on the expected version plus
//                   a re-verify of the on-disk content hash, then atomic rename.
//
// Slow work (image generation, PDF rendering) runs strictly OUTSIDE the
// transaction and is bound to the state it was computed from by an explicit
// fingerprint, never by holding anything.

export class OrderVersionConflictError extends Error {
  readonly orderId: string;
  readonly attempts: number;
  constructor(orderId: string, attempts: number) {
    super(`Order ${orderId} was modified concurrently; gave up after ${attempts} attempt(s)`);
    this.name = 'OrderVersionConflictError';
    this.orderId = orderId;
    this.attempts = attempts;
  }
}

/** An order read together with the opaque version token needed to commit it. */
export interface VersionedOrder {
  order: OrderRecord;
  version: string;
  /** The exact stored bytes for `version` (history preimage). */
  body?: string;
}

export type ConditionalCommitResult =
  | { ok: true; version: string }
  | { ok: false; reason: 'version_conflict' };

// HISTORY_FOUNDATION_ADDITIVE_START_COMPARATOR
// ── Confirmation history enforcement (STATE-MACHINE history_enforcement R1-R8) ──

/**
 * R8: a history violation is a PROVEN NO-WRITE, thrown before beforeCommit and
 * before any adapter mutation. Writers retract their own claim only and never
 * evict the cache.
 */
export class ConfirmationHistoryRefusal extends OrderPersistenceError {
  readonly provenNoWrite = true as const;
  readonly code: string;
  constructor(orderId: string, code: string) {
    super(orderId, code);
    this.name = 'ConfirmationHistoryRefusal';
    this.code = code;
  }
}

const HISTORY_WRITE_ONCE_FIELDS = [
  'confirmationEmailSentAt',
  'confirmationEmailAcceptedAt',
  'confirmationEmailProviderMessageId',
  'confirmationEmailFirstDispatchIntentAt',
  'confirmationEmailFrom',
  'confirmationEmailIdempotencyKey',
] as const;

function historyAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function historyCanonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(historyCanonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${historyCanonical(record[k])}`).join(',')}}`;
}

/**
 * A whole ledger is closed-valid when it is an array that the S4 append
 * validator accepts as a complete append onto the empty ledger (closed fact
 * shapes, unique computed identities, cap 32). Composed from the one imported
 * predicate; no separate runtime import.
 */
function isClosedConfirmationLedger(ledger: unknown): boolean {
  return Array.isArray(ledger) && validateConfirmationLedgerAppend([], ledger).ok;
}

/**
 * The binding schema version is the frozen envelope's version: the binding
 * describes one V1 canonical request (confirmation-email-envelope.ts
 * CONFIRMATION_ENVELOPE_VERSION). Typed from the already type-only import.
 */
const CONFIRMATION_REQUEST_BINDING_SCHEMA_VERSION: ConfirmationEmailEnvelopeV1['envelopeVersion'] = 1;

/** REQUEST-BINDING-CONTRACT binding_fields, exactly. */
const CONFIRMATION_REQUEST_BINDING_KEYS: readonly string[] = [
  'schemaVersion', 'canonicalDigest', 'canonicalBytes', 'templateVersion', 'accountLabel',
  'namespace', 'idempotencyKey', 'from', 'recipientDigest',
];

const BINDING_SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * Closed request-binding METADATA (R2, internal S3 validation): `canonicalBytes`
 * is the LENGTH of the canonical request bytes and `recipientDigest` is sha256
 * of to[0]. An exact key set of primitives, so no request bytes, recipient,
 * subject or body can be carried.
 */
export function isConfirmationRequestBinding(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== CONFIRMATION_REQUEST_BINDING_KEYS.length
    || !CONFIRMATION_REQUEST_BINDING_KEYS.every((key) => keys.includes(key))) return false;
  const id = (v: unknown) => typeof v === 'string' && v.length > 0;
  return record.schemaVersion === CONFIRMATION_REQUEST_BINDING_SCHEMA_VERSION
    && typeof record.canonicalDigest === 'string' && BINDING_SHA256_HEX.test(record.canonicalDigest)
    && Number.isSafeInteger(record.canonicalBytes) && (record.canonicalBytes as number) > 0
    && id(record.templateVersion)
    && id(record.accountLabel)
    && typeof record.namespace === 'string'
    && id(record.idempotencyKey)
    && id(record.from)
    && typeof record.recipientDigest === 'string' && BINDING_SHA256_HEX.test(record.recipientDigest);
}

/** The confirmation_* audit subsequence; null when auditEvents is malformed. */
function confirmationAuditSubsequence(events: unknown): unknown[] | null {
  if (historyAbsent(events)) return [];
  if (!Array.isArray(events)) return null;
  return events.filter((event) => event !== null && typeof event === 'object'
    && typeof (event as { type?: unknown }).type === 'string'
    && ((event as { type: string }).type).startsWith('confirmation_'));
}

function isPrefixOf(prefix: readonly unknown[], whole: readonly unknown[]): boolean {
  if (whole.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (historyCanonical(prefix[i]) !== historyCanonical(whole[i])) return false;
  }
  return true;
}

/**
 * Pure R1-R7 comparator over the exact preimage STRING and the exact candidate
 * body string the writer hands the adapter. `preimageBody === null` is the
 * empty (create) preimage. A malformed protected preimage field is frozen
 * (carried forward canonical-identical) without blocking unrelated writes.
 */
export function assertConfirmationHistoryPreserved(
  orderId: string,
  preimageBody: string | null,
  candidateBody: string,
): void {
  const refuse = (rule: string, field: string): never => {
    throw new ConfirmationHistoryRefusal(orderId, `confirmation_history:${rule}:${field}`);
  };
  const candidate = JSON.parse(candidateBody) as Record<string, unknown>;

  if (preimageBody === null) {
    if (!historyAbsent(candidate.confirmationEmailState)) refuse('R7', 'confirmationEmailState');
    if (!historyAbsent(candidate.confirmationEmailRequestBinding)) refuse('R7', 'confirmationEmailRequestBinding');
    const ledger = candidate.confirmationEmailDispatchLedger;
    if (!historyAbsent(ledger) && !(Array.isArray(ledger) && ledger.length === 0)) {
      refuse('R7', 'confirmationEmailDispatchLedger');
    }
    for (const field of HISTORY_WRITE_ONCE_FIELDS) if (!historyAbsent(candidate[field])) refuse('R7', field);
    const audit = confirmationAuditSubsequence(candidate.auditEvents);
    if (audit !== null && audit.length > 0) refuse('R7', 'auditEvents');
    return;
  }

  // S3 (parent disposition): an unparseable or non-object whole preimage is not
  // a readable record with malformed fields. Refuse the overwrite with the
  // existing persistence error for the actual order, carrying no raw bytes.
  // It is NOT a history refusal: callers keep ordinary-error eviction.
  let parsed: unknown;
  try {
    parsed = JSON.parse(preimageBody);
  } catch {
    throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON');
  }
  const preimage = parsed as Record<string, unknown>;

  // R1 write-once scalars.
  for (const field of HISTORY_WRITE_ONCE_FIELDS) {
    if (!historyAbsent(preimage[field]) && historyCanonical(preimage[field]) !== historyCanonical(candidate[field])) {
      refuse('R1', field);
    }
  }

  // R2 binding.
  const bindingField = 'confirmationEmailRequestBinding';
  if (historyAbsent(preimage[bindingField])) {
    const value = candidate[bindingField];
    if (!historyAbsent(value) && !isConfirmationRequestBinding(value)) refuse('R2', bindingField);
  } else if (historyCanonical(preimage[bindingField]) !== historyCanonical(candidate[bindingField])) {
    refuse('R2', bindingField);
  }

  // R3 ledger.
  const ledgerField = 'confirmationEmailDispatchLedger';
  const preLedger = preimage[ledgerField];
  // A present ledger that is not a closed-valid ledger is malformed: frozen whole.
  if (!historyAbsent(preLedger) && !isClosedConfirmationLedger(preLedger)) {
    if (historyCanonical(preLedger) !== historyCanonical(candidate[ledgerField])) refuse('R3', ledgerField);
  } else {
    const prefix = (preLedger ?? []) as unknown[];
    const candLedger = candidate[ledgerField];
    if (historyAbsent(candLedger)) {
      if (prefix.length > 0) refuse('R3', ledgerField);
    } else if (!Array.isArray(candLedger) || !isPrefixOf(prefix, candLedger)) {
      refuse('R3', ledgerField);
    } else if (!validateConfirmationLedgerAppend(prefix, (candLedger as unknown[]).slice(prefix.length)).ok) {
      refuse('R3', ledgerField);
    }
  }

  // R4 state.
  const stateField = 'confirmationEmailState';
  const preState = preimage[stateField];
  let stateChanged = false;
  if (!historyAbsent(preState) && !isConfirmationEmailStateValue(preState)) {
    if (historyCanonical(preState) !== historyCanonical(candidate[stateField])) refuse('R4', stateField);
  } else {
    const from = historyAbsent(preState) ? null : preState;
    const to = historyAbsent(candidate[stateField]) ? null : candidate[stateField];
    if (from !== to) {
      if (!isPermittedConfirmationStateEdge(from, to)) refuse('R4', stateField);
      stateChanged = true;
    }
  }

  // R5 hold reason moves only with a permitted state change.
  const holdField = 'confirmationEmailHoldReason';
  if (!stateChanged
    && historyCanonical(preimage[holdField] ?? null) !== historyCanonical(candidate[holdField] ?? null)) {
    refuse('R5', holdField);
  }

  // R6 confirmation audit subsequence is append-only.
  const preAudit = confirmationAuditSubsequence(preimage.auditEvents);
  if (preAudit === null) {
    if (historyCanonical(preimage.auditEvents) !== historyCanonical(candidate.auditEvents)) refuse('R6', 'auditEvents');
  } else {
    const candAudit = confirmationAuditSubsequence(candidate.auditEvents);
    if (candAudit === null || !isPrefixOf(preAudit, candAudit)) refuse('R6', 'auditEvents');
  }
}
// HISTORY_FOUNDATION_ADDITIVE_END_COMPARATOR
// SC1: proof artifact binding record types and proof-group refusal.

/** One render input slot. Slot 0 is the cover image (page 0 URL/hash/length,
 * pageIndex null); slot k >= 1 is story page pageIndex k - 1. */
export interface ProofArtifactRenderInputV1 {
  slot: number;
  pageIndex: number | null;
  url: string | null;
  sha256: string | null;
  bytes: number | null;
}

/** hsb.proof-artifact-binding.v1. Digests are canonicalSourceHash values. */
export interface ProofArtifactBindingV1 {
  schema: 'hsb.proof-artifact-binding.v1';
  proofVersion: string;
  sourceFingerprint: string;
  producer: 'runDigitalFulfillment' | 'runPrintFulfillment' | 'buildProofArtifactFromPageArtifacts' | 'rebuildPrintOrder';
  namespace: string;
  renderInputs: ProofArtifactRenderInputV1[];
  renderInputsDigest: string;
  proof: { url: string; sha256: string; bytes: number };
  /** Explicit null exactly for non-print formats. */
  interior: { url: string; sha256: string; md5: string; bytes: number; pageCount: number } | null;
  bindingDigest: string;
}

/**
 * SC1: a whole-record overwrite that would change any proof-group field is a
 * PROVEN NO-WRITE, thrown before any adapter mutation. Writers retract only.
 */
export class ProofGroupRefusal extends OrderPersistenceError {
  readonly provenNoWrite = true as const;
  readonly code: string;
  constructor(orderId: string, code: string) {
    super(orderId, code);
    this.name = 'ProofGroupRefusal';
    this.code = code;
  }
}

/** Compared in this fixed order; the first difference names the refusal. */
export const PROOF_GROUP_FIELDS = [
  'storyArtifactUrl',
  'proofSourceFingerprint',
  'proofVersion',
  'proofReviewedAt',
  'proofReviewedVersion',
  'proofArtifactBinding',
  'proofReviewedBindingDigest',
  'wholeBookApprovedBindingDigest',
  'printInteriorArtifactUrl',
  'printInteriorMd5',
  'printInteriorPageCount',
  'printInteriorProofVersion',
  'printCoverArtifactUrl',
  'printCoverMd5',
  'printCoverSha256',
  'reviewStatus',
] as const;

/** Canonical JSON with sorted keys; absent and null are the same value. */
function proofGroupCanonical(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(proofGroupCanonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${proofGroupCanonical(record[key])}`).join(',')}}`;
}

/**
 * Pure, synchronous comparator over the exact stored preimage string and the
 * exact candidate body string. Throws ProofGroupRefusal(`proof_group:<field>`)
 * on the first differing proof-group field. An unreadable whole preimage is an
 * ordinary persistence error (callers keep ordinary eviction).
 */
export function assertProofGroupPreserved(
  orderId: string,
  preimageBody: string,
  candidateBody: string,
): void {
  const parseBody = (body: string): Record<string, unknown> => {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON');
    }
    return value as Record<string, unknown>;
  };
  const preimage = parseBody(preimageBody);
  const candidate = parseBody(candidateBody);
  for (const field of PROOF_GROUP_FIELDS) {
    if (proofGroupCanonical(preimage[field]) !== proofGroupCanonical(candidate[field])) {
      throw new ProofGroupRefusal(orderId, `proof_group:${field}`);
    }
  }
}

/**
 * Storage seam for versioned reads and conditional commits.
 *
 * `replaceIfVersion` MUST compare and write as ONE store-side operation. An
 * implementation that reads, compares in application code, then writes
 * unconditionally reintroduces the exact TOCTOU gap this exists to close.
 */
export interface OrderStoreAdapter {
  readonly kind: string;
  readVersioned(pathname: string): Promise<{ body: string; version: string } | null>;
  createIfAbsent(
    pathname: string,
    body: string,
  ): Promise<ConditionalCommitResult | { ok: false; reason: 'exists' }>;
  replaceIfVersion(
    pathname: string,
    body: string,
    expectedVersion: string,
  ): Promise<ConditionalCommitResult>;
}

function isPreconditionFailure(error: unknown): boolean {
  if (error instanceof BlobPreconditionFailedError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /precondition|412|if-match|ifMatch/i.test(message);
}

function isBlobAlreadyExistsError(message: string): boolean {
  return /already exists|blob.*exist|409|conflict/i.test(message);
}

function isBlobNotFoundError(message: string): boolean {
  return /not ?found|404|BlobNotFound/i.test(message);
}

type PublicVersionedReadDeps = {
  listImpl?: (options: { prefix: string; token: string }) => Promise<{
    blobs: Array<{ pathname: string; url: string; downloadUrl?: string; etag: string }>;
  }>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
};

const PUBLIC_VERSIONED_READ_MAX_ATTEMPTS = 3;

/**
 * Read a public-store order record together with the exact ETag of the bytes.
 *
 * `@vercel/blob#get(pathname, { access: 'public' })` sends an Authorization
 * header to the public Blob URL. The production public store rejects that
 * request with HTTP 400, so public order reads must use the URL returned by
 * `list()` and an unauthenticated fetch.
 *
 * The authoritative version is the ETag from `list()` (the Blob metadata API,
 * which is strongly consistent). The public CDN URL is used ONLY to retrieve
 * the bytes: per-attempt cache-busting plus `no-store` defeat any stale edge
 * copy, and order records are written with `cacheControlMaxAge: 0` so the CDN
 * revalidates rather than serving an overwritten record from cache.
 *
 * The fetched bytes are bound to that authoritative version by comparing the
 * CDN's own validator MODULO HTTP ETag decoration (weak/quoting) — never by raw
 * string identity, which reads an equivalent validator as a foreign change and
 * was the production defect. When the CDN omits a usable validator, coherence
 * is confirmed by re-listing and requiring the authoritative ETag to be
 * unchanged across the read (stable evidence). A genuine overwrite racing the
 * read moves the authoritative ETag and is retried, so a real competing writer
 * still fails closed rather than yielding stale bytes.
 */
export async function readPublicOrderBlobVersioned(
  pathname: string,
  token: string,
  deps: PublicVersionedReadDeps = {},
): Promise<{ body: string; version: string } | null> {
  const listImpl = deps.listImpl ?? ((options) => list(options));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const findBlob = (blobs: Array<{ pathname: string; url: string; downloadUrl?: string; etag: string }>) =>
    blobs.find((candidate) => candidate.pathname === pathname);

  for (let attempt = 1; attempt <= PUBLIC_VERSIONED_READ_MAX_ATTEMPTS; attempt += 1) {
    const { blobs } = await listImpl({ prefix: pathname, token });
    const blob = findBlob(blobs);
    if (!blob) return null;
    if (!blob.etag) {
      throw new Error('Public Blob list response omitted the order ETag');
    }
    const listVersion = normalizeEtag(blob.etag);

    // Use the download URL when available. Vercel's normal public URL can keep
    // serving the previous overwritten object for its fixed CDN max-age even
    // with a cache-busting query and `cache: no-store` (observed on a paid-order
    // kickoff immediately after the retry-state write). The download URL is a
    // separate, freshly revalidated representation of the same object; its ETag
    // is still bound to the authoritative metadata ETag below.
    const url = new URL(blob.downloadUrl ?? blob.url);
    url.searchParams.set('hsb-cas-read', `${Date.now()}-${attempt}`);
    const response = await fetchImpl(url, { cache: 'no-store' });

    if (response.status === 404 || response.status === 412) {
      await sleepImpl(500 * attempt);
      continue;
    }
    if (!response.ok) {
      throw new Error(`Public Blob fetch failed: ${response.status} ${response.statusText}`.trim());
    }

    const body = await response.text();
    const responseVersion = normalizeEtag(response.headers.get('etag'));

    if (responseVersion) {
      // The CDN gave a validator: accept iff it matches the authoritative
      // version modulo decoration; otherwise the bytes are stale/advanced.
      if (responseVersion !== listVersion) {
        await sleepImpl(500 * attempt);
        continue;
      }
      return { body, version: blob.etag };
    }

    // No usable CDN validator: confirm the authoritative record did not advance
    // while we read it, so the bytes still correspond to `listVersion`.
    const confirm = await listImpl({ prefix: pathname, token });
    const confirmBlob = findBlob(confirm.blobs);
    if (!confirmBlob || normalizeEtag(confirmBlob.etag) !== listVersion) {
      await sleepImpl(500 * attempt);
      continue;
    }
    return { body, version: blob.etag };
  }

  throw new Error(
    `Public Blob changed during ${PUBLIC_VERSIONED_READ_MAX_ATTEMPTS} versioned read attempt(s)`,
  );
}

/**
 * Authoritative public-store read for payment/fulfillment safety boundaries.
 *
 * This binds the bytes to the strongly-consistent `list()` metadata record but
 * retrieves the body from the exact listed `downloadUrl`, avoiding stale public
 * CDN bytes immediately after an overwrite. Ordinary public read-only paths
 * stay on `blob.url`; this helper is intentionally narrow.
 */
export async function readAuthoritativeOrderBlobVersioned(
  pathname: string,
  token: string,
  deps: PublicVersionedReadDeps = {},
): Promise<{ body: string; version: string } | null> {
  const listImpl = deps.listImpl ?? ((options) => list(options));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const findBlob = (blobs: Array<{ pathname: string; url: string; etag: string; downloadUrl?: string }>) =>
    blobs.find((candidate) => candidate.pathname === pathname);

  for (let attempt = 1; attempt <= PUBLIC_VERSIONED_READ_MAX_ATTEMPTS; attempt += 1) {
    const { blobs } = await listImpl({ prefix: pathname, token });
    const blob = findBlob(blobs);
    if (!blob) return null;
    if (!blob.etag) {
      throw new Error('Authoritative Blob list response omitted the order ETag');
    }
    const listedVersion = normalizeEtag(blob.etag);
    const url = new URL(
      blob.downloadUrl || `${blob.url}${blob.url.includes('?') ? '&' : '?'}download=1`,
    );
    url.searchParams.set('hsb-authoritative-read', `${Date.now()}-${attempt}`);

    const response = await fetchImpl(url, { cache: 'no-store' });
    if (response.status === 404 || response.status === 412) continue;
    if (!response.ok) {
      throw new Error(`Authoritative Blob fetch failed: ${response.status} ${response.statusText}`.trim());
    }

    const body = await response.text();
    const responseVersion = normalizeEtag(response.headers.get('etag'));
    if (!responseVersion || responseVersion !== listedVersion) continue;
    return { body, version: blob.etag };
  }

  throw new Error(
    `Authoritative Blob changed during ${PUBLIC_VERSIONED_READ_MAX_ATTEMPTS} versioned read attempt(s)`,
  );
}

function blobOrderStoreAdapter(token: string): OrderStoreAdapter {
  return {
    kind: 'blob',
    async readVersioned(pathname) {
      try {
        if (getBlobAccessMode() === 'public') {
          return await readPublicOrderBlobVersioned(pathname, token);
        }
        const access = getBlobAccessMode();
        // get() returns the body stream AND the etag in a single call, so the
        // version token always describes exactly the bytes we read. This SDK
        // path is private-store only; public-store reads use the helper above.
        const result = await get(pathname, {
          access,
          token,
          useCache: false,
        });
        if (!result || !result.stream) return null;
        const body = await new Response(result.stream).text();
        const version = normalizeEtagForIfMatch(result.blob.etag);
        if (!version) {
          throw new Error('Private Blob GET response omitted the order ETag');
        }
        return { body, version };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof BlobNotFoundError || isBlobNotFoundError(message)) return null;
        throw new OrderPersistenceError(
          pathname,
          `Versioned order read failed: ${sanitizeBlobErrorMessage(message)}`,
          error,
        );
      }
    },
    async createIfAbsent(pathname, body) {
      try {
        const res = await put(pathname, body, {
          access: getBlobAccessMode(),
          token,
          allowOverwrite: false,
          addRandomSuffix: false,
          contentType: 'application/json',
          // Mutable CAS record — never serve an overwritten copy from CDN cache.
          cacheControlMaxAge: 0,
        });
        return { ok: true, version: res.etag };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isBlobAlreadyExistsError(message)) return { ok: false, reason: 'exists' };
        throw error;
      }
    },
    async replaceIfVersion(pathname, body, expectedVersion) {
      try {
        // THE atomic primitive: the store compares the stored ETag with
        // `ifMatch` and performs the write only if they are equal.
        const res = await put(pathname, body, {
          access: getBlobAccessMode(),
          token,
          allowOverwrite: true,
          addRandomSuffix: false,
          contentType: 'application/json',
          // Mutable CAS record — never serve an overwritten copy from CDN cache.
          cacheControlMaxAge: 0,
          ifMatch: expectedVersion,
        });
        return { ok: true, version: res.etag };
      } catch (error) {
        if (isPreconditionFailure(error)) return { ok: false, reason: 'version_conflict' };
        throw error;
      }
    },
  };
}

function orderVersionOf(body: string): string {
  return `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
}

function parentDirOf(p: string) {
  const i = p.lastIndexOf('/');
  return i === -1 ? '.' : p.slice(0, i);
}

function localOrderStoreAdapter(): OrderStoreAdapter {
  // MUST mirror the layout persistOrder()/getOrder() use for the local store:
  // the blob pathname is `<namespace>/orders/<id>.json`, and on disk that same
  // record lives at `<storeDir>/<id>.json`.
  const basenameOf = (pathname: string) => pathname.slice(pathname.lastIndexOf('/') + 1);
  const fileFor = (pathname: string) => `${getOrderStoreDir()}/${basenameOf(pathname)}`;
  const claimFor = (pathname: string, version: string) =>
    `${getOrderStoreDir()}/.cas/${basenameOf(pathname)}.${version.replace(/[^a-z0-9]/gi, '')}.claim`;

  const readRaw = async (file: string): Promise<string | null> => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };

  return {
    kind: 'local',
    async readVersioned(pathname) {
      const body = await readRaw(fileFor(pathname));
      if (body === null) return null;
      return { body, version: orderVersionOf(body) };
    },
    async createIfAbsent(pathname, body) {
      const file = fileFor(pathname);
      await mkdir(parentDirOf(file), { recursive: true });
      const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      await writeFile(tmp, body, 'utf8');
      try {
        await link(tmp, file); // atomic exclusive create
        return { ok: true, version: orderVersionOf(body) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, reason: 'exists' };
        throw error;
      } finally {
        await unlink(tmp).catch(() => {});
      }
    },
    async replaceIfVersion(pathname, body, expectedVersion) {
      const file = fileFor(pathname);
      const claim = claimFor(pathname, expectedVersion);
      await mkdir(parentDirOf(claim), { recursive: true });
      await mkdir(parentDirOf(file), { recursive: true });

      // Exclusively claim the right to advance FROM `expectedVersion`. Two
      // writers holding the same expected version cannot both claim it.
      const claimTmp = `${claim}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      await writeFile(claimTmp, expectedVersion, 'utf8');
      let claimed = false;
      try {
        try {
          await link(claimTmp, claim);
          claimed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return { ok: false, reason: 'version_conflict' };
          }
          throw error;
        }
        const current = await readRaw(file);
        if (current === null || orderVersionOf(current) !== expectedVersion) {
          return { ok: false, reason: 'version_conflict' };
        }
        const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
        await writeFile(tmp, body, 'utf8');
        await rename(tmp, file);
        return { ok: true, version: orderVersionOf(body) };
      } finally {
        await unlink(claimTmp).catch(() => {});
        if (claimed) await unlink(claim).catch(() => {});
      }
    },
  };
}

let orderStoreAdapterFactoryOverride: ((token: string | undefined) => OrderStoreAdapter) | null = null;

/** Test seam: substitute the versioned store to exercise exact CAS semantics. */
export function __setOrderStoreAdapterFactoryForTests(
  factory: ((token: string | undefined) => OrderStoreAdapter) | null,
): void {
  orderStoreAdapterFactoryOverride = factory;
}

export function __resetOrderStoreAdapterFactoryForTests(): void {
  orderStoreAdapterFactoryOverride = null;
  recentConditionalCommits.clear();
  orderWriteGeneration.clear();
  retractedOrderWrites.clear();
  orderWriteTestCounters.begin = 0;
  orderWriteTestCounters.retract = 0;
  orderWriteTestCounters.forget = 0;
}
// HISTORY_FOUNDATION_ADDITIVE_START_SNAPSHOT
/**
 * P-62 observational seam (parent admission). Counters are collected ONLY
 * while the existing adapter-factory test override is active, and cleared by
 * the existing reset. Pure observation: no callback, no persistence decision.
 */
const orderWriteTestCounters = { begin: 0, retract: 0, forget: 0 };

function countOrderWriteEventForTests(kind: 'begin' | 'retract' | 'forget'): void {
  if (orderStoreAdapterFactoryOverride !== null) orderWriteTestCounters[kind] += 1;
}

export interface OrderStoreTestSnapshot {
  readonly claimedGeneration: number | null;
  readonly cachedVersion: string | null;
  readonly cachedGeneration: number | null;
  readonly cachedBodyDigest: string | null;
  readonly beginCount: number;
  readonly retractCount: number;
  readonly forgetCount: number;
}

/** Read-only frozen metadata; refuses unless the test adapter override is active. */
export function __orderStoreTestSnapshotForTests(orderId?: string): OrderStoreTestSnapshot {
  if (orderStoreAdapterFactoryOverride === null) {
    throw new OrderPersistenceError(orderId ?? 'unknown', 'order_store_test_snapshot:override_inactive');
  }
  const cached = orderId === undefined ? undefined : recentConditionalCommits.get(orderId);
  return Object.freeze({
    claimedGeneration: orderId === undefined ? null : (orderWriteGeneration.get(orderId) ?? 0),
    cachedVersion: cached?.version ?? null,
    cachedGeneration: cached?.generation ?? null,
    cachedBodyDigest: cached ? crypto.createHash('sha256').update(cached.body).digest('hex') : null,
    beginCount: orderWriteTestCounters.begin,
    retractCount: orderWriteTestCounters.retract,
    forgetCount: orderWriteTestCounters.forget,
  });
}
// HISTORY_FOUNDATION_ADDITIVE_END_SNAPSHOT

function resolveOrderStoreAdapter(): OrderStoreAdapter {
  const token = getBlobToken();
  if (orderStoreAdapterFactoryOverride) return orderStoreAdapterFactoryOverride(token);
  if (token) return blobOrderStoreAdapter(token);
  if (requiresDurablePersistence()) {
    throw new OrderPersistenceError(
      'unknown',
      'BLOB_READ_WRITE_TOKEN missing in production — cannot perform a guarded order commit',
    );
  }
  return localOrderStoreAdapter();
}

/** Narrow bound initial-shipping provenance marker access (H3). Never exposes token/adapter/replace/delete. */
export interface InitialShippingProvenanceAccess {
  readonly kind: 'blob' | 'local';
  readonly namespace: string;
  /** Exact marker bytes, null only on qualified synthetic absence; throws => HOLD. */
  read(orderId: string): Promise<{ body: string } | null>;
  /** Create-only attempt; its outcome never confirms alone (callers reread exactly). */
  create(orderId: string, body: string): Promise<'created' | 'exists'>;
  /** True iff the ambient order-store context still equals the captured one. */
  intact(): boolean;
}
/** SDK transport seam (list/fetch/get/put) only; defaults are the real SDK and fetch. */
export interface InitialShippingProvenanceTransport {
  list?: PublicVersionedReadDeps['listImpl'];
  fetch?: typeof fetch;
  get?: (pathname: string, options: { access: 'private'; token: string; useCache: false }) => Promise<unknown>;
  put?: (pathname: string, body: string, options: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Captures namespace, order token, store id, access mode, durable classification
 * and (local only) the marker root synchronously. Throws
 * `initial_shipping_provenance_unavailable` instead of falling back: a missing or
 * invalid token in production/durable environments HOLDs even with a local dir.
 */
export function createInitialShippingProvenanceAccess(
  transport: InitialShippingProvenanceTransport = {},
): InitialShippingProvenanceAccess {
  const unavailable = () => new Error('initial_shipping_provenance_unavailable');
  const invalid = () => new Error('initial_shipping_provenance_invalid');
  const captureContext = () => {
    const namespace = getBlobNamespace();
    const token = getBlobToken() || null;
    const storeId = token ? parseBlobToken(token, 'order').storeId : null;
    const mode = getBlobAccessMode();
    const durable = requiresDurablePersistence();
    const productionLike = durable || !!process.env.VERCEL || process.env.NODE_ENV === 'production';
    const localRoot = token ? null : getOrderStoreDir();
    return { namespace, token, storeId, mode, durable, productionLike, localRoot };
  };
  let captured: ReturnType<typeof captureContext>;
  try {
    captured = captureContext();
  } catch {
    throw unavailable();
  }
  if (!captured.token && captured.productionLike) throw unavailable();
  const { namespace, token, mode, localRoot } = captured;
  const intact = () => {
    try {
      const now = captureContext();
      return now.namespace === captured.namespace && now.token === captured.token && now.storeId === captured.storeId &&
        now.mode === captured.mode && now.durable === captured.durable && now.productionLike === captured.productionLike &&
        now.localRoot === captured.localRoot;
    } catch {
      return false;
    }
  };
  const canonicalId = /^ord_[a-f0-9]{16}$/;
  const markerPathFor = (orderId: string) => {
    if (typeof orderId !== 'string' || !canonicalId.test(orderId)) throw invalid();
    return applyBlobNamespace(`order-provenance/initial-shipping/${orderId}.json`, namespace);
  };
  const assertMarkerBody = (orderId: string, body: string) => {
    const expected = JSON.stringify({ schema: 'hsb.initial-shipping-provenance.v1', orderId, operation: 'initial_checkout_shipping' });
    if (body !== expected) throw invalid();
  };
  const assertIntact = () => {
    if (!intact()) throw new Error('initial_shipping_provenance_context_drift');
  };

  if (token) {
    const listImpl = transport.list ?? ((options) => list(options));
    const fetchImpl = transport.fetch ?? fetch;
    const getImpl = transport.get ?? ((pathname, options) => get(pathname, options));
    const putImpl = transport.put ?? ((pathname, body, options) => put(pathname, body, options as never));
    return {
      kind: 'blob',
      namespace,
      intact,
      async read(orderId) {
        const pathname = markerPathFor(orderId);
        assertIntact();
        if (mode === 'public') {
          // Absence only from authenticated exact-path metadata; a CDN 404 retries then throws.
          const result = await readAuthoritativeOrderBlobVersioned(pathname, token, { listImpl, fetchImpl });
          assertIntact();
          return result === null ? null : { body: result.body };
        }
        let result: unknown;
        try {
          result = await getImpl(pathname, { access: 'private', token, useCache: false });
        } catch (error) {
          // Typed SDK not-found only; never message/HTTP text.
          if (error instanceof BlobNotFoundError) {
            assertIntact();
            return null;
          }
          throw new Error('initial_shipping_provenance_read_failed');
        }
        assertIntact();
        if (result === null) return null;
        const stream = (result as { stream?: unknown } | undefined)?.stream;
        if (!stream) throw new Error('initial_shipping_provenance_malformed_response');
        const body = await new Response(stream as ReadableStream).text();
        assertIntact();
        return { body };
      },
      async create(orderId, body) {
        const pathname = markerPathFor(orderId);
        assertMarkerBody(orderId, body);
        assertIntact();
        try {
          await putImpl(pathname, body, {
            access: mode,
            token,
            allowOverwrite: false,
            addRandomSuffix: false,
            contentType: 'application/json',
            cacheControlMaxAge: 0,
          });
        } catch {
          // Exists, lost response or outage are indistinguishable here: exact reread decides.
          throw new Error('initial_shipping_provenance_create_uncertain');
        }
        assertIntact();
        return 'created';
      },
    };
  }

  const markerRoot = `${localRoot}/order-provenance/initial-shipping/${namespace || '.flat'}`;
  const localFileFor = (orderId: string) => {
    markerPathFor(orderId);
    return `${markerRoot}/${orderId}.json`;
  };
  return {
    kind: 'local',
    namespace,
    intact,
    async read(orderId) {
      const file = localFileFor(orderId);
      assertIntact();
      let body: string;
      try {
        body = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          assertIntact();
          return null;
        }
        throw new Error('initial_shipping_provenance_read_failed');
      }
      assertIntact();
      return { body };
    },
    async create(orderId, body) {
      const file = localFileFor(orderId);
      assertMarkerBody(orderId, body);
      assertIntact();
      await mkdir(markerRoot, { recursive: true });
      const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      await writeFile(tmp, body, { encoding: 'utf8', flag: 'wx' });
      try {
        await link(tmp, file); // atomic exclusive create; never rename over a marker
        return 'created';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
        throw error;
      } finally {
        await unlink(tmp).catch(() => {});
        assertIntact();
      }
    },
  };
}

/** A cached commit, tagged with the write generation that published it. */
interface CachedCommit {
  // r3: the IMMUTABLE string handed to replaceIfVersion, never an object a
  // caller can hold; every read parses a fresh record from it.
  readonly body: string;
  readonly version: string;
  readonly generation: number;
}

const recentConditionalCommits = new Map<string, CachedCommit>();

/**
 * Monotonic per-order write generation.
 *
 * Every writer bumps this SYNCHRONOUSLY before it starts, and may only publish
 * a cache entry afterwards if its own generation is still the newest. Without
 * it, `recentConditionalCommits.set` runs after an `await` with no
 * happens-before relation to any other writer, so a slow acknowledgement can
 * re-insert a record the store has already moved past — resurrecting the very
 * staleness the cache eviction is meant to prevent. That is reachable from two
 * ordinary concurrent `withOrderTransaction` calls, with no direct write
 * involved at all.
 *
 * UNBOUNDED, deliberately — as is `recentConditionalCommits`, which predates
 * this and holds whole order records rather than a number. Serverless instances
 * recycle. If a TTL/LRU is ever added, it MUST prune all three structures
 * (cache, generations, retractions) together
 * and MUST NOT lower a per-order counter while a cache entry for that order
 * survives: a reset counter reissues a generation the surviving entry already
 * claims, after which nothing can publish or evict for that order again.
 */
const orderWriteGeneration = new Map<string, number>();

/**
 * Proven-no-write generations awaiting fold-down, keyed by order id.
 *
 * An entry strands permanently when the generation above it belongs to a writer
 * that published, since publishers never retract — so for a hot order this set
 * grows with the number of lost CAS attempts. Bounded by the same recycling
 * argument as the other two maps, and covered by the pruning warning above.
 */
const retractedOrderWrites = new Map<string, Set<number>>();

/** Claim the newest write generation for this order. Synchronous by contract. */
function beginOrderWrite(orderId: string): number {
  countOrderWriteEventForTests('begin');
  const next = (orderWriteGeneration.get(orderId) ?? 0) + 1;
  orderWriteGeneration.set(orderId, next);
  return next;
}

/** True when no newer write has started since `generation` was claimed. */
function isNewestOrderWrite(orderId: string, generation: number): boolean {
  return orderWriteGeneration.get(orderId) === generation;
}

/**
 * Give a claim back when the write PROVABLY did not happen.
 *
 * A claim exists to say "I may have written, so nothing older than me may
 * publish". A writer that is proven not to have written — a lost CAS, or a
 * create that lost to an existing record — makes no such claim truthfully, and
 * leaving it standing silently strips the publish right from the writer that
 * actually won. That costs a cache entry, and a missing entry pushes the next
 * guarded read onto the fail-closed public-blob path.
 *
 * Retractions must fold in ANY completion order, not just newest-first. Two
 * concurrent no-writers that finish oldest-first would otherwise strand the
 * counter on a value no live writer holds — and a stranded counter suppresses
 * the publish of the writer that actually won, emptying the cache and pushing
 * the next guarded read onto the fail-closed path. So a retraction that is not
 * currently the top is remembered, and the counter is unwound as far as the
 * recorded retractions allow.
 *
 * This can never lower the counter past a live writer: only proven no-writers
 * are ever recorded, and a proven no-writer never publishes. Generations are
 * therefore reusable, but only by writers that have provably written nothing.
 */
function retractOrderWrite(orderId: string, generation: number): void {
  countOrderWriteEventForTests('retract');
  const retracted = retractedOrderWrites.get(orderId) ?? new Set<number>();
  retracted.add(generation);
  retractedOrderWrites.set(orderId, retracted);

  let top = orderWriteGeneration.get(orderId) ?? 0;
  while (retracted.delete(top)) top -= 1;

  if (top <= 0) orderWriteGeneration.delete(orderId);
  else orderWriteGeneration.set(orderId, top);
  if (retracted.size === 0) retractedOrderWrites.delete(orderId);
}

/**
 * Drop this order's read-your-own-writes entry — but NEVER one published by a
 * newer write than `generation`.
 *
 * Evicting is not free. `getBlobAccessMode()` defaults to `'public'`, so a
 * guarded read that misses the cache goes through `readPublicOrderBlobVersioned`,
 * which FAILS CLOSED by throwing when the CDN validator moves under it. The
 * cache is therefore not a latency optimisation — it is what lets a follow-up
 * mutation skip a read that can hard-fail. Every unnecessary eviction converts a
 * guaranteed-correct cache hit into a possible 5xx (the shape PR #137 fixed).
 *
 * So a writer may only clear what it has authority over: its own record, or one
 * older than it. Omitting `generation` means "clear unconditionally", which is
 * only for the test reset hook.
 */
function forgetRecentConditionalCommit(orderId: string, generation?: number): void {
  countOrderWriteEventForTests('forget');
  if (generation !== undefined) {
    const existing = recentConditionalCommits.get(orderId);
    if (existing && existing.generation > generation) return; // a newer write owns it
  }
  recentConditionalCommits.delete(orderId);
}

/**
 * Publish the record a commit just wrote.
 *
 * Two guards, both necessary:
 *  - if a newer write began while this one was in flight, this record may
 *    already be superseded, so it must not be published;
 *  - if a newer write already published, its entry must not be clobbered.
 *
 * A superseded writer clears only entries not newer than its own, so it can
 * tidy up after itself without destroying a fresher writer's correct entry.
 */
function publishConditionalCommit(
  orderId: string,
  body: string,
  version: string,
  generation: number,
): void {
  if (!isNewestOrderWrite(orderId, generation)) {
    forgetRecentConditionalCommit(orderId, generation);
    return;
  }
  // Defence in depth. Unreachable today — but NOT because generations are
  // unique; retraction hands numbers back, so they are reused. It holds because
  // the counter can never fall below a surviving entry's generation: only
  // proven no-writers retract, and a proven no-writer never publishes.
  const existing = recentConditionalCommits.get(orderId);
  if (existing && existing.generation > generation) return;
  recentConditionalCommits.set(orderId, Object.freeze({ body, version, generation }));
}

/** Read an order together with its CAS version token. */
export async function readOrderVersioned(
  orderId: string,
  opts: { preferRecentCommit?: boolean } = {},
): Promise<VersionedOrder | null> {
  if (opts.preferRecentCommit) {
    const recent = recentConditionalCommits.get(orderId);
    // A FRESH parse of the immutable cached body: no caller ever receives an
    // object the cache (or another caller) holds.
    if (recent) return { order: parseOrderRecord(recent.body), version: recent.version, body: recent.body };
  }
  const adapter = resolveOrderStoreAdapter();
  const raw = await adapter.readVersioned(getOrderBlobPath(orderId));
  if (!raw) return null;
  let parsed: OrderRecord;
  try {
    parsed = parseOrderRecord(raw.body);
  } catch (error) {
    throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON', error);
  }
  return { order: parsed, version: raw.version, body: raw.body };
}

/** Create a new order only when its deterministic record path is absent. */
export async function persistNewOrder(order: OrderRecord): Promise<OrderRecord> {
  // A3-3: independently enforced here, not inherited from persistOrder. This is
  // a separate entry point with its own adapter call.
  assertNoConfirmationRequestBytes(order);
  const sanitized = scrubRetiredPrivateFields(order);
  sealConfirmationEnvelopeRefForWrite(sanitized);
  assertCheckoutIntakeOrderContract(sanitized);
  const body = JSON.stringify(sanitized, null, 2);
  // W2 / R7: the empty preimage. A create carrying any confirmation history
  // (state, binding, ledger, write-once scalar or confirmation_* audit) is a
  // proven no-write: no claim, no adapter call, no eviction.
  assertConfirmationHistoryPreserved(order.id, null, body);
  const adapter = resolveOrderStoreAdapter();
  // NO up-front generation claim here, unlike persistOrder. A create that loses
  // to an existing record is a provable no-write, and an up-front claim would
  // suppress the publish of a commit already in flight — destroying a valid
  // entry by a second route, which is exactly what this function must not do.
  // The claim in the `finally` dominates anyway: it runs strictly after the
  // write, so it still invalidates anything published mid-flight.
  //
  // A `reason: 'exists'` result is a PROVABLE no-write in both adapters (blob
  // rejects with BlobAlreadyExists under allowOverwrite:false; the local store
  // gets EEXIST from link() and unlinks its temp file; a `put` retry that
  // re-reports AlreadyExists for our own earlier write is equally harmless,
  // since no cache entry can exist for an order whose record was absent).
  // Such a call has
  // authority over nothing, so evicting would destroy another writer's valid
  // entry and push the next guarded read onto the fail-closed public-blob path.
  // A THROW, by contrast, stays ambiguous and must still evict.
  let mayHaveWritten = true;
  try {
    const created = await adapter.createIfAbsent(getOrderBlobPath(order.id), body);
    if (!created.ok) {
      // ONLY `exists` is provable. The adapter type permits other failure
      // reasons, and a test double may return one; anything else stays
      // ambiguous and must still evict.
      if ('reason' in created && created.reason === 'exists') mayHaveWritten = false;
      throw new OrderPersistenceError(order.id, 'Refusing to overwrite an existing order during creation');
    }
    return sanitized;
  } finally {
    // Same reasoning as persistOrder: re-claim on completion.
    if (mayHaveWritten) forgetRecentConditionalCommit(order.id, beginOrderWrite(order.id));
  }
}

const CHECKOUT_INTENT_FINGERPRINT = /^[a-f0-9]{64}$/;
const CHECKOUT_ORDER_ID = /^ord_[a-f0-9]{16}$/;
const CHECKOUT_ATTEMPT_ID = /^[a-f0-9]{32}$/i;

interface CheckoutAttemptOrderIndex {
  attemptId: string;
  orderId: string;
  createdAt: string;
}

function checkoutAttemptOrderIndexPath(attemptId: string): string {
  return withBlobNamespace(`checkout-attempt-index/${attemptId.toLowerCase()}.json`);
}

function parseCheckoutAttemptOrderIndex(raw: string, attemptId: string): CheckoutAttemptOrderIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout attempt index JSON', error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout attempt index');
  }
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'attemptId,createdAt,orderId'
    || value.attemptId !== attemptId.toLowerCase()
    || typeof value.orderId !== 'string'
    || !CHECKOUT_ORDER_ID.test(value.orderId)
    || typeof value.createdAt !== 'string'
    || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout attempt index');
  }
  return value as unknown as CheckoutAttemptOrderIndex;
}

/** Bind one browser attempt permanently to the canonical semantic order id. */
export async function bindCheckoutAttemptToOrderId(
  attemptId: string,
  orderId: string,
  opts: { store?: OrderStoreAdapter; now?: Date } = {},
): Promise<boolean> {
  if (!CHECKOUT_ATTEMPT_ID.test(attemptId) || !CHECKOUT_ORDER_ID.test(orderId)) return false;
  const normalizedAttemptId = attemptId.toLowerCase();
  const store = opts.store ?? resolveOrderStoreAdapter();
  const pathname = checkoutAttemptOrderIndexPath(normalizedAttemptId);
  const record: CheckoutAttemptOrderIndex = {
    attemptId: normalizedAttemptId,
    orderId,
    createdAt: (opts.now ?? new Date()).toISOString(),
  };
  const created = await store.createIfAbsent(pathname, JSON.stringify(record));
  if (created.ok) return true;
  if (!('reason' in created) || created.reason !== 'exists') return false;
  const existing = await store.readVersioned(pathname);
  if (!existing) return false;
  return parseCheckoutAttemptOrderIndex(existing.body, normalizedAttemptId).orderId === orderId;
}

/** Resolve a new indexed attempt; null lets legacy callers use the old derivation. */
export async function resolveCheckoutOrderIdForAttempt(
  attemptId: string,
  opts: { store?: OrderStoreAdapter } = {},
): Promise<string | null> {
  if (!CHECKOUT_ATTEMPT_ID.test(attemptId)) return null;
  const normalizedAttemptId = attemptId.toLowerCase();
  const store = opts.store ?? resolveOrderStoreAdapter();
  const existing = await store.readVersioned(checkoutAttemptOrderIndexPath(normalizedAttemptId));
  return existing ? parseCheckoutAttemptOrderIndex(existing.body, normalizedAttemptId).orderId : null;
}

/**
 * The proposed order id is derived from a browser attempt, so ONE attempt
 * proposes the same id for whatever content it currently holds. This refusal is
 * what stops a second semantic intent from being bound to an order that already
 * belongs to another one: that binding is durable, so it would answer 409 for
 * the refused content forever — in this attempt and in every later one.
 */
export class CheckoutIntentOwnershipError extends OrderPersistenceError {
  constructor(orderId: string, message: string, cause?: unknown) {
    super(orderId, message, cause);
    this.name = 'CheckoutIntentOwnershipError';
  }
}

interface CheckoutOrderIntentOwner {
  orderId: string;
  fingerprint: string;
  createdAt: string;
}

function checkoutOrderIntentOwnerPath(orderId: string): string {
  return withBlobNamespace(`checkout-order-intent-owners/${orderId}.json`);
}

function parseCheckoutOrderIntentOwner(raw: string, orderId: string): CheckoutOrderIntentOwner {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new OrderPersistenceError(orderId, 'Invalid checkout order ownership JSON', error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrderPersistenceError(orderId, 'Invalid checkout order ownership record');
  }
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'createdAt,fingerprint,orderId'
    || value.orderId !== orderId
    || typeof value.fingerprint !== 'string'
    || !CHECKOUT_INTENT_FINGERPRINT.test(value.fingerprint)
    || typeof value.createdAt !== 'string'
    || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new OrderPersistenceError(orderId, 'Invalid checkout order ownership record');
  }
  return value as unknown as CheckoutOrderIntentOwner;
}

type CheckoutOrderReader = (orderId: string) => Promise<OrderRecord | null>;

interface CheckoutIntentClaimOptions {
  store?: OrderStoreAdapter;
  now?: Date;
  /** The authoritative order read, injectable so tests can drive it directly. */
  readOrder?: CheckoutOrderReader;
}

/**
 * Prove — durably, before any claim exists — that this semantic intent may use
 * this order id. Ownership is create-if-absent and permanent: a released or
 * retired order id stays owned by the intent that held it, so no later intent
 * can inherit its provider history.
 *
 * A missing ownership record is not consent. Orders written before this index
 * existed carry their owner on the record itself, and an order that already has
 * provider evidence without a recorded owner can never be proven compatible, so
 * both fail closed rather than adopting somebody else's payable Session.
 */
async function reserveCheckoutOrderIdForIntent(
  fingerprint: string,
  orderId: string,
  opts: CheckoutIntentClaimOptions,
): Promise<void> {
  const store = opts.store ?? resolveOrderStoreAdapter();
  const pathname = checkoutOrderIntentOwnerPath(orderId);
  const existing = await store.readVersioned(pathname);
  if (existing) {
    const owner = parseCheckoutOrderIntentOwner(existing.body, orderId);
    if (owner.fingerprint === fingerprint) return;
    throw new CheckoutIntentOwnershipError(orderId, 'Checkout order id belongs to a different checkout intent');
  }

  const readOrder = opts.readOrder ?? ((id: string) => getOrderAuthoritative(id));
  const order = await readOrder(orderId);
  if (order) {
    const recordedOwner = order.checkoutIntentFingerprint;
    if (typeof recordedOwner === 'string' && CHECKOUT_INTENT_FINGERPRINT.test(recordedOwner)) {
      if (recordedOwner !== fingerprint) {
        // Heal the index from the record that already settled this, so the next
        // request refuses without another authoritative order read.
        await store.createIfAbsent(pathname, JSON.stringify({
          orderId,
          fingerprint: recordedOwner,
          createdAt: (opts.now ?? new Date()).toISOString(),
        } satisfies CheckoutOrderIntentOwner));
        throw new CheckoutIntentOwnershipError(orderId, 'Checkout order id belongs to a different checkout intent');
      }
    } else if (hasCheckoutProviderEvidence(order)) {
      throw new CheckoutIntentOwnershipError(
        orderId,
        'Checkout order id has provider evidence with no provable semantic owner',
      );
    }
  }

  const record: CheckoutOrderIntentOwner = {
    orderId,
    fingerprint,
    createdAt: (opts.now ?? new Date()).toISOString(),
  };
  const created = await store.createIfAbsent(pathname, JSON.stringify(record));
  if (created.ok) return;
  if (!('reason' in created) || created.reason !== 'exists') {
    throw new OrderPersistenceError(orderId, 'Checkout order ownership write was not authoritative');
  }
  // Lost the create race: the winner decides, and only an exact match proceeds.
  const settled = await store.readVersioned(pathname);
  if (!settled) throw new OrderPersistenceError(orderId, 'Checkout order ownership exists but cannot be read');
  if (parseCheckoutOrderIntentOwner(settled.body, orderId).fingerprint !== fingerprint) {
    throw new CheckoutIntentOwnershipError(orderId, 'Checkout order id belongs to a different checkout intent');
  }
}

/**
 * Is this claim's order id provably NOT this intent's order — i.e. is another
 * intent provably holding it?
 *
 * Two independent records must agree: the order carries a different semantic
 * owner, AND that owner's own claim points back at this order. One of them
 * alone is not proof. An order record can be rewritten to a fingerprint nobody
 * claims, and that is an unexplained state to reconcile, not a licence to walk
 * away from a payable Session this intent may still own. Absence proves nothing
 * either: a concurrent request may be about to create exactly that record.
 */
async function claimIsProvablyMisbound(
  fingerprint: string,
  orderId: string,
  opts: CheckoutIntentClaimOptions,
): Promise<boolean> {
  const readOrder = opts.readOrder ?? ((id: string) => getOrderAuthoritative(id));
  const order = await readOrder(orderId);
  if (!order) return false;
  const recordedOwner = order.checkoutIntentFingerprint;
  if (typeof recordedOwner !== 'string'
    || !CHECKOUT_INTENT_FINGERPRINT.test(recordedOwner)
    || recordedOwner === fingerprint) return false;
  const store = opts.store ?? resolveOrderStoreAdapter();
  const ownerClaim = await store.readVersioned(checkoutIntentClaimPath(recordedOwner));
  if (!ownerClaim) return false;
  try {
    return parseCheckoutIntentClaim(ownerClaim.body, recordedOwner).orderId === orderId;
  } catch {
    // An unreadable claim for the recorded owner is not proof of anything.
    return false;
  }
}

interface CheckoutIntentClaim {
  fingerprint: string;
  orderId: string | null;
  previousOrderId: string | null;
  retiredOrderIds: readonly string[];
  generation: number;
  updatedAt: string;
}

function checkoutIntentClaimPath(fingerprint: string): string {
  return withBlobNamespace(`checkout-intent-claims/${fingerprint}.json`);
}

function parseCheckoutIntentClaim(raw: string, fingerprint: string): CheckoutIntentClaim {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout intent claim JSON', error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout intent claim');
  }
  const value = parsed as Record<string, unknown>;
  const hasHistory = Object.prototype.hasOwnProperty.call(value, 'retiredOrderIds');
  const expectedKeys = hasHistory
    ? 'fingerprint,generation,orderId,previousOrderId,retiredOrderIds,updatedAt'
    : 'fingerprint,generation,orderId,previousOrderId,updatedAt';
  if (Object.keys(value).sort().join(',') !== expectedKeys
    || value.fingerprint !== fingerprint
    || (value.orderId !== null && (typeof value.orderId !== 'string' || !CHECKOUT_ORDER_ID.test(value.orderId)))
    || (value.previousOrderId !== null
      && (typeof value.previousOrderId !== 'string' || !CHECKOUT_ORDER_ID.test(value.previousOrderId)))
    || !Number.isSafeInteger(value.generation)
    || (value.generation as number) < 0
    || typeof value.updatedAt !== 'string'
    || !Number.isFinite(Date.parse(value.updatedAt))
    || (value.orderId === null && value.previousOrderId === null)) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout intent claim');
  }
  // Legacy records can prove complete history only before the second release.
  // Never reconstruct a multigeneration history from just its latest owner.
  if (!hasHistory && (value.generation as number) > 1) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout intent claim: incomplete retirement history');
  }
  const retiredOrderIds = hasHistory
    ? value.retiredOrderIds
    : value.previousOrderId === null ? [] : [value.previousOrderId];
  if (!Array.isArray(retiredOrderIds)
    || retiredOrderIds.some((id) => typeof id !== 'string' || !CHECKOUT_ORDER_ID.test(id))
    || retiredOrderIds.length !== value.generation
    || new Set(retiredOrderIds).size !== retiredOrderIds.length
    || (retiredOrderIds[retiredOrderIds.length - 1] ?? null) !== value.previousOrderId
    || (value.orderId !== null && retiredOrderIds.includes(value.orderId))) {
    throw new OrderPersistenceError('unknown', 'Invalid checkout intent claim: invalid retirement history');
  }
  return { ...value, retiredOrderIds } as unknown as CheckoutIntentClaim;
}

/**
 * Atomically choose one durable order id for byte-identical purchased content.
 *
 * Browser attempt ids remain lease capabilities, not payment identities. Two
 * Private tabs may carry different attempts, but create-if-absent/CAS on this
 * claim path gives both requests one canonical order path before either can
 * touch a provider. A released generation permits one replacement only after
 * the old provider state was independently proven terminal.
 */
export async function claimCheckoutIntentOrderId(
  fingerprint: string,
  proposedOrderId: string,
  opts: CheckoutIntentClaimOptions = {},
): Promise<{ orderId: string; generation: number }> {
  if (!CHECKOUT_INTENT_FINGERPRINT.test(fingerprint) || !CHECKOUT_ORDER_ID.test(proposedOrderId)) {
    throw new OrderPersistenceError(proposedOrderId, 'Invalid checkout intent claim input');
  }
  const store = opts.store ?? resolveOrderStoreAdapter();
  const now = () => (opts.now ?? new Date()).toISOString();
  const pathname = checkoutIntentClaimPath(fingerprint);

  // Nothing claims an order id it has not been proven to own. The ownership
  // record is written FIRST and only for a genuinely new proposal, so a refused
  // intent leaves no claim behind to poison its own content later.
  if (!await store.readVersioned(pathname)) {
    await reserveCheckoutOrderIdForIntent(fingerprint, proposedOrderId, opts);
    const initial: CheckoutIntentClaim = {
      fingerprint,
      orderId: proposedOrderId,
      previousOrderId: null,
      retiredOrderIds: [],
      generation: 0,
      updatedAt: now(),
    };
    const created = await store.createIfAbsent(pathname, JSON.stringify(initial));
    if (created.ok) return { orderId: proposedOrderId, generation: 0 };
    if (!('reason' in created) || created.reason !== 'exists') {
      throw new OrderPersistenceError(proposedOrderId, 'Checkout intent claim write was not authoritative');
    }
  }

  for (let attempt = 0; attempt < ORDER_TRANSACTION_MAX_ATTEMPTS; attempt += 1) {
    const existing = await store.readVersioned(pathname);
    if (!existing) {
      throw new OrderPersistenceError(proposedOrderId, 'Checkout intent claim exists but cannot be read');
    }
    const claim = parseCheckoutIntentClaim(existing.body, fingerprint);
    if (claim.orderId) {
      if (claim.orderId === proposedOrderId
        || !await claimIsProvablyMisbound(fingerprint, claim.orderId, opts)) {
        return { orderId: claim.orderId, generation: claim.generation };
      }
      // A claim written before order ids were owned, pointing at an order that
      // provably belongs to another intent. It can never be honoured — every
      // request for this content would reconcile forever — so retire that id
      // and let this generation converge somewhere payable. No provider state
      // is touched: the mis-bound order keeps its own owner, Session and lease.
      const repaired: CheckoutIntentClaim = {
        ...claim,
        orderId: null,
        previousOrderId: claim.orderId,
        retiredOrderIds: [...claim.retiredOrderIds, claim.orderId],
        generation: claim.generation + 1,
        updatedAt: now(),
      };
      await store.replaceIfVersion(pathname, JSON.stringify(repaired), existing.version);
      continue;
    }
    if (claim.retiredOrderIds.includes(proposedOrderId)) {
      throw new OrderPersistenceError(proposedOrderId, 'Retired checkout intent order cannot reacquire its released generation');
    }
    await reserveCheckoutOrderIdForIntent(fingerprint, proposedOrderId, opts);
    const replacement: CheckoutIntentClaim = {
      ...claim,
      orderId: proposedOrderId,
      updatedAt: now(),
    };
    const replaced = await store.replaceIfVersion(pathname, JSON.stringify(replacement), existing.version);
    if (replaced.ok) return { orderId: proposedOrderId, generation: replacement.generation };
  }
  throw new OrderPersistenceError(proposedOrderId, 'Checkout intent claim remained contended');
}

/**
 * Release one exact terminal order generation. A stale caller may acknowledge
 * its own previous release, but can never clear a newer active order id.
 */
export async function releaseCheckoutIntentOrderId(
  fingerprint: string,
  retiredOrderId: string,
  observedGeneration: number,
  opts: { store?: OrderStoreAdapter; now?: Date } = {},
): Promise<boolean> {
  if (!CHECKOUT_INTENT_FINGERPRINT.test(fingerprint)
    || !CHECKOUT_ORDER_ID.test(retiredOrderId)
    || !Number.isInteger(observedGeneration)
    || observedGeneration < 0) return false;
  const store = opts.store ?? resolveOrderStoreAdapter();
  const pathname = checkoutIntentClaimPath(fingerprint);
  for (let attempt = 0; attempt < ORDER_TRANSACTION_MAX_ATTEMPTS; attempt += 1) {
    const existing = await store.readVersioned(pathname);
    if (!existing) return false;
    const claim = parseCheckoutIntentClaim(existing.body, fingerprint);
    if (claim.orderId !== retiredOrderId || claim.generation !== observedGeneration) {
      return claim.orderId === null
        && claim.previousOrderId === retiredOrderId
        && claim.generation === observedGeneration + 1;
    }
    const released: CheckoutIntentClaim = {
      ...claim,
      orderId: null,
      previousOrderId: retiredOrderId,
      retiredOrderIds: [...claim.retiredOrderIds, retiredOrderId],
      generation: claim.generation + 1,
      updatedAt: (opts.now ?? new Date()).toISOString(),
    };
    const replaced = await store.replaceIfVersion(pathname, JSON.stringify(released), existing.version);
    if (replaced.ok) return true;
  }
  return false;
}

export async function persistOrResumeCheckoutOrder(
  order: OrderRecord,
  opts: { now?: Date } = {},
): Promise<OrderRecord> {
  try {
    return await persistNewOrder(order);
  } catch (error) {
    // A proven history refusal is final: no resume read, lease check or claim.
    if (error instanceof ConfirmationHistoryRefusal) throw error;
    const existing = await getOrderAuthoritative(order.id);
    if (!(error instanceof OrderPersistenceError)
      || existing?.paymentStatus !== 'pending'
      || (existing.checkoutIntakeMediaRetention?.status !== undefined
        && existing.checkoutIntakeMediaRetention.status !== 'active')
      || !order.checkoutFingerprint
      || existing.checkoutAttemptId !== order.checkoutAttemptId
      || existing.checkoutFingerprint !== order.checkoutFingerprint) throw error;

    // A completed create-before-bind retry may immediately resume the exact
    // already-bound Session. No media or order mutation is needed in that path.
    if (existing.stripeSessionId) return existing;

    const now = opts.now ?? new Date();
    const leaseExpiresAt = Date.parse(existing.checkoutLeaseExpiresAt ?? '');
    if (existing.checkoutLeaseId && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > now.getTime()) {
      throw new OrderPersistenceError(order.id, 'checkout_attempt_in_progress');
    }

    const claimed = await withOrderTransaction<OrderRecord | null>(order.id, (current) => {
      if (current.paymentStatus !== 'pending'
        || (current.checkoutIntakeMediaRetention?.status !== undefined
          && current.checkoutIntakeMediaRetention.status !== 'active')
        || current.stripeSessionId
        || current.checkoutAttemptId !== order.checkoutAttemptId
        || current.checkoutFingerprint !== order.checkoutFingerprint) {
        return { abort: null };
      }
      const currentExpiry = Date.parse(current.checkoutLeaseExpiresAt ?? '');
      if (current.checkoutLeaseId && Number.isFinite(currentExpiry) && currentExpiry > now.getTime()) {
        return { abort: null };
      }
      const updated = {
        ...current,
        checkoutLeaseId: order.checkoutLeaseId,
        checkoutLeaseExpiresAt: order.checkoutLeaseExpiresAt,
      };
      return { commit: updated, result: updated };
    });
    if (claimed) return claimed;
    throw error;
  }
}

/** Atomically verify ownership and extend the checkout lease before a slow side effect. */
export async function renewCheckoutLease(
  orderId: string,
  checkoutLeaseId: string,
  checkoutFingerprint: string,
  opts: { now?: Date; leaseMs?: number } = {},
): Promise<OrderRecord | null> {
  const now = opts.now ?? new Date();
  const leaseMs = opts.leaseMs ?? 5 * 60_000;
  return withOrderTransaction<OrderRecord | null>(orderId, (current) => {
    if (current.paymentStatus !== 'pending'
      || (current.checkoutIntakeMediaRetention?.status !== undefined
        && current.checkoutIntakeMediaRetention.status !== 'active')
      || current.stripeSessionId
      || current.checkoutLeaseId !== checkoutLeaseId
      || current.checkoutFingerprint !== checkoutFingerprint) {
      return { abort: null };
    }
    const updated = {
      ...current,
      checkoutLeaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    };
    return { commit: updated, result: updated };
  });
}

/**
 * Commit an order record only if the stored version is still `expectedVersion`.
 *
 * This function OWNS the `recentConditionalCommits` invariant. It is exported
 * and called directly outside `withOrderTransaction` (e.g. the print rebuild in
 * rebuild-print-order.ts), so cache maintenance lives here rather than in the
 * transaction helper — otherwise every such caller silently advances the store
 * while leaving a stale entry behind, and the next guarded transaction decides
 * against superseded state.
 */
export async function commitOrderConditional(
  order: OrderRecord,
  expectedVersion: string,
): Promise<ConditionalCommitResult> {
  // A3-3 boundary first: an inline envelope is refused with zero store calls.
  assertNoConfirmationRequestBytes(order);
  const adapter = resolveOrderStoreAdapter();
  // W3 (r3 exported_commit): read the preimage at expectedVersion BEFORE any
  // generation claim. Absent or moved: the existing lost-CAS result, zero
  // writes, no generation or cache effect. A read error likewise propagates
  // before any claim.
  const raw = await adapter.readVersioned(getOrderBlobPath(order.id));
  if (raw === null || raw.version !== expectedVersion) return { ok: false, reason: 'version_conflict' };
  return commitOrderConditionalWithPreimage(adapter, order, expectedVersion, raw.body);
}
// HISTORY_FOUNDATION_ADDITIVE_START_PRIVATE_COMMIT

/** Private W3/W4 variant: the caller supplies the exact preimage bytes for expectedVersion. */
async function commitOrderConditionalWithPreimage(
  adapter: OrderStoreAdapter,
  order: OrderRecord,
  expectedVersion: string,
  preimageBody: string,
): Promise<ConditionalCommitResult> {
  // Claimed synchronously, before any await, so a concurrent writer cannot
  // interleave between the claim and the write.
  const generation = beginOrderWrite(order.id);
  let result: ConditionalCommitResult;
  try {
    // A3-3: the CAS path is enforced independently of the two unconditional
    // writers. It is the path a legacy read-modify-write reaches, and the one a
    // future dispatch commit will use.
    assertNoConfirmationRequestBytes(order);
    const sanitized = scrubRetiredPrivateFields(order);
    sealConfirmationEnvelopeRefForWrite(sanitized);
    assertCheckoutIntakeOrderContract(sanitized);
    const body = JSON.stringify(sanitized, null, 2);
    try {
      assertConfirmationHistoryPreserved(order.id, preimageBody, body);
    } catch (refusal) {
      // R8 path 1: proven no-write — retract exactly once, never evict.
      // Any other error falls to the ordinary eviction below, exactly once.
      if (refusal instanceof ConfirmationHistoryRefusal) retractOrderWrite(order.id, generation);
      throw refusal;
    }
    result = await adapter.replaceIfVersion(getOrderBlobPath(order.id), body, expectedVersion);
    if (result.ok) publishConditionalCommit(order.id, body, result.version, generation);
  } catch (error) {
    if (error instanceof ConfirmationHistoryRefusal) throw error;
    // Ambiguous: the write may or may not have landed, so anything this write
    // or an older one published is suspect. A newer writer's entry is not.
    // Exactly one eviction per uncertain outcome.
    forgetRecentConditionalCommit(order.id, generation);
    throw error;
  }
  if (result.ok) {
    // published above, inside the guarded block, with the exact body string
  }
  // A LOST CAS deliberately evicts nothing. This write did not land, so it
  // learned nothing about current truth — and the entry it would have evicted
  // belongs to the writer that WON and is still correct. Evicting here is what
  // reopens the fail-closed public-blob read (see forgetRecentConditionalCommit).
  // The transaction retry does not need it either: attempt 2+ reads with
  // preferRecentCommit: false and so always re-reads authoritative state.
  //
  // It must also give its CLAIM back. A lost CAS is a provable no-write, so
  // holding the newest generation can suppress the publish of the writer that
  // actually won — the same lost cache entry, reached a different way.
  //
  // This closes the case where the retraction happens BEFORE the winner's
  // acknowledgement resolves. The reverse ordering — a loser that claims before
  // the winner publishes and retracts after — still costs that publish, because
  // the winner has already given up by then. That is a cache MISS, not a wrong
  // answer: the read path retries with backoff and the store is authoritative.
  // Recovering it would mean stashing the suppressed record and replaying it on
  // fold-down, which is a fourth structure; deliberately not built here.
  else retractOrderWrite(order.id, generation);
  return result;
}
// HISTORY_FOUNDATION_ADDITIVE_END_PRIVATE_COMMIT

// ── Pure record transforms (compose a whole mutation before committing) ─────

/** Pure equivalent of updateFulfillmentState's merge. Performs no I/O. */
export function applyFulfillmentPatchTo(
  existing: OrderRecord,
  patch: FulfillmentPatch,
  now: string = new Date().toISOString(),
): OrderRecord {
  const effectivePaymentStatus = patch.paymentStatus ?? existing.paymentStatus;
  if (patchRequiresPaidOrder(patch) && effectivePaymentStatus !== 'paid') {
    throw new Error(
      `[orders] Refusing fulfillment mutation for ${existing.id}: paymentStatus=${effectivePaymentStatus}`,
    );
  }
  return { ...existing, ...patch, updatedAt: now };
}

/** Pure equivalent of appendAuditEvent's append. Performs no I/O. */
export function appendAuditEventTo(
  existing: OrderRecord,
  event: Omit<ReviewAuditEvent, 'at'> & { at?: string },
  now: string = new Date().toISOString(),
): OrderRecord {
  const entry: ReviewAuditEvent = {
    at: event.at ?? now,
    type: event.type,
    ...(event.pageIndex != null ? { pageIndex: event.pageIndex } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.meta ? { meta: event.meta } : {}),
  };
  return { ...existing, auditEvents: [...(existing.auditEvents ?? []), entry], updatedAt: now };
}

// ── The guarded transaction ────────────────────────────────────────────────

export type OrderTransactionOutcome<T> =
  | { commit: OrderRecord; result: T }
  | { abort: T };

export const ORDER_TRANSACTION_MAX_ATTEMPTS = 5;

/**
 * Whole-mutation optimistic CAS with bounded retry.
 *
 * On every attempt the order is re-read WITH its version, the caller recomputes
 * the entire intended mutation against that fresh record (so all approval,
 * capability and payment invariants are re-evaluated on the latest state, and
 * unrelated concurrent changes are carried forward rather than clobbered), and
 * the result is committed conditionally on that version.
 */
export async function withOrderTransaction<T>(
  orderId: string,
  mutate: (order: OrderRecord) => Promise<OrderTransactionOutcome<T>> | OrderTransactionOutcome<T>,
  opts: { maxAttempts?: number; notFound?: () => T } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? ORDER_TRANSACTION_MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await readOrderVersioned(orderId, { preferRecentCommit: attempt === 1 });
    if (!current) {
      if (opts.notFound) return opts.notFound();
      throw new OrderPersistenceError(orderId, 'Order not found for guarded commit');
    }
    const outcome = await mutate(current.order);
    if ('abort' in outcome) return outcome.abort;
    // commitOrderConditional owns the cache: it publishes the committed record
    // when this write is still the newest, and evicts otherwise. Doing it here
    // as well would re-introduce an unguarded `set` after the await.
    // The preimage is the exact stored/cached STRING for current.version,
    // never the object `mutate` received.
    const committed = current.body === undefined
      ? await commitOrderConditional(outcome.commit, current.version)
      : await commitOrderConditionalWithPreimage(
        resolveOrderStoreAdapter(), outcome.commit, current.version, current.body);
    if (committed.ok) return outcome.result;
  }
  throw new OrderVersionConflictError(orderId, maxAttempts);
}

// ── NBT: the namespace-bound order transaction substrate (architecture §N) ──
//
// Every function above resolves the Blob namespace from the ambient
// environment at each call, so a transaction that starts in one namespace can
// read, retry or commit in another if the environment moves underneath it. The
// functions below take the namespace as DATA instead: a branded, frozen
// binding fixes the record path once per call, and every read, every CAS retry
// read, the conditional commit, the ref boundary and seal, the checkout-intake
// contract and the returned provenance use it. They are additive. No existing
// function calls them, and every existing caller keeps its ambient behaviour.
//
// Invariants (architecture §N.8), stated once for the whole block:
//   INB-1  One path per call: `recordPath` is computed once from
//          (binding.namespace, orderId) at entry, and every readVersioned and
//          every replaceIfVersion of the call receives exactly that string.
//   INB-2  No ambient namespace: nothing here reads the environment or derives
//          a namespace or path from it.
//   INB-3  Bound validation: the checkout-intake contract (read and commit) and
//          the ref boundary and ref seal (commit) evaluate against the binding.
//   INB-4  No cache: bound reads never consult the id-keyed read-your-own-writes
//          cache and bound commits never publish to it; they claim, evict and
//          retract write generations like a writer that does not publish.
//   INB-5  Adapter once: the order-store adapter is resolved once per call.
//   INB-6  Guard: `beforeCommit` runs once per commit attempt, synchronously,
//          after `mutate` returned and after the boundary checks, with no await
//          before the adapter write; anything but `true` means zero writes and
//          `commit_refused`.
//   INB-7  Provenance truth: provenance lists the pathnames actually passed to
//          the adapter, recorded at the call site.
//   INB-8  Branded bindings: only objects returned by `bindOrderNamespace`.
//   INB-9  Commit identity: `commit.id === orderId`, or nothing is written.
//   INB-10 Existing API unchanged.

/** Frozen. Accepted only if produced by `bindOrderNamespace` (module-private brand). */
export interface OrderNamespaceBinding {
  readonly namespace: string;
}

export type OrderNamespaceBindingResult =
  | { ok: true; binding: OrderNamespaceBinding }
  | { ok: false; problem: 'namespace_invalid' };

/** The brand. A forged, copied or proxied binding is not in it. */
const orderNamespaceBindings = new WeakSet<object>();

/**
 * Bind a namespace for the NBT functions.
 *
 * The grammar is the one in `blob-namespace.ts` (`''` for flat, otherwise one
 * canonical path segment), re-used rather than copied: the candidate is
 * accepted only if `getBlobNamespace` evaluated on an object literal holding
 * it — never on `process.env` — returns it unchanged.
 */
export function bindOrderNamespace(namespace: string): OrderNamespaceBindingResult {
  if (typeof namespace !== 'string') return { ok: false, problem: 'namespace_invalid' };
  let resolved: string;
  try {
    // The casts are type-only: the argument is this object literal, never the ambient environment.
    resolved = getBlobNamespace({ HSB_BLOB_NAMESPACE: namespace } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv);
  } catch {
    return { ok: false, problem: 'namespace_invalid' };
  }
  if (resolved !== namespace) return { ok: false, problem: 'namespace_invalid' };
  const binding: OrderNamespaceBinding = Object.freeze({ namespace });
  orderNamespaceBindings.add(binding);
  return { ok: true, binding };
}

/** The record path for `orderId` under the binding: the order store's join, with the namespace as data. */
export function orderRecordPathInNamespace(binding: OrderNamespaceBinding, orderId: string): string {
  if (!orderNamespaceBindings.has(binding)) {
    throw new OrderPersistenceError(orderId, 'order_namespace_binding:binding_invalid');
  }
  return applyBlobNamespace(`orders/${orderId}.json`, binding.namespace);
}

export interface OrderNamespaceProvenance {
  /** `binding.namespace`. */
  readonly namespace: string;
  /** Computed once, at entry, from (binding.namespace, orderId). */
  readonly recordPath: string;
  /** The pathname actually passed to every `adapter.readVersioned`. */
  readonly readPaths: readonly string[];
  /** The pathname actually passed to every `adapter.replaceIfVersion`. */
  readonly commitPaths: readonly string[];
  /** The number of reads. */
  readonly attempts: number;
  readonly outcome: 'read' | 'not_found' | 'aborted' | 'committed' | 'commit_refused';
}

export type BoundOrderRead = Readonly<{
  found: VersionedOrder | null;
  provenance: OrderNamespaceProvenance;
}>;

export type BoundOrderTransactionResult<T> = Readonly<
  | { status: 'committed' | 'aborted' | 'not_found'; result: T; provenance: OrderNamespaceProvenance }
  | { status: 'commit_refused'; provenance: OrderNamespaceProvenance }
>;

/**
 * The fourth writer at the record boundary, after `persistOrderUnsafe`,
 * `persistNewOrder` and `commitOrderConditional`. Private: the only way to
 * reach it is `withOrderTransactionInNamespace`.
 *
 * It enforces the same boundary as `commitOrderConditional`, in the same order,
 * against the bound namespace; serializes BEFORE the guard so no
 * caller-reachable code (a `toJSON`, say) runs between the guard and the
 * write; and then lets the caller's guard refuse, with nothing but the
 * `commitPaths` append between the guard's return and the adapter call.
 *
 * It never publishes to the id-keyed cache: that cache is keyed by order id
 * only, and a record committed under one namespace must never be served to an
 * ambient transaction running under another. It still claims a generation
 * first, evicts what it has authority over when the write may have landed, and
 * retracts when the write provably did not.
 */
async function commitOrderConditionalInNamespace(
  adapter: OrderStoreAdapter,
  binding: OrderNamespaceBinding,
  recordPath: string,
  orderId: string,
  order: OrderRecord,
  expectedVersion: string,
  beforeCommit: (() => boolean) | undefined,
  commitPaths: string[],
  preimageBody: string,
): Promise<ConditionalCommitResult | 'refused'> {
  // Claimed synchronously, before any await.
  const generation = beginOrderWrite(orderId);
  let result: ConditionalCommitResult;
  try {
    assertNoConfirmationRequestBytes(order, binding.namespace);
    const sanitized = scrubRetiredPrivateFields(order);
    sealConfirmationEnvelopeRefForWrite(sanitized, binding.namespace);
    assertCheckoutIntakeOrderContract(sanitized, binding.namespace);
    const body = JSON.stringify(sanitized, null, 2);
    try {
      // History R1-R7 on the raw preimage bytes, BEFORE beforeCommit.
      assertConfirmationHistoryPreserved(orderId, preimageBody, body);
    } catch (refusal) {
      // R8 path 1: retract once, no eviction. Any other error: ordinary eviction below.
      if (refusal instanceof ConfirmationHistoryRefusal) retractOrderWrite(orderId, generation);
      throw refusal;
    }
    if (beforeCommit !== undefined) {
      // Caller code that can only refuse: anything but a returned `true` — a
      // `false`, a thenable, any other value, or a throw — is a provable
      // no-write, and a guard throw is not rethrown.
      let allowed: unknown;
      try {
        allowed = beforeCommit();
      } catch {
        allowed = false;
      }
      if (allowed !== true) {
        retractOrderWrite(orderId, generation);
        return 'refused';
      }
    }
    commitPaths.push(recordPath);
    result = await adapter.replaceIfVersion(recordPath, body, expectedVersion);
  } catch (error) {
    // R8 path 1 already retracted: never evict on a proven history refusal.
    if (error instanceof ConfirmationHistoryRefusal) throw error;
    // Ambiguous: the write may or may not have landed.
    forgetRecentConditionalCommit(orderId, generation);
    throw error;
  }
  // Landed: evict what this write has authority over, and publish nothing.
  if (result.ok) forgetRecentConditionalCommit(orderId, generation);
  // Lost CAS: a provable no-write gives its claim back.
  else retractOrderWrite(orderId, generation);
  return result;
}

/**
 * Read an order and its CAS version at the bound record path (INB-1…INB-10).
 *
 * Exactly one adapter read, never the id-keyed cache. The body goes through
 * the single deserialization site, `parseOrderRecord`, so the retired-field
 * scrub and the checkout-intake contract both run, the contract against the
 * bound namespace.
 */
export async function readOrderVersionedInNamespace(
  binding: OrderNamespaceBinding,
  orderId: string,
): Promise<BoundOrderRead> {
  if (!orderNamespaceBindings.has(binding)) {
    throw new OrderPersistenceError(orderId, 'order_namespace_binding:binding_invalid');
  }
  if (typeof orderId !== 'string' || orderId === '' || orderId.includes('/') || orderId.includes('\\')) {
    throw new OrderPersistenceError('unknown', 'order_namespace_binding:order_id_invalid');
  }
  const recordPath = orderRecordPathInNamespace(binding, orderId);
  const adapter = resolveOrderStoreAdapter();
  const readPaths: string[] = [];
  const provenance = (outcome: 'read' | 'not_found'): OrderNamespaceProvenance => Object.freeze({
    namespace: binding.namespace,
    recordPath,
    readPaths: Object.freeze([...readPaths]),
    commitPaths: Object.freeze([] as string[]),
    attempts: readPaths.length,
    outcome,
  });

  readPaths.push(recordPath);
  const raw = await adapter.readVersioned(recordPath);
  if (raw === null) return Object.freeze({ found: null, provenance: provenance('not_found') });
  let parsed: OrderRecord;
  try {
    parsed = parseOrderRecord(raw.body, binding.namespace);
  } catch (error) {
    throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON', error);
  }
  return Object.freeze({ found: { order: parsed, version: raw.version }, provenance: provenance('read') });
}

/**
 * `withOrderTransaction`, bound to one namespace (INB-1…INB-10).
 *
 * Every attempt — the first and every CAS retry — reads the adapter at the one
 * record path computed at entry; the id-keyed cache is never consulted. The
 * decision is recomputed against each fresh read, a commit for any other order
 * id is refused before anything is written, and the commit goes through the
 * private bound writer with the caller's synchronous `beforeCommit` guard.
 * Returns the frozen provenance of the pathnames actually used; on conflict
 * exhaustion it throws the existing `OrderVersionConflictError`.
 */
export async function withOrderTransactionInNamespace<T>(
  binding: OrderNamespaceBinding,
  orderId: string,
  mutate: (order: OrderRecord) => Promise<OrderTransactionOutcome<T>> | OrderTransactionOutcome<T>,
  opts: { notFound: () => T; maxAttempts?: number; beforeCommit?: () => boolean },
): Promise<BoundOrderTransactionResult<T>> {
  if (!orderNamespaceBindings.has(binding)) {
    throw new OrderPersistenceError(orderId, 'order_namespace_binding:binding_invalid');
  }
  if (typeof orderId !== 'string' || orderId === '' || orderId.includes('/') || orderId.includes('\\')) {
    throw new OrderPersistenceError('unknown', 'order_namespace_binding:order_id_invalid');
  }
  const recordPath = orderRecordPathInNamespace(binding, orderId);
  const adapter = resolveOrderStoreAdapter();
  const readPaths: string[] = [];
  const commitPaths: string[] = [];
  const provenance = (outcome: OrderNamespaceProvenance['outcome']): OrderNamespaceProvenance => Object.freeze({
    namespace: binding.namespace,
    recordPath,
    readPaths: Object.freeze([...readPaths]),
    commitPaths: Object.freeze([...commitPaths]),
    attempts: readPaths.length,
    outcome,
  });
  const maxAttempts = opts.maxAttempts ?? ORDER_TRANSACTION_MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    readPaths.push(recordPath);
    const raw = await adapter.readVersioned(recordPath);
    if (raw === null) {
      return Object.freeze({ status: 'not_found', result: opts.notFound(), provenance: provenance('not_found') });
    }
    let current: OrderRecord;
    try {
      current = parseOrderRecord(raw.body, binding.namespace);
    } catch (error) {
      throw new OrderPersistenceError(orderId, 'Stored order record is not valid JSON', error);
    }
    const outcome = await mutate(current);
    if ('abort' in outcome) {
      return Object.freeze({ status: 'aborted', result: outcome.abort, provenance: provenance('aborted') });
    }
    if (outcome.commit.id !== orderId) {
      throw new OrderPersistenceError(orderId, 'order_namespace_binding:commit_id_mismatch');
    }
    const committed = await commitOrderConditionalInNamespace(
      adapter,
      binding,
      recordPath,
      orderId,
      outcome.commit,
      raw.version,
      opts.beforeCommit,
      commitPaths,
      raw.body,
    );
    if (committed === 'refused') {
      return Object.freeze({ status: 'commit_refused', provenance: provenance('commit_refused') });
    }
    if (committed.ok) {
      return Object.freeze({ status: 'committed', result: outcome.result, provenance: provenance('committed') });
    }
  }
  throw new OrderVersionConflictError(orderId, maxAttempts);
}

// ── end NBT ──

/**
 * Atomically retire an exact expired+unpaid checkout attempt after Stripe has
 * already proven its bound Session terminal. The caller supplies the
 * authoritative snapshot used for that provider lookup; any concurrent lease,
 * generation, candidate, provisioning, Session, fingerprint, or payment change
 * aborts the retirement so a browser cannot rotate into a second payable path.
 */
export async function retireExpiredCheckoutAttempt(observed: OrderRecord): Promise<boolean> {
  if (!observed.checkoutAttemptId || !observed.stripeSessionId) return false;
  const retired = await withOrderTransaction<boolean>(observed.id, (current) => {
    if (current.paymentStatus !== 'pending'
      || current.checkoutAttemptId !== observed.checkoutAttemptId
      || current.checkoutFingerprint !== observed.checkoutFingerprint
      || current.stripeSessionId !== observed.stripeSessionId
      || current.checkoutSessionAttempt !== observed.checkoutSessionAttempt
      || current.checkoutLeaseId !== observed.checkoutLeaseId
      || current.checkoutLeaseExpiresAt !== observed.checkoutLeaseExpiresAt
      || current.checkoutSessionCandidate
      || current.checkoutSessionProvisioning) {
      return { abort: false };
    }
    const updated: OrderRecord = {
      ...current,
      paymentStatus: 'failed',
      fulfillmentLastError: 'stripe_session_expired_unpaid',
      checkoutLeaseId: null,
      checkoutLeaseExpiresAt: null,
      updatedAt: new Date().toISOString(),
    };
    return { commit: updated, result: true };
  });
  return retired;
}

interface PaymentUpdateOptions {
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  shippingAddress?: ShippingAddress;
  settledAmountCents?: number;
}

export async function updateOrderPayment(
  orderId: string,
  paymentStatus: PaymentStatus,
  opts: PaymentUpdateOptions = {},
) {
  return (await updateOrderPaymentResult(orderId, paymentStatus, opts))?.order ?? null;
}

/** Only the committed pending → paid winner may schedule purchase analytics. */
export async function settleOrderPayment(orderId: string, opts: PaymentUpdateOptions) {
  return updateOrderPaymentResult(orderId, 'paid', opts);
}

async function updateOrderPaymentResult(
  orderId: string,
  paymentStatus: PaymentStatus,
  opts: PaymentUpdateOptions,
) {
  const now = new Date().toISOString();
  return withOrderTransaction<{ order: OrderRecord; transitionedToPaid: boolean } | null>(
    orderId,
    (current) => {
      if (paymentStatus === 'paid') {
        if (
          current.paymentStatus === 'paid'
          && (!opts.stripeSessionId || current.stripeSessionId === opts.stripeSessionId)
          && (!opts.stripePaymentIntentId
            || !current.stripePaymentIntentId
            || current.stripePaymentIntentId === opts.stripePaymentIntentId)
          && !current.refundedAt
          && !current.stripeRefundId
          && !current.refundClaimId
        ) {
          const replay = {
            ...current,
            ...(current.settledAmountCents == null && opts.settledAmountCents != null
              ? { settledAmountCents: opts.settledAmountCents }
              : {}),
            ...(current.stripePaymentIntentId == null && opts.stripePaymentIntentId != null
              ? { stripePaymentIntentId: opts.stripePaymentIntentId }
              : {}),
            updatedAt: now,
          };
          return { commit: replay, result: { order: replay, transitionedToPaid: false } };
        }
        if (
          current.paymentStatus !== 'pending'
          || current.refundedAt
          || current.stripeRefundId
          || current.refundClaimId
          || !opts.stripeSessionId
          || current.stripeSessionId !== opts.stripeSessionId
        ) return { abort: null };
      }
      const updated: OrderRecord = {
        ...current,
        paymentStatus,
        ...(opts.stripeSessionId != null ? { stripeSessionId: opts.stripeSessionId } : {}),
        ...(opts.stripePaymentIntentId != null ? { stripePaymentIntentId: opts.stripePaymentIntentId } : {}),
        ...(opts.shippingAddress != null ? { shippingAddress: opts.shippingAddress } : {}),
        ...(paymentStatus === 'paid' && opts.settledAmountCents != null
          ? { settledAmountCents: opts.settledAmountCents }
          : {}),
        ...(paymentStatus === 'paid' && !current.paidAt ? { paidAt: now } : {}),
        updatedAt: now,
      };
      return { commit: updated, result: {
        order: updated,
        transitionedToPaid: paymentStatus === 'paid' && current.paymentStatus === 'pending',
      } };
    },
    { notFound: () => null },
  );
}

export type StripeTerminalPaymentEventType =
  | 'charge.refunded'
  | 'charge.dispute.created'
  | 'checkout.session.async_payment_failed';

export interface StripeTerminalPaymentStateInput {
  stripeEventId: string;
  eventType: StripeTerminalPaymentEventType;
  providerObjectId: string;
  stripeSessionId?: string | null;
  paymentIntentId?: string | null;
  identitySource?: 'payment_intent_index' | 'event_metadata' | null;
  refundKind?: 'full' | 'partial' | null;
  refundedAmountCents?: number | null;
  reversalId?: string | null;
  occurredAt: string;
}

export type StripeTerminalPaymentStateResult =
  | { outcome: 'converged'; order: OrderRecord }
  | { outcome: 'already_terminal'; order: OrderRecord }
  | { outcome: 'identity_mismatch'; order: OrderRecord };

/** Atomically record a terminal state from an already verified Stripe event. */
export async function recordStripeTerminalPaymentState(
  orderId: string,
  input: StripeTerminalPaymentStateInput,
): Promise<StripeTerminalPaymentStateResult | null> {
  const now = new Date().toISOString();
  return withOrderTransaction<StripeTerminalPaymentStateResult | null>(
    orderId,
    (current) => {
      const priorEvent = (current.auditEvents ?? []).some((event) =>
        event.type === 'payment_terminal_state_recorded'
        && event.meta?.stripeEventId === input.stripeEventId,
      );
      if (priorEvent) return { abort: { outcome: 'already_terminal', order: current } };

      const isAsyncFailure = input.eventType === 'checkout.session.async_payment_failed';
      if (isAsyncFailure) {
        if (!input.stripeSessionId || current.stripeSessionId !== input.stripeSessionId) {
          return { abort: { outcome: 'identity_mismatch', order: current } };
        }
      } else if (!input.paymentIntentId || !current.stripeSessionId) {
        return { abort: { outcome: 'identity_mismatch', order: current } };
      } else if (
        current.stripePaymentIntentId
        && current.stripePaymentIntentId !== input.paymentIntentId
      ) {
        return { abort: { outcome: 'identity_mismatch', order: current } };
      } else if (!current.stripePaymentIntentId && input.identitySource !== 'event_metadata') {
        return { abort: { outcome: 'identity_mismatch', order: current } };
      } else if (input.eventType === 'charge.refunded' && !input.refundKind) {
        return { abort: { outcome: 'identity_mismatch', order: current } };
      }

      const auditEvent: ReviewAuditEvent = {
        at: now,
        type: 'payment_terminal_state_recorded',
        reason: input.eventType,
        meta: {
          source: 'stripe_webhook',
          stripeEventId: input.stripeEventId,
          stripeEventType: input.eventType,
          providerObjectId: input.providerObjectId,
          stripeSessionId: input.stripeSessionId ?? null,
          paymentIntentId: input.paymentIntentId ?? null,
          identitySource: input.identitySource ?? null,
          refundKind: input.refundKind ?? null,
          refundedAmountCents: input.refundedAmountCents ?? null,
        },
      };

      if (isAsyncFailure) {
        // A delayed failure must never downgrade paid/refunded state.
        if (current.paymentStatus !== 'pending') {
          return { abort: { outcome: 'already_terminal', order: current } };
        }
        const updated: OrderRecord = {
          ...current,
          paymentStatus: 'failed',
          fulfillmentLastError: 'stripe_async_payment_failed',
          auditEvents: [...(current.auditEvents ?? []), auditEvent],
          updatedAt: now,
        };
        return { commit: updated, result: { outcome: 'converged', order: updated } };
      }

      const isPartialRefund = input.eventType === 'charge.refunded' && input.refundKind === 'partial';
      if (isPartialRefund && (current.paymentStatus === 'refunded' || current.refundedAt)) {
        return { abort: { outcome: 'already_terminal', order: current } };
      }
      const targetStatus: PaymentStatus = isPartialRefund ? 'partially_refunded' : 'refunded';
      const alreadyReversed = current.paymentStatus === targetStatus
        && (!isPartialRefund || (current.stripeRefundedAmountCents ?? 0) >= (input.refundedAmountCents ?? 0));
      const reason = input.eventType === 'charge.dispute.created'
        ? 'stripe_dispute_created'
        : isPartialRefund ? 'stripe_partial_refund' : 'stripe_charge_refunded';
      const updated: OrderRecord = {
        ...current,
        paymentStatus: targetStatus,
        stripePaymentIntentId: current.stripePaymentIntentId ?? input.paymentIntentId ?? null,
        refundedAt: isPartialRefund ? current.refundedAt ?? null : current.refundedAt ?? input.occurredAt,
        refundReason: isPartialRefund ? current.refundReason ?? reason : reason,
        stripeRefundId: input.reversalId ?? current.stripeRefundId ?? input.providerObjectId,
        stripeRefundedAmountCents: Math.max(
          current.stripeRefundedAmountCents ?? 0,
          input.refundedAmountCents ?? 0,
        ),
        refundClaimId: null,
        refundClaimAt: null,
        refundPaymentIntent: null,
        fulfillmentStatus: 'failed_manual_review',
        fulfillmentLastError: `${reason}: ${input.providerObjectId}`,
        auditEvents: [...(current.auditEvents ?? []), auditEvent],
        updatedAt: now,
      };
      return {
        commit: updated,
        result: { outcome: alreadyReversed ? 'already_terminal' : 'converged', order: updated },
      };
    },
    { notFound: () => null },
  );
}

export type CheckoutIntakeMediaCleanupClaimResult = {
  status: 'claimed' | 'already_claimed' | 'already_reclaimed' | 'retained';
};

/**
 * Atomically gives cleanup deletion authority over one exact intake binding.
 * Payment/session/lease decisions are evaluated inside the same order CAS that
 * records the claim, so checkout-session binding and cleanup cannot both win.
 */
export async function claimCheckoutIntakeMediaCleanup(
  orderId: string,
  intakeId: string,
  opts: { now?: Date } = {},
): Promise<CheckoutIntakeMediaCleanupClaimResult> {
  const now = opts.now ?? new Date();
  return withOrderTransaction<CheckoutIntakeMediaCleanupClaimResult>(
    orderId,
    (current) => {
      if (current.checkoutIntake?.intakeId !== intakeId) return { abort: { status: 'retained' } };
      const retention = current.checkoutIntakeMediaRetention;
      if (retention?.status === 'reclaimed') return { abort: { status: 'already_reclaimed' } };
      if (retention?.status === 'cleanup_claimed') return { abort: { status: 'already_claimed' } };
      const activatedAt = Date.parse(retention?.activatedAt ?? '');
      const abandoned = Number.isFinite(activatedAt)
        && activatedAt + CHECKOUT_INTAKE_MEDIA_ABANDONMENT_MS <= now.getTime();
      // Any durable provider or provisioning evidence falsifies cleanup's
      // entire premise. A bound Session or a candidate is proof that a provider
      // Checkout Session EXISTS and is still reconcilable; a provisioning
      // marker is proof that a create was entered and may have produced one.
      // The media such an order would be paid for is not abandoned.
      //
      // `paymentStatus: 'failed'` does not override any of that. It is a LOCAL
      // observation about a past attempt of ours, never a statement by the
      // provider that a Session cannot be paid — and it used to be treated as
      // unconditional permission to delete, which is how a live bound Session
      // lost its media. A failed order with no provider evidence at all keeps
      // the reclaim contract it always had.
      const unpaidAndUnpayable = !hasCheckoutProviderEvidence(current)
        && (current.paymentStatus === 'failed' || current.paymentStatus === 'pending');
      if (retention?.status !== 'active' || !abandoned || !unpaidAndUnpayable) {
        return { abort: { status: 'retained' } };
      }
      if (current.checkoutLeaseId) {
        const leaseExpiresAt = Date.parse(current.checkoutLeaseExpiresAt ?? '');
        if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt > now.getTime()) {
          return { abort: { status: 'retained' } };
        }
      }
      const updated: OrderRecord = {
        ...current,
        checkoutIntakeMediaRetention: {
          ...retention,
          status: 'cleanup_claimed',
          cleanupClaimedAt: now.toISOString(),
        },
        updatedAt: now.toISOString(),
      };
      return { commit: updated, result: { status: 'claimed' } };
    },
    { notFound: () => ({ status: 'retained' }) },
  );
}

export type CheckoutIntakeMediaReclaimResult = {
  status: 'reclaimed' | 'already_reclaimed' | 'not_claimed';
};

/** Mark deletion complete only from an exact, durable cleanup claim. */
export async function markCheckoutIntakeMediaReclaimed(
  orderId: string,
  intakeId: string,
  opts: { now?: Date } = {},
): Promise<CheckoutIntakeMediaReclaimResult> {
  const now = opts.now ?? new Date();
  return withOrderTransaction<CheckoutIntakeMediaReclaimResult>(
    orderId,
    (current) => {
      if (current.checkoutIntake?.intakeId !== intakeId) return { abort: { status: 'not_claimed' } };
      const retention = current.checkoutIntakeMediaRetention;
      if (retention?.status === 'reclaimed') return { abort: { status: 'already_reclaimed' } };
      if (retention?.status !== 'cleanup_claimed') return { abort: { status: 'not_claimed' } };
      const updated: OrderRecord = {
        ...current,
        checkoutIntakeMediaRetention: {
          ...retention,
          status: 'reclaimed',
          reclaimedAt: now.toISOString(),
        },
        updatedAt: now.toISOString(),
      };
      return { commit: updated, result: { status: 'reclaimed' } };
    },
    { notFound: () => ({ status: 'not_claimed' }) },
  );
}

/**
 * The outcome of trying to commit a provisioning marker.
 *
 * Three outcomes, not two, because "we could not write" and "someone already
 * did" mean opposite things to a buyer: the first proves no create was entered
 * here, the second means one is outstanding and its result is unknown.
 */
export type CheckoutSessionProvisioningCommit =
  | { status: 'committed'; order: OrderRecord }
  | { status: 'already_in_flight'; order: OrderRecord }
  | { status: 'refused' };

/**
 * Commit the durable pre-provider provisioning marker for one exact attempt.
 *
 * Called immediately BEFORE `createCheckoutSession`, and the create is refused
 * outright if this does not commit. That ordering is the whole mechanism: after
 * it, no amount of elapsed time can make abandoned-media cleanup delete the
 * private media this attempt is about to become payable for.
 *
 * Narrow on purpose:
 *
 *  - the caller must hold this order's exact lease identity AND fingerprint,
 *    and unlike `supersedeExpiredCheckoutSession` the lease must be LIVE. That
 *    asymmetry is deliberate. Supersession retires something already dead;
 *    this authorises the provider to mint something payable, and a worker whose
 *    lease has lapsed has no business doing that.
 *  - the attempt generation is named by the caller and must match the record,
 *    so a marker can never be committed for a generation the order is not on;
 *  - the order must be unpaid with retention still active and nothing bound,
 *    so a cleanup claim that got there first wins and this fails closed;
 *  - CREATE-ONLY. An existing marker is reported as `already_in_flight` and
 *    never overwritten or silently reused. It means a provider create was
 *    already entered for this exact generation and its outcome is not durably
 *    known, which is a state only reconciliation can leave — not a state a
 *    second create may be issued from. The distinct result exists so the caller
 *    can tell "another worker is mid-create" (ambiguous, may be charged) apart
 *    from "the store refused us" (nothing was entered here).
 */
export async function beginCheckoutSessionProvisioning(
  orderId: string,
  checkout: {
    leaseId: string;
    fingerprint: string;
    checkoutSessionAttempt: number;
    now?: Date;
  },
): Promise<CheckoutSessionProvisioningCommit> {
  const now = checkout.now ?? new Date();
  if (!Number.isInteger(checkout.checkoutSessionAttempt)
    || checkout.checkoutSessionAttempt < 0
    || checkout.checkoutSessionAttempt > CHECKOUT_SESSION_SUPERSEDE_LIMIT) return { status: 'refused' };
  return withOrderTransaction<CheckoutSessionProvisioningCommit>(
    orderId,
    (current) => {
      const leaseExpiresAt = Date.parse(current.checkoutLeaseExpiresAt ?? '');
      if (current.paymentStatus !== 'pending'
        || current.stripePaymentIntentId
        || (current.checkoutIntakeMediaRetention?.status !== undefined
          && current.checkoutIntakeMediaRetention.status !== 'active')
        || current.stripeSessionId
        || current.checkoutLeaseId !== checkout.leaseId
        || current.checkoutFingerprint !== checkout.fingerprint
        || current.checkoutAttemptId == null
        || !Number.isFinite(leaseExpiresAt)
        || leaseExpiresAt <= now.getTime()
        || !checkoutSessionAttemptStateValid(current)
        || (current.checkoutSessionAttempt ?? 0) !== checkout.checkoutSessionAttempt) {
        return { abort: { status: 'refused' } };
      }

      const existing = readCheckoutSessionProvisioning(current);
      if (existing.status === 'invalid') return { abort: { status: 'refused' } };
      // A marker is already standing for this generation. Whoever committed it
      // — this worker on an earlier request, or a concurrent one — has already
      // entered a create whose outcome nobody durably knows. Report it as the
      // ambiguity it is instead of authorising a second call.
      if (existing.status === 'in_flight') {
        return { abort: { status: 'already_in_flight', order: current } };
      }

      const updated: OrderRecord = {
        ...current,
        checkoutSessionProvisioning: {
          checkoutAttemptId: current.checkoutAttemptId,
          checkoutFingerprint: checkout.fingerprint,
          checkoutSessionAttempt: checkout.checkoutSessionAttempt,
          idempotencyKey: checkoutProviderIdempotencyKey(orderId, checkout.checkoutSessionAttempt),
          startedAt: now.toISOString(),
        },
        updatedAt: now.toISOString(),
      };
      return { commit: updated, result: { status: 'committed', order: updated } };
    },
    { notFound: () => ({ status: 'refused' }) },
  );
}

/**
 * Durably remember a provider Session that was created but could not be bound.
 *
 * CREATE-ONLY: an existing candidate for a DIFFERENT Session is a conflict and
 * refuses, because two candidate ids for one order means the invariant this
 * field exists to protect has already been broken and guessing which is payable
 * is exactly the wrong move. Re-recording the SAME id is idempotent, so a
 * retried write after a lost acknowledgement still succeeds.
 *
 * Deliberately does NOT require the checkout lease. The caller that must record
 * a candidate is, by construction, often the worker that just LOST its lease
 * during the provider call — demanding the lease here would throw away the one
 * piece of evidence that prevents a duplicate charge. Nothing is released on
 * the strength of this write: exposure still requires a current exact lease
 * renewal and an exact bind.
 *
 * It DOES require the generation, and the marker that authorised the create it
 * is reporting. A create is only ever entered from a committed marker, so a
 * candidate with no live marker for its own generation describes a provider
 * call this order has no record of entering — a stale worker whose attempt was
 * superseded while its call was open, most of all. Such a worker still has an
 * outstanding Session at the provider, but the reconciliation that owns it is
 * the retired generation's, not the current one's.
 */
export async function recordCheckoutSessionCandidate(
  orderId: string,
  stripeSessionId: string,
  checkout: {
    checkoutAttemptId: string;
    fingerprint: string;
    checkoutSessionAttempt: number;
    now?: Date;
  },
): Promise<OrderRecord | null> {
  if (!CHECKOUT_SESSION_ID.test(stripeSessionId)) return null;
  if (!Number.isInteger(checkout.checkoutSessionAttempt)
    || checkout.checkoutSessionAttempt < 0
    || checkout.checkoutSessionAttempt > CHECKOUT_SESSION_SUPERSEDE_LIMIT) return null;
  const now = checkout.now ?? new Date();
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.paymentStatus !== 'pending'
        || (current.checkoutIntakeMediaRetention?.status !== undefined
          && current.checkoutIntakeMediaRetention.status !== 'active')
        || current.stripeSessionId
        || current.checkoutAttemptId !== checkout.checkoutAttemptId
        || current.checkoutFingerprint !== checkout.fingerprint
        || !checkoutSessionAttemptStateValid(current)
        || (current.checkoutSessionAttempt ?? 0) !== checkout.checkoutSessionAttempt
        || (current.supersededCheckoutSessionIds ?? []).includes(stripeSessionId)) return { abort: null };

      // The marker for THIS generation is what authorised the create being
      // reported. Without it there is nothing to attach this Session to.
      const marker = readCheckoutSessionProvisioning(current);
      if (marker.status !== 'in_flight'
        || marker.provisioning.checkoutSessionAttempt !== checkout.checkoutSessionAttempt) {
        return { abort: null };
      }

      const existing = readCheckoutSessionCandidate(current);
      if (existing.status === 'invalid') return { abort: null };
      if (existing.status === 'resumable') {
        return existing.candidate.stripeSessionId === stripeSessionId
          ? { abort: current }
          : { abort: null };
      }
      const updated: OrderRecord = {
        ...current,
        checkoutSessionCandidate: {
          stripeSessionId,
          checkoutAttemptId: checkout.checkoutAttemptId,
          checkoutFingerprint: checkout.fingerprint,
          checkoutSessionAttempt: checkout.checkoutSessionAttempt,
          recordedAt: now.toISOString(),
        },
        updatedAt: now.toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

/**
 * Retire an exact provider Session the provider itself has declared expired.
 *
 * This is the ONLY way a second payable Session can ever come to exist for one
 * order, so every part of it is deliberately narrow:
 *
 *  - the caller must name the EXACT id being retired, and that id must be the
 *    one this order currently holds — as its candidate, or as its binding, but
 *    never inferred;
 *  - the order must still be unpaid with no PaymentIntent. A Session that
 *    reached payment is never retired, whatever status the provider reports;
 *  - the caller must hold this order's exact lease identity and fingerprint;
 *  - the counter is bounded, so a provider that misreports "expired" forever
 *    can still only ever cost `CHECKOUT_SESSION_SUPERSEDE_LIMIT + 1` Sessions.
 *
 * Lease EXPIRY is not a refusal here. The lease id is identity — it names the
 * attempt — while its expiry is liveness, and the same-attempt owner renewing
 * its own lapsed lease is exactly what makes an ordinary retry work
 * (`renewCheckoutLease` has always behaved this way). So the lease is extended
 * in the same commit that retires the Session: authority and supersession are
 * acquired atomically or not at all.
 *
 * Idempotent by construction: a retry that finds the id already retired and no
 * longer held returns the current record rather than bumping the counter
 * again, so concurrent recoveries converge on one replacement.
 */
export async function supersedeExpiredCheckoutSession(
  orderId: string,
  expiredStripeSessionId: string,
  checkout: {
    leaseId: string;
    fingerprint: string;
    providerStatus: 'expired';
    providerPaymentStatus: 'unpaid';
    providerPaymentIntent: null;
    now?: Date;
    leaseMs?: number;
  },
): Promise<OrderRecord | null> {
  if (!CHECKOUT_SESSION_ID.test(expiredStripeSessionId)
    || checkout.providerStatus !== 'expired'
    || checkout.providerPaymentStatus !== 'unpaid'
    || checkout.providerPaymentIntent !== null) return null;
  const now = checkout.now ?? new Date();
  const leaseMs = checkout.leaseMs ?? 5 * 60_000;
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.paymentStatus !== 'pending'
        || current.stripePaymentIntentId
        || (current.checkoutIntakeMediaRetention?.status !== undefined
          && current.checkoutIntakeMediaRetention.status !== 'active')
        || current.checkoutLeaseId !== checkout.leaseId
        || current.checkoutFingerprint !== checkout.fingerprint) return { abort: null };

      const superseded = current.supersededCheckoutSessionIds ?? [];
      const boundHere = current.stripeSessionId === expiredStripeSessionId;
      const candidate = readCheckoutSessionCandidate(current);
      const candidateHere = candidate.status === 'resumable'
        && candidate.candidate.stripeSessionId === expiredStripeSessionId;

      if (!boundHere && !candidateHere) {
        // Already retired by a concurrent recovery: converge instead of
        // retiring a second time, which would skip an idempotency key and
        // strand a Session nobody is reconciling.
        if (superseded.includes(expiredStripeSessionId)) return { abort: current };
        return { abort: null };
      }
      if (candidate.status === 'invalid') return { abort: null };
      const attempt = current.checkoutSessionAttempt ?? 0;
      if (attempt >= CHECKOUT_SESSION_SUPERSEDE_LIMIT) return { abort: null };

      const updated: OrderRecord = {
        ...current,
        checkoutSessionAttempt: attempt + 1,
        supersededCheckoutSessionIds: [...superseded, expiredStripeSessionId],
        checkoutLeaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
        updatedAt: now.toISOString(),
      };
      if (boundHere) updated.stripeSessionId = null;
      delete updated.checkoutSessionCandidate;
      // The marker belongs to the attempt being retired, and the replacement
      // create will commit its own under the new generation. Leaving this one
      // behind would be evidence about a provider call that no longer exists.
      delete updated.checkoutSessionProvisioning;
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

/**
 * Bind an exact provider Session to an order: the single commit that makes a
 * checkout URL releasable to a buyer.
 *
 * Fenced on the exact SUPERSESSION GENERATION, not merely on the lease. The
 * lease id names the attempt and survives supersession; the generation names
 * which provider call within that attempt is the live one. A worker whose
 * Session was retired while its request was still running holds a perfectly
 * valid lease and a perfectly real Session id — and binding it would release a
 * URL for a Session this order already declared dead, while consuming the
 * replacement attempt's marker and candidate on the way through.
 *
 * So a bind may only commit when ALL of these hold atomically:
 *
 *  - the caller's generation is the one the record is currently on;
 *  - the id is not in `supersededCheckoutSessionIds`;
 *  - the order's candidate names EXACTLY this Session, at this generation, and
 *    the marker that authorised its create is still standing. Both are consumed
 *    here. Absence of a candidate is not permission: every Session reaching a
 *    bind was recorded as a candidate first, by the one provisioner that
 *    creates them, so "no candidate" means this Session is not the one this
 *    order is waiting on;
 *  - the lease is this order's exact lease id and fingerprint, and still live.
 *
 * Re-binding the Session already bound is idempotent, so a retried write after
 * a lost acknowledgement converges instead of failing a live checkout.
 */
export async function bindOrderCheckoutSession(
  orderId: string,
  stripeSessionId: string,
  checkout: { leaseId: string; fingerprint: string; checkoutSessionAttempt: number; now?: Date },
): Promise<OrderRecord | null> {
  // The fence is not optional. A caller that supplies no lease/generation at
  // all is a caller that cannot prove anything, and a bind is the one commit
  // that makes a Session payable to a buyer.
  if (!checkout
    || !Number.isInteger(checkout.checkoutSessionAttempt)
    || checkout.checkoutSessionAttempt < 0
    || checkout.checkoutSessionAttempt > CHECKOUT_SESSION_SUPERSEDE_LIMIT) return null;
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.paymentStatus !== 'pending'
        || (current.checkoutIntakeMediaRetention?.status !== undefined
          && current.checkoutIntakeMediaRetention.status !== 'active')) return { abort: null };
      const leaseExpiresAt = Date.parse(current.checkoutLeaseExpiresAt ?? '');
      const nowMs = (checkout.now ?? new Date()).getTime();
      if (current.checkoutLeaseId !== checkout.leaseId
        || current.checkoutFingerprint !== checkout.fingerprint
        || !Number.isFinite(leaseExpiresAt)
        || leaseExpiresAt <= nowMs) return { abort: null };
      // The generation fence. Both halves matter: the caller must be on the
      // record's current generation, and the id it carries must not be one this
      // order has already retired.
      if (!checkoutSessionAttemptStateValid(current)
        || (current.checkoutSessionAttempt ?? 0) !== checkout.checkoutSessionAttempt
        || (current.supersededCheckoutSessionIds ?? []).includes(stripeSessionId)) return { abort: null };
      // Already bound to this exact Session: converge rather than re-commit.
      if (current.stripeSessionId === stripeSessionId) return { abort: current };
      if (current.stripeSessionId) return { abort: null };
      // The candidate is the order's declared unbound Session, and the marker is
      // the authority its create was entered under. The bind consumes exactly
      // that pair or refuses; anything else would strand a payable Session
      // nobody is reconciling.
      const candidate = readCheckoutSessionCandidate(current);
      if (candidate.status !== 'resumable'
        || candidate.candidate.stripeSessionId !== stripeSessionId
        || candidate.candidate.checkoutSessionAttempt !== checkout.checkoutSessionAttempt) return { abort: null };
      const marker = readCheckoutSessionProvisioning(current);
      if (marker.status !== 'in_flight'
        || marker.provisioning.checkoutSessionAttempt !== checkout.checkoutSessionAttempt) return { abort: null };
      const updated: OrderRecord = { ...current, stripeSessionId, updatedAt: new Date().toISOString() };
      // Resolved atomically with the bind it authorised: one commit, so no
      // window exists in which the order is both bound and still a candidate,
      // or both bound and still mid-create. The binding itself is now the
      // deletion-blocking evidence, so nothing is weakened by retiring these.
      delete updated.checkoutSessionCandidate;
      delete updated.checkoutSessionProvisioning;
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

export async function recordPaymentSettlementConflict(
  orderId: string,
  input: { stripeSessionId: string; amountSubtotalCents: number | null; amountTotalCents: number | null; reason: string },
): Promise<OrderRecord | null> {
  const now = new Date().toISOString();
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      const duplicate = (current.auditEvents ?? []).some((event) =>
        event.type === 'payment_settlement_conflict'
        && event.meta?.stripeSessionId === input.stripeSessionId,
      );
      if (duplicate) return { abort: current };
      const updated: OrderRecord = {
        ...current,
        auditEvents: [...(current.auditEvents ?? []), {
          at: now,
          type: 'payment_settlement_conflict',
          meta: input,
        }],
        updatedAt: now,
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}

export async function updatePrintUpgradePayment(
  orderId: string,
  opts: {
    stripeSessionId: string;
    targetFormat: Extract<BookFormat, 'classic' | 'premium'>;
    shippingAddress?: ShippingAddress;
    paidAt?: string;
  },
) {
  return withOrderTransaction<OrderRecord | null>(
    orderId,
    (current) => {
      if (current.printUpgradeStatus === 'paid') return { abort: current };
      const updated: OrderRecord = {
        ...current,
        printUpgradeStatus: 'paid',
        printUpgradeStripeSessionId: opts.stripeSessionId,
        printUpgradeTargetFormat: opts.targetFormat,
        printUpgradePaidAt: opts.paidAt ?? new Date().toISOString(),
        ...(opts.shippingAddress != null ? { shippingAddress: opts.shippingAddress } : {}),
        updatedAt: new Date().toISOString(),
      };
      return { commit: updated, result: updated };
    },
    { notFound: () => null },
  );
}
