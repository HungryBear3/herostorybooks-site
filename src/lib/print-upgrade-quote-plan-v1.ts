/**
 * Digital-to-print quote page planning, v1. Pure, DORMANT and UNWIRED.
 *
 * Plans the classic and premium interior page counts for one approved digital
 * source, using only canonical print page manifests. Page order, minimums and
 * filler belong to print-page-manifest-v1 and are not restated here.
 *
 * Missing trusted writer:
 * - No current code ties an approved file's SHA-256 to its page anatomy. Offer
 *   preparation receives the SHA (or a file to hash), --pages and a label from
 *   the operator, and stores them with the order's proof version and approval
 *   time. None of that says whether the file is a native proof or external.
 * - The writer belongs at proof publication in fulfillment.ts, where the
 *   `_buildPdf` buffer, the story and the new proofVersion are all in hand. It
 *   would persist, under that proofVersion, the SHA-256 of the uploaded bytes,
 *   the measured page count, the source template version and the page mapping.
 *   Offer preparation would then match approvedSource.sha256 to that record.
 * - Until both exist, `planningSource` is an untrusted caller claim. A matching
 *   SHA and count show that the handoff agrees with itself, not that its
 *   anatomy is true. `sourceRef` is not checked against approvedProofVersion,
 *   because approvedSource does not carry one.
 *
 * A plan is not a measurement, an approval, an offer, consent or permission to
 * dispatch. Never derive `planningSource` from a page count, label or format.
 */
import {
  PRINT_PAGE_MANIFEST_SCHEMA_V1,
  planPrintPageManifestV1,
} from './print-page-manifest-v1.ts';
import type {
  PrintManifestFormatV1,
  PrintManifestPlanHoldV1,
  PrintManifestSourceIdentityV1,
  PrintPageManifestV1,
} from './print-page-manifest-v1.ts';
import type { PrintUpgradeOfferV1 } from './orders.ts';

export const PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1 = 'hsb.print-upgrade-quote-plan/1';

/** One asserted source page. The canonical planner enforces the exact sequence. */
export interface PrintUpgradePlanningSourcePageV1 {
  /** 1-based page in the source file. */
  readonly sourcePage: number;
  readonly role: 'cover' | 'front_matter' | 'story' | 'back_matter';
  readonly kind: string;
  /** 0-based; present on story pages only. */
  readonly storyIndex?: number;
}

/** Explicitly classified native anatomy, asserted by the caller. */
export interface PrintUpgradePlanningSourceV1 {
  readonly anatomy: 'native_digital';
  readonly sourceTemplateVersion: PrintPageManifestV1['source']['sourceTemplateVersion'];
  readonly identity: PrintManifestSourceIdentityV1;
  readonly storyPageCount: number;
  readonly pages: readonly PrintUpgradePlanningSourcePageV1[];
}

export interface PrintUpgradeQuotePlanHandoffV1 {
  readonly schemaVersion: typeof PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1;
  readonly interiorTemplateVersion: PrintPageManifestV1['interiorTemplateVersion'];
  /** As stored on the offer. The label is never interpreted. */
  readonly approvedSource: Readonly<PrintUpgradeOfferV1['approvedSource']>;
  readonly planningSource: PrintUpgradePlanningSourceV1;
}

export type PrintUpgradeQuotePlanHoldV1 =
  | PrintManifestPlanHoldV1
  | 'planning_source_missing'
  | 'approved_source_invalid'
  | 'approved_source_mismatch'
  | 'expected_interior_odd';

export type PrintUpgradeQuotePlanV1 =
  | {
    readonly ok: true;
    readonly schemaVersion: typeof PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1;
    readonly meaning: 'planning_only';
    readonly sourceEvidence: 'asserted_not_measured';
    readonly sourceProvenance: 'untrusted_caller_assertion';
    readonly quotePageCounts: Readonly<Record<PrintManifestFormatV1, number>>;
    readonly manifests: Readonly<Record<PrintManifestFormatV1, PrintPageManifestV1>>;
    readonly consentEstablished: false;
    readonly dispatchAuthorized: false;
  }
  | {
    readonly ok: false;
    readonly schemaVersion: typeof PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1;
    readonly hold: PrintUpgradeQuotePlanHoldV1;
    readonly consentEstablished: false;
    readonly dispatchAuthorized: false;
  };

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

function hasOnlyKeys(record: DataRecord, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

const HANDOFF_KEYS = ['schemaVersion', 'interiorTemplateVersion', 'approvedSource', 'planningSource'];
const APPROVED_SOURCE_KEYS = ['sha256', 'pageCount', 'label'];
const SHA256_HEX = /^[a-f0-9]{64}$/;

type ApprovedIdentity = { readonly sha256: string; readonly pageCount: number };

/** Validates the stored offer fields; the label is checked for type, then dropped. */
function readApprovedSource(input: unknown): ApprovedIdentity | null {
  const record = readRecord(input);
  if (!record || !hasOnlyKeys(record, APPROVED_SOURCE_KEYS)) return null;
  const { sha256, pageCount, label } = record;
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
  if (typeof pageCount !== 'number' || !Number.isSafeInteger(pageCount) || pageCount <= 0) return null;
  // A missing label reads as undefined and is refused here.
  if (label !== null && typeof label !== 'string') return null;
  return { sha256, pageCount };
}

function describesApprovedSource(manifest: PrintPageManifestV1, approved: ApprovedIdentity): boolean {
  const { sha256, pageCount } = manifest.source.identity;
  return sha256 === approved.sha256 && pageCount === approved.pageCount;
}

function refuse(hold: PrintUpgradeQuotePlanHoldV1): PrintUpgradeQuotePlanV1 {
  return Object.freeze({
    ok: false as const,
    schemaVersion: PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1,
    hold,
    consentEstablished: false as const,
    dispatchAuthorized: false as const,
  });
}

/**
 * Plans both target formats from one explicit handoff
 * (`PrintUpgradeQuotePlanHandoffV1`, treated as untrusted at runtime), or
 * refuses the whole plan. Counts are never rounded, padded or partly returned.
 */
export function planPrintUpgradeQuotePagesV1(input: unknown): PrintUpgradeQuotePlanV1 {
  const handoff = readRecord(input);
  if (!handoff) return refuse('input_invalid');
  if (handoff.schemaVersion !== PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1) return refuse('schema_version_unsupported');
  if (!hasOnlyKeys(handoff, HANDOFF_KEYS)) return refuse('input_invalid');

  const { interiorTemplateVersion, planningSource } = handoff;
  // The approved file's identity and count alone never establish its anatomy.
  if (planningSource === undefined || planningSource === null) return refuse('planning_source_missing');
  const approved = readApprovedSource(handoff.approvedSource);
  if (!approved) return refuse('approved_source_invalid');

  const planFor = (targetFormat: PrintManifestFormatV1) => planPrintPageManifestV1({
    schemaVersion: PRINT_PAGE_MANIFEST_SCHEMA_V1,
    interiorTemplateVersion,
    targetFormat,
    source: planningSource,
  });
  const classicPlan = planFor('classic');
  if (classicPlan.ok === false) return refuse(classicPlan.hold);
  const premiumPlan = planFor('premium');
  if (premiumPlan.ok === false) return refuse(premiumPlan.hold);
  const classic = classicPlan.manifest;
  const premium = premiumPlan.manifest;

  if (!describesApprovedSource(classic, approved) || !describesApprovedSource(premium, approved)) {
    return refuse('approved_source_mismatch');
  }
  // The source is read once per format, so a Proxy could answer differently.
  if (classic.source.identity.sourceRef !== premium.source.identity.sourceRef) return refuse('input_invalid');
  if ([classic, premium].some((manifest) => manifest.expectedInteriorPageCount % 2 !== 0)) {
    return refuse('expected_interior_odd');
  }

  // Canonical manifests are already deeply frozen.
  return Object.freeze({
    ok: true as const,
    schemaVersion: PRINT_UPGRADE_QUOTE_PLAN_SCHEMA_V1,
    meaning: 'planning_only' as const,
    sourceEvidence: 'asserted_not_measured' as const,
    sourceProvenance: 'untrusted_caller_assertion' as const,
    quotePageCounts: Object.freeze({
      classic: classic.expectedInteriorPageCount,
      premium: premium.expectedInteriorPageCount,
    }),
    manifests: Object.freeze({ classic, premium }),
    consentEstablished: false as const,
    dispatchAuthorized: false as const,
  });
}
