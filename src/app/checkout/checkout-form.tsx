"use client";
import {
  InitialShippingClient,
  isShippingRefreshRefusal,
  shippingMoney,
  type ShippingContact,
  type ShippingView,
} from "@/lib/initial-shipping-client";
import React, { useState, useRef, useCallback, useEffect } from "react";
import Link from "next/link";
import { motion, AnimatePresence } from "framer-motion";
import { Progress } from "@/components/ui/progress";
import { PRINT_PREVIEW_PROMISE, PROMO_CODE_HELP } from "@/lib/checkout-flow";
import {
  PRINT_TIMING_AFTER_APPROVAL,
  PROOF_REVIEW_ASSURANCE,
  PROOF_TURNAROUND_WINDOW,
  PROOF_VOLUME_NOTE,
} from "@/lib/proof-turnaround";
import { checkoutTrackingFromSearchParams } from "@/lib/checkout-tracking";
import { VoiceRecorderSection } from "@/components/checkout/VoiceRecorderSection";
import { GuidedPhotoCapture } from "@/components/checkout/GuidedPhotoCapture";
import { FormatReceipt } from "@/components/checkout/FormatReceipt";
import {
  checkoutDraftHasSavedContent,
  describeFormatReceipt,
  resolveEntryFormatPreference,
  resolveEntryPrefill,
  shouldAutosaveCheckoutDraft,
} from "@/lib/checkout-format-receipt";
import {
  appendGuidedCaptureToFormData,
  isGuidedPhotoCaptureEnabled,
  type GuidedPhotoFile,
} from "@/lib/guided-photo-capture";
import {
  CHECKOUT_SAMPLE_IMAGES,
  STORY_OCCASIONS,
  STORY_THEMES,
} from "@/lib/story-catalog";
import { getFathersDayCountdown } from "@/lib/fathers-day";
import { safeDecodeCookieValue, track } from "@/lib/analytics";
import { browserCheckoutAnalyticsFormFields } from "@/lib/checkout-analytics-context";
import {
  checkoutStepBlockedReason,
  checkoutStepEventProps,
  checkoutSubmitBlockedReason,
  createCheckoutStepViewDeduper,
} from "@/lib/checkout-step-telemetry";
import { buildAutoShrinkNotice, shrinkPhotoForUpload } from "@/lib/photo-upload";
import {
  createSupportingCharacterDraft,
  canNavigateToCheckoutStep,
  getCheckoutPaymentBlockers,
  getCheckoutProgress,
  supportingCharacterDraftMissingFields,
  type CheckoutStepProgress,
} from "@/lib/checkout-progressive";
import {
  CHECKOUT_HANDOFF_UNCONFIRMED,
  checkoutSubmitFailureMessage,
  createSubmitLock,
  performStripeHandoff,
  type SubmitLock,
} from "@/lib/checkout-handoff";
import { upload } from "@vercel/blob/client";
import { classifyStoryAttachment } from "@/lib/story-attachment";
import { canonicalMediaMime } from "@/lib/checkout-media-mime";
import {
  EMPTY_CHECKOUT_SUBMIT_BANNER,
  NOT_CHARGED,
  PREVIOUS_CHECKOUT_PAID_RECOVERY,
  SUBMIT_BANNER_RECORDED_VOICE_HINT,
  checkoutSubmitBanner,
  describeCheckoutSubmitError,
  photoTypeUnsupportedMessage,
} from "@/lib/checkout-direct-intake-error-copy";
import {
  CheckoutSubmitDiagnosticError,
  classifyCheckoutSubmitFailure,
  newCheckoutDiagnosticReference,
  reportCheckoutSubmitDiagnostic,
  type CheckoutDiagnosticCode,
  type CheckoutDiagnosticPhase,
} from "@/lib/checkout-submit-diagnostics";
import { browserRandomHex } from "@/lib/browser-random-id";
import {
  decideCheckoutAttemptContinue,
  resolveCheckoutAttemptSubmitLease,
  resolveStoredCheckoutAttemptForNewPurchase,
} from "@/lib/checkout-attempt-restart-client";
import {
  CHECKOUT_ATTEMPT_ID_STORAGE_KEY,
  CHECKOUT_DRAFT_STORAGE_KEY,
  CHECKOUT_ATTEMPT_SENT_STORAGE_KEY,
  CHECKOUT_ATTEMPT_RESERVED_STORAGE_KEY,
  checkoutSubmitAttemptRisk,
  checkoutSubmitBannerAttemptRisk,
  checkoutAttemptIdentityConflict,
  checkoutAttemptWasSent,
  clearCheckoutAttemptStorage,
  recoverConflictingCheckoutAttemptStorage,
  checkoutDraftHasDirectMediaFiles,
  forgetCheckoutAttemptSent,
  reconcileCheckoutAttemptIdentity,
  readCheckoutAttemptStorageSnapshot,
  repairCheckoutAttemptStorageToRiskIdentity,
  recordCheckoutAttemptReserved,
  recordCheckoutAttemptSent,
  savedFamilyCharactersForStorage,
  sanitizeSavedCheckoutDraft,
  type CheckoutSubmitAttemptRisk,
  type MinimalWebStorage,
} from "@/lib/checkout-saved-draft";
import {
  DirectIntakePreparationError,
  assertDirectIntakeAttemptAuthorityIsCurrent,
  captureDirectIntakeAttemptAuthority,
  createDirectIntakePreparation,
  invalidateDirectIntakeMediaSelection,
  submitCheckoutIntakeOrder,
  prepareOrReuseDirectIntakeSubmission,
  type PrepareDirectIntakeSubmissionParams,
  type DirectIntakePreparation,
  type DirectIntakeSubmissionCache,
  type IntakeClientTransport,
} from "@/lib/checkout-intake-client-flow";
import { assertLegacyCheckoutPayloadWithinLimit } from "@/lib/checkout-legacy-payload-preflight";

// ── Constants ──────────────────────────────────────────────────────────────

const CHECKOUT_PHOTO_MAX_BYTES = 1.1 * 1024 * 1024;

const CUSTOM_STORY_THEME_ID = "custom-voice-story";
// Closed /trip entry token: exact URL value only, never a handoff, never fuzzy.
const TRIP_DIRECTION = "trip";

const LAUNCH_THEME_IDS = new Set([
  CUSTOM_STORY_THEME_ID,
  "brave-explorer",
  "space-voyager",
  "ocean-dreams",
  "dinosaur-discovery",
  "dragon-quest",
  "royal-adventure",
]);

const THEMES = STORY_THEMES.filter((theme) =>
  LAUNCH_THEME_IDS.has(theme.id),
).map((theme) => ({
  id: theme.id,
  label: theme.name,
  emoji: theme.emoji,
  desc: theme.description,
}));

// Map a friendly URL `direction` token to a story-theme id. Entry points
// like NamePreview pass /checkout?direction=dinosaur and we preselect the
// matching launch theme on mount. Unknown directions fall through to an
// empty selection (no surprise preselection).
const DIRECTION_TO_THEME: Record<string, string> = {
  dinosaur: "dinosaur-discovery",
  prehistoric: "dinosaur-discovery",
  space: "space-voyager",
  voyager: "space-voyager",
  ocean: "ocean-dreams",
  dragon: "dragon-quest",
  royal: "royal-adventure",
  explorer: "brave-explorer",
};

function themeIdFromDirection(direction: string | null): string {
  if (!direction) return "";
  const themeId = DIRECTION_TO_THEME[direction.toLowerCase().trim()];
  if (themeId && LAUNCH_THEME_IDS.has(themeId)) return themeId;
  return "";
}

const LESSONS = [
  { id: "courage", label: "Courage", emoji: "🦁" },
  { id: "kindness", label: "Kindness", emoji: "💛" },
  { id: "friendship", label: "Friendship", emoji: "🤝" },
  { id: "creativity", label: "Creativity", emoji: "🎨" },
  { id: "perseverance", label: "Never Give Up", emoji: "⭐" },
];

const OCCASIONS = STORY_OCCASIONS;

const FORMATS = [
  {
    id: "digital",
    label: "Digital proof",
    icon: "Digital",
    photo: "/assets/showcase/kings/page-25.jpg",
    price: "$19.00",
    priceNum: 19,
    badge: "Most flexible",
    delivery: `Digital proof usually ready in ${PROOF_TURNAROUND_WINDOW}`,
    deliveryDetail:
      "Full book proof first · High-res PDF included with the proof email · No printing or shipping step",
  },
  {
    id: "classic",
    label: "Classic softcover",
    icon: "Softcover",
    photo: "/assets/physical-books/dino-earth-softcover.jpg",
    price: "$39.00",
    priceNum: 39,
    delivery: "Proof first, then softcover ships after approval",
    deliveryDetail:
      `Proof usually ready in ${PROOF_TURNAROUND_WINDOW} · ${PRINT_TIMING_AFTER_APPROVAL} · Digital PDF included`,
  },
  {
    id: "premium",
    label: "Premium hardcover",
    icon: "Hardcover",
    photo: "/assets/physical-books/pasta-planet-hardcover-front.jpg",
    price: "$64.00",
    priceNum: 64,
    delivery: "Proof first, then hardcover ships after approval",
    deliveryDetail:
      `Proof usually ready in ${PROOF_TURNAROUND_WINDOW} · ${PRINT_TIMING_AFTER_APPROVAL} · Digital PDF included`,
  },
];

const DEFAULT_BOOK_FORMAT = "";

const SUPPORTING_CHARACTER_LIMIT = 4;
const PRIMARY_HERO_BETA_ENABLED = process.env.NEXT_PUBLIC_HSB_PRIMARY_HERO_BETA === "true";
const PRIMARY_HERO_TYPES = [
  { id: "child", label: "Child", helper: "Available now" },
  { id: "parent", label: "Parent", helper: "Available by review only" },
  { id: "grandparent", label: "Grandparent", helper: "Available by review only" },
  { id: "other", label: "Friend / other family member", helper: "Available by review only" },
] as const;
const PET_NOTES_PLACEHOLDER = "Breed, color, size, personality, or markings";
const MUST_INCLUDE_OPTIONS = [
  { id: "glasses", label: "Glasses" },
  { id: "hearing-aid", label: "Hearing aid" },
  { id: "wheelchair", label: "Wheelchair" },
  { id: "head-covering", label: "Head covering" },
  { id: "braces", label: "Braces" },
  { id: "custom-detail", label: "Custom detail" },
] as const;
const SUPPORTING_CHARACTER_PRESETS = [
  { role: "co-hero", label: "Co-hero", relationshipLabel: "co-hero", pronouns: "", isGiftRecipient: false },
  { role: "dad", label: "Dad", relationshipLabel: "Dad", pronouns: "", isGiftRecipient: false },
  { role: "mom", label: "Mom", relationshipLabel: "Mom", pronouns: "", isGiftRecipient: false },
  { role: "sibling", label: "Sibling", relationshipLabel: "sibling", pronouns: "", isGiftRecipient: false },
  { role: "grandparent", label: "Grandparent", relationshipLabel: "grandparent", pronouns: "", isGiftRecipient: false },
  { role: "pet", label: "Dog / pet", relationshipLabel: "family dog", pronouns: "", isGiftRecipient: false },
] as const;

const CHECKOUT_PHOTO_ACCEPT_ATTR = "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";

function supportingCharacterLabel(character: SupportingCharacter): string {
  return (character.name || character.relationshipLabel || character.role || "family member").trim();
}

function isHumanSupportingCharacter(character: SupportingCharacter): boolean {
  return character.role !== "pet";
}

function missingSupportingCharacterDescriptionLabels(characters: SupportingCharacter[]): string[] {
  return characters
    .filter((character) => character.appearsInStory !== false)
    .filter(isHumanSupportingCharacter)
    .filter((character) => !character.photoFile)
    .filter((character) => !character.notes.trim())
    .map(supportingCharacterLabel);
}

const STORAGE_KEY = CHECKOUT_DRAFT_STORAGE_KEY;
const STORAGE_TTL = 7 * 24 * 60 * 60 * 1000;
const RECOVERY_DEBOUNCE_MS = 1500;

function newCheckoutAttemptId(): string {
  return browserRandomHex(16);
}

function readStoredCheckoutAttempt(storage = checkoutAttemptStorage()) {
  return readCheckoutAttemptStorageSnapshot(storage);
}

function storeCheckoutAttemptId(attemptId: string): void {
  try {
    sessionStorage.setItem(CHECKOUT_ATTEMPT_ID_STORAGE_KEY, attemptId);
  } catch {
    // Some in-app/private browsers deny session storage. The component ref
    // still preserves one attempt ID for every retry in this mounted form.
  }
}

function checkoutAttemptStorage(): MinimalWebStorage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    // Some in-app/private browsers throw on the property access itself.
    return null;
  }
}

function readStoredCheckoutAttemptSent(
  attemptId: string | null,
  inMemorySentAttemptId?: string | null,
): boolean {
  return checkoutAttemptWasSent(checkoutAttemptStorage(), attemptId, inMemorySentAttemptId);
}

function markCheckoutAttemptReserved(attemptId: string): boolean {
  return recordCheckoutAttemptReserved(checkoutAttemptStorage(), attemptId);
}

function markCheckoutAttemptSent(attemptId: string): boolean {
  const storage = checkoutAttemptStorage();
  if (!recordCheckoutAttemptSent(storage, attemptId)) return false;
  const snapshot = readCheckoutAttemptStorageSnapshot(storage);
  return snapshot.reliable && snapshot.attemptId === attemptId;
}

function clearCheckoutAttemptSent(): void {
  forgetCheckoutAttemptSent(checkoutAttemptStorage());
}

function looksLikeEmail(e: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function isStoryAudioFile(file: File | null): boolean {
  if (!file) return false;
  return file.type.startsWith("audio/")
    || /\.(webm|m4a|mp3|wav|ogg|oga|aac|caf|aif|aiff|flac|mp4)$/i.test(file.name);
}

const directIntakeTransport: IntakeClientTransport = {
  async intake(body) {
    const response = await fetch("/api/checkout/intake", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    let parsed: Record<string, unknown> = {};
    try {
      parsed = await response.json() as Record<string, unknown>;
    } catch {
      // A non-JSON response is still a refusal; the orchestrator supplies the
      // stable fallback code and never advances to the order request.
    }
    return { ok: response.ok, status: response.status, body: parsed };
  },
  async upload({ pathname, file, contentType, clientPayload }) {
    await upload(pathname, file, {
      access: "private",
      handleUploadUrl: "/api/checkout/intake/upload",
      clientPayload,
      contentType,
    });
  },
};

const SAMPLE_IMAGES = CHECKOUT_SAMPLE_IMAGES;
const CHECKOUT_STEPS = [
  { id: "theme", label: "Story" },
  { id: "hero", label: "Hero" },
  { id: "format", label: "Format" },
  { id: "email", label: "Email" },
  { id: "photo", label: "Photo" },
];

// ── Types ──────────────────────────────────────────────────────────────────

interface FormState {
  photoFile: File | null;
  photoDataUrl: string | null;
  theme: string;
  // `childName` remains the authoritative hero field submitted to the server
  // (legacy compatibility). The fully-custom hero fields below are additive
  // Phase-A groundwork — recipient context + multi-person photo disambiguation.
  childName: string;
  heroType: string;
  childAge: string;
  recipientName: string;
  recipientRelationship: string;
  heroPhotoFocusLabel: string;
  heroPhotoCropHint: string;
  lesson: string;
  occasion: string;
  giftMessage: string;
  characterNotes: string;
  customStoryMemory: string;
  customStorySourceMode: "audio" | "document" | "written" | "";
  familyCharacters: SupportingCharacter[];
  mustInclude: string[];
  mustIncludeOther: string;
  bookFormat: string;
  email: string;
  voiceFile: File | null;
  voicePreviewUrl: string | null;
  voiceSource: "recorded" | "uploaded" | null;
  voiceConsent: boolean;
}

interface SupportingCharacter {
  id: string;
  role: string;
  name: string;
  relationshipLabel: string;
  pronouns: string;
  notes: string;
  isGiftRecipient: boolean;
  appearsInStory: boolean;
  photoFile: File | null;
  photoDataUrl: string | null;
  mustInclude: string[];
  mustIncludeOther: string;
  focusPersonLabel: string;
  cropHint: string;
}

const emptyForm: FormState = {
  photoFile: null,
  photoDataUrl: null,
  theme: "",
  childName: "",
  heroType: "child",
  childAge: "",
  recipientName: "",
  recipientRelationship: "",
  heroPhotoFocusLabel: "",
  heroPhotoCropHint: "",
  lesson: "",
  occasion: "",
  giftMessage: "",
  characterNotes: "",
  customStoryMemory: "",
  customStorySourceMode: "",
  familyCharacters: [],
  mustInclude: [],
  mustIncludeOther: "",
  bookFormat: DEFAULT_BOOK_FORMAT,
  email: "",
  voiceFile: null,
  voicePreviewUrl: null,
  voiceSource: null,
  voiceConsent: false,
};

// ── Helpers ────────────────────────────────────────────────────────────────

function saveProgress(form: FormState) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        theme: form.theme,
        childName: form.childName,
        heroType: form.heroType,
        childAge: form.childAge,
        recipientName: form.recipientName,
        recipientRelationship: form.recipientRelationship,
        lesson: form.lesson,
        occasion: form.occasion,
        giftMessage: form.giftMessage,
        characterNotes: form.characterNotes,
        customStoryMemory:
          form.theme === CUSTOM_STORY_THEME_ID ? form.customStoryMemory : "",
        customStorySourceMode:
          form.theme === CUSTOM_STORY_THEME_ID ? form.customStorySourceMode : "",
        familyCharacters: savedFamilyCharactersForStorage(
          form.familyCharacters.map((character) => ({ ...character, pronouns: "" })),
        ),
        mustInclude: form.mustInclude,
        mustIncludeOther: form.mustIncludeOther,
        bookFormat: form.bookFormat,
        email: form.email,
        savedAt: Date.now(),
      }),
    );
  } catch {
    /* localStorage unavailable */
  }
}

function loadProgress(): Partial<FormState> | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = sanitizeSavedCheckoutDraft(JSON.parse(raw));
    if (Date.now() - (typeof data.savedAt === "number" ? data.savedAt : 0) > STORAGE_TTL) {
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

const CHILD_NAME_PARAM_MAX_LEN = 24;
const CHILD_NAME_PARAM_STRIP_PUNCTUATION_RE = /[<>{}`$&;]/g;
const CHILD_NAME_PARAM_STRIP_CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;
const NAME_PREVIEW_HANDOFF_KEY = "hsb_name_preview_handoff";

function sanitizeChildNameParam(value: string | null): string {
  return (value ?? "")
    .replace(CHILD_NAME_PARAM_STRIP_PUNCTUATION_RE, "")
    .replace(CHILD_NAME_PARAM_STRIP_CONTROL_CHARS_RE, "")
    .trim()
    .slice(0, CHILD_NAME_PARAM_MAX_LEN);
}

function readNamePreviewHandoff(): { childName: string; direction: string } | null {
  try {
    const raw = window.sessionStorage.getItem(NAME_PREVIEW_HANDOFF_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(NAME_PREVIEW_HANDOFF_KEY);
    const parsed = JSON.parse(raw);
    const childName = sanitizeChildNameParam(
      typeof parsed?.childName === "string" ? parsed.childName : "",
    );
    const direction =
      typeof parsed?.direction === "string" ? parsed.direction.slice(0, 32) : "";
    return childName || direction ? { childName, direction } : null;
  } catch {
    return null;
  }
}

function normalizeBookFormat(value: unknown): string {
  return typeof value === "string" && FORMATS.some((fmt) => fmt.id === value)
    ? value
    : "";
}

function normalizeSavedFamilyCharacters(
  characters: SupportingCharacter[] | undefined,
): SupportingCharacter[] | undefined {
  if (!Array.isArray(characters)) return characters;
  return characters.map((character) => ({
    ...character,
    pronouns: "",
    notes: character.notes === PET_NOTES_PLACEHOLDER ? "" : character.notes,
    mustInclude: Array.isArray(character.mustInclude) ? character.mustInclude : [],
    mustIncludeOther: character.mustIncludeOther ?? "",
    // Backfill Phase-A photo-assignment fields for progress saved by older
    // builds so controlled inputs never receive undefined.
    focusPersonLabel: character.focusPersonLabel ?? "",
    cropHint: character.cropHint ?? "",
  }));
}

function checkoutReferralCode(): string {
  const fromUrl = new URLSearchParams(window.location.search).get("ref");
  const fromCookie = document.cookie
    .split("; ")
    .find((row) => row.startsWith("hsb_ref="))
    ?.split("=")[1];
  // A malformed `hsb_ref` cookie must not abort the submit it is read during.
  const raw = fromUrl || safeDecodeCookieValue(fromCookie);
  const code = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{1,63}$/.test(code) ? code : "";
}

// ── Component ──────────────────────────────────────────────────────────────

export function CheckoutForm({
  storyMediaEnabled = false,
  directUploadEnabled = false,
  expeditedShippingEnabled = false,
}: {
  storyMediaEnabled?: boolean;
  directUploadEnabled?: boolean;
  expeditedShippingEnabled?: boolean;
}) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [shippingView, setShippingView] = useState<ShippingView>({ mode: 'standard', status: 'idle', receipt: null, message: '' });
  const [shippingContact, setShippingContact] = useState<ShippingContact>({ name: '', phone: '', line1: '', line2: '', city: '', state: '', postalCode: '', country: 'US' });
  const shippingMetricVisible = useRef(false);
  const shippingRef = useRef<InitialShippingClient | null>(null);
  if (!shippingRef.current) shippingRef.current = new InitialShippingClient(setShippingView, async body => {
    const response = await fetch('/api/checkout/shipping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error('Shipping unavailable');
    return response.json();
  }, Date.now, (event, params) => {
    if (shippingMetricVisible.current) track(event, { ...params });
  });
  const shipping = shippingRef.current;
  const shippingEligible = expeditedShippingEnabled && directUploadEnabled && (form.bookFormat === 'classic' || form.bookFormat === 'premium');
  const shippingCleanupEpoch = useRef(0);
  useEffect(() => {
    ++shippingCleanupEpoch.current;
    const timer = setInterval(() => shipping.expire(), 1000);
    return () => {
      shippingMetricVisible.current = false; clearInterval(timer); shipping.invalidate();
      const cleanup = ++shippingCleanupEpoch.current;
      // React's synchronous development setup/cleanup probe is not terminal.
      queueMicrotask(() => { if (shippingCleanupEpoch.current === cleanup) shipping.dispose(); });
    };
  }, [shipping]);
  const [currentStepId, setCurrentStepId] = useState<CheckoutStepProgress["id"]>("hero-details");
  shippingMetricVisible.current = shippingEligible && currentStepId === 'review';
  const [supportingCharacterDraft, setSupportingCharacterDraft] = useState<SupportingCharacter | null>(null);
  const [editingSupportingCharacterId, setEditingSupportingCharacterId] = useState<string | null>(null);
  const [supportingPhotoPendingId, setSupportingPhotoPendingId] = useState<string | null>(null);
  const heroPhotoOperationRef = useRef(0);
  const supportingPhotoOperationRef = useRef(0);
  const [stepError, setStepError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, boolean>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  // The validated Stripe Checkout URL for THIS submission. Held so the
  // interstitial can offer it as a manual link: if the browser silently drops
  // the programmatic navigation (backgrounded tab, discarded page, an
  // extension), the customer still has a one-click way to reach the payment
  // page that was already created for them — no second order or session.
  const [checkoutHandoffUrl, setCheckoutHandoffUrl] = useState<string | null>(null);
  const [handoffNavigationFailed, setHandoffNavigationFailed] = useState(false);
  // Specific, inline submit error. We use an in-page banner rather than
  // window.alert so the exact server reason is visible/scrollable (alerts get
  // dismissed instantly on mobile).
  // Everything the banner renders — heading, message, whether a categorical
  // no-charge line is authorized, whether the buyer must take an explicit
  // new-purchase action — is decided by one audited helper. The JSX below owns
  // no copy of its own, so it cannot re-add a reassurance the helper withheld.
  const [submitBanner, setSubmitBannerState] = useState(EMPTY_CHECKOUT_SUBMIT_BANNER);
  const checkoutAttemptIdRef = useRef<string | null>(null);
  const checkoutAttemptSentRef = useRef<string | null>(null);
  /**
   * The exact prior attempt the SERVER has authoritatively resolved.
   *
   * Restart approval used to live in a local variable for the duration of one
   * submit. If approval succeeded but the browser then refused to clear its
   * markers, the next non-submit error reread that stale sent/cleanup evidence
   * and reported the settled attempt as unresolved again. Keeping the proof
   * here — keyed to the identity it was proved for — is what stops that.
   */
  const resolvedAttemptRef = useRef<string | null>(null);
  const paidAttemptRef = useRef<string | null>(null);
  // Copy-only evidence that this mounted checkout has authoritatively observed
  // an earlier paid order. It is intentionally separate from attempt identity
  // and new-purchase consent: it can only suppress a categorical no-charge
  // sentence after rotation, never authorize another payable action.
  const knownPriorPaidHistoryRef = useRef(false);
  /**
   * The exact paid attempt the buyer has explicitly asked to replace.
   *
   * Pressing Continue is consent to finish the order in front of them, never to
   * buy a second one. A prior attempt that turns out to be `completed_paid`
   * therefore waits here for a deliberate, separate action before any second
   * payable checkout may be created.
   */
  const newPurchaseConsentRef = useRef<string | null>(null);
  const [previousPaidAttemptId, setPreviousPaidAttemptId] = useState<string | null>(null);
  const [peopleNotice, setPeopleNotice] = useState<string | null>(null);
  const setSubmitError = useCallback((
    message: string | null,
    recordedVoiceHint = false,
    explicitAttemptRisk?: CheckoutSubmitAttemptRisk,
    // A closed diagnostic code plus this occurrence's reference. Optional: the
    // pre-submit pickers below refuse a file without ever reaching the submit
    // path, and there is no incident to correlate for those.
    diagnostic?: { code: CheckoutDiagnosticCode; reference: string } | null,
  ) => {
    const attemptRisk = explicitAttemptRisk
      ?? checkoutSubmitBannerAttemptRisk({
        storage: checkoutAttemptStorage(),
        inMemoryAttemptId: checkoutAttemptIdRef.current,
        inMemorySentAttemptId: checkoutAttemptSentRef.current,
        resolvedAttemptId: resolvedAttemptRef.current,
        paidAttemptId: paidAttemptRef.current,
        priorPaidHistory: knownPriorPaidHistoryRef.current,
      });
    setSubmitBannerState(checkoutSubmitBanner({
      message,
      attemptRisk,
      recordedVoiceHint,
      paidAttemptId: paidAttemptRef.current,
      diagnostic,
    }));
  }, []);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);
  const [showRecovery, setShowRecovery] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const stepRefs = useRef<Record<string, HTMLElement | null>>({});
  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});
  const guidedCaptureEnabled = isGuidedPhotoCaptureEnabled();
  const [guidedFrames, setGuidedFrames] = useState<GuidedPhotoFile[]>([]);
  const [guidedConsent, setGuidedConsent] = useState(false);
  const [showGuidedPhotos, setShowGuidedPhotos] = useState(false);
  const [directMediaConsent, setDirectMediaConsent] = useState(false);
  const intakeSessionRef = useRef<DirectIntakeSubmissionCache | null>(null);
  // The PARTIAL half of the same story. `intakeSessionRef` only ever holds a
  // finished batch; this holds the intake, the capability and every slot the
  // server has already confirmed, from the moment the intake exists. It is what
  // lets a buyer whose fifth file died press Continue again and re-send only
  // that one file. Lazily built and never re-created, exactly like the submit
  // lock, so a re-render cannot orphan a live capability.
  const directIntakePreparationRef = useRef<DirectIntakePreparation | null>(null);
  if (!directIntakePreparationRef.current) {
    directIntakePreparationRef.current = createDirectIntakePreparation();
  }
  // THE boundary for every committed change to the media a direct intake is
  // built from — hero photo, supporting photos, guided stills, voice note,
  // inspiration document, and the consents that decide whether any of them is
  // part of the selection at all.
  //
  // Clearing React state is NOT an invalidation. A handler that removed the
  // hero photo from the screen and left the preparation alone left its
  // generation where it was, so a reserve-upload already in flight for the
  // discarded photo woke up current: it uploaded, it passed the hand-off guard,
  // and /api/order was handed a book built on media the buyer had just removed.
  // Disabling the control while submitting does not fix that either — the
  // window is the buyer's own navigation, not a double click.
  //
  // So invalidation runs FIRST, synchronously, and the UI mutation runs after
  // it. There is no await in between for a parked run to wake up in, and every
  // media handler below goes through here rather than touching either ref.
  const commitDirectIntakeMediaChange = useCallback((mutate: () => void) => {
    shippingRef.current?.invalidate();
    invalidateDirectIntakeMediaSelection({
      completed: intakeSessionRef,
      preparation: directIntakePreparationRef,
    });
    mutate();
  }, []);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ref-backed one-shot submit guard. `isSubmitting` alone cannot prevent a
  // double submit: it is React state, so two clicks in the same batch both
  // read `false`. Lazily built so the lock survives re-renders and is not
  // reallocated on every one.
  const submitLockRef = useRef<SubmitLock | null>(null);
  if (!submitLockRef.current) submitLockRef.current = createSubmitLock();
  // One checkout_step_view per step per mount; survives re-renders and
  // StrictMode effect replays the same way the submit lock does.
  const stepViewDeduperRef = useRef<ReturnType<typeof createCheckoutStepViewDeduper> | null>(null);
  if (!stepViewDeduperRef.current) stepViewDeduperRef.current = createCheckoutStepViewDeduper();

  const entryInitializedRef = useRef(false);
  const [entryReady, setEntryReady] = useState(false);
  // Format restored from a saved draft, and a conflicting URL format awaiting
  // an explicit Keep/Switch decision. Never auto-applied over saved data.
  const [formatEntry, setFormatEntry] = useState({ savedFormat: "", requestedFormat: "" });
  const entryThemeRef = useRef("");
  const checkoutOpenedRef = useRef(false);
  // Asset identifiers stay in memory solely for deduplication, never telemetry.
  const reportedPhotoAssetsRef = useRef(new Set<string>());
  const reportVerifiedPhotos = (cache: DirectIntakeSubmissionCache | null) => {
    if (!cache) return;
    const selection = cache.submission.selection;
    const photoIds = [
      selection.primaryHeroPhotoAssetId,
      ...selection.familyCharacterAssets.map((asset) => asset.assetId),
      ...selection.guidedStillAssetIds,
    ].filter((id): id is string => typeof id === "string" && Boolean(id));
    const fresh = [...new Set(photoIds)].filter((id) => !reportedPhotoAssetsRef.current.has(id));
    if (!fresh.length) return;
    fresh.forEach((id) => reportedPhotoAssetsRef.current.add(id));
    track("photo_uploaded", { count: fresh.length, failed: false });
  };

  // Restore saved progress on mount + honor checkout entry context.
  // NamePreview carries typed names through sessionStorage so a child's name
  // is not put into server-visible query strings. `childName` query support is
  // kept only for backward compatibility with older internal preview links.
  useEffect(() => {
    if (entryInitializedRef.current) return;
    entryInitializedRef.current = true;
    const saved = loadProgress();
    const params = new URLSearchParams(window.location.search);
    const namePreviewHandoff = readNamePreviewHandoff();
    const formatFromUrl = params.get("format");
    const childNameFromUrl = sanitizeChildNameParam(params.get("childName"));
    const childNameFromHandoff = namePreviewHandoff?.childName ?? "";
    const directionFromUrl = params.get("direction") || namePreviewHandoff?.direction || "";
    const occasionFromUrl = (params.get("occasion") || "").trim().slice(0, 100);
    const tripEntry = params.get("direction") === TRIP_DIRECTION;
    const hasSavedDraft = Boolean(saved && (saved.childName || saved.theme));
    // /trip selects Custom Story only on a fresh entry; a saved draft keeps its theme and story.
    const themeFromDirection = hasSavedDraft ? "" : (tripEntry || params.get("direction") === "custom")
      ? CUSTOM_STORY_THEME_ID
      : themeIdFromDirection(directionFromUrl);
    const nextFormat = normalizeBookFormat(formatFromUrl);
    const savedWithDefaults = saved
      ? {
          ...saved,
          bookFormat: normalizeBookFormat(saved.bookFormat) || DEFAULT_BOOK_FORMAT,
          familyCharacters: normalizeSavedFamilyCharacters(saved.familyCharacters),
          mustInclude: Array.isArray(saved.mustInclude) ? saved.mustInclude : [],
          mustIncludeOther: saved.mustIncludeOther ?? "",
        }
      : null;
    // NamePreview URL contract: childNameFromUrl ? { childName: childNameFromUrl }
    const childNamePrefill = childNameFromHandoff || childNameFromUrl;
    const queryPrefill: Partial<FormState> = resolveEntryPrefill({
      savedDraftPresent: false,
      bookFormat: nextFormat,
      childName: childNamePrefill,
      theme: themeFromDirection,
      occasion: occasionFromUrl,
    });

    const savedFormat = savedWithDefaults?.bookFormat ?? "";
    // Saved-draft presence is independent of format truthiness: any valid
    // saved detail restores, and a saved blank format stays blank on entry.
    const hasRestorableSaved = checkoutDraftHasSavedContent(savedWithDefaults);
    // Attribute the theme the form actually enters with. A restored saved
    // draft (same predicate as the restore branch below) keeps only its own
    // theme, and a saved blank is no theme; URL direction applies only to a
    // fresh entry. Only launch-catalog ids are reported.
    const entryTheme = savedWithDefaults && hasRestorableSaved ? savedWithDefaults.theme : themeFromDirection;
    entryThemeRef.current = typeof entryTheme === "string" && LAUNCH_THEME_IDS.has(entryTheme) ? entryTheme : "";
    const formatPreference = resolveEntryFormatPreference(savedFormat, nextFormat, hasRestorableSaved);
    // A restored saved draft takes no URL name, theme or occasion, not even
    // into its blank fields. Only the resolved saved format applies; a
    // conflicting URL format is offered as an explicit Keep/Switch choice.
    const savedSafePrefill: Partial<FormState> = resolveEntryPrefill({
      savedDraftPresent: true,
      bookFormat: formatPreference.bookFormat,
      childName: childNamePrefill,
      theme: themeFromDirection,
      occasion: occasionFromUrl,
    });
    setFormatEntry({ savedFormat, requestedFormat: formatPreference.requestedFormat });

    if (savedWithDefaults && hasRestorableSaved) {
      if (hasSavedDraft) setShowRecovery(true);
      setForm((prev) => {
        const restored = { ...prev, ...savedWithDefaults, ...savedSafePrefill };
        return restored.theme === CUSTOM_STORY_THEME_ID
          ? restored
          : {
              ...restored,
              customStoryMemory: "",
              customStorySourceMode: "",
              voiceFile: null,
              voicePreviewUrl: null,
              voiceSource: null,
              voiceConsent: false,
            };
      });
    } else if (nextFormat || childNamePrefill || themeFromDirection || occasionFromUrl) {
      setForm((prev) => ({ ...prev, ...queryPrefill }));
    }
    setEntryReady(true);
  }, []);

  // Auto-save on meaningful changes. Waits for entry restore so the blank
  // initial state never overwrites a saved draft, and persists a format-only
  // choice so a reload keeps it.
  useEffect(() => {
    if (shouldAutosaveCheckoutDraft({
      entryReady,
      childName: form.childName,
      theme: form.theme,
      email: form.email,
      bookFormat: form.bookFormat,
    })) {
      saveProgress(form);
    }
  }, [
    entryReady,
    form.theme,
    form.childName,
    form.childAge,
    form.recipientName,
    form.recipientRelationship,
    form.lesson,
    form.occasion,
    form.giftMessage,
    form.characterNotes,
    form.customStoryMemory,
    form.customStorySourceMode,
    form.familyCharacters,
    form.mustInclude,
    form.mustIncludeOther,
    form.bookFormat,
    form.email,
  ]);

  // Server-side recovery capture — debounced, fires when email + any key field is present
  useEffect(() => {
    if (!looksLikeEmail(form.email) || (!form.childName && !form.theme)) return;
    if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    recoveryTimerRef.current = setTimeout(() => {
      fetch("/api/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: form.email,
          childName: form.childName || undefined,
          bookFormat: form.bookFormat || undefined,
          theme: form.theme || undefined,
          captureSource: "checkout_form",
        }),
      }).catch(() => {}); // fire-and-forget — never surface errors to the user
    }, RECOVERY_DEBOUNCE_MS);
    return () => {
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    };
  }, [form.email, form.childName, form.bookFormat, form.theme]);

  const set = (key: keyof FormState, value: string) => {
    if (key === 'bookFormat') shipping.invalidate();
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const registerStepRef = (stepId: string) => (node: HTMLElement | null) => {
    stepRefs.current[stepId] = node;
  };

  const registerFieldRef = (fieldId: string) => (node: HTMLElement | null) => {
    fieldRefs.current[fieldId] = node;
  };

  const addSupportingCharacter = (
    preset: (typeof SUPPORTING_CHARACTER_PRESETS)[number],
  ) => {
    if (supportingCharacterDraft || form.familyCharacters.length >= SUPPORTING_CHARACTER_LIMIT) {
      return;
    }
    const draft = createSupportingCharacterDraft({
      role: preset.role,
      relationshipLabel: preset.relationshipLabel,
      pronouns: preset.pronouns,
      isGiftRecipient: preset.isGiftRecipient,
    });
    if (!draft) return;
    setSupportingCharacterDraft(draft);
    setEditingSupportingCharacterId(null);
    setCurrentStepId("people");
    setStepError(null);
    setPeopleNotice(null);
  };

  const updateSupportingCharacter = (
    id: string,
    patch: Partial<SupportingCharacter>,
  ) => {
    if (supportingCharacterDraft?.id === id) {
      setSupportingCharacterDraft((prev) => (prev ? { ...prev, ...patch } : prev));
      return;
    }
    setForm((prev) => ({
      ...prev,
      familyCharacters: prev.familyCharacters.map((character) =>
        character.id === id ? { ...character, ...patch } : character,
      ),
    }));
  };

  const removeSupportingCharacter = (id: string) => {
    if (editingSupportingCharacterId === id) {
      supportingPhotoOperationRef.current += 1;
      setSupportingPhotoPendingId(null);
    }
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => ({
        ...prev,
        familyCharacters: prev.familyCharacters.filter((character) => character.id !== id),
      }));
    });
    if (editingSupportingCharacterId === id) {
      setSupportingCharacterDraft(null);
      setEditingSupportingCharacterId(null);
    }
  };

  const editSupportingCharacter = (id: string) => {
    if (supportingCharacterDraft) return;
    const existing = form.familyCharacters.find((character) => character.id === id);
    if (!existing) return;
    supportingPhotoOperationRef.current += 1;
    setSupportingPhotoPendingId(null);
    setSupportingCharacterDraft({ ...existing });
    setEditingSupportingCharacterId(id);
    setCurrentStepId("people");
    setStepError(null);
  };

  const cancelSupportingCharacter = () => {
    supportingPhotoOperationRef.current += 1;
    setSupportingPhotoPendingId(null);
    setSupportingCharacterDraft(null);
    setEditingSupportingCharacterId(null);
    setStepError(null);
    setFieldErrors({});
  };

  const saveSupportingCharacter = () => {
    if (!supportingCharacterDraft || supportingPhotoPendingId === supportingCharacterDraft.id) return;
    const missing = supportingCharacterDraftMissingFields(supportingCharacterDraft);
    if (missing.length > 0) {
      setStepError(`Missing: ${missing.join(", ")}`);
      setFieldErrors({ "supportingCharacter.name": true });
      return;
    }

    const savedName = supportingCharacterDraft.name.trim() || "Person";
    // Saving is the COMMIT point for a supporting character's photo: everything
    // before it was draft state a direct intake never saw.
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => {
        const existingIndex = prev.familyCharacters.findIndex((character) => character.id === supportingCharacterDraft.id);
        if (existingIndex >= 0) {
          return {
            ...prev,
            familyCharacters: prev.familyCharacters.map((character) =>
              character.id === supportingCharacterDraft.id ? supportingCharacterDraft : character,
            ),
          };
        }
        return {
          ...prev,
          familyCharacters: [...prev.familyCharacters, supportingCharacterDraft],
        };
      });
    });
    supportingPhotoOperationRef.current += 1;
    setSupportingPhotoPendingId(null);
    setSupportingCharacterDraft(null);
    setEditingSupportingCharacterId(null);
    setStepError(null);
    setFieldErrors({});
    setPeopleNotice(`${savedName} saved. Add another person or pet, or continue.`);
    requestAnimationFrame(() => {
      stepRefs.current.people?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  const selectedFormat =
    FORMATS.find((fmt) => fmt.id == form.bookFormat) ?? null;
  const selectedTheme = THEMES.find((theme) => theme.id === form.theme) ?? null;
  const selectedLesson =
    LESSONS.find((lesson) => lesson.id === form.lesson) ?? null;
  const lessonSummary = selectedLesson?.label ?? form.lesson.trim();
  const selectedOccasion =
    OCCASIONS.find((occasion) => occasion.id === form.occasion) ?? null;
  const occasionSummary = selectedOccasion?.label ?? form.occasion.trim();
  const heroName = form.childName || "Your child";
  const printFormat = selectedFormat?.label ?? "Choose a format";
  const totalPrice = selectedFormat ? selectedFormat.price : "—";
  const savedReceiptStory = showRecovery
    ? selectedTheme
      ? form.childName.trim()
        ? `${form.childName.trim()}'s ${selectedTheme.label}`
        : selectedTheme.label
      : form.childName.trim()
    : "";
  const formatReceiptView = describeFormatReceipt({
    options: FORMATS.map((fmt) => ({ id: fmt.id, name: fmt.icon, price: fmt.price })),
    selectedFormat: form.bookFormat,
    savedFormat: formatEntry.savedFormat,
    requestedFormat: formatEntry.requestedFormat,
    savedStory: savedReceiptStory,
  });
  const chooseFormat = (formatId: string) => {
    set("bookFormat", formatId);
    track("format_selected", { format: formatId });
  };
  const keepSavedFormat = () => setFormatEntry((prev) => ({ ...prev, requestedFormat: "" }));
  const switchToRequestedFormat = (formatId: string) => {
    set("bookFormat", formatId);
    setFormatEntry((prev) => ({ ...prev, requestedFormat: "" }));
  };
  const coverTitle = selectedTheme
    ? `${heroName}'s ${selectedTheme.label}`
    : "Your Wonderful Story";
  const selectedSampleImage = form.photoDataUrl ?? SAMPLE_IMAGES[0];
  const fathersDay = getFathersDayCountdown();
  const showFathersDayReminder = fathersDay.tier !== "past-event";
  const missingSupportingDescriptionLabels = missingSupportingCharacterDescriptionLabels(form.familyCharacters);
  const isCustomStorySelected = form.theme === CUSTOM_STORY_THEME_ID;
  const customStoryTheme = THEMES.find((theme) => theme.id === CUSTOM_STORY_THEME_ID) ?? null;
  const templateThemes = THEMES.filter((theme) => theme.id !== CUSTOM_STORY_THEME_ID);
  const customStoryAttachment = form.voiceFile ? classifyStoryAttachment(form.voiceFile) : null;
  const customStoryAttachmentIsCoherent = customStoryAttachment?.kind === "audio" || customStoryAttachment?.kind === "document";
  const hasCustomStoryInput = Boolean(customStoryAttachmentIsCoherent || form.customStoryMemory.trim());

  const guidedPhotoSummary = guidedFrames.length > 0
    ? `${guidedFrames.length} guided photo${guidedFrames.length === 1 ? "" : "s"} added`
    : "5 quick angles, about a minute (optional).";
  const checkoutProgress = getCheckoutProgress({
    theme: form.theme,
    childName: form.childName,
    characterNotes: form.characterNotes,
    photoFile: form.photoFile,
    familyCharacters: form.familyCharacters,
    bookFormat: form.bookFormat,
    email: form.email,
    voiceFile: form.voiceFile,
    voiceConsent: form.voiceConsent,
    customStoryMemory: form.customStoryMemory,
    directMediaConsent,
    activeSupportingCharacterDraft: supportingCharacterDraft,
  });
  const checkoutSteps = checkoutProgress.steps;
  const currentStep = checkoutSteps.find((step) => step.id === currentStepId) ?? checkoutSteps[0];
  const currentStepIndex = checkoutSteps.findIndex((step) => step.id === currentStep.id);
  const nextStep = checkoutSteps[currentStepIndex + 1];
  const nextStepActionLabel = nextStep
    ? currentStep.id === "hero-details"
      ? "Next: Add hero photo or description"
      : `Next: ${nextStep.title}`
    : null;
  const paymentBlockers = getCheckoutPaymentBlockers({
    theme: form.theme,
    childName: form.childName,
    characterNotes: form.characterNotes,
    photoFile: form.photoFile,
    familyCharacters: form.familyCharacters,
    bookFormat: form.bookFormat,
    email: form.email,
    voiceFile: form.voiceFile,
    voiceConsent: form.voiceConsent,
    customStoryMemory: form.customStoryMemory,
    directMediaConsent,
    activeSupportingCharacterDraft: supportingCharacterDraft,
  });
  const missingVoiceConsent = form.voiceFile != null && !form.voiceConsent;
  // A restored draft can carry `{}` where a `File` used to be. The shared
  // predicate requires real file metadata so a stale placeholder can never
  // open the direct-upload lane and fail its MIME preflight before intake.
  const directMediaFilesPresent = checkoutDraftHasDirectMediaFiles({
    photoFile: form.photoFile,
    voiceFile: form.voiceFile,
    guidedFrameCount: guidedFrames.length,
    familyCharacters: form.familyCharacters,
  });
  const directUploadBlockers =
    directUploadEnabled && directMediaFilesPresent && !directMediaConsent
      ? ["Permission to save the selected private media"]
      : [];
  const directMediaBlockers = directUploadBlockers;
  const isReadyToPay =
    Boolean(form.theme) &&
    Boolean(form.childName) &&
    Boolean(form.bookFormat) &&
    looksLikeEmail(form.email) &&
    Boolean(form.photoFile || form.characterNotes.trim()) &&
    (!isCustomStorySelected || hasCustomStoryInput) &&
    (!isCustomStorySelected || !form.voiceFile || customStoryAttachmentIsCoherent) &&
    missingSupportingDescriptionLabels.length === 0 &&
    !supportingCharacterDraft &&
    !missingVoiceConsent &&
    directMediaBlockers.length === 0;
  const completedStepCount = [
    Boolean(form.theme),
    Boolean(form.childName),
    Boolean(form.bookFormat),
    looksLikeEmail(form.email),
    Boolean(form.photoFile || form.characterNotes.trim()),
  ].filter(Boolean).length;
  const progressValue = (completedStepCount / CHECKOUT_STEPS.length) * 100;

  useEffect(() => {
    const firstBlockingStep = checkoutProgress.currentStep.id;
    const currentIndex = checkoutSteps.findIndex((step) => step.id === currentStepId);
    const blockingIndex = checkoutSteps.findIndex((step) => step.id === firstBlockingStep);
    if (blockingIndex >= 0 && currentIndex >= 0 && blockingIndex < currentIndex) {
      setCurrentStepId(firstBlockingStep);
    }
  }, [checkoutProgress.currentStep.id, checkoutSteps, currentStepId]);

  // Step-funnel telemetry waits for restored entry state, then dedupes per
  // step. Entry theme is a closed catalog identifier, never buyer-entered text.
  useEffect(() => {
    if (!entryReady) return;
    if (!checkoutOpenedRef.current) {
      checkoutOpenedRef.current = true;
      track("checkout_opened", { bookFormat: form.bookFormat });
    }
    if (!stepViewDeduperRef.current?.shouldEmit(currentStepId)) return;
    track("checkout_step_view", {
      ...checkoutStepEventProps(currentStepId, form.bookFormat),
      theme_preselected: Boolean(entryThemeRef.current),
      ...(entryThemeRef.current ? { theme: entryThemeRef.current } : {}),
    });
  }, [entryReady, currentStepId, form.bookFormat]);

  const scrollToField = useCallback((fieldName: string | null, stepId?: string) => {
    if (stepId) {
      setCurrentStepId(stepId as typeof currentStepId);
    }
    requestAnimationFrame(() => {
      const target = (fieldName ? fieldRefs.current[fieldName] : null) ?? (stepId ? stepRefs.current[stepId] : null);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: fieldName ? "center" : "start" });
        if ("focus" in target) {
          (target as HTMLElement).focus({ preventScroll: true });
        }
      }
    });
  }, [currentStepId]);

  const continueCurrentStep = useCallback(() => {
    const stepEventProps = checkoutStepEventProps(currentStep.id, form.bookFormat);
    if (currentStep.missingFields.length > 0 || currentStep.status === "needs_attention") {
      track("checkout_step_blocked", {
        ...stepEventProps,
        reason: checkoutStepBlockedReason(currentStep) ?? "other",
      });
      setStepError(`Missing: ${currentStep.missingFields.join(", ")}`);
      if (currentStep.firstInvalidField) {
        setFieldErrors({ [currentStep.firstInvalidField]: true });
      }
      scrollToField(currentStep.firstInvalidField, currentStep.id);
      return;
    }

    setStepError(null);
    setFieldErrors({});
    if (nextStep) {
      track("checkout_step_complete", stepEventProps);
      setCurrentStepId(nextStep.id);
      scrollToField(null, nextStep.id);
    }
  }, [currentStep, nextStep, scrollToField, form.bookFormat]);

  /** Start over: every field, and therefore every media selection, is dropped. */
  const clearSavedCheckoutProgress = () => {
    heroPhotoOperationRef.current += 1;
    supportingPhotoOperationRef.current += 1;
    commitDirectIntakeMediaChange(() => {
      setForm(emptyForm);
      setSupportingCharacterDraft(null);
      setEditingSupportingCharacterId(null);
      setSupportingPhotoPendingId(null);
      setGuidedFrames([]);
      setGuidedConsent(false);
      setDirectMediaConsent(false);
      setShowGuidedPhotos(false);
      setStepError(null);
      setFieldErrors({});
      setSubmitError(null);
      setPhotoNotice(null);
      setCurrentStepId("hero-details");
      localStorage.removeItem(STORAGE_KEY);
      setFormatEntry({ savedFormat: "", requestedFormat: "" });
      setShowRecovery(false);
    });
  };

  /** The buyer abandons Custom Story, dropping any attached voice note or file. */
  const clearCustomStoryMedia = () => {
    if (form.voicePreviewUrl?.startsWith("blob:")) {
      URL.revokeObjectURL(form.voicePreviewUrl);
    }
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    commitDirectIntakeMediaChange(() => {
      const clearedForm: FormState = {
        ...form,
        theme: "",
        customStoryMemory: "",
        customStorySourceMode: "",
        voiceFile: null,
        voicePreviewUrl: null,
        voiceSource: null,
        voiceConsent: false,
      };
      setDirectMediaConsent(false);
      saveProgress(clearedForm);
      setForm(clearedForm);
    });
  };

  /** Guided stills are added or removed. */
  const handleGuidedFramesChange = useCallback((frames: GuidedPhotoFile[]) => {
    commitDirectIntakeMediaChange(() => {
      setGuidedFrames(frames);
    });
  }, [commitDirectIntakeMediaChange]);

  /** Guided consent decides whether those stills are part of the selection. */
  const handleGuidedConsentChange = useCallback((consent: boolean) => {
    commitDirectIntakeMediaChange(() => {
      setGuidedConsent(consent);
    });
  }, [commitDirectIntakeMediaChange]);

  /** A Custom Story voice note or inspiration document is attached or cleared. */
  const handleStoryMediaChange = useCallback((
    file: File | null,
    previewUrl: string | null,
    source: FormState["voiceSource"],
  ) => {
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => ({
        ...prev,
        customStorySourceMode: file
          ? isStoryAudioFile(file) ? "audio" : "document"
          : prev.customStoryMemory.trim() ? "written" : "",
        voiceFile: file,
        voicePreviewUrl: previewUrl,
        voiceSource: source,
        voiceConsent: file ? prev.voiceConsent : false,
      }));
    });
  }, [commitDirectIntakeMediaChange]);

  /** The consent that decides whether that file is part of the selection. */
  const handleStoryMediaConsentChange = useCallback((consent: boolean) => {
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => ({ ...prev, voiceConsent: consent }));
    });
  }, [commitDirectIntakeMediaChange]);

  /** Final authorization is part of the media selection and revokes stale work. */
  const handleDirectMediaConsentChange = useCallback((consent: boolean) => {
    commitDirectIntakeMediaChange(() => {
      setDirectMediaConsent(consent);
    });
  }, [commitDirectIntakeMediaChange]);

  /** The hero photo is added or replaced. */
  const applyHeroPhotoSelection = useCallback((uploadFile: File, photoDataUrl: string) => {
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => ({ ...prev, photoFile: uploadFile, photoDataUrl }));
    });
  }, [commitDirectIntakeMediaChange]);

  /** The hero photo is removed — "Change Photo" returns the buyer to the picker. */
  const clearHeroPhoto = useCallback(() => {
    heroPhotoOperationRef.current += 1;
    commitDirectIntakeMediaChange(() => {
      setForm((prev) => ({ ...prev, photoFile: null, photoDataUrl: null }));
    });
  }, [commitDirectIntakeMediaChange]);

  const processPhoto = useCallback(async (file: File) => {
    const operation = ++heroPhotoOperationRef.current;
    // Refuse an unsupported still format at the picker, with photo-specific
    // copy, instead of discovering it at the payment button.
    if (!canonicalMediaMime(file, "photo").ok) {
      setSubmitError(photoTypeUnsupportedMessage("hero photo"));
      return;
    }
    try {
      const uploadFile = await shrinkPhotoForUpload(file, CHECKOUT_PHOTO_MAX_BYTES);
      if (operation !== heroPhotoOperationRef.current) return;
      if (uploadFile.size < file.size) {
        setPhotoNotice(buildAutoShrinkNotice(file.size, uploadFile.size));
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        if (operation !== heroPhotoOperationRef.current) return;
        applyHeroPhotoSelection(uploadFile, e.target?.result as string);
      };
      reader.readAsDataURL(uploadFile);
    } catch {
      if (operation !== heroPhotoOperationRef.current) return;
      setSubmitError(
        "That photo is too large for checkout on this device. Please choose a smaller JPG/PNG, screenshot/crop it, or continue without the child photo and add it later.",
      );
    }
  }, [applyHeroPhotoSelection, setSubmitError]);

  const processSupportingCharacterPhoto = useCallback(async (id: string, file: File) => {
    const operation = ++supportingPhotoOperationRef.current;
    if (!canonicalMediaMime(file, "photo").ok) {
      setSubmitError(photoTypeUnsupportedMessage("family or pet photo"));
      return;
    }
    setSupportingPhotoPendingId(id);
    try {
      const uploadFile = await shrinkPhotoForUpload(file, CHECKOUT_PHOTO_MAX_BYTES);
      if (operation !== supportingPhotoOperationRef.current) return;
      if (uploadFile.size < file.size) {
        setPhotoNotice(buildAutoShrinkNotice(file.size, uploadFile.size));
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        if (operation !== supportingPhotoOperationRef.current) return;
        const photoDataUrl = e.target?.result as string;
        setSupportingCharacterDraft((prev) =>
          prev && prev.id === id ? { ...prev, photoFile: uploadFile, photoDataUrl } : prev,
        );
        // The saved character is intentionally untouched until Save person.
        // This preserves cancel semantics even when FileReader completes late.
        setSupportingPhotoPendingId(null);
      };
      reader.onerror = () => {
        if (operation !== supportingPhotoOperationRef.current) return;
        setSupportingPhotoPendingId(null);
        setSubmitError("We couldn't read that family/pet photo. Please choose it again.");
      };
      reader.readAsDataURL(uploadFile);
    } catch {
      if (operation !== supportingPhotoOperationRef.current) return;
      setSupportingPhotoPendingId(null);
      setSubmitError(
        "That family/pet photo is too large for checkout on this device. Please choose a smaller JPG/PNG or crop/screenshot it before retrying.",
      );
    }
  }, [setSubmitError]);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files[0];
      if (file && file.type.startsWith("image/")) processPhoto(file);
    },
    [processPhoto],
  );

  const directParameters = (): PrepareDirectIntakeSubmissionParams => {
    const familyCharactersForOrder = form.familyCharacters.filter(character => Boolean(character.name.trim() || character.relationshipLabel.trim() || character.notes.trim() || character.photoFile)).slice(0, SUPPORTING_CHARACTER_LIMIT);
    const attachedStoryFile = isCustomStorySelected ? form.voiceFile : null;
    const attachedStoryFileIsAudio = isStoryAudioFile(attachedStoryFile);
    return {
          enabled: directUploadEnabled && (directMediaFilesPresent || shipping.view.mode === "expedited"),
          transport: directIntakeTransport,
          heroPhoto: form.photoFile,
          familyCharacterIds: familyCharactersForOrder.map((character) => character.id),
          familyPhotos: familyCharactersForOrder.flatMap((character) =>
            character.photoFile
              ? [{
                  familyCharacterId: character.id,
                  file: character.photoFile,
                  mimeType: character.photoFile.type,
                }]
              : [],
          ),
          guidedStills:
            guidedCaptureEnabled && guidedConsent
              ? guidedFrames.map((frame) => ({ file: frame.file, mimeType: frame.file.type }))
              : [],
          voice:
            attachedStoryFile && attachedStoryFileIsAudio && form.voiceSource
              ? {
                  file: attachedStoryFile,
                  source: form.voiceSource,
                  consent: form.voiceConsent,
                  mimeType: attachedStoryFile.type,
                }
              : null,
          document:
            attachedStoryFile && !attachedStoryFileIsAudio
              ? {
                  file: attachedStoryFile,
                  consent: form.voiceConsent,
                  mimeType: attachedStoryFile.type,
                }
              : null,
        };
  };
  const getShippingQuote = async () => {
    if (!shippingEligible || !isReadyToPay || isSubmitting) return;
    await shipping.quote(form.bookFormat as 'classic' | 'premium', { ...shippingContact }, async () => {
      const authority = captureDirectIntakeAttemptAuthority(directIntakePreparationRef.current);
      const prepared = await prepareOrReuseDirectIntakeSubmission(directParameters(), intakeSessionRef.current, { preparation: directIntakePreparationRef.current });
      assertDirectIntakeAttemptAuthorityIsCurrent(authority, directIntakePreparationRef.current);
      if (!prepared) throw new Error('Direct checkout required');
      intakeSessionRef.current = prepared.cache;
      reportVerifiedPhotos(prepared.cache);
      return prepared.submission.session;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (currentStepId !== "review" || !isReadyToPay || !shipping.ready(form.bookFormat)) {
      track("checkout_step_blocked", {
        ...checkoutStepEventProps(currentStepId, form.bookFormat),
        reason: checkoutSubmitBlockedReason({
          currentStepId,
          blockingStep: checkoutProgress.currentStep,
          mediaConsentMissing: directMediaBlockers.length > 0,
        }),
      });
      setStepError("Finish the checkout steps before continuing to payment.");
      return;
    }
    // Claim the submit lock BEFORE any state update or network call. This is
    // what makes "one click, one order" true for a rapid double click, a
    // touch+click pair, or a re-render re-entering this handler — the disabled
    // attribute below only takes effect after React re-renders.
    if (!submitLockRef.current?.acquire()) return;
    // Each validated attempt wins once; release permits a genuine later retry.
    track("begin_checkout");
    // A submit owns the current media ATTEMPT before its first await. Attempt
    // resolution can outlive a buyer navigating back and changing/clearing
    // media; that reset must revoke this old closure before it can upload the
    // discarded selection or dispatch an order built from it.
    const submitDirectIntakeAuthority = captureDirectIntakeAttemptAuthority(
      directIntakePreparationRef.current,
    );
    const submitShippingEpoch = shipping.epoch;
    setIsSubmitting(true);
    setSubmitError(null);
    // The review step is the fifth funnel step: it completes when a validated
    // submit passes the lock, so a double click cannot count it twice.
    track("checkout_step_complete", checkoutStepEventProps("review", form.bookFormat));
    // Fire BOTH the brief's "purchase_intent" alias and the more literal
    // "order_submit_attempt" so downstream funnels can use either name.
    // Network round-trip + payment success/failure live further along the
    // pipeline; this event captures intent, not completion.
    const attemptProps = {
      theme: form.theme || null,
      bookFormat: form.bookFormat || null,
      hasPhoto: form.photoFile != null,
      hasVoice: form.voiceFile != null,
      familyCharacterCount: form.familyCharacters.length,
    };
    track("order_submit_attempt", attemptProps);
    track("purchase_intent", attemptProps);
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }

    // Reserving an attempt ID happens before direct uploads, but only a sent
    // `/api/order` request can create an order or Stripe Session. Track those
    // states separately so a retry after a local upload failure stays honest.
    let requestSent = false;
    let diagnosticPhase: CheckoutDiagnosticPhase = "attempt";
    let attemptWasPreviouslySent = false;
    let previousAttemptResolved = false;
    let previousAttemptPaid = false;
    let serverLeaseBacked = false;

    try {
      const payload = new FormData();
      const attemptStorage = checkoutAttemptStorage();
      let storedAttempt = readStoredCheckoutAttempt(attemptStorage);
      let reconciledAttempt = reconcileCheckoutAttemptIdentity(
        storedAttempt,
        checkoutAttemptIdRef.current,
      );
      let inMemoryIdentityConflict = checkoutAttemptIdentityConflict(
        storedAttempt,
        checkoutAttemptIdRef.current,
        checkoutAttemptSentRef.current,
      );
      if (inMemoryIdentityConflict) {
        attemptWasPreviouslySent = true;
        throw new CheckoutSubmitDiagnosticError(
          "attempt_identity_conflict",
          "We found conflicting checkout attempts in this browser. Please do not pay again — contact support@herostorybooks.com so we can confirm what happened.",
        );
      }
      if (!reconciledAttempt.reliable
        && await recoverConflictingCheckoutAttemptStorage(
          attemptStorage,
          async (attemptId) => {
            const decision = await resolveStoredCheckoutAttemptForNewPurchase(attemptId);
            if (decision.status === "resume_required") return "resume_required";
            return decision.status === "restart_allowed"
              && decision.reason === "expired_unpaid"
              ? "restart_allowed"
              : "unknown";
          },
        )) {
        checkoutAttemptIdRef.current = null;
        checkoutAttemptSentRef.current = null;
        storedAttempt = readStoredCheckoutAttempt(attemptStorage);
        reconciledAttempt = reconcileCheckoutAttemptIdentity(storedAttempt, null);
        inMemoryIdentityConflict = checkoutAttemptIdentityConflict(
          storedAttempt,
          checkoutAttemptIdRef.current,
          checkoutAttemptSentRef.current,
        );
      }
      if (!reconciledAttempt.reliable
        && repairCheckoutAttemptStorageToRiskIdentity(attemptStorage)) {
        // A single sent/cleanup identity is the conservative owner. Align only
        // lower-risk browser markers to it, then reuse that exact order attempt.
        // Never clear evidence or mint a new identity during recovery.
        storedAttempt = readStoredCheckoutAttempt(attemptStorage);
        if (storedAttempt.reliable && storedAttempt.attemptId) {
          checkoutAttemptIdRef.current = storedAttempt.attemptId;
          checkoutAttemptSentRef.current = storedAttempt.attemptId;
          reconciledAttempt = reconcileCheckoutAttemptIdentity(
            storedAttempt,
            storedAttempt.attemptId,
          );
        }
      }
      const leaseTransition = await resolveCheckoutAttemptSubmitLease({
        storage: attemptStorage,
        snapshot: storedAttempt,
      });
      if (leaseTransition.action !== "use_browser_storage") {
        if (leaseTransition.action === "recover_paid_attempt") {
          // The cookie identity is already paid. Route to that order instead of
          // leasing anything a second payment could be attached to. This
          // cookie-only path cannot consume exact-attempt new-purchase consent
          // before the next lease check, so it deliberately offers no second-
          // purchase action.
          previousAttemptPaid = true;
          attemptWasPreviouslySent = true;
          knownPriorPaidHistoryRef.current = true;
          paidAttemptRef.current = null;
          setPreviousPaidAttemptId(null);
          throw new CheckoutSubmitDiagnosticError("previous_attempt_paid", PREVIOUS_CHECKOUT_PAID_RECOVERY);
        }
        if (leaseTransition.action === "abort_unresolved") {
          // The request may have reached the lease endpoint even though its
          // response did not reach us. Never mint locally or claim no charge.
          attemptWasPreviouslySent = true;
          throw new CheckoutSubmitDiagnosticError(
            "attempt_lease_unavailable",
            "We couldn't safely verify your checkout attempt. Please do not pay again — contact support@herostorybooks.com so we can confirm what happened.",
          );
        }
        if (leaseTransition.action === "use_server_lease") {
          // Safari Private and restricted in-app browsers can deny all access
          // to sessionStorage. A secure same-site HttpOnly cookie then owns the
          // stable attempt identity, preserving one click / one order without
          // exposing customer data or relying on browser storage APIs.
          serverLeaseBacked = true;
          // A REUSED cookie lease may already own a dispatched `/api/order`
          // request that this browser has no local record of. Only a freshly
          // minted lease is provably unsent, so only it may later support a
          // no-charge claim about a local preparation failure.
          attemptWasPreviouslySent = leaseTransition.provenance !== "fresh";
          reconciledAttempt = { attemptId: leaseTransition.attemptId, reliable: true };
        }
      }
      if (!reconciledAttempt.reliable) {
        attemptWasPreviouslySent = true;
        throw new CheckoutSubmitDiagnosticError(
          "attempt_lease_unavailable",
          "We couldn't safely verify your previous checkout attempt in this browser. Please do not pay again — contact support@herostorybooks.com so we can confirm what happened.",
        );
      }
      let checkoutAttemptId = reconciledAttempt.attemptId;
      if (checkoutAttemptId) {
        if (!serverLeaseBacked) {
          attemptWasPreviouslySent = readStoredCheckoutAttemptSent(
            checkoutAttemptId,
            checkoutAttemptSentRef.current,
          );
        }
      } else {
        checkoutAttemptId = newCheckoutAttemptId();
        clearCheckoutAttemptSent();
        storeCheckoutAttemptId(checkoutAttemptId);
        if (!markCheckoutAttemptReserved(checkoutAttemptId)) {
          throw new CheckoutSubmitDiagnosticError(
            "attempt_storage_unavailable",
            "This browser could not safely reserve your checkout attempt. No private files or order request were sent. Please reload this page and press Continue again.",
          );
        }
        checkoutAttemptSentRef.current = null;
      }
      if (checkoutAttemptId && attemptWasPreviouslySent && !serverLeaseBacked) {
        const restart = await resolveStoredCheckoutAttemptForNewPurchase(checkoutAttemptId);
        const continueDecision = decideCheckoutAttemptContinue({
          attemptId: checkoutAttemptId,
          decision: restart,
          newPurchaseConsentAttemptId: newPurchaseConsentRef.current,
        });
        if (continueDecision.action === "paid_confirmation_required") {
          // The previous attempt is already PAID. Pressing Continue again is a
          // retry of THIS order, not consent to buy a second book, so nothing
          // rotates: the buyer is routed to the order they paid for and must
          // take the explicit new-order action below to start another purchase.
          previousAttemptResolved = true;
          previousAttemptPaid = true;
          knownPriorPaidHistoryRef.current = true;
          resolvedAttemptRef.current = checkoutAttemptId;
          paidAttemptRef.current = checkoutAttemptId;
          setPreviousPaidAttemptId(checkoutAttemptId);
          throw new CheckoutSubmitDiagnosticError("previous_attempt_paid", PREVIOUS_CHECKOUT_PAID_RECOVERY);
        }
        if (continueDecision.action === "rotate_attempt") {
          previousAttemptResolved = true;
          // Keep paid-history evidence for copy even after explicit consent has
          // been consumed and a fresh, unsent attempt is reserved. This fact is
          // weaker than attempt-specific paid recovery: it only suppresses a
          // categorical no-charge sentence on later local failures.
          if (continueDecision.reason === "completed_paid") {
            knownPriorPaidHistoryRef.current = true;
          }
          // Retain the proof BEFORE touching storage. Restart approval is the
          // server's authoritative word; a browser that then refuses to clear
          // its markers must not turn that settled state back into ambiguity.
          resolvedAttemptRef.current = checkoutAttemptId;
          // The server has authoritatively proved that the durable attempt is
          // terminal and can never take money — expired+unpaid with no
          // PaymentIntent, or a paid one the buyer has explicitly asked to
          // follow with a separate new order. Only then may a repeat buyer
          // rotate to a new purchase identity. This fixes the case where an
          // expired Session from an old checkout otherwise owns every future
          // submission in the same browser forever.
          if (!clearCheckoutAttemptStorage(checkoutAttemptStorage(), checkoutAttemptId)) {
            throw new CheckoutSubmitDiagnosticError(
              "attempt_storage_unavailable",
              "This browser could not safely close your previous checkout attempt. No new order request was sent. Please reload this page and try again.",
            );
          }
          checkoutAttemptIdRef.current = null;
          checkoutAttemptSentRef.current = null;
          checkoutAttemptId = newCheckoutAttemptId();
          storeCheckoutAttemptId(checkoutAttemptId);
          if (!markCheckoutAttemptReserved(checkoutAttemptId)) {
            throw new CheckoutSubmitDiagnosticError(
              "attempt_storage_unavailable",
              "This browser could not safely reserve a new checkout attempt. No private files or order request were sent. Please reload this page and try again.",
            );
          }
          // The consent is spent on the one rotation it authorized.
          newPurchaseConsentRef.current = null;
          paidAttemptRef.current = null;
          setPreviousPaidAttemptId(null);
          attemptWasPreviouslySent = false;
        }
      }
      const reservedAttempt = serverLeaseBacked ? null : readStoredCheckoutAttempt();
      if (!serverLeaseBacked
        && (!reservedAttempt?.reliable || reservedAttempt.attemptId !== checkoutAttemptId)) {
        attemptWasPreviouslySent = true;
        throw new CheckoutSubmitDiagnosticError(
          "attempt_storage_unavailable",
          "We couldn't safely verify your checkout attempt before uploading. No private files or order request were sent. Please do not pay again — contact support@herostorybooks.com.",
        );
      }
      assertDirectIntakeAttemptAuthorityIsCurrent(
        submitDirectIntakeAuthority,
        directIntakePreparationRef.current,
      );
      if (submitShippingEpoch !== shipping.epoch || !shipping.ready(form.bookFormat)) throw new CheckoutSubmitDiagnosticError("intake_preparation_failed", 'Shipping changed. Review shipping before payment.');
      checkoutAttemptIdRef.current = checkoutAttemptId;
      diagnosticPhase = "intake";
      payload.set("checkoutAttemptId", checkoutAttemptId);
      const familyCharactersForOrder = form.familyCharacters
        .filter((character) =>
          Boolean(
            character.name.trim() ||
              character.relationshipLabel.trim() ||
              character.notes.trim() ||
              character.photoFile,
          ),
        )
        .slice(0, SUPPORTING_CHARACTER_LIMIT);
      payload.set("childName", form.childName);
      // Fully-custom hero contract. In production the server still fails closed
      // for non-child primary heroes unless the matching server env gate is on.
      payload.set("heroName", form.childName);
      payload.set("heroType", form.heroType || "child");
      if (form.childAge.trim()) payload.set("heroAgeOrStage", `${form.childAge.trim()} years old`);
      if (form.recipientName.trim()) payload.set("recipientName", form.recipientName.trim());
      if (form.recipientRelationship.trim()) {
        payload.set("recipientRelationship", form.recipientRelationship.trim());
      }
      if (form.heroPhotoFocusLabel.trim()) {
        payload.set("heroPhotoFocusLabel", form.heroPhotoFocusLabel.trim());
      }
      if (form.heroPhotoCropHint.trim()) {
        payload.set("heroPhotoCropHint", form.heroPhotoCropHint.trim());
      }
      payload.set("childAge", form.childAge);
      payload.set("theme", form.theme);
      payload.set("lesson", form.lesson);
      payload.set("occasion", form.occasion);
      payload.set("giftMessage", form.giftMessage);
      payload.set("characterNotes", form.characterNotes.trim());
      if (isCustomStorySelected && form.customStoryMemory.trim()) {
        payload.set("customStoryText", form.customStoryMemory.trim());
      }
      payload.set(
        "familyCharacters",
        JSON.stringify(
          familyCharactersForOrder
            .map((character) => ({
              // The stable id travels WITH the character so the server can
              // prove `familyCharacterIds` describes this exact list, in this
              // order. The sanitizer drops it, so the stored order record is
              // unchanged.
              id: character.id,
              role: character.role,
              name: character.name,
              relationshipLabel: character.relationshipLabel,
              pronouns: "",
              notes: character.notes,
              isGiftRecipient: character.isGiftRecipient,
              appearsInStory: character.appearsInStory,
              photoFileName: character.photoFile?.name ?? null,
              mustInclude: character.mustInclude,
              mustIncludeOther: character.mustIncludeOther.trim(),
              focusPersonLabel: character.focusPersonLabel.trim() || null,
              cropHint: character.cropHint.trim() || null,
            })),
        ),
      );

      payload.set(
        "appearanceOptions",
        JSON.stringify({
          description: form.characterNotes.trim(),
          mustInclude: form.mustInclude,
          mustIncludeOther: form.mustIncludeOther.trim(),
          likenessIntent: form.photoFile ? "match" : "storybook",
        }),
      );
      payload.set("bookFormat", form.bookFormat);
      payload.set("email", form.email);
      const referralCode = checkoutReferralCode();
      if (referralCode) payload.set("referralCode", referralCode);
      const checkoutTracking = checkoutTrackingFromSearchParams(new URLSearchParams(window.location.search));
      if (checkoutTracking?.cohort) payload.set("cohort", checkoutTracking.cohort);
      if (checkoutTracking?.invite) payload.set("invite", checkoutTracking.invite);
      // Fail-closed GA ids and the validated attribution state only; the
      // server re-validates every field and none of them is checkout identity.
      for (const [name, value] of Object.entries(browserCheckoutAnalyticsFormFields())) {
        payload.set(name, value);
      }
      const attachedStoryFile = isCustomStorySelected ? form.voiceFile : null;
      const attachedStoryFileIsAudio = isStoryAudioFile(attachedStoryFile);
      const { response } = await submitCheckoutIntakeOrder({
        params: directParameters(),
        refs: { completed: intakeSessionRef, preparation: directIntakePreparationRef },
        authority: submitDirectIntakeAuthority,
        payload,
        familyPhotos: familyCharactersForOrder.map((character) => character.photoFile),
        applyLegacyMedia: (payload) => {
          if (attachedStoryFile && attachedStoryFileIsAudio) {
            payload.set("voice", attachedStoryFile);
            payload.set("voiceConsent", form.voiceConsent ? "true" : "false");
            if (form.voiceSource) payload.set("voiceSource", form.voiceSource);
          } else if (attachedStoryFile) {
            payload.set("document", attachedStoryFile);
            payload.set("documentConsent", form.voiceConsent ? "true" : "false");
          }
          // Optional guided child stills. Appends only parent-approved still photos; no video.
          if (guidedCaptureEnabled && guidedConsent && guidedFrames.length > 0) {
            appendGuidedCaptureToFormData(payload, guidedFrames);
          }
          // Measure the final legacy multipart media before the sent marker. A
          // platform-edge body rejection otherwise leaves no /api/order log and
          // looks like an ambiguous possible payment to the browser. Direct
          // intake bypasses this branch and keeps its own per-asset limits.
          assertLegacyCheckoutPayloadWithinLimit(payload);
        },
        dispatchOrder: async (payload) => {
          // The orchestrator has reconciled every upload and fenced stale work
          // before committing this cache. Local FileReader/Blob success alone
          // is not upload completion; legacy multipart has no such receipt.
          reportVerifiedPhotos(intakeSessionRef.current);
          try { shipping.bind(payload, submitShippingEpoch, form.bookFormat); }
          catch { throw new CheckoutSubmitDiagnosticError("intake_preparation_failed", 'Shipping changed. Review shipping before payment.'); }
          if (!serverLeaseBacked && !markCheckoutAttemptSent(checkoutAttemptId)) {
            throw new CheckoutSubmitDiagnosticError(
              "attempt_storage_unavailable",
              "This browser could not safely preserve your checkout attempt. No order request was sent. Please reload this page and press Continue again.",
            );
          }
          if (!serverLeaseBacked) checkoutAttemptSentRef.current = checkoutAttemptId;
          diagnosticPhase = "order";
          requestSent = true;
          const response = await fetch("/api/order", {
            method: "POST",
            headers: serverLeaseBacked
              ? { "x-hsb-checkout-attempt": checkoutAttemptId }
              : undefined,
            body: payload,
          });
          return response;
        },
      });

      if (!response.ok) {
        // Surface the server's SPECIFIC reason (e.g. the voice-save abort)
        // rather than a generic message, so the customer knows exactly what
        // failed. When the body carries no message — it was not JSON, or the
        // failure happened somewhere that could not describe itself — we fall
        // back to reconciliation copy rather than to a charge claim: this
        // response can arrive after the server created and bound a payable
        // Session, and the browser can never see that.
        let serverMessage: unknown = null;
        let serverCode: unknown = null;
        try {
          // The stable code is what distinguishes "this needs a fresh attempt"
          // from every other refusal. It only ever ADDS bounded guidance: the
          // server's own sentence still leads, and nothing retries itself here.
          const refusal = await response.json();
          serverMessage = refusal?.error;
          serverCode = refusal?.code;
        } catch {
          /* non-JSON response — the shared fallback is the safe default */
        }
        if (isShippingRefreshRefusal(response.status, serverCode)) {
          // This attempt stays SENT, durably and in memory. The refusal is a
          // point-in-time answer: a copied tab may be sending the same attempt,
          // so nothing here may support later no-charge copy. After a new quote
          // or a confirmed Standard choice, the buyer's next Continue takes the
          // ordinary sent-attempt path, which re-checks this identity and reuses
          // it unless the server proves it expired unpaid or already paid.
          //
          // The shipping section shows the exact refusal. The submit banner is
          // skipped because its sent-attempt copy would tell the buyer to stop.
          shipping.requireRefresh();
          submitLockRef.current?.release();
          return;
        }
        throw new CheckoutSubmitDiagnosticError(
          "order_request_refused",
          checkoutSubmitFailureMessage(serverMessage, serverCode),
          serverCode,
        );
      }

      diagnosticPhase = "handoff";
      const result = await response.json();
      // Only reached when the order was durably persisted AND a Stripe session
      // was created. We are about to redirect to PAYMENT — do not claim the
      // order/recording is finished here (see the interstitial copy below).
      //
      // A 2xx with no redirect target means the Session almost certainly EXISTS
      // and we simply cannot see where to send the buyer. Denying a charge was
      // exactly the wrong thing to say about that.
      if (!result?.redirectTo) {
        throw new CheckoutSubmitDiagnosticError("stripe_handoff_unconfirmed", CHECKOUT_HANDOFF_UNCONFIRMED);
      }
      // The capability has completed its only job. Drop the in-memory reference
      // before handing the page to Stripe; it is never persisted or put in a URL.
      // Both halves go: the frozen batch AND the partial preparation holding
      // the same capability, or the page would keep it alive past the order.
      intakeSessionRef.current = null;
      directIntakePreparationRef.current?.reset();
      // Hand off to Stripe IMMEDIATELY.
      //
      // This used to be the success state + an unguarded
      // `localStorage.removeItem` + a 1200 ms `setTimeout` around the
      // navigation. Every part of that was a way to strand a customer whose
      // order and Stripe Session had ALREADY been created server-side:
      //   • the 1.2 s window let a backgrounded/discarded tab (throttled
      //     timers on mobile) swallow the navigation entirely;
      //   • `localStorage.removeItem` is not guaranteed to succeed (private
      //     mode, disabled storage) and, throwing between the success state
      //     and the timer, skipped scheduling the navigation altogether —
      //     leaving the "Redirecting to Stripe…" screen up forever.
      // Nothing may run between the validated URL and the navigation now, and
      // the interstitial always carries a manual link to the same URL.
      const handoff = performStripeHandoff(result.redirectTo, {
        // replace() rather than href: the customer's Back button should return
        // to the page BEFORE checkout, not to an already-submitted form whose
        // resubmission would be rejected as an in-flight attempt.
        navigate: (url) => window.location.replace(url),
      });

      if (handoff.url) shipping.dispose();

      if (handoff.reason === "invalid_url") {
        // Fail closed: an unexpected redirect target is a failed hand-off, not
        // something to navigate to. The server still got far enough to hand us
        // a target, so the Session behind it may well be payable — refusing to
        // navigate is not evidence that nothing was charged.
        throw new CheckoutSubmitDiagnosticError("stripe_handoff_unconfirmed", CHECKOUT_HANDOFF_UNCONFIRMED);
      }

      // Navigation is already under way (or was refused). Only presentational
      // state past this point — it cannot affect the hand-off.
      setCheckoutHandoffUrl(handoff.url);
      setHandoffNavigationFailed(!handoff.ok);
      setSuccess(true);
    } catch (error) {
      console.error(error);
      // Release the lock so the customer can retry. The attempt id in
      // sessionStorage is deliberately left in place: the server resumes the
      // same order and returns the same open Stripe Session for a repeated
      // checkoutAttemptId, so a retry cannot create a second order or charge.
      submitLockRef.current?.release();
      // Inline banner instead of window.alert — see submitError declaration.
      // A direct-intake refusal arrives as a stable code plus the label of the
      // asset that failed; the mapper turns that into a sentence and decides
      // whether a recorded note is at risk. A legacy server sentence is kept.
      const attemptRisk = checkoutSubmitAttemptRisk({
        requestSent,
        previouslySent: attemptWasPreviouslySent,
        previousAttemptResolved,
        previousAttemptPaid,
        priorPaidHistory: knownPriorPaidHistoryRef.current,
      });
      const described = describeCheckoutSubmitError({
        voiceSource: form.voiceSource,
        code: error instanceof DirectIntakePreparationError ? error.code : "order_request_failed",
        label: error instanceof DirectIntakePreparationError ? error.label : null,
        attemptRisk,
        serverMessage: error instanceof DirectIntakePreparationError
          ? null
          : error instanceof Error ? error.message : null,
      });
      // Where this submit stopped, as a closed code, plus a fresh reference the
      // buyer can quote to support. The 2026-09-17 iPhone Safari failure died
      // before `/api/order` and left nothing in production to correlate with
      // the buyer's report; this is that missing correlation handle. It is
      // purely additive — it decides no copy, and touches no attempt state.
      const classified = classifyCheckoutSubmitFailure({ error, fallbackPhase: diagnosticPhase });
      const diagnosticReference = newCheckoutDiagnosticReference();
      setSubmitError(
        described.message,
        described.showRecordedVoiceHint,
        attemptRisk,
        { code: classified.code, reference: diagnosticReference },
      );
      // Deliberately NOT awaited: the banner is already up, and a slow or dead
      // diagnostics request must never delay it. The reporter swallows every
      // transport outcome, so there is nothing here that can reject.
      void reportCheckoutSubmitDiagnostic(classified, { reference: diagnosticReference });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (success) {
    return (
      <main className="min-h-screen bg-cream flex items-center justify-center px-4 text-[#1f1a16]">
        <motion.div
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          className="rounded-[2rem] border border-[#d8c6a2] bg-[#fff8ec] p-12 text-center max-w-md w-full shadow-[0_28px_80px_-55px_rgba(31,26,22,0.55)]"
        >
          <div className="text-6xl mb-4">✨</div>
          <h2 className="font-serif text-3xl text-forest mb-2">
            Taking you to secure payment…
          </h2>
          <p className="text-[#695f54] mb-2">
            We saved your details for{" "}
            {form.childName
              ? `${form.childName}'s magical story`
              : "your magical story"}
            . You&apos;ll finish at Stripe — your book starts once payment
            is complete.
          </p>
          <p className="text-sm text-[#695f54]">
            {handoffNavigationFailed
              ? "Your secure payment page is ready — open it with the button below."
              : "Redirecting to Stripe… please don't close this tab."}
          </p>
          {/* Manual hand-off fallback. The programmatic navigation above is
              immediate, but a browser can still drop it (backgrounded tab,
              discarded page, an extension). Without this link a customer whose
              order and Stripe Session were already created had no way forward
              and no way to tell that anything had gone wrong. The link is the
              SAME validated URL — following it resumes the existing session and
              cannot create a second order or charge. */}
          {checkoutHandoffUrl && (
            <>
              <a
                href={checkoutHandoffUrl}
                data-testid="stripe-handoff-fallback"
                rel="nofollow"
                className="mt-5 inline-block w-full rounded-2xl bg-deep-gold px-5 py-3 text-base font-bold text-navy shadow-md transition hover:bg-deep-gold/90"
              >
                Continue to secure payment
              </a>
              <p className="mt-2 text-xs leading-5 text-[#8a7b6a]">
                Not moving after a few seconds? Use this button — it opens the
                same secure payment page and does not create a second order.
              </p>
            </>
          )}
        </motion.div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#f4ecd9] text-[#241914]">
      <div className="border-b border-[#ded0b3] bg-[#f4ecd9]/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-4 sm:px-6">
          <Link
            href="/"
            className="flex min-w-0 items-center gap-2 font-serif text-[13px] font-semibold uppercase tracking-[0.18em] text-[#241914] sm:text-base sm:tracking-[0.28em]"
          >
            <span className="h-2 w-2 flex-shrink-0 rounded-full bg-[#a64c4c]" />
            <span className="truncate">HeroStoryBooks</span>
          </Link>
          {/* Hide the secondary badge below sm: brand text needs the full row
              on narrow phones (≤ ~380px) or the truncate-ellipsis trims it. */}
          <span className="hidden items-center gap-1.5 text-xs text-[#6e6154] sm:flex">
            <span aria-hidden="true">⌘</span> Secure checkout
          </span>
        </div>
      </div>

      <div className="border-b border-[#ded0b3] bg-[#efe3ca]">
        <div className="mx-auto max-w-6xl px-4 py-4 sm:px-6">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#8c7b68]">
                  Step {currentStepIndex + 1} of {checkoutSteps.length}
                </p>
                <h1 className="font-serif text-2xl text-[#241914]">
                  {currentStep.title}
                </h1>
              </div>
              {nextStep && (
                <button
                  data-testid="checkout-header-continue"
                  type="button"
                  onClick={continueCurrentStep}
                  className="hidden rounded-full border border-[#cbbda4] bg-[#fff8ec] px-4 py-2 text-sm font-semibold text-[#241914] transition hover:border-deep-gold sm:inline-flex"
                >
                  {nextStepActionLabel}
                </button>
              )}
            </div>
            <div role="group" aria-label="Checkout steps" className="grid grid-cols-4 gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#8c7b68] sm:flex sm:flex-wrap sm:items-center">
              {checkoutSteps.map((step, index) => (
                <button
                  key={step.id}
                  type="button"
                  onClick={() => {
                    if (!canNavigateToCheckoutStep(checkoutSteps, step.id)) return;
                    setCurrentStepId(step.id);
                    scrollToField(null, step.id);
                  }}
                  disabled={!canNavigateToCheckoutStep(checkoutSteps, step.id)}
                  aria-current={step.id === currentStep.id ? "step" : undefined}
                  className={`inline-flex min-h-[44px] min-w-0 items-center justify-center gap-2 rounded-full border px-2 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#efe3ca] disabled:cursor-not-allowed disabled:opacity-50 sm:justify-start sm:px-3 ${
                    step.id === currentStep.id
                      ? "border-deep-gold bg-[#fff8ec] text-[#241914]"
                      : step.status === "complete"
                        ? "border-[#cbbda4] bg-[#fff8ec] text-[#241914]"
                        : step.status === "needs_attention"
                          ? "border-[#a64c4c]/40 bg-[#a64c4c]/10 text-[#241914]"
                          : "border-[#d8c6a2] bg-[#f8f0dd] text-[#8c7b68]"
                  }`}
                >
                  <span aria-hidden="true" className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border border-current text-[10px]">
                    {step.complete ? "✓" : index + 1}
                  </span>
                  <span className="sr-only">Step {index + 1}{step.complete ? ", complete" : ""}: </span>
                  <span className="sr-only sm:not-sr-only">{step.title}</span>
                </button>
              ))}
            </div>
            {nextStep && (
              <p data-testid="checkout-mobile-next-step" className="text-xs leading-5 text-[#695f54] sm:hidden">
                Next: {nextStep.title}
              </p>
            )}
            {stepError && (
              <div
                role="alert"
                className="rounded-2xl border border-[#a64c4c]/30 bg-[#a64c4c]/10 px-4 py-3 text-sm text-[#241914]"
              >
                {stepError}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:py-10">
        <AnimatePresence>
          {showRecovery && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="mb-6 flex items-center justify-between gap-3 rounded-2xl border border-[#a64c4c]/30 bg-[#a64c4c]/10 px-4 py-3 text-sm"
            >
              <span className="font-medium text-[#241914]">
                We saved your progress — your details are filled in below.
              </span>
              <button
                onClick={clearSavedCheckoutProgress}
                className="text-xs text-[#6e6154] underline hover:text-[#241914]"
              >
                Clear saved details
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {photoNotice && (
          <div className="mb-6 rounded-2xl border border-[#4f7d58]/25 bg-[#e8f2df] px-4 py-3 text-sm font-medium text-[#31543a]">
            {photoNotice}
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1fr)_340px]"
        >
          <div data-testid="checkout-primary-steps" className="flex min-w-0 flex-col gap-5 lg:col-start-1 lg:row-start-1">
            {entryReady && currentStepId === "hero-details" && (
              <FormatReceipt
                view={formatReceiptView}
                onSelect={chooseFormat}
                onKeep={keepSavedFormat}
                onSwitch={switchToRequestedFormat}
              />
            )}
            {/* ── 1. Theme ── */}
            <section
              ref={(node) => {
                registerStepRef("hero-details")(node);
                registerFieldRef("theme")(node);
              }}
              data-testid="checkout-theme-step"
              tabIndex={-1}
              aria-labelledby="checkout-story-direction-heading"
              className={`${currentStepId !== "hero-details" ? "hidden" : ""} rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#fff8ec]`}
            >
              <div>
                <h2 id="checkout-story-direction-heading" className="font-serif text-2xl text-[#1f1a16]">
                  Choose a story direction
                </h2>
                <p className="mt-1 text-sm leading-6 text-[#695f54]">
                  Start with a fully custom story from your own memory, or use one of the ready adventure templates below.
                </p>
                <p className="mt-2 rounded-2xl border border-[#d8c6a2] bg-[#fffaf1] px-3 py-2 text-xs leading-5 text-[#695f54]">
                  Required before payment: book format, the hero&apos;s name, a story direction, your email, and either a hero photo or a written appearance description. Custom Story also needs a memory, voice recording, or document. Printed books need delivery details before completing payment. Any person or pet you add needs its required details, so save or cancel any open person draft before payment. Confirm the required permission for any photos, recordings, or documents you attach. A saved draft is not an order or payment, and photos, files, and file permissions need to be selected again after a reload. Additional story details help us make the proof better.
                </p>
              </div>

              {customStoryTheme && (
                <button
                  type="button"
                  onClick={() => {
                    const next = customStoryTheme.id;
                    set("theme", next);
                    if (next) track("story_selected", { theme: next, location: "checkout" });
                  }}
                  className={`w-full rounded-[1.5rem] border-2 p-4 text-left transition-all ${
                    form.theme === customStoryTheme.id
                      ? "border-deep-gold bg-deep-gold/15 ring-2 ring-deep-gold/30 shadow-sm"
                      : "border-[#d8c6a2] bg-[#fffaf1] hover:border-deep-gold/70 hover:bg-[#f8f0dd]"
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <span className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd] text-2xl">
                      {customStoryTheme.emoji}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="mb-1 inline-flex rounded-full bg-[#241914] px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.16em] text-[#fff8ec]">
                        Fully custom
                      </span>
                      <span className="block font-serif text-xl font-semibold text-[#1f1a16]">
                        Custom Story
                      </span>
                      <span className="mt-1 block text-sm leading-6 text-[#695f54]">
                        Built from your written memory, voice note, or document, plus family details.
                      </span>
                    </span>
                    {form.theme === customStoryTheme.id && (
                      <span className="rounded-full bg-deep-gold px-2.5 py-1 text-xs font-bold text-navy">
                        ✓ Added
                      </span>
                    )}
                  </div>
                </button>
              )}

              {isCustomStorySelected && (
                <div
                  data-testid="custom-story-intake-panel"
                  className="space-y-4 rounded-[1.5rem] border-2 border-[#241914] bg-white p-4 shadow-md sm:p-5"
                >
                  <div>
                    <h3 className="font-serif text-xl font-semibold text-[#1f1a16]">
                      Tell us your story
                    </h3>
                    <p className="mt-1 text-sm leading-6 text-[#695f54]">
                      Type it, say it, or attach a file. One is enough.
                    </p>
                  </div>

                  <div>
                    <label htmlFor="customStoryMemory" className="block text-sm font-bold text-[#1f1a16]">
                      Type the memory or story idea
                    </label>
                    <textarea
                      id="customStoryMemory"
                      value={form.customStoryMemory}
                      onChange={(e) => {
                        const value = e.target.value.slice(0, 1200);
                        setForm((prev) => ({
                          ...prev,
                          customStoryMemory: value,
                          customStorySourceMode: value.trim() ? "written" : prev.voiceFile ? "audio" : "",
                        }));
                      }}
                      placeholder="Tell us about a family trip, a bedtime ritual, or a joke only your child gets. What happened, who was there, and what should your child remember?"
                      rows={5}
                      className="mt-2 w-full resize-y rounded-2xl border-2 border-[#b8aa90] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] placeholder:text-[#8a7b6a] focus:border-[#241914] focus:outline-none focus:ring-2 focus:ring-[#241914]/30"
                    />
                    <div className="mt-2 flex items-center justify-between gap-2 text-xs text-[#695f54]">
                      <span>{form.customStoryMemory.trim() ? "✓ Written story added" : "You can type as much or as little as you have."}</span>
                      <span>{form.customStoryMemory.length}/1200</span>
                    </div>
                  </div>

                  {storyMediaEnabled && (
                    <>
                      <div className="flex items-center gap-3 text-xs font-bold uppercase tracking-[0.16em] text-[#695f54]">
                        <span className="h-px flex-1 bg-[#d8c6a2]" />
                        Or add audio or a file
                        <span className="h-px flex-1 bg-[#d8c6a2]" />
                      </div>

                      <div
                        ref={registerFieldRef("voiceConsent")}
                        tabIndex={-1}
                        aria-label="Custom Story source and consent"
                      >
                        <VoiceRecorderSection
                          voiceFile={form.voiceFile}
                          voicePreviewUrl={form.voicePreviewUrl}
                          voiceSource={form.voiceSource}
                          voiceConsent={form.voiceConsent}
                          onVoiceChange={handleStoryMediaChange}
                          onConsentChange={handleStoryMediaConsentChange}
                        />
                      </div>
                    </>
                  )}

                  <p className="rounded-2xl border border-[#d8c6a2] bg-[#fffaf1] px-4 py-3 text-xs leading-5 text-[#695f54]">
                    {storyMediaEnabled
                      ? "Your typed story, voice note, and files are used to write and support this book. Service providers may process them as described in our Privacy Policy. We do not use them for voice cloning."
                      : "Your typed story is used to write and support this book. Service providers may process it as described in our Privacy Policy."}
                  </p>
                </div>
              )}

              {!isCustomStorySelected ? (
                <div className="space-y-2">
                <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#8a7663]">
                  Or pick a ready adventure template
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {templateThemes.map((theme) => (
                    <button
                      key={theme.id}
                      type="button"
                      onClick={() => {
                        const next = theme.id;
                        set("theme", next);
                        if (next) track("story_selected", { theme: next, location: "checkout" });
                      }}
                      className={`flex items-start gap-3 rounded-2xl border-2 p-4 text-left transition-all ${
                        form.theme === theme.id
                          ? "border-deep-gold bg-deep-gold/15 ring-2 ring-deep-gold/30 shadow-sm"
                          : "border-[#dfd2b8] bg-[#fffaf1] hover:border-[#d8c6a2]"
                      }`}
                    >
                      <span className="flex-shrink-0 text-2xl">{theme.emoji}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-[#1f1a16]">
                          {theme.label}
                        </span>
                        <span className="mt-0.5 block text-xs leading-5 text-[#695f54]">
                          {theme.desc}
                        </span>
                      </span>
                      {form.theme === theme.id && (
                        <span className="ml-auto flex-shrink-0 rounded-full bg-deep-gold px-2 py-0.5 text-xs font-bold text-navy">
                          ✓
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
              ) : (
                <button
                  type="button"
                  onClick={clearCustomStoryMedia}
                  className="w-full rounded-2xl border border-[#b8aa90] bg-[#fffaf1] px-4 py-3 text-sm font-semibold text-[#241914] underline decoration-[#a64c4c]/50 underline-offset-4"
                >
                  Choose a ready-made adventure instead
                </button>
              )}
            </section>

            {/* ── 2. Hero / main character details ── */}
            <section className={`${currentStepId !== "hero-details" ? "hidden" : ""} rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-5`}>
              <div>
                <h2 className="font-serif text-2xl text-[#1f1a16]">
                  Who this story celebrates
                </h2>
                <p className="mt-1 text-sm text-[#695f54]">
                  {PRIMARY_HERO_BETA_ENABLED
                    ? "Choose who leads the book. Some story types are available by review only — we’ll confirm the recipient details and reference photo before production. Every paid order is still proof-reviewed before printing."
                    : "Tell us about the main hero of the book. Right now every book stars a child as the hero — you can add parents, grandparents, siblings, and pets as co-heroes and family below. Adult-led hero stories are coming soon."}
                </p>
              </div>

              {PRIMARY_HERO_BETA_ENABLED && (
                <div>
                  <label className="block text-sm font-semibold text-[#1f1a16] mb-2">
                    Primary hero type <span className="text-red-400">*</span>
                  </label>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {PRIMARY_HERO_TYPES.map((type) => (
                      <button
                        key={type.id}
                        type="button"
                        onClick={() => set("heroType", type.id)}
                        className={`rounded-2xl border-2 px-3 py-2 text-left text-sm font-semibold transition ${
                          form.heroType === type.id
                            ? "border-deep-gold bg-deep-gold/15 text-navy ring-2 ring-deep-gold/30"
                            : "border-[#dfd2b8] text-[#695f54] hover:border-[#d8c6a2]"
                        }`}
                      >
                        <span className="block">{type.label}</span>
                        <span className="block text-[11px] font-normal text-[#8a7b6a]">{type.helper}</span>
                      </button>
                    ))}
                  </div>
                  {form.heroType !== "child" && (
                    <p className="mt-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-900">
                      This story type is currently available by review only. We&apos;ll confirm the recipient details and reference photo before production.
                    </p>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="childName"
                    className="block text-sm font-semibold text-[#1f1a16] mb-1.5"
                  >
                    Main hero&apos;s name <span className="text-red-400">*</span>
                  </label>
                  <input
                    ref={registerFieldRef("childName")}
                    id="childName"
                    type="text"
                    value={form.childName}
                    onChange={(e) => set("childName", e.target.value)}
                    placeholder={PRIMARY_HERO_BETA_ENABLED ? "e.g., Emma, Dad, Grandpa Joe, the Rivera family" : "e.g., Emma, Liam, Sofia"}
                    required
                    className={`w-full px-4 py-3 border-2 rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1] ${
                      fieldErrors.childName ? "border-[#a64c4c]" : "border-[#dfd2b8]"
                    }`}
                  />
                </div>
                <div>
                  <label
                    htmlFor="childAge"
                    className="block text-sm font-semibold text-[#1f1a16] mb-1.5"
                  >
                    {form.heroType === "child" ? "Age" : "Age / life stage"}{" "}
                    <span className="text-[#8a7b6a] font-normal">
                      (optional)
                    </span>
                  </label>
                  {form.heroType === "child" ? (
                    <select
                      id="childAge"
                      value={form.childAge}
                      onChange={(e) => set("childAge", e.target.value)}
                      className="w-full px-4 py-3 border-2 border-[#dfd2b8] rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1]"
                    >
                      <option value="">Select age</option>
                      {Array.from({ length: 11 }, (_, i) => i + 2).map((age) => (
                        <option key={age} value={age}>
                          {age} years old
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="childAge"
                      type="text"
                      value={form.childAge}
                      onChange={(e) => set("childAge", e.target.value.slice(0, 40))}
                      placeholder="e.g., dad, grandma, 40s, family group"
                      className="w-full px-4 py-3 border-2 border-[#dfd2b8] rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1]"
                    />
                  )}
                </div>
              </div>

              {nextStep && (
                <div className="rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd] p-3">
                  <button
                    data-testid="checkout-primary-continue"
                    type="button"
                    onClick={continueCurrentStep}
                    className="w-full rounded-2xl bg-[#241914] px-5 py-4 text-base font-bold text-[#fff8ec] shadow-md transition hover:bg-[#3a2b23] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#fff8ec]"
                  >
                    {nextStepActionLabel}
                  </button>
                  <p className="mt-2 text-center text-xs leading-5 text-[#695f54]">
                    The details below are optional. You can return to add them later.
                  </p>
                </div>
              )}

              {/* Book recipient / audience — optional fully-custom context */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="recipientName"
                    className="block text-sm font-semibold text-[#1f1a16] mb-1.5"
                  >
                    Who is the book for?{" "}
                    <span className="text-[#8a7b6a] font-normal">(optional)</span>
                  </label>
                  <input
                    id="recipientName"
                    type="text"
                    value={form.recipientName}
                    onChange={(e) => set("recipientName", e.target.value)}
                    placeholder="e.g., Emma, our whole family"
                    maxLength={80}
                    className="w-full px-4 py-3 border-2 border-[#dfd2b8] rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="recipientRelationship"
                    className="block text-sm font-semibold text-[#1f1a16] mb-1.5"
                  >
                    Hero&apos;s relationship to them{" "}
                    <span className="text-[#8a7b6a] font-normal">(optional)</span>
                  </label>
                  <input
                    id="recipientRelationship"
                    type="text"
                    value={form.recipientRelationship}
                    onChange={(e) => set("recipientRelationship", e.target.value)}
                    placeholder="e.g., Grandpa to Emma, Mom to Lukas"
                    maxLength={80}
                    className="w-full px-4 py-3 border-2 border-[#dfd2b8] rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1]"
                  />
                </div>
              </div>

              {/* Lesson */}
              <div>
                <label className="block text-sm font-semibold text-[#1f1a16] mb-2">
                  Story lesson{" "}
                  <span className="text-[#8a7b6a] font-normal">
                    (what should the story teach?)
                  </span>
                </label>
                <div className="flex flex-wrap gap-2">
                  {LESSONS.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() =>
                        set("lesson", form.lesson === l.id ? "" : l.id)
                      }
                      className={`
                      flex items-center gap-1.5 px-3 py-2 rounded-full border-2 text-sm font-semibold transition cursor-pointer
                      ${
                        form.lesson === l.id
                          ? "border-deep-gold bg-deep-gold/15 ring-2 ring-deep-gold/30 text-navy"
                          : "border-[#dfd2b8] text-[#695f54] hover:border-[#d8c6a2]"
                      }
                    `}
                    >
                      <span>{l.emoji}</span>
                      {l.label}
                    </button>
                  ))}
                </div>
                <label
                  htmlFor="customLesson"
                  className="mt-4 block text-xs font-semibold uppercase tracking-[0.16em] text-[#8a7663]"
                >
                  Custom story lesson
                </label>
                <input
                  id="customLesson"
                  type="text"
                  value={selectedLesson ? "" : form.lesson}
                  onChange={(e) => set("lesson", e.target.value.slice(0, 80))}
                  placeholder="e.g. Dad always comes home, sharing bravely, asking for help"
                  className="mt-2 w-full rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition placeholder:text-[#9a8b7a] focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                />
              </div>

              {/* Occasion */}
              <div>
                <label className="block text-sm font-semibold text-[#1f1a16] mb-2">
                  Occasion{" "}
                  <span className="text-[#8a7b6a] font-normal">(optional)</span>
                </label>
                <div className="flex flex-wrap gap-2">
                  {OCCASIONS.map((o) => (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => {
                        const next = form.occasion === o.id ? "" : o.id;
                        setForm((prev) => ({
                          ...prev,
                          occasion: next,
                          giftMessage: next ? prev.giftMessage : "",
                        }));
                      }}
                      className={`
                      px-3 py-2 rounded-full border-2 text-sm font-semibold transition cursor-pointer
                      ${
                        form.occasion === o.id
                          ? "border-deep-gold bg-deep-gold/15 ring-2 ring-deep-gold/30 text-navy"
                          : "border-[#dfd2b8] text-[#695f54] hover:border-[#d8c6a2]"
                      }
                    `}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
                <label
                  htmlFor="customOccasion"
                  className="mt-4 block text-xs font-semibold uppercase tracking-[0.16em] text-[#8a7663]"
                >
                  Custom occasion
                </label>
                <input
                  id="customOccasion"
                  type="text"
                  value={selectedOccasion ? "" : form.occasion}
                  onChange={(e) => {
                    const next = e.target.value.slice(0, 80);
                    setForm((prev) => ({
                      ...prev,
                      occasion: next,
                    }));
                  }}
                  placeholder="e.g. birthday, first day of school, big sibling gift"
                  className="mt-2 w-full rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition placeholder:text-[#9a8b7a] focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                />
              </div>

              {/* Gift message — conditional */}
              <AnimatePresence>
                {form.occasion && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                  >
                    <label className="block text-sm font-semibold text-[#1f1a16] mb-1.5">
                      Gift message{" "}
                      <span className="text-[#8a7b6a] font-normal">
                        (printed on the dedication page)
                      </span>
                    </label>
                    <textarea
                      value={form.giftMessage}
                      onChange={(e) => set("giftMessage", e.target.value)}
                      placeholder={`e.g. "To Emma — may every day be a new adventure. Love, Grandma"`}
                      rows={2}
                      maxLength={200}
                      className="w-full px-4 py-3 border-2 border-[#dfd2b8] rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1] resize-none text-sm"
                    />
                    <p className="text-xs text-[#8a7b6a] text-right mt-0.5">
                      {form.giftMessage.length}/200
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </section>

            {/* ── 2.5 Hero appearance ── */}
            <section
              data-testid="hero-description-alternative"
              className={`${currentStepId !== "hero-appearance" ? "hidden" : ""} order-2 rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-4`}
            >
              <div>
                <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.18em] text-[#a64c4c]">
                  Option 2 · No photo
                </p>
                <h2 className="font-serif text-2xl text-[#1f1a16] mb-1">
                  Or describe the hero instead
                </h2>
                <p className="text-sm text-[#695f54]">
                  {form.photoFile
                    ? "Your photo is the main visual reference. Add written details only if the photo does not show something important."
                    : "Prefer not to upload a photo? Describe the hero and we'll do our best to represent them as a storybook character."}
                </p>
              </div>

              <div className="rounded-2xl border border-[#cfe0d8] bg-[#eef4f1] px-4 py-3 text-sm font-semibold text-[#35564d]">
                {form.photoFile
                  ? "✓ Drawn to look like the uploaded photo"
                  : "Drawn as a storybook character from your description"}
              </div>

              {form.photoFile ? (
                <details className="rounded-2xl border border-[#dfd2b8] bg-[#fffaf1] p-4">
                  <summary className="cursor-pointer text-sm font-semibold text-[#1f1a16]">
                    Add anything the photo doesn&apos;t show (optional)
                  </summary>
                  <textarea
                    value={form.characterNotes}
                    onChange={(e) => set("characterNotes", e.target.value)}
                    placeholder="Examples: freckles, favorite hoodie color, curly bangs, braces, or another important detail"
                    rows={3}
                    maxLength={240}
                    className="mt-3 w-full resize-none rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                  />
                </details>
              ) : (
                <div>
                  <label htmlFor="hero-description" className="mb-1.5 block text-sm font-semibold text-[#1f1a16]">
                    Describe the hero <span className="text-[#a64c4c]">(required without a photo)</span>
                  </label>
                  <textarea
                    ref={registerFieldRef("characterNotes")}
                    id="hero-description"
                    value={form.characterNotes}
                    onChange={(e) => set("characterNotes", e.target.value)}
                    placeholder="Example: 6 years old, warm brown skin, short curly dark hair, bright green hoodie"
                    rows={3}
                    maxLength={240}
                    required
                    className={`w-full resize-none rounded-2xl border-2 bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30 ${
                      fieldErrors.characterNotes ? "border-[#a64c4c]" : "border-[#dfd2b8]"
                    }`}
                  />
                  <p className="mt-1 text-xs text-[#8a7b6a]">
                    We&apos;ll match the details you provide, but not a real face.
                  </p>
                </div>
              )}

              <div>
                <p className="mb-2 text-sm font-semibold text-[#1f1a16]">
                  Must include <span className="font-normal text-[#8a7b6a]">(optional)</span>
                </p>
                <div className="flex flex-wrap gap-2">
                  {MUST_INCLUDE_OPTIONS.map((option) => {
                    const selected = form.mustInclude.includes(option.id);
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            mustInclude: selected
                              ? prev.mustInclude.filter((item) => item !== option.id)
                              : [...prev.mustInclude, option.id],
                          }))
                        }
                        className={`rounded-full border-2 px-3 py-2 text-sm font-semibold transition ${
                          selected
                            ? "border-deep-gold bg-deep-gold/15 text-navy"
                            : "border-[#dfd2b8] text-[#695f54] hover:border-[#a64c4c]/60"
                        }`}
                      >
                        {selected ? "✓ " : ""}{option.label}
                      </button>
                    );
                  })}
                </div>
                {form.mustInclude.includes("custom-detail") && (
                  <input
                    type="text"
                    value={form.mustIncludeOther}
                    onChange={(e) => set("mustIncludeOther", e.target.value.slice(0, 80))}
                    placeholder="Another must-include detail"
                    className="mt-3 w-full rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                  />
                )}
              </div>
            </section>

            {/* ── 2.75 Supporting characters ── */}
            <section
              ref={registerStepRef("people")}
              className={`${currentStepId !== "people" ? "hidden" : ""} rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-4`}
            >
              <div>
                <h2 className="font-serif text-2xl text-[#1f1a16] mb-1">
                  People, pets, and family details
                </h2>
                <p className="text-sm text-[#695f54]">
                  Add co-heroes, family members, gift recipients, or pets for the
                  story text and scene notes. Human drafts need a name and either
                  appearance details or a reference photo before they can be saved.
                  Pets still need a name, but photo and notes stay optional.
                </p>
                <p className="mt-3 rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd] px-4 py-3 text-sm font-semibold leading-6 text-[#1f1a16]">
                  Add one person at a time. Complete and save their profile before adding the next person.
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                {SUPPORTING_CHARACTER_PRESETS.map((preset) => (
                  <button
                    key={preset.role}
                    type="button"
                    onClick={() => addSupportingCharacter(preset)}
                    disabled={Boolean(supportingCharacterDraft) || form.familyCharacters.length >= SUPPORTING_CHARACTER_LIMIT}
                    className="rounded-full border-2 border-[#dfd2b8] px-3 py-2 text-sm font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    + {preset.label}
                  </button>
                ))}
              </div>

              {peopleNotice && !supportingCharacterDraft && (
                <div
                  role="status"
                  className="rounded-2xl border border-[#8fb7a8] bg-[#eef4f1] px-4 py-3 text-sm font-semibold leading-6 text-[#35564d]"
                >
                  ✓ {peopleNotice}
                </div>
              )}

              {supportingCharacterDraft && (
                <div className="rounded-2xl border border-[#a64c4c]/25 bg-[#fffaf1] p-4">
                  <div className="mb-3 flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-bold text-[#1f1a16]">
                        {editingSupportingCharacterId ? "Edit person" : "Add person"}
                      </p>
                      <p className="text-xs leading-5 text-[#8a7b6a]">
                        Select “Save person” below before choosing another person.
                      </p>
                    </div>
                    <span className="rounded-full border border-[#dfd2b8] bg-[#f8f0dd] px-3 py-1 text-xs font-semibold text-[#695f54]">
                      Draft open
                    </span>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="supporting-character-name"
                        className="mb-1.5 block text-sm font-semibold text-[#1f1a16]"
                      >
                        Name <span aria-hidden="true" className="text-[#a64c4c]">*</span>
                        <span className="sr-only"> (required)</span>
                      </label>
                      <input
                        id="supporting-character-name"
                        ref={registerFieldRef("supportingCharacter.name")}
                        type="text"
                        required
                        aria-required="true"
                        value={supportingCharacterDraft.name}
                        onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, { name: e.target.value })}
                        placeholder={supportingCharacterDraft.role === "pet" ? "e.g., Brody" : "e.g., Alexy"}
                        maxLength={80}
                        className={`w-full rounded-2xl border-2 bg-[#fffaf1] px-4 py-3 text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30 ${
                          fieldErrors["supportingCharacter.name"] ? "border-[#a64c4c]" : "border-[#dfd2b8]"
                        }`}
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-sm font-semibold text-[#1f1a16]">
                        Who are they in the story?
                      </label>
                      <input
                        type="text"
                        value={supportingCharacterDraft.relationshipLabel}
                        onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, { relationshipLabel: e.target.value })}
                        placeholder="Dad, Grandma, big sister, family dog..."
                        maxLength={80}
                        className="w-full rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                      />
                    </div>
                  </div>

                  <label className="mt-3 block text-sm font-semibold text-[#1f1a16]">
                    {supportingCharacterDraft.role === "pet" ? "Pet details" : "Appearance details"}
                  </label>
                  <textarea
                    value={supportingCharacterDraft.notes}
                    onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, { notes: e.target.value })}
                    placeholder={
                      supportingCharacterDraft.role === "pet"
                        ? PET_NOTES_PLACEHOLDER
                        : "Hair, skin tone, glasses, clothing, size, or other visual details if you are not uploading a photo"
                    }
                    rows={2}
                    maxLength={180}
                    className="mt-1.5 w-full resize-none rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                  />

                  <label className="mt-3 flex items-center gap-3 rounded-2xl border border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm font-semibold text-[#1f1a16]">
                    <input
                      type="checkbox"
                      checked={supportingCharacterDraft.isGiftRecipient}
                      onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, {
                        isGiftRecipient: e.target.checked,
                      })}
                    />
                    This person is the gift recipient
                  </label>

                  <div className="mt-3">
                    <p className="mb-2 text-sm font-semibold text-[#1f1a16]">
                      Must include <span className="font-normal text-[#8a7b6a]">(optional)</span>
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {MUST_INCLUDE_OPTIONS.map((option) => {
                        const selected = supportingCharacterDraft.mustInclude.includes(option.id);
                        return (
                          <button
                            key={option.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => updateSupportingCharacter(supportingCharacterDraft.id, {
                              mustInclude: selected
                                ? supportingCharacterDraft.mustInclude.filter((item) => item !== option.id)
                                : [...supportingCharacterDraft.mustInclude, option.id],
                            })}
                            className={`rounded-full border-2 px-3 py-2 text-xs font-semibold transition ${
                              selected
                                ? "border-deep-gold bg-deep-gold/15 text-navy"
                                : "border-[#dfd2b8] text-[#695f54] hover:border-[#a64c4c]/60"
                            }`}
                          >
                            {selected ? "✓ " : ""}{option.label}
                          </button>
                        );
                      })}
                    </div>
                    {supportingCharacterDraft.mustInclude.includes("custom-detail") && (
                      <input
                        type="text"
                        value={supportingCharacterDraft.mustIncludeOther}
                        onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, {
                          mustIncludeOther: e.target.value.slice(0, 80),
                        })}
                        placeholder="Another must-include detail"
                        className="mt-3 w-full rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-4 py-3 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                      />
                    )}
                  </div>

                  <div className="mt-3 rounded-2xl border border-[#dfd2b8] bg-[#f8f0dd] p-3">
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-[#1f1a16]">
                          Reference photo
                        </p>
                        <p className="text-xs leading-5 text-[#8a7b6a]">
                          Human photos are proof-team references only, not guaranteed direct likeness conditioning.
                        </p>
                      </div>
                      {supportingCharacterDraft.photoFile && (
                        <button
                          type="button"
                          onClick={() => {
                            supportingPhotoOperationRef.current += 1;
                            setSupportingPhotoPendingId(null);
                            updateSupportingCharacter(supportingCharacterDraft.id, { photoFile: null, photoDataUrl: null });
                          }}
                          className="rounded-full border border-[#dfd2b8] bg-[#fffaf1] px-3 py-1 text-xs font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 hover:text-[#a64c4c]"
                        >
                          Remove photo
                        </button>
                      )}
                    </div>

                    {supportingCharacterDraft.photoDataUrl ? (
                      <div className="grid gap-3 sm:grid-cols-[96px_1fr] sm:items-center">
                        <div className="overflow-hidden rounded-xl border border-[#d8c6a2] bg-[#fffaf1]">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={supportingCharacterDraft.photoDataUrl}
                            alt="Supporting character reference"
                            className="h-24 w-full object-cover"
                          />
                        </div>
                        <div className="min-w-0 text-sm text-[#35564d]">
                          <p className="truncate font-semibold">
                            {supportingCharacterDraft.photoFile?.name}
                          </p>
                          <p className="text-xs text-[#5f766f]">
                            Saved with this person for operator review.
                          </p>
                        </div>
                        <div className="space-y-2 sm:col-span-2">
                          <p className="text-xs font-semibold text-[#1f1a16]">
                            If this photo has multiple people, tell us who to use and where they are.
                          </p>
                          <div className="grid gap-2 sm:grid-cols-2">
                            <input
                              type="text"
                              value={supportingCharacterDraft.focusPersonLabel}
                              onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, {
                                focusPersonLabel: e.target.value.slice(0, 120),
                              })}
                              placeholder="Who to use (e.g., Grandpa on the left)"
                              className="w-full rounded-xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-3 py-2 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                            />
                            <select
                              value={supportingCharacterDraft.cropHint}
                              onChange={(e) => updateSupportingCharacter(supportingCharacterDraft.id, {
                                cropHint: e.target.value,
                              })}
                              className="w-full rounded-xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-3 py-2 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                            >
                              <option value="">Where in the photo? (optional)</option>
                              <option value="only-person">Only one person</option>
                              <option value="left">Left</option>
                              <option value="center">Center</option>
                              <option value="right">Right</option>
                              <option value="top-left">Top-left</option>
                              <option value="top-right">Top-right</option>
                              <option value="bottom-left">Bottom-left</option>
                              <option value="bottom-right">Bottom-right</option>
                            </select>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-[#d8c6a2] bg-[#fffaf1] px-4 py-4 text-center text-sm font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 hover:bg-[#f5ead2]">
                          <span>Use camera roll</span>
                          <span className="text-xs font-normal text-[#8a7b6a]">
                            JPG/PNG/WebP
                          </span>
                          <input
                            type="file"
                            accept={CHECKOUT_PHOTO_ACCEPT_ATTR}
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) processSupportingCharacterPhoto(supportingCharacterDraft.id, f);
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                        <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-[#d8c6a2] bg-[#fffaf1] px-4 py-4 text-center text-sm font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 hover:bg-[#f5ead2]">
                          <span>Take a new picture</span>
                          <span className="text-xs font-normal text-[#8a7b6a]">
                            Still photo only
                          </span>
                          <input
                            type="file"
                            accept={CHECKOUT_PHOTO_ACCEPT_ATTR}
                            capture="user"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) processSupportingCharacterPhoto(supportingCharacterDraft.id, f);
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                      </div>
                    )}
                  </div>

                  <div className="mt-4 space-y-2">
                    <button
                      data-testid="save-supporting-character"
                      type="button"
                      onClick={saveSupportingCharacter}
                      disabled={supportingPhotoPendingId === supportingCharacterDraft.id}
                      className="w-full rounded-2xl bg-deep-gold px-5 py-3 text-base font-bold text-navy shadow-sm disabled:cursor-wait disabled:opacity-50"
                    >
                      {supportingPhotoPendingId === supportingCharacterDraft.id
                        ? "Processing photo…"
                        : `Save ${supportingCharacterDraft.name.trim() || "person"}`}
                    </button>
                    <button
                      type="button"
                      onClick={cancelSupportingCharacter}
                      className="w-full rounded-2xl border border-[#dfd2b8] px-4 py-2 text-sm font-semibold text-[#695f54]"
                    >
                      {editingSupportingCharacterId ? "Cancel edit" : "Cancel"}
                    </button>
                  </div>
                </div>
              )}

              {form.familyCharacters.length > 0 && (
                <div className="space-y-3">
                  {form.familyCharacters.map((character, index) => {
                    const needsAttention = supportingCharacterDraftMissingFields(character).length > 0;
                    return (
                      <div
                        key={character.id}
                        className="rounded-2xl border border-[#dfd2b8] bg-[#fffaf1] p-4"
                      >
                        <div className="mb-3 flex items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-bold text-[#1f1a16]">
                              {needsAttention ? "Needs attention" : "✓ Added"} · Character {index + 1}
                              {character.name || character.relationshipLabel
                                ? `: ${character.name || character.relationshipLabel}`
                                : ""}
                            </p>
                            <p className="text-xs leading-5 text-[#8a7b6a]">
                              {character.role === "pet"
                                ? "Pets only require a name to stay complete."
                                : "Humans stay complete when they have a name and either appearance details or a reference photo."}
                            </p>
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => editSupportingCharacter(character.id)}
                              disabled={Boolean(supportingCharacterDraft)}
                              className="rounded-full border border-[#dfd2b8] px-3 py-1 text-xs font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 hover:text-[#a64c4c] disabled:opacity-40"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => removeSupportingCharacter(character.id)}
                              className="rounded-full border border-[#dfd2b8] px-3 py-1 text-xs font-semibold text-[#695f54] transition hover:border-[#a64c4c]/60 hover:text-[#a64c4c]"
                            >
                              Remove
                            </button>
                          </div>
                        </div>

                        <div className="grid gap-2 text-sm text-[#695f54] sm:grid-cols-2">
                          <p><span className="font-semibold text-[#1f1a16]">Role:</span> {character.relationshipLabel || character.role || "Not set"}</p>
                          <p><span className="font-semibold text-[#1f1a16]">Name:</span> {character.name || "Missing"}</p>
                          <p><span className="font-semibold text-[#1f1a16]">Appearance details:</span> {character.notes.trim() ? "Added" : character.role === "pet" ? "Optional" : "Missing"}</p>
                          <p><span className="font-semibold text-[#1f1a16]">Reference photo:</span> {character.photoFile ? "Added" : "None"}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* ── 3. Hero photo ── */}
            <section
              ref={registerStepRef("hero-appearance")}
              data-testid="hero-photo-primary-choice"
              tabIndex={-1}
              aria-labelledby="hero-photo-heading"
              className={`${currentStepId !== "hero-appearance" ? "hidden" : ""} order-1 flex flex-col gap-4 rounded-[1.75rem] border-2 border-[#a64c4c]/55 bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#fff8ec]`}
            >
              <div>
                <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.18em] text-[#a64c4c]">
                  Option 1 · Recommended
                </p>
                <h2 id="hero-photo-heading" className="font-serif text-2xl text-[#1f1a16] mb-1">
                  Upload a photo for the best likeness
                </h2>
                <p className="text-sm leading-6 text-[#695f54]">
                  Choose one clear, front-facing photo of the hero. We&apos;ll use it as the visual reference for the closest likeness, and you&apos;ll review the proof before anything prints.
                </p>
              </div>
              <div className="inline-flex w-fit rounded-full border border-[#d8c6a2] bg-[#fffaf1] px-3 py-1 text-xs font-semibold text-[#695f54]">
                {form.photoFile ? "✓ Hero photo added" : "Best choice for a recognizable hero"}
              </div>

              {/* Upload zone / preview */}
              {form.photoDataUrl ? (
                <div className="order-1 space-y-3">
                  <div className="relative rounded-2xl overflow-hidden border-2 border-[#a64c4c] shadow-md">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={form.photoDataUrl}
                      alt="Uploaded photo"
                      className="w-full max-h-72 object-contain bg-[#f5ead2]"
                    />
                    <div className="absolute inset-0 flex items-end p-3 pointer-events-none">
                      <span className="bg-[#1f1a16]/80 text-white text-xs font-semibold px-3 py-1 rounded-full">
                        ✨{" "}
                        {form.childName
                          ? `${form.childName} becomes`
                          : "Your child becomes"}{" "}
                        the hero
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={clearHeroPhoto}
                      className="absolute top-2 right-2 bg-[#fffaf1]/90 hover:bg-[#fffaf1] text-[#1f1a16] text-xs font-semibold px-3 py-1.5 rounded-full shadow transition"
                    >
                      Change Photo
                    </button>
                  </div>
                  <div className="flex items-center gap-2 text-sm text-[#35564d] bg-[#eef4f1] border border-[#cfe0d8] rounded-lg px-3 py-2">
                    <span>✅</span>
                    <span className="font-medium">{form.photoFile?.name}</span>
                    <span className="text-[#35564d] text-xs ml-auto">
                      Ready for magic
                    </span>
                  </div>
                  {/* Multi-person disambiguation for the main hero photo (text MVP) */}
                  <div className="space-y-2 rounded-2xl border border-[#dfd2b8] bg-[#f8f0dd] p-3">
                    <p className="text-xs font-semibold text-[#1f1a16]">
                      If this photo has multiple people, tell us who the hero is and where they are.
                    </p>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={form.heroPhotoFocusLabel}
                        onChange={(e) =>
                          set("heroPhotoFocusLabel", e.target.value.slice(0, 120))
                        }
                        placeholder={`Who is the hero? (e.g., ${form.childName || "Emma"} in the middle)`}
                        className="w-full rounded-xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-3 py-2 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                      />
                      <select
                        value={form.heroPhotoCropHint}
                        onChange={(e) => set("heroPhotoCropHint", e.target.value)}
                        className="w-full rounded-xl border-2 border-[#dfd2b8] bg-[#fffaf1] px-3 py-2 text-sm text-[#1f1a16] transition focus:border-[#a64c4c] focus:outline-none focus:ring-2 focus:ring-[#a64c4c]/30"
                      >
                        <option value="">Where in the photo? (optional)</option>
                        <option value="only-person">Only one person</option>
                        <option value="left">Left</option>
                        <option value="center">Center</option>
                        <option value="right">Right</option>
                        <option value="top-left">Top-left</option>
                        <option value="top-right">Top-right</option>
                        <option value="bottom-left">Bottom-left</option>
                        <option value="bottom-right">Bottom-right</option>
                      </select>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="order-1 grid gap-3 sm:grid-cols-2">
                  <label
                    htmlFor="hero-photo-upload"
                    data-testid="hero-photo-upload-control"
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={handleDrop}
                    className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 p-4 text-left transition-all has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#241914] has-[:focus-visible]:ring-offset-2 ${
                      dragOver
                        ? "border-[#a64c4c] bg-[#a64c4c]/10 scale-[1.01]"
                        : "border-[#a64c4c] bg-[#fffaf1] shadow-sm hover:bg-[#f8f0dd]"
                    }`}
                  >
                    <input
                      ref={photoInputRef}
                      id="hero-photo-upload"
                      type="file"
                      aria-label="Upload hero photo from your phone"
                      accept={CHECKOUT_PHOTO_ACCEPT_ATTR}
                      className="peer sr-only"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) processPhoto(f);
                        e.currentTarget.value = "";
                      }}
                    />
                    <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd] text-2xl">
                      {dragOver ? "🌟" : "📸"}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-bold text-[#1f1a16]">
                        {dragOver ? "Drop it here" : "Upload from your phone"}
                      </span>
                      <span className="mt-1 block text-xs leading-5 text-[#8a7b6a]">
                        Choose an existing JPG, PNG, or WebP photo.
                      </span>
                    </span>
                  </label>

                  <label htmlFor="hero-photo-camera" className="flex cursor-pointer items-start gap-3 rounded-2xl border-2 border-[#dfd2b8] bg-[#fffaf1] p-4 text-left transition hover:border-[#d8c6a2] hover:bg-[#f8f0dd] has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#241914] has-[:focus-visible]:ring-offset-2">
                    <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd] text-2xl">🤳</span>
                    <span className="min-w-0">
                      <span className="block text-sm font-bold text-[#1f1a16]">Take a new picture</span>
                      <span className="mt-1 block text-xs leading-5 text-[#8a7b6a]">
                        Open your camera for a still photo.
                      </span>
                    </span>
                    <input
                      id="hero-photo-camera"
                      type="file"
                      aria-label="Take a new hero photo"
                      accept={CHECKOUT_PHOTO_ACCEPT_ATTR}
                      capture="user"
                      className="peer sr-only"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) processPhoto(f);
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                </div>
              )}

              {/* Proof example follows the upload controls in both DOM and visual order. */}
              {!form.photoDataUrl && (
                <div data-testid="hero-photo-proof-example" className="order-2 space-y-2">
                  <p className="text-xs font-semibold text-[#8a7b6a] uppercase tracking-widest text-center">
                    What your proof includes
                  </p>
                  <div className="grid gap-2 sm:grid-cols-[0.85fr_1.15fr]">
                    <div className="overflow-hidden rounded-2xl border border-[#dfd2b8] bg-[#f5ead2]">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src="/assets/real-photo-demo.png"
                        alt="Example reference photo used for a personalized book"
                        className="h-40 w-full object-cover sm:h-full"
                      />
                      <div className="px-3 py-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#695f54]">
                        Uploaded photo
                      </div>
                    </div>
                    <div className="overflow-hidden rounded-2xl border border-[#dfd2b8] bg-[#f5ead2]">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src="/assets/storybook-transform-demo.png"
                        alt="Example storybook illustration created from the uploaded photo"
                        className="h-40 w-full object-cover sm:h-full"
                      />
                      <div className="px-3 py-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#695f54]">
                        Illustration proof
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-center text-[#8a7b6a]">
                    Uploaded photo → storybook illustration · you approve before print
                  </p>
                </div>
              )}

              <p className="order-3 text-center text-xs leading-5 text-[#8a7b6a]">
                🔒 Photos are used to illustrate and support your order. Service providers may process them as described in our Privacy Policy. You can review before print.
              </p>

              {guidedCaptureEnabled && (
                <div className="order-4 space-y-3">
                  <button
                    type="button"
                    onClick={() => setShowGuidedPhotos((open) => !open)}
                    aria-expanded={showGuidedPhotos}
                    className="w-full rounded-2xl border border-[#d8c6a2] bg-[#fffaf1] px-4 py-3 text-left transition hover:border-[#a64c4c]/60 hover:bg-[#f8f0dd]"
                  >
                    <span className="flex items-start justify-between gap-3">
                      <span>
                        <span className="block text-sm font-bold text-[#1f1a16]">
                          Want an even better likeness? Take guided photos
                        </span>
                        <span className="mt-1 block text-xs leading-5 text-[#8a7b6a]">
                          {guidedPhotoSummary}
                        </span>
                      </span>
                      <span className="rounded-full border border-[#d8c6a2] bg-[#f8f0dd] px-2 py-0.5 text-xs font-bold text-[#695f54]">
                        {showGuidedPhotos ? "Hide" : "Show"}
                      </span>
                    </span>
                  </button>

                  {showGuidedPhotos && (
                    <GuidedPhotoCapture
                      heroName={form.childName}
                      frames={guidedFrames}
                      consent={guidedConsent}
                      onConsentChange={handleGuidedConsentChange}
                      onFramesChange={handleGuidedFramesChange}
                    />
                  )}
                </div>
              )}
            </section>

            {/* ── 4. Format + Delivery ── */}
            <section
              ref={registerStepRef("review")}
              className={`${currentStepId !== "review" ? "hidden" : ""} rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-4`}
            >
              <h2 className="font-serif text-2xl text-[#1f1a16]">
                Choose your format
              </h2>
              {showFathersDayReminder && (
                <div className="rounded-2xl border border-[#a64c4c]/25 bg-[#a64c4c]/10 px-4 py-3 text-sm leading-6 text-[#1f1a16]">
                  <strong>Father&apos;s Day order-by date: {fathersDay.safeOrderDateLabel}.</strong>{" "}
                  The full Digital PDF comes with the proof email; printed books depend on proof timing and carrier delivery.
                </div>
              )}
              <div className="rounded-lg border border-deep-gold/30 bg-deep-gold/5 px-3 py-2 text-xs text-forest">
                <span className="font-semibold">🎟️ Promo code?</span> {PROMO_CODE_HELP}
              </div>
              <div className="space-y-3">
                {FORMATS.map((fmt) => (
                  <button
                    key={fmt.id}
                    aria-pressed={form.bookFormat === fmt.id}
                    ref={fmt.id === FORMATS[0].id ? registerFieldRef("bookFormat") : undefined}
                    type="button"
                    onClick={() => {
                      chooseFormat(fmt.id);
                    }}
                    className={`
                    w-full rounded-2xl border-2 p-4 text-left transition-all cursor-pointer
                    ${
                      form.bookFormat === fmt.id
                        ? "border-deep-gold bg-deep-gold/15 ring-2 ring-deep-gold/30 shadow-sm"
                        : "border-[#dfd2b8] hover:border-[#d8c6a2]"
                    }
                  `}
                  >
                    <div className="flex items-start gap-3 sm:gap-4">
                      <span className="sr-only">{fmt.icon}</span>
                      <img src={fmt.photo} alt="" width="112" height="84" loading="lazy"
                        style={{ aspectRatio: fmt.id === "classic" || fmt.id === "premium" ? "1" : undefined }} className="aspect-[4/3] w-[32%] max-w-36 shrink-0 rounded-lg object-cover" />
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                          <p className="font-bold leading-5 text-[#1f1a16]">
                            {fmt.label}
                          </p>
                          {fmt.badge && (
                            <span className="rounded-full bg-[#a64c4c] px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-white sm:text-xs">
                              {fmt.badge}
                            </span>
                          )}
                        </div>
                        <p className="text-sm leading-5 text-[#695f54]">
                          {fmt.delivery}
                        </p>
                        <p className="mt-1 text-xs leading-5 text-[#8a7b6a]">
                          {fmt.deliveryDetail}
                        </p>
                      </div>
                      <span className="hidden flex-shrink-0 font-bold text-xl text-[#1f1a16] sm:block">
                        {fmt.price}
                      </span>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-[#dfd2b8] pt-3 sm:hidden">
                      <span className="text-xs font-semibold uppercase tracking-[0.16em] text-[#695f54]">
                        Total
                      </span>
                      <span className="font-bold text-xl text-[#1f1a16]">
                        {fmt.price}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </section>

            {nextStep && (
              <div className="order-[100] rounded-[1.5rem] border border-[#d8c6a2] bg-[#fff8ec] p-4 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)]">
                <button
                  data-testid="checkout-bottom-continue"
                  type="button"
                  onClick={continueCurrentStep}
                  className="w-full rounded-2xl bg-[#241914] px-5 py-4 text-base font-bold text-[#fff8ec] shadow-md transition hover:bg-[#3a2b23] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#fff8ec]"
                >
                  {nextStepActionLabel}
                </button>
              </div>
            )}

          </div>

          <aside data-testid="checkout-secondary-summary" className="min-w-0 space-y-5 lg:col-start-2 lg:row-start-1 lg:row-span-2">
            <section className="rounded-[1.5rem] border border-[#d8c6a2] bg-[#fbf6e9] p-5 shadow-[0_24px_70px_-58px_rgba(36,25,20,0.65)]">
              <p className="mb-3 text-[11px] font-semibold uppercase tracking-[0.22em] text-[#8a7663]">
                Your book
              </p>
              <h1 className="font-serif text-2xl font-semibold italic leading-tight text-[#a64c4c]">
                {coverTitle}
              </h1>

              <div className="mt-5 grid grid-cols-[84px,1fr] gap-4">
                <div className="relative aspect-[3/4] overflow-hidden rounded-lg border border-[#d8c6a2] bg-[#d8b98f] shadow-lg">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={selectedSampleImage}
                    alt="Book preview"
                    className="h-full w-full object-cover opacity-80"
                  />
                  <div className="absolute inset-0 bg-[#a66c43]/35" />
                  <div className="absolute inset-x-2 top-4 text-center font-serif text-[11px] italic leading-4 text-[#fff8ec]">
                    {coverTitle}
                  </div>
                  <div className="absolute inset-x-2 bottom-4 text-center text-[8px] uppercase tracking-[0.18em] text-[#fff8ec]/80">
                    starring {form.childName || "your child"}
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-x-5 gap-y-3 text-sm">
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Occasion
                    </dt>
                    <dd className="mt-1 font-semibold text-[#241914]">
                      {selectedOccasion?.label ?? "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Format
                    </dt>
                    <dd className="mt-1 font-semibold text-[#241914]">
                      {printFormat}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Starring
                    </dt>
                    <dd className="mt-1 font-semibold text-[#241914]">
                      {heroName}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Hero appearance
                    </dt>
                    <dd className="mt-1 font-semibold text-[#241914]">
                      {form.photoFile ? "Photo added" : form.characterNotes.trim() ? "Written description added" : "Required before payment"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Family
                    </dt>
                    <dd className="mt-1 font-semibold text-[#241914]">
                      {form.familyCharacters.length
                        ? `${form.familyCharacters.length} added`
                        : "Optional"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8a7663]">
                      Shipping
                    </dt>
                    <dd className="mt-1 font-semibold text-[#a64c4c]">
                      {!selectedFormat ? "—" : form.bookFormat === "digital" ? "None" : "US, included"}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="mt-5 rounded-2xl border border-[#dfd2b8] bg-[#f8f0dd] p-4">
                <div className="mb-3 flex items-start justify-between gap-3">
                  <div>
                    <h2 className="font-serif text-xl font-semibold text-[#241914]">
                      Order summary
                    </h2>
                    <p className="mt-1 text-sm text-[#6e6154]">
                      {lessonSummary
                        ? `${lessonSummary} story`
                        : "Personalized story"}
                      {occasionSummary ? ` · ${occasionSummary}` : ""}
                    </p>
                  </div>
                  <span className="font-bold text-[#241914]">
                    {shippingView.mode === "expedited" ? shippingView.receipt ? shippingMoney(shippingView.receipt.bookCents) : "—" : selectedFormat?.price ?? "—"}
                  </span>
                </div>
                <div className="space-y-2 border-t border-[#d8c6a2] pt-3 text-sm text-[#6e6154]">
                  <div className="flex justify-between gap-3">
                    <span>{printFormat}</span>
                    <span className="font-semibold text-[#241914]">
                      {shippingView.mode === "expedited" ? shippingView.receipt ? shippingMoney(shippingView.receipt.bookCents) : "—" : selectedFormat?.price ?? "—"}
                    </span>
                  </div>
                  {form.familyCharacters.length > 0 && (
                    <div className="flex justify-between gap-3">
                      <span>Supporting characters</span>
                      <span className="font-semibold text-[#241914]">
                        {form.familyCharacters.length} included
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <span>
                      {shippingView.mode === "expedited" ? "Standard shipping" : "Shipping"} {!selectedFormat || form.bookFormat === "digital" ? "" : "(US)"}
                    </span>
                    <span className="font-semibold text-[#a64c4c]">
                      {!selectedFormat || form.bookFormat === "digital" ? "—" : "Included"}
                    </span>
                  </div>
                  {shippingView.receipt && shippingView.mode === 'expedited' && <>
                    <div className="flex justify-between gap-3"><span>Expedited shipping upgrade</span><span>{shippingMoney(shippingView.receipt.deltaCents)}</span></div>
                    <div className="flex justify-between gap-3"><span>Shipping tax (included in upgrade)</span><span>{shippingMoney(shippingView.receipt.deltaTaxIncludedCents)}</span></div>
                  </>}
                  <div className="flex justify-between border-t border-[#d8c6a2] pt-3 text-lg text-[#241914]">
                    <span className="font-serif font-semibold">Total</span>
                    <span className="font-bold">{shippingView.mode === "expedited" ? shippingView.receipt ? shippingMoney(shippingView.receipt.totalCents) : "Awaiting shipping quote" : totalPrice}</span>
                  </div>
                </div>
              </div>
            </section>
          </aside>

          <div data-testid="checkout-primary-review" className="min-w-0 space-y-3 pb-10 lg:col-start-1 lg:row-start-2">
              {currentStepId === "review" && (
                <section className="rounded-[1.5rem] border border-[#d8c6a2] bg-[#fff8ec] p-5 shadow-[0_18px_50px_-44px_rgba(31,26,22,0.5)] space-y-4">
                  <div>
                    <h2 className="font-serif text-2xl text-[#1f1a16] mb-1">
                      Where should we send everything?
                    </h2>
                    <p className="text-sm text-[#695f54]">
                      Enter your email here, then continue directly to secure payment.
                      {selectedFormat && form.bookFormat !== "digital" && shippingView.mode !== "expedited" && (
                        <>
                          {" "}
                          For printed books, your shipping address and a delivery phone number
                          are collected on the secure payment page, so we never have to ask later.
                        </>
                      )}
                    </p>
                  </div>
                  <label htmlFor="email" className="block text-sm font-semibold text-[#1f1a16]">
                    Email address
                    <span className="mt-1 block text-xs font-normal leading-5 text-[#8a7b6a]">
                      Required for your receipt and private proof link
                    </span>
                  </label>
                  <input
                    ref={registerFieldRef("email")}
                    id="email"
                    type="email"
                    autoComplete="email"
                    value={form.email}
                    onChange={(e) => set("email", e.target.value)}
                    placeholder="your@email.com"
                    required
                    className={`w-full px-4 py-3 border-2 rounded-2xl focus:outline-none focus:border-[#a64c4c] focus:ring-2 focus:ring-[#a64c4c]/30 transition text-[#1f1a16] bg-[#fffaf1] ${
                      fieldErrors.email ? "border-[#a64c4c]" : "border-[#dfd2b8]"
                    }`}
                  />
                  <div className="rounded-2xl border border-[#cfe0d8] bg-[#eef4f1] px-4 py-3 text-sm text-[#35564d]">
                    ✨ {PRINT_PREVIEW_PROMISE}
                  </div>
                  {missingSupportingDescriptionLabels.length > 0 && (
                    <div className="rounded-2xl border border-[#a64c4c]/25 bg-[#a64c4c]/10 px-4 py-3 text-sm leading-6 text-[#1f1a16]">
                      Add a few written details for {missingSupportingDescriptionLabels.join(", ")} before payment if you aren&apos;t uploading a supporting photo.
                    </div>
                  )}
                </section>
              )}
              {directUploadEnabled && directMediaFilesPresent && (
                <label className="flex items-start gap-3 rounded-xl border border-[#d8c6a2] bg-[#fff8ec] px-4 py-3 text-sm text-[#4f463d]">
                  <input
                    type="checkbox"
                    checked={directMediaConsent}
                    onChange={(event) => handleDirectMediaConsentChange(event.target.checked)}
                    className="mt-1 h-4 w-4 accent-deep-gold"
                  />
                  <span>
                    I have permission to provide these photos, recordings, or documents and authorize
                    Hero Story Books to save them privately for this order and proof review.
                  </span>
                </label>
              )}
              {currentStepId === 'review' && (shippingEligible || shippingView.mode === 'expedited' || shippingView.status !== 'idle') && (
                <fieldset aria-label="Shipping options" data-testid="checkout-shipping-options" className="min-w-0 rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-5 space-y-4 [&>legend+*]:clear-both">
                  <legend data-testid="checkout-shipping-options-heading" className="float-left w-full p-0 font-semibold">Shipping options</legend>
                  <label className="flex gap-3 items-center min-h-11"><input type="radio" name="shipping-choice" checked={shippingView.mode === 'standard' && shippingView.status === 'idle'} disabled={isSubmitting} onChange={() => void shipping.standard()} />Standard shipping — Included</label>
                  {shippingEligible && <label className="flex gap-3 items-center min-h-11"><input type="radio" name="shipping-choice" checked={shippingView.mode === 'expedited'} disabled={isSubmitting} onChange={() => shipping.expedited()} />Expedited shipping</label>}
                  {shippingEligible && shippingView.mode === 'expedited' && <>
                    <p className="text-sm">US delivery recipient — use the adult recipient’s name, phone and delivery address, not the story hero’s details. These details are used privately for shipping.</p>
                    {([['name', 'Delivery recipient name'], ['phone', 'Delivery phone'], ['line1', 'Street address'], ['line2', 'Apartment or unit (optional)'], ['city', 'City'], ['state', 'State (2 letters)'], ['postalCode', 'ZIP code']] as const).map(([key, label]) => <label key={key} className="block text-sm">{label}<input aria-label={label} autoComplete="off" type={key === 'phone' ? 'tel' : 'text'} value={shippingContact[key]} maxLength={key === 'state' ? 2 : 120} disabled={isSubmitting} onChange={event => { shipping.invalidate(); setShippingContact(previous => ({ ...previous, [key]: event.target.value })); }} className="block w-full min-w-0 rounded-xl border p-3 bg-white" /></label>)}
                    <p className="text-sm">Country: United States</p>
                    <button type="button" disabled={isSubmitting || !isReadyToPay || shippingView.status === 'loading'} onClick={() => void getShippingQuote()} className="rounded-xl border px-4 py-3 font-semibold disabled:opacity-50">Get shipping quote</button>
                    {shippingView.receipt && <div aria-label="Shipping itemization">
                      {([['Book', shippingView.receipt.bookCents], ['Standard shipping', 'Included'], ['Expedited shipping upgrade', shippingView.receipt.deltaCents], ['Shipping tax (included in upgrade)', shippingView.receipt.deltaTaxIncludedCents], ['Total', shippingView.receipt.totalCents]] as const).map(([label, amount]) => <div className="flex justify-between gap-3 py-1" key={label}><span>{label}</span><strong>{typeof amount === 'number' ? shippingMoney(amount) : amount}</strong></div>)}
                      <p className="text-sm mt-3">{shippingView.receipt.estimate}</p>
                      {shippingView.status === 'quoted' && <button type="button" disabled={isSubmitting} onClick={() => void shipping.select()} className="rounded-xl border px-4 py-3 font-semibold">Use this expedited quote</button>}
                      {shippingView.status === 'selected' && <p role="status">Expedited shipping selected</p>}
                    </div>}
                  </>}
                  {shippingView.message && <p role="status">{shippingView.message}</p>}
                  {shippingView.status === 'error' && <button type="button" disabled={isSubmitting} onClick={() => void shipping.standard()} className="rounded-xl border px-4 py-3">Confirm Standard shipping</button>}
                </fieldset>
              )}
              {/* Disabled-CTA reason. Listed before the button so a screen
                  reader / sighted reviewer immediately knows WHY the button
                  is greyed instead of guessing. Computed from the same
                  inputs that gate isReadyToPay. */}
              {!isReadyToPay && !isSubmitting && (
                <div className="rounded-xl border border-deep-gold/40 bg-deep-gold/10 px-3 py-3 text-xs text-navy">
                  <p className="text-center font-medium">
                    Finish these before continuing to payment, including the hero photo or description when it is still missing.
                  </p>
                  <div className="mt-2 flex flex-wrap justify-center gap-2">
                    {[...paymentBlockers, ...directMediaBlockers].map((blocker) => {
                      const [stepTitle, fieldLabel] = blocker.split(": ");
                      const targetStep = checkoutSteps.find((step) => step.title === stepTitle);
                      return (
                        <button
                          key={blocker}
                          type="button"
                          onClick={() => {
                            if (targetStep) {
                              setCurrentStepId(targetStep.id);
                              scrollToField(targetStep.firstInvalidField, targetStep.id);
                            }
                          }}
                          className="rounded-full border border-deep-gold/40 bg-[#fff8ec] px-3 py-1.5 text-left font-semibold text-navy"
                        >
                          {fieldLabel ?? blocker}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {/* Inline submit error. Shows the SPECIFIC server reason, so a
                  failed submission (e.g. a voice-save abort) never looks like
                  it went through. Every line here — heading, message, whether
                  the categorical no-charge sentence is authorized, whether a
                  recorded-note hint applies, whether a second payable checkout
                  needs an explicit action — is decided by the audited
                  `checkoutSubmitBanner` helper. This block owns no copy of its
                  own, so it can never reintroduce a reassurance the helper
                  withheld. */}
              {submitBanner.visible && (
                <div
                  role="alert"
                  aria-live="assertive"
                  data-testid="submit-error"
                  className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700"
                >
                  <p className="font-semibold">{submitBanner.heading}</p>
                  <p className="mt-1">{submitBanner.message}</p>
                  {(submitBanner.noChargeReassurance || submitBanner.showRecordedVoiceHint) && (
                    <p className="mt-1 text-xs text-red-600">
                      {submitBanner.noChargeReassurance && `${NOT_CHARGED} `}
                      {submitBanner.showRecordedVoiceHint && SUBMIT_BANNER_RECORDED_VOICE_HINT}
                    </p>
                  )}
                  {submitBanner.newPurchaseActionRequired && (
                    <button
                      type="button"
                      data-testid="start-new-order"
                      onClick={() => {
                        // The only place this consent is ever granted: a
                        // deliberate click naming the exact paid attempt it
                        // authorizes rotation away from. The submit handler
                        // itself only ever clears this ref.
                        newPurchaseConsentRef.current = previousPaidAttemptId;
                      }}
                      className="mt-2 text-xs font-semibold text-red-700 underline decoration-red-400 underline-offset-2 hover:text-red-900"
                    >
                      Start a separate new order
                    </button>
                  )}
                  {submitBanner.diagnosticLine && (
                    <p className="mt-2 font-mono text-xs font-semibold text-red-800">
                      {submitBanner.diagnosticLine}
                    </p>
                  )}
                  <p className="mt-2 text-xs font-medium text-red-700">
                    If the issue continues, email{" "}
                    <a
                      href="mailto:support@herostorybooks.com"
                      className="underline decoration-red-400 underline-offset-2 hover:text-red-900"
                    >
                      support@herostorybooks.com
                    </a>{" "}
                    and we&apos;ll help you finish the order manually.
                  </p>
                </div>
              )}
              <button
                type="submit"
                disabled={isSubmitting || !isReadyToPay || !shipping.ready(form.bookFormat) || currentStepId !== "review"}
                className="w-full rounded-2xl bg-deep-gold py-4 text-lg font-bold text-navy shadow-md transition-all hover:-translate-y-0.5 hover:bg-deep-gold/90 hover:shadow-lg disabled:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none"
              >
                {isSubmitting
                  ? "Processing…"
                  : `Continue to secure payment${shippingView.receipt && shippingView.status === "selected" ? ` — ${shippingMoney(shippingView.receipt.totalCents)}` : shippingView.mode === "expedited" ? "" : selectedFormat ? ` — ${selectedFormat.price}` : ""}`}
              </button>
              <p className="text-center text-xs leading-5 text-[#8a7b6a]">
                Secured by Stripe · Proof approval before printing · Our Privacy Policy
                explains how your data is used
              </p>
            </div>

          <aside data-testid="checkout-secondary-next-steps" className="min-w-0 lg:col-start-2 lg:row-start-3">
            <section className="rounded-[1.5rem] border border-[#d8c6a2] bg-[#ead8b8] p-5 text-[#241914]">
              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#a64c4c]">
                What happens next
              </p>
              <h2 className="mt-2 font-serif text-2xl font-semibold leading-tight">
                Nothing prints until <em className="text-[#a64c4c]">you</em> say so.
              </h2>
              <ol className="mt-5 space-y-4 text-sm leading-6 text-[#4f4035]">
                <li className="flex gap-3">
                  <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border border-[#a64c4c] bg-[#f8f0dd] font-serif text-[#a64c4c]">1</span>
                  <span>
                    <strong className="block text-[#241914]">We send a digital proof</strong>
                    Usually in {PROOF_TURNAROUND_WINDOW}, you get a private link to review every page before anything prints.{" "}
                    {PROOF_REVIEW_ASSURANCE} {PROOF_VOLUME_NOTE}
                  </span>
                </li>
                <li className="flex gap-3">
                  <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border border-[#a64c4c] bg-[#f8f0dd] font-serif text-[#a64c4c]">2</span>
                  <span>
                    <strong className="block text-[#241914]">You review and reply</strong>
                    Approve it as-is or use the one consolidated revision round included before approval. We also correct genuine identity, anatomy, text, and continuity errors we introduced.
                  </span>
                </li>
                <li className="flex gap-3">
                  <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border border-[#a64c4c] bg-[#f8f0dd] font-serif text-[#a64c4c]">3</span>
                  <span>
                    <strong className="block text-[#241914]">Then we print or deliver</strong>
                    The full Digital PDF comes with the proof email. Printed books proceed only after approval, and timing depends on the print provider, destination, and shipping option.
                  </span>
                </li>
              </ol>
            </section>
          </aside>
        </form>
      </div>
    </main>
  );
}