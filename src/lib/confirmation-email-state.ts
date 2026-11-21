/**
 * The confirmation-email transition model (L-4 Slice A1).
 *
 * One rule shapes everything here: a confirmation whose provider outcome is not
 * decisively known is never presented again automatically. Automatic retry is
 * permitted from exactly one state — a failure proven to have preceded
 * submission — and every ambiguous window terminates in a hold that only an
 * authenticated operator can leave.
 *
 * The model is pure. It reads no clock, no environment, no credential and no
 * store; it decides, and the caller commits. That separation is what lets a
 * single conditional write carry both the state change and the evidence for it.
 */
import type { OrderRecord } from './orders.ts';

export const CONFIRMATION_EMAIL_STATES = [
  'SNAPSHOTTED',
  'DISPATCH_INTENT_RECORDED',
  'ACCEPTED',
  'PROVABLY_PRE_DISPATCH_FAILED',
  'RECONCILIATION_REQUIRED',
  'RECONCILED_ACCEPTED',
  'OWNER_AUTHORIZED_RESEND_SENT',
] as const;

export type ConfirmationEmailState = (typeof CONFIRMATION_EMAIL_STATES)[number];

/**
 * The states a record may not be claimed out of.
 *
 * This set is deliberately exported for the claimability fence rather than
 * restated there: a hold must survive a flag rollback, so the fence that reads
 * it cannot be allowed to drift from the model that produces it.
 */
export const CONFIRMATION_EMAIL_HELD_STATES = [
  'DISPATCH_INTENT_RECORDED',
  'RECONCILIATION_REQUIRED',
  'RECONCILED_ACCEPTED',
  'OWNER_AUTHORIZED_RESEND_SENT',
] as const;

export type ConfirmationEmailHeldState = (typeof CONFIRMATION_EMAIL_HELD_STATES)[number];

export function isConfirmationEmailHeldState(value: unknown): value is ConfirmationEmailHeldState {
  return (CONFIRMATION_EMAIL_HELD_STATES as readonly unknown[]).includes(value);
}

export type ConfirmationEmailHoldReason =
  | 'ambiguous_dispatch'
  | 'receipt_write_failed'
  | 'claim_lost_after_acceptance'
  | 'provider_body_conflict'
  | 'provider_concurrent_request'
  | 'account_binding_mismatch'
  | 'digest_mismatch'
  | 'payload_purged'
  | 'deadline_exceeded'
  | 'legacy_unresolved'
  | 'snapshot_refused'
  | 'attempt_budget_exhausted';

export type ConfirmationEmailAttemptOutcome =
  | 'accepted'
  | 'pre_dispatch_failed'
  | 'ambiguous'
  | 'provider_rejected'
  | 'fenced_before_dispatch';

export interface ConfirmationEmailAttemptRecord {
  readonly attemptId: string;
  readonly claimId: string;
  readonly intentAt: string;
  readonly outcome: ConfirmationEmailAttemptOutcome;
  readonly providerMessageId?: string | null;
  readonly providerErrorClass?: string | null;
  readonly statusCode?: number | null;
  /** Present only on the synthetic marker that stands in for dropped entries. */
  readonly elidedCount?: number | null;
}

/** Retained entries, including the first and the elision marker. */
export const CONFIRMATION_EMAIL_ATTEMPT_HISTORY_LIMIT = 20;
/** Most recent entries kept verbatim once the history overflows. */
export const CONFIRMATION_EMAIL_ATTEMPT_HISTORY_TAIL = 18;

const ELIDED_ATTEMPT_ID = 'elided';

/**
 * Append one attempt, keeping the history bounded.
 *
 * The first entry is never dropped: it is what corroborates the write-once
 * first dispatch intent, and a history that loses it loses the only local
 * evidence of when this order first reached the provider boundary. Everything
 * squeezed out in the middle collapses into one marker carrying the count, so
 * an operator can always see that detail is missing rather than infer a shorter
 * history than actually happened.
 */
export function appendConfirmationEmailAttempt(
  history: readonly ConfirmationEmailAttemptRecord[],
  entry: ConfirmationEmailAttemptRecord,
): readonly ConfirmationEmailAttemptRecord[] {
  const full = [...history, entry];
  if (full.length <= CONFIRMATION_EMAIL_ATTEMPT_HISTORY_LIMIT) return full;

  const first = full[0] as ConfirmationEmailAttemptRecord;
  const tail = full.slice(full.length - CONFIRMATION_EMAIL_ATTEMPT_HISTORY_TAIL);
  const dropped = full.slice(1, full.length - CONFIRMATION_EMAIL_ATTEMPT_HISTORY_TAIL);

  let elidedCount = 0;
  for (const candidate of dropped) elidedCount += candidate.elidedCount ?? 1;

  const marker: ConfirmationEmailAttemptRecord = {
    attemptId: ELIDED_ATTEMPT_ID,
    claimId: ELIDED_ATTEMPT_ID,
    intentAt: (dropped[0] as ConfirmationEmailAttemptRecord).intentAt,
    outcome: 'ambiguous',
    elidedCount,
  };
  return [first, marker, ...tail];
}

// ── The write-once first dispatch intent ────────────────────────────────────

export type FirstDispatchIntentWriteResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'first_dispatch_intent_immutable' | 'first_dispatch_intent_invalid';
    };

/** Canonical ISO 8601 UTC instant, exactly as `toISOString` renders it. */
function isCanonicalIsoInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/** Absence, under the record contract. Anything else is present evidence. */
function isAbsent(value: unknown): boolean {
  return value === null || value === undefined;
}

/**
 * The earliest instant any dispatch intent was durably recorded is written
 * once and then never moved — not by a release, not by a receipt, not by a
 * takeover, not by an operator proving non-acceptance. Moving it would let a
 * deadline or a retention window measure from an instant later than the one
 * where a message may actually have reached the provider.
 *
 * Both halves are validated rather than trusted. A persisted record is parsed
 * JSON cast to `OrderRecord`, so the declared `string | null` is a description
 * of intent, not a runtime guarantee. An initial write must be a canonical
 * instant, because a blank or malformed marker is not a usable measurement
 * origin and would read as absence everywhere downstream; and a marker that is
 * already present but not canonical stops the writer outright, because a
 * caller that proceeds on a corrupt origin is computing deadlines from nothing.
 */
export function evaluateFirstDispatchIntentWrite(
  current: string | null | undefined,
  next: string | null,
): FirstDispatchIntentWriteResult {
  if (!isAbsent(current)) {
    if (!isCanonicalIsoInstant(current)) return { ok: false, reason: 'first_dispatch_intent_invalid' };
    if (next === current) return { ok: true };
    return { ok: false, reason: 'first_dispatch_intent_immutable' };
  }
  if (!isCanonicalIsoInstant(next)) return { ok: false, reason: 'first_dispatch_intent_invalid' };
  return { ok: true };
}

// ── Legacy classification (§7.2, corrected by W-10 and OD-3) ────────────────

export const CONFIRMATION_EMAIL_LEGACY_CLASSES = [
  'LEGACY_ACCEPTED',
  'LEGACY_NEVER_DISPATCHED',
  'LEGACY_UNRESOLVED',
] as const;

export type ConfirmationEmailLegacyClass = (typeof CONFIRMATION_EMAIL_LEGACY_CLASSES)[number];

/**
 * A usable cutover instant can never be earlier than the instant the sweep
 * itself treats as the start of its eligible window; mirrors
 * `CONFIRMATION_EMAIL_SWEEP_ACTIVATION_PAID_AT`, restated here so this module
 * keeps no runtime dependency on the sweep.
 */
export const CONFIRMATION_EMAIL_LEGACY_T193_FLOOR_AT = '2026-09-21T12:48:51.665Z';

const LEGACY_T193_FLOOR_MS = Date.parse(CONFIRMATION_EMAIL_LEGACY_T193_FLOOR_AT);

export interface ConfirmationEmailLegacyConfig {
  /**
   * The proven instant the frozen-identity deployment finished rolling out,
   * plus a drain margin. `null` means it could not be established from frozen
   * evidence — in which case it is treated as infinitely far in the future and
   * every open record is unresolved. No instant is ever invented to fill it.
   */
  readonly t193AtMs: number | null;
}

type LegacyConfirmationFields = Pick<
  OrderRecord,
  | 'paidAt'
  | 'confirmationEmailSentAt'
  | 'confirmationEmailFrom'
  | 'confirmationEmailIdempotencyKey'
  | 'emailResendClaimId'
>;

/**
 * Classify a record that carries no transition state yet.
 *
 * Null identity fields prove "no claim was ever committed, so the sender was
 * never reached" only for a record whose entire paid lifetime ran under code
 * that had those fields. Before that, the confirmation went out through a
 * two-key fallback pair with a live-environment sender, so an acceptance under
 * the historical fallback key is invisible to today's deduplication: a retry
 * there would be a guaranteed second confirmation, not a deduplicated one.
 * Everything that is not positively post-cutover is therefore unresolved.
 */
export function classifyLegacyConfirmationRecord(
  order: LegacyConfirmationFields,
  cfg: ConfirmationEmailLegacyConfig,
): ConfirmationEmailLegacyClass {
  // Presence is tested by absence, never by truthiness. An empty string is a
  // marker that exists and cannot be read — which is the opposite of the
  // "nothing was ever written here" that alone licenses a retry. A receipt
  // that is present but not a real instant proves neither acceptance nor
  // non-acceptance, so it holds rather than deciding in either direction.
  if (!isAbsent(order.confirmationEmailSentAt)) {
    return isCanonicalIsoInstant(order.confirmationEmailSentAt)
      ? 'LEGACY_ACCEPTED'
      : 'LEGACY_UNRESOLVED';
  }

  const t193AtMs = cfg.t193AtMs;
  if (t193AtMs === null || !Number.isFinite(t193AtMs)) return 'LEGACY_UNRESOLVED';
  if (t193AtMs < LEGACY_T193_FLOOR_MS) return 'LEGACY_UNRESOLVED';

  if (!isAbsent(order.confirmationEmailFrom)) return 'LEGACY_UNRESOLVED';
  if (!isAbsent(order.confirmationEmailIdempotencyKey)) return 'LEGACY_UNRESOLVED';
  if (!isAbsent(order.emailResendClaimId)) return 'LEGACY_UNRESOLVED';

  // `paidAt` must be a canonical instant before its value means anything.
  // `Date.parse` is a repair tool, not a validator: it silently normalizes an
  // impossible calendar date (September 31 becomes October 1) and reads a
  // timezone-less date-time in the host timezone, so the same stored string
  // classifies differently in Chicago than in UTC. Neither is evidence that
  // this order's entire paid lifetime ran after the cutover — and that is the
  // only thing that licenses putting the record back on the send path. Nothing
  // here normalizes, trims, repairs, or assumes a zone; a value that is not
  // byte-identical to what `toISOString()` emits is held.
  if (!isCanonicalIsoInstant(order.paidAt)) return 'LEGACY_UNRESOLVED';
  const paidAtMs = Date.parse(order.paidAt);
  if (paidAtMs < t193AtMs) return 'LEGACY_UNRESOLVED';

  return 'LEGACY_NEVER_DISPATCHED';
}

// ── The transition table ────────────────────────────────────────────────────

export const CONFIRMATION_EMAIL_ACTORS = ['worker', 'reaper', 'operator'] as const;

export type ConfirmationEmailActor = (typeof CONFIRMATION_EMAIL_ACTORS)[number];

export const CONFIRMATION_EMAIL_EVENTS = [
  'claim_acquired',
  'dispatch_intent',
  'provider_accepted',
  'pre_dispatch_failure_proven',
  'ambiguous_outcome',
  'receipt_failed',
  'integrity_fence_failed',
  'deadline_elapsed',
  'snapshot_refused',
  'claim_released',
  'operator_bind_acceptance',
  'operator_prove_non_acceptance',
  'operator_authorized_resend',
  'attempt_budget_exhausted',
] as const;

export type ConfirmationEmailEvent = (typeof CONFIRMATION_EMAIL_EVENTS)[number];

export interface ConfirmationEmailTransitionInput {
  readonly from: ConfirmationEmailState | null;
  readonly event: ConfirmationEmailEvent;
  readonly actor: ConfirmationEmailActor;
  /** Required for a hold event; must be absent otherwise. */
  readonly holdReason?: ConfirmationEmailHoldReason | null;
  /** Required for the first touch of a record that carries no state. */
  readonly legacyClass?: ConfirmationEmailLegacyClass | null;
  /** True when this claim is stealing a claim abandoned past its window. */
  readonly claimTakeover?: boolean;
  readonly firstDispatchIntentAt?: string | null;
  /**
   * Whether the envelope still holds its request. Omitted means absent: a
   * decision that says nothing about the payload may not authorize a send.
   */
  readonly envelopeRequestPresent?: boolean;
}

export type ConfirmationEmailTransitionRefusal =
  /** A state, event, actor or legacy class this build does not recognize. */
  | 'unrecognized_input'
  | 'transition_not_permitted'
  | 'takeover_refused_after_dispatch_intent'
  | 'hold_reason_not_permitted'
  | 'legacy_class_required';

export type ConfirmationEmailTransitionDecision =
  | {
      readonly allowed: true;
      readonly to: ConfirmationEmailState | null;
      readonly holdReason: ConfirmationEmailHoldReason | null;
      /**
       * True only for the commit that records dispatch intent. A provider call
       * is legal only immediately after such a commit succeeds.
       */
      readonly permitsProviderCall: boolean;
      readonly writesFirstDispatchIntent: boolean;
      readonly releasesClaim: boolean;
    }
  | { readonly allowed: false; readonly reason: ConfirmationEmailTransitionRefusal };

const SAME_STATE = Symbol('same');

interface TransitionRow {
  readonly to: ConfirmationEmailState | typeof SAME_STATE;
  readonly permitsProviderCall?: boolean;
  readonly writesFirstDispatchIntent?: boolean;
  readonly releasesClaim?: boolean;
  readonly fixedHoldReason?: ConfirmationEmailHoldReason;
  readonly allowedHoldReasons?: readonly ConfirmationEmailHoldReason[];
  /** The first touch of a stateless record: the target comes from the class. */
  readonly legacyDependent?: boolean;
  /** Refuse when a stale claim is stolen on a record that recorded intent. */
  readonly refuseTakeoverAfterIntent?: boolean;
  /** The only legacy class that may take this row (ET-01); any other is refused. */
  readonly requiresLegacyClass?: ConfirmationEmailLegacyClass;
}

const STATE_SET: ReadonlySet<string> = new Set(CONFIRMATION_EMAIL_STATES);
const EVENT_SET: ReadonlySet<string> = new Set(CONFIRMATION_EMAIL_EVENTS);
const ACTOR_SET: ReadonlySet<string> = new Set(CONFIRMATION_EMAIL_ACTORS);
const LEGACY_CLASS_SET: ReadonlySet<string> = new Set(CONFIRMATION_EMAIL_LEGACY_CLASSES);

/**
 * The lookup token for "this record carries no state yet".
 *
 * It contains a NUL, which no member of `CONFIRMATION_EMAIL_STATES` does and
 * no state string validated by `STATE_SET` can, so a persisted state value can
 * never collide with the null row. The earlier rendering of null as the word
 * `none` did exactly that: a record whose `confirmationEmailState` had been
 * persisted as the string "none" aliased the first-touch row and could be
 * routed to SNAPSHOTTED.
 */
const NO_STATE_KEY = '\u0000no-state';

function key(from: ConfirmationEmailState | null, event: string, actor: string): string {
  return `${from === null ? NO_STATE_KEY : from}|${event}|${actor}`;
}

const TRANSITIONS = new Map<string, TransitionRow>([
  // T1 — first touch of a record with no state.
  [key(null, 'claim_acquired', 'worker'), { to: SAME_STATE, legacyDependent: true }],
  // T13 — a snapshot that cannot be built is a hold, never a send.
  [key(null, 'snapshot_refused', 'worker'), { to: 'RECONCILIATION_REQUIRED', fixedHoldReason: 'snapshot_refused' }],
  [key('SNAPSHOTTED', 'snapshot_refused', 'worker'), { to: 'RECONCILIATION_REQUIRED', fixedHoldReason: 'snapshot_refused' }],
  // ET-01 — the intent-fenced first touch: only a record proven never
  // dispatched may record intent with no prior state.
  [key(null, 'dispatch_intent', 'worker'), {
    to: 'DISPATCH_INTENT_RECORDED',
    permitsProviderCall: true,
    writesFirstDispatchIntent: true,
    requiresLegacyClass: 'LEGACY_NEVER_DISPATCHED',
  }],

  // T2 — re-claim or safe takeover; the envelope is carried forward untouched.
  [key('SNAPSHOTTED', 'claim_acquired', 'worker'), { to: 'SNAPSHOTTED', refuseTakeoverAfterIntent: true }],
  // T3 — the only commit that authorizes a first provider call.
  [key('SNAPSHOTTED', 'dispatch_intent', 'worker'), {
    to: 'DISPATCH_INTENT_RECORDED',
    permitsProviderCall: true,
    writesFirstDispatchIntent: true,
  }],

  // T4 — provider returned a message id.
  [key('DISPATCH_INTENT_RECORDED', 'provider_accepted', 'worker'), { to: 'ACCEPTED', releasesClaim: true }],
  // T5 — failure proven to precede submission.
  [key('DISPATCH_INTENT_RECORDED', 'pre_dispatch_failure_proven', 'worker'), {
    to: 'PROVABLY_PRE_DISPATCH_FAILED',
    releasesClaim: true,
  }],
  // T7 — the outcome is not known. No automatic retry, ever.
  [key('DISPATCH_INTENT_RECORDED', 'ambiguous_outcome', 'worker'), {
    to: 'RECONCILIATION_REQUIRED',
    releasesClaim: true,
    allowedHoldReasons: ['ambiguous_dispatch', 'provider_body_conflict', 'provider_concurrent_request'],
  }],
  // T8 — the provider accepted and the receipt did not land.
  [key('DISPATCH_INTENT_RECORDED', 'receipt_failed', 'worker'), {
    to: 'RECONCILIATION_REQUIRED',
    allowedHoldReasons: ['receipt_write_failed', 'claim_lost_after_acceptance'],
  }],
  // F4/F5 — the dispatch fence refused, with zero provider calls.
  [key('DISPATCH_INTENT_RECORDED', 'integrity_fence_failed', 'worker'), {
    to: 'RECONCILIATION_REQUIRED',
    releasesClaim: true,
    allowedHoldReasons: ['digest_mismatch', 'account_binding_mismatch'],
  }],
  // T9 — what a crashed worker becomes. Not a takeover.
  [key('DISPATCH_INTENT_RECORDED', 'deadline_elapsed', 'reaper'), {
    to: 'RECONCILIATION_REQUIRED',
    fixedHoldReason: 'deadline_exceeded',
  }],

  // T6 — the single automatic retry in the system.
  [key('PROVABLY_PRE_DISPATCH_FAILED', 'claim_acquired', 'worker'), {
    to: 'DISPATCH_INTENT_RECORDED',
    permitsProviderCall: true,
    writesFirstDispatchIntent: true,
  }],
  // ET-12 — a binding that no longer matches is held before any provider call.
  [key('PROVABLY_PRE_DISPATCH_FAILED', 'integrity_fence_failed', 'worker'), {
    to: 'RECONCILIATION_REQUIRED',
    allowedHoldReasons: ['digest_mismatch', 'account_binding_mismatch'],
  }],
  // ET-21 — the intent budget is spent; retrying stops in a hold.
  [key('PROVABLY_PRE_DISPATCH_FAILED', 'attempt_budget_exhausted', 'worker'), {
    to: 'RECONCILIATION_REQUIRED',
    fixedHoldReason: 'attempt_budget_exhausted',
  }],

  // T10/T11/T12 — the only doors out of a hold, all operator-driven. Each
  // releases the confirmation claim (AM-1): a resolved hold must not keep a
  // stale claim that blocks every later order operation.
  [key('RECONCILIATION_REQUIRED', 'operator_bind_acceptance', 'operator'), { to: 'RECONCILED_ACCEPTED', releasesClaim: true }],
  [key('RECONCILIATION_REQUIRED', 'operator_prove_non_acceptance', 'operator'), { to: 'SNAPSHOTTED', releasesClaim: true }],
  [key('RECONCILIATION_REQUIRED', 'operator_authorized_resend', 'operator'), { to: 'OWNER_AUTHORIZED_RESEND_SENT', releasesClaim: true }],
]);

// I-5 — a release drops the claim fields and nothing else, from any state.
for (const from of [null, ...CONFIRMATION_EMAIL_STATES] as const) {
  TRANSITIONS.set(key(from, 'claim_released', 'worker'), { to: SAME_STATE, releasesClaim: true });
}

/**
 * A `Map`, not an object literal. An object index walks the prototype chain,
 * so a persisted legacy class of `constructor`, `__proto__` or `toString`
 * resolved to an inherited member and produced an allowed decision whose
 * target and hold reason were both undefined.
 */
const LEGACY_TARGETS = new Map<
  ConfirmationEmailLegacyClass,
  { readonly to: ConfirmationEmailState; readonly holdReason: ConfirmationEmailHoldReason | null }
>([
  ['LEGACY_ACCEPTED', { to: 'ACCEPTED', holdReason: null }],
  ['LEGACY_NEVER_DISPATCHED', { to: 'SNAPSHOTTED', holdReason: null }],
  ['LEGACY_UNRESOLVED', { to: 'RECONCILIATION_REQUIRED', holdReason: 'legacy_unresolved' }],
]);

// ── History enforcement support (STATE-MACHINE history_enforcement R3/R4) ──

/** Terminal states: no outgoing state change is ever permitted (R4). */
export const CONFIRMATION_EMAIL_TERMINAL_STATES = [
  'ACCEPTED',
  'RECONCILED_ACCEPTED',
  'OWNER_AUTHORIZED_RESEND_SENT',
] as const satisfies readonly ConfirmationEmailState[];

/**
 * Legacy classes whose model target is a CLASSIFICATION, never a persisted
 * commit (parent disposition, S4). LEGACY_ACCEPTED resolves to ACCEPTED with
 * no provider call, but the producer commits only SNAPSHOTTED (snapshotted
 * commit) or RECONCILIATION_REQUIRED (hold commit), so null -> ACCEPTED is
 * not write authority. The classification itself is unchanged.
 */
const NON_COMMITTING_LEGACY_CLASSES: ReadonlySet<ConfirmationEmailLegacyClass> = new Set(['LEGACY_ACCEPTED']);

/**
 * Derived mechanically from TRANSITIONS: SAME_STATE rows add no edge,
 * legacyDependent rows add every LEGACY_TARGETS target, and every row that
 * permits a provider call also adds the I-8 purged-payload hold. Never
 * hand-copied. Terminal states are cleared defensively.
 */
function derivePermittedStateEdges(): Map<ConfirmationEmailState | null, Set<ConfirmationEmailState>> {
  const edges = new Map<ConfirmationEmailState | null, Set<ConfirmationEmailState>>();
  for (const from of [null, ...CONFIRMATION_EMAIL_STATES] as const) edges.set(from, new Set());
  for (const [rowKey, row] of TRANSITIONS) {
    const token = rowKey.slice(0, rowKey.indexOf('|'));
    const from = token === NO_STATE_KEY ? null : (token as ConfirmationEmailState);
    const targets: ConfirmationEmailState[] = [];
    if (row.legacyDependent) {
      for (const [legacyClass, target] of LEGACY_TARGETS) {
        if (!NON_COMMITTING_LEGACY_CLASSES.has(legacyClass)) targets.push(target.to);
      }
    }
    else if (row.to !== SAME_STATE) targets.push(row.to);
    if (row.permitsProviderCall) targets.push('RECONCILIATION_REQUIRED');
    for (const to of targets) if (to !== from) edges.get(from)!.add(to);
  }
  for (const terminal of CONFIRMATION_EMAIL_TERMINAL_STATES) edges.get(terminal)!.clear();
  return edges;
}

/** Private lookup; never exported, so no caller can widen it. */
const PERMITTED_EDGE_LOOKUP = derivePermittedStateEdges();

/**
 * The derived table as deeply frozen data: `[from, sorted targets]` rows in
 * model order (null first). A copy for inspection only — the predicate below
 * reads the private lookup, so mutating this cannot change any decision.
 */
export const PERMITTED_STATE_EDGES: ReadonlyArray<readonly [ConfirmationEmailState | null, readonly ConfirmationEmailState[]]> =
  Object.freeze([...PERMITTED_EDGE_LOOKUP].map(([from, set]) =>
    Object.freeze([from, Object.freeze([...set].sort())] as const)));

/** True only for a (from, to) state CHANGE the model permits. Non-null -> null never is. */
export function isPermittedConfirmationStateEdge(from: unknown, to: unknown): boolean {
  if (from !== null && !STATE_SET.has(from as string)) return false;
  if (typeof to !== 'string' || !STATE_SET.has(to)) return false;
  return PERMITTED_EDGE_LOOKUP.get(from as ConfirmationEmailState | null)?.has(to as ConfirmationEmailState) === true;
}

export function isConfirmationEmailStateValue(value: unknown): value is ConfirmationEmailState {
  return typeof value === 'string' && STATE_SET.has(value);
}

/** R3 cap on the dispatch ledger (CONFIRMATION_EMAIL_LEDGER_MAX). */
export const CONFIRMATION_EMAIL_DISPATCH_LEDGER_LIMIT = 32;

// ── Closed ledger facts (STATE-MACHINE ledger.fact_kinds / append_rule) ──
//
// Ids, closed codes, digests and canonical instants only: no request bytes,
// recipient, subject or body. Every fact is an exact key set; optional
// fields are exactly the `?` fields of the normative definition.

export const CONFIRMATION_EMAIL_LEDGER_FACT_KINDS = ['intent', 'settled', 'acceptance', 'incident', 'incident_closed'] as const;
export type ConfirmationLedgerFactKind = (typeof CONFIRMATION_EMAIL_LEDGER_FACT_KINDS)[number];

const LEDGER_INTENT_PATHS: ReadonlySet<string> = new Set(['fenced', 'frozen']);
const LEDGER_SETTLED_TRANSPORTS: ReadonlySet<string> = new Set([
  'accepted', 'not_submitted', 'provider_error', 'no_message_id', 'submit_threw', 'refused_before_transport', 'fenced_before_dispatch',
]);
const LEDGER_ACCEPTANCE_SOURCES: ReadonlySet<string> = new Set(['worker', 'operator']);
const LEDGER_INCIDENT_TYPES: ReadonlySet<string> = new Set([
  'unsettled_submitter', 'conflicting_acceptance', 'acceptance_after_resolution', 'multiple_acceptance_ids', 'ledger_absent_legacy',
]);
const LEDGER_CLOSE_BASES: ReadonlySet<string> = new Set(['all_submitters_settled']);
const SHA256_HEX = /^[a-f0-9]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  if (!required.every((key) => keys.includes(key))) return false;
  return keys.every((key) => required.includes(key) || optional.includes(key));
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** A canonical instant: exactly what `Date#toISOString` produces. */
function isCanonicalInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/** True only for a fact of one of the five closed kinds, with its exact field set. */
export function isConfirmationLedgerFact(fact: unknown): boolean {
  if (!isPlainRecord(fact)) return false;
  switch (fact.kind) {
    case 'intent':
      return hasExactKeys(fact, ['kind', 'attemptId', 'claimId', 'at', 'canonicalDigest', 'path'])
        && isId(fact.attemptId) && isId(fact.claimId) && isCanonicalInstant(fact.at)
        && typeof fact.canonicalDigest === 'string' && SHA256_HEX.test(fact.canonicalDigest)
        && typeof fact.path === 'string' && LEDGER_INTENT_PATHS.has(fact.path);
    case 'settled':
      return hasExactKeys(fact, ['kind', 'attemptId', 'at', 'transport'], ['providerMessageId', 'statusCode'])
        && isId(fact.attemptId) && isCanonicalInstant(fact.at)
        && typeof fact.transport === 'string' && LEDGER_SETTLED_TRANSPORTS.has(fact.transport)
        && (!('providerMessageId' in fact) || isId(fact.providerMessageId))
        && (!('statusCode' in fact) || Number.isInteger(fact.statusCode));
    case 'acceptance':
      return hasExactKeys(fact, ['kind', 'attemptId', 'providerMessageId', 'source', 'at'])
        && typeof fact.source === 'string' && LEDGER_ACCEPTANCE_SOURCES.has(fact.source)
        // STATE-MACHINE: the worker writes acceptance{attemptId, id, source:'worker'}
        // (keyed (acceptance, attemptId)); the operator bind writes
        // acceptance{attemptId:null, ..., source:'operator'} (keyed (acceptance,'operator')).
        && (fact.source === 'worker' ? isId(fact.attemptId) : fact.attemptId === null)
        && isId(fact.providerMessageId) && isCanonicalInstant(fact.at);
    case 'incident':
      return hasExactKeys(fact, ['kind', 'incidentId', 'type', 'attemptIds', 'at'])
        // incidentId = attemptId or ledger index.
        && (isId(fact.incidentId) || (Number.isInteger(fact.incidentId) && (fact.incidentId as number) >= 0))
        && typeof fact.type === 'string' && LEDGER_INCIDENT_TYPES.has(fact.type)
        && Array.isArray(fact.attemptIds) && fact.attemptIds.every(isId)
        && isCanonicalInstant(fact.at);
    case 'incident_closed':
      return hasExactKeys(fact, ['kind', 'incidentId', 'basis', 'at'])
        && (isId(fact.incidentId) || (Number.isInteger(fact.incidentId) && (fact.incidentId as number) >= 0))
        && typeof fact.basis === 'string' && LEDGER_CLOSE_BASES.has(fact.basis)
        && isCanonicalInstant(fact.at);
    default:
      return false;
  }
}

/**
 * The COMPUTED identity of a valid fact (append_rule): (kind, attemptId) for
 * intent/settled/worker acceptance; (acceptance, 'operator'); (incident,
 * type, attemptId-or-'record'); (incident_closed, incidentId). Nothing is
 * stored for it.
 */
export function confirmationLedgerFactIdentity(fact: unknown): string | null {
  if (!isConfirmationLedgerFact(fact)) return null;
  const f = fact as Record<string, unknown>;
  switch (f.kind) {
    case 'intent':
    case 'settled':
      return JSON.stringify([f.kind, f.attemptId]);
    case 'acceptance':
      return JSON.stringify(f.source === 'operator' ? ['acceptance', 'operator'] : ['acceptance', f.attemptId]);
    case 'incident':
      return JSON.stringify(['incident', f.type, typeof f.incidentId === 'string' ? f.incidentId : 'record']);
    default:
      return JSON.stringify(['incident_closed', f.incidentId]);
  }
}

/** Key-order-independent canonical JSON for equality of JSON data. */
function canonicalLedgerJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalLedgerJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalLedgerJson(record[k])}`).join(',')}}`;
}

export type ConfirmationLedgerRefusal = 'fact_shape' | 'duplicate_fact' | 'ledger_key_conflict' | 'ledger_cap';

/**
 * Pure append API (append_rule): a canonical-equal fact under an existing
 * identity is an idempotent no-op returning the SAME ledger; a different fact
 * under it refuses with `ledger_key_conflict`. Never mutates its input.
 */
export function appendConfirmationLedgerFact(
  ledger: readonly unknown[],
  fact: unknown,
): { ok: true; ledger: readonly unknown[]; appended: boolean } | { ok: false; reason: Exclude<ConfirmationLedgerRefusal, 'duplicate_fact'> } {
  const identity = confirmationLedgerFactIdentity(fact);
  if (identity === null) return { ok: false, reason: 'fact_shape' };
  for (const existing of ledger) {
    if (confirmationLedgerFactIdentity(existing) !== identity) continue;
    return canonicalLedgerJson(existing) === canonicalLedgerJson(fact)
      ? { ok: true, ledger, appended: false }
      : { ok: false, reason: 'ledger_key_conflict' };
  }
  if (ledger.length + 1 > CONFIRMATION_EMAIL_DISPATCH_LEDGER_LIMIT) return { ok: false, reason: 'ledger_cap' };
  return { ok: true, ledger: Object.freeze([...ledger, fact]), appended: true };
}

/**
 * Exact-candidate validator for facts appended after the immutable preimage
 * prefix (R3). It judges the bytes actually written: a physically repeated
 * fact is refused as `duplicate_fact` even when canonical-equal (the pure
 * helper would have produced no growth), a different fact under an existing
 * identity is `ledger_key_conflict`, and the whole ledger is capped at 32.
 */
export function validateConfirmationLedgerAppend(
  prefix: readonly unknown[],
  appended: readonly unknown[],
): { ok: true } | { ok: false; reason: ConfirmationLedgerRefusal } {
  if (prefix.length + appended.length > CONFIRMATION_EMAIL_DISPATCH_LEDGER_LIMIT) return { ok: false, reason: 'ledger_cap' };
  const seen = new Map<string, string>();
  for (const fact of prefix) {
    const identity = confirmationLedgerFactIdentity(fact);
    if (identity !== null) seen.set(identity, canonicalLedgerJson(fact));
  }
  for (const fact of appended) {
    const identity = confirmationLedgerFactIdentity(fact);
    if (identity === null) return { ok: false, reason: 'fact_shape' };
    const prior = seen.get(identity);
    if (prior !== undefined) {
      return { ok: false, reason: prior === canonicalLedgerJson(fact) ? 'duplicate_fact' : 'ledger_key_conflict' };
    }
    seen.set(identity, canonicalLedgerJson(fact));
  }
  return { ok: true };
}

/** A whole ledger is valid when it is a capped array of closed facts with unique identities. */
export function isValidConfirmationLedger(ledger: unknown): boolean {
  return Array.isArray(ledger) && validateConfirmationLedgerAppend([], ledger).ok;
}

// ── S4: the operational ledger (append and readers) ─────────────────────────

/**
 * The single append operation every writer uses: the pure append rule over a
 * record's ledger, where an absent ledger is the empty one. Never mutates.
 */
export function appendLedgerFact(
  ledger: readonly unknown[] | null | undefined,
  fact: unknown,
): ReturnType<typeof appendConfirmationLedgerFact> {
  return appendConfirmationLedgerFact(ledger ?? [], fact);
}

type LedgerReadFields = Pick<
  OrderRecord,
  'confirmationEmailDispatchLedger' | 'confirmationEmailState' | 'confirmationEmailHoldReason' | 'confirmationEmailAttemptId'
>;

/** Marker for a ledger that cannot be read: it proves nothing settled. */
const UNREADABLE_LEDGER = 'ledger:unreadable';

/**
 * Every submitter whose transport outcome is not settled on the record.
 *
 * An intent fact without its settled fact is an attempt that may still be in
 * flight. A record that recorded intent before the ledger existed carries a
 * submitter no fact can settle — it stays unsettled (`legacy:<attemptId>`).
 * A ledger that is present but unreadable is itself unsettled: it can prove
 * nothing.
 */
export function unsettledSubmitters(order: LedgerReadFields): readonly string[] {
  const raw = (order as { confirmationEmailDispatchLedger?: unknown }).confirmationEmailDispatchLedger;
  const out: string[] = [];
  if (raw !== null && raw !== undefined && !isValidConfirmationLedger(raw)) return [UNREADABLE_LEDGER];
  const ledger = Array.isArray(raw) ? (raw as readonly Record<string, unknown>[]) : [];
  const settled = new Set<string>();
  for (const fact of ledger) if (fact.kind === 'settled') settled.add(fact.attemptId as string);
  for (const fact of ledger) {
    if (fact.kind === 'intent' && !settled.has(fact.attemptId as string)) out.push(fact.attemptId as string);
  }
  const state = order.confirmationEmailState as unknown;
  const attemptId = order.confirmationEmailAttemptId as unknown;
  if (ledger.length === 0 && isId(attemptId)
    && (state === 'DISPATCH_INTENT_RECORDED' || state === 'RECONCILIATION_REQUIRED')) {
    out.push(`legacy:${attemptId}`);
  }
  // An unknown legacy submission (a legacy_unresolved hold) may already have
  // reached the provider and no fact can ever settle it. Deliberately
  // conservative: it blocks the non-acceptance and resend doors for good.
  if (state === 'RECONCILIATION_REQUIRED' && (order.confirmationEmailHoldReason as unknown) === 'legacy_unresolved') {
    out.push('legacy:claim');
  }
  return out;
}

/** Every distinct provider message id the ledger records as accepted, in order. */
export function ledgerAcceptanceIds(order: Pick<OrderRecord, 'confirmationEmailDispatchLedger'>): readonly string[] {
  const raw = (order as { confirmationEmailDispatchLedger?: unknown }).confirmationEmailDispatchLedger;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const fact of raw as readonly unknown[]) {
    if (!isConfirmationLedgerFact(fact)) continue;
    const f = fact as Record<string, unknown>;
    const id = f.kind === 'acceptance' ? f.providerMessageId
      : f.kind === 'settled' && f.transport === 'accepted' ? f.providerMessageId : undefined;
    if (isId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Decide one transition, or refuse.
 *
 * Refusal is the default: only the rows transcribed above are reachable, and
 * anything absent — including a state or event this build does not know — is
 * refused rather than defaulted into something sendable.
 */
export function evaluateConfirmationEmailTransition(
  input: ConfirmationEmailTransitionInput,
): ConfirmationEmailTransitionDecision {
  // Validate membership before any lookup. The declared parameter types say
  // what a caller should pass; they are erased at runtime, and `from` in
  // particular arrives from a persisted record that was parsed from JSON and
  // cast. An unrecognized value is refused here rather than being allowed to
  // reach a table lookup, where a collision or an inherited property could
  // turn it into an allowed decision.
  if (input.from !== null && !STATE_SET.has(input.from as unknown as string)) {
    return { allowed: false, reason: 'unrecognized_input' };
  }
  if (!EVENT_SET.has(input.event as unknown as string)) {
    return { allowed: false, reason: 'unrecognized_input' };
  }
  if (!ACTOR_SET.has(input.actor as unknown as string)) {
    return { allowed: false, reason: 'unrecognized_input' };
  }
  if (!isAbsent(input.legacyClass) && !LEGACY_CLASS_SET.has(input.legacyClass as unknown as string)) {
    return { allowed: false, reason: 'unrecognized_input' };
  }

  // A record that has recorded dispatch intent is never handed to a fresh
  // worker: the previous attempt may already have reached the provider, and a
  // takeover would present the same key a second time on a live body. It moves
  // only through the reaper, to a hold.
  if (input.event === 'claim_acquired' && input.from === 'DISPATCH_INTENT_RECORDED') {
    return { allowed: false, reason: 'takeover_refused_after_dispatch_intent' };
  }

  const row = TRANSITIONS.get(key(input.from, input.event, input.actor));
  if (!row) return { allowed: false, reason: 'transition_not_permitted' };

  // Presence, not truthiness. A blank or malformed marker is evidence that
  // something was written here and cannot be read — never evidence that
  // nothing was. Stealing a stale claim on that basis is precisely how a
  // possible prior dispatch becomes a second confirmation.
  if (row.refuseTakeoverAfterIntent && input.claimTakeover === true && !isAbsent(input.firstDispatchIntentAt)) {
    return { allowed: false, reason: 'takeover_refused_after_dispatch_intent' };
  }

  const suppliedHoldReason = input.holdReason ?? null;
  let holdReason: ConfirmationEmailHoldReason | null = null;
  if (row.allowedHoldReasons) {
    if (suppliedHoldReason === null || !row.allowedHoldReasons.includes(suppliedHoldReason)) {
      return { allowed: false, reason: 'hold_reason_not_permitted' };
    }
    holdReason = suppliedHoldReason;
  } else if (row.fixedHoldReason) {
    if (suppliedHoldReason !== null && suppliedHoldReason !== row.fixedHoldReason) {
      return { allowed: false, reason: 'hold_reason_not_permitted' };
    }
    holdReason = row.fixedHoldReason;
  } else if (suppliedHoldReason !== null) {
    return { allowed: false, reason: 'hold_reason_not_permitted' };
  }

  let to: ConfirmationEmailState | null = row.to === SAME_STATE ? input.from : row.to;
  let permitsProviderCall = row.permitsProviderCall === true;
  let writesFirstDispatchIntent = row.writesFirstDispatchIntent === true;

  if (row.requiresLegacyClass) {
    if (isAbsent(input.legacyClass)) return { allowed: false, reason: 'legacy_class_required' };
    if (input.legacyClass !== row.requiresLegacyClass) return { allowed: false, reason: 'transition_not_permitted' };
  }

  if (row.legacyDependent) {
    if (isAbsent(input.legacyClass)) return { allowed: false, reason: 'legacy_class_required' };
    const target = LEGACY_TARGETS.get(input.legacyClass as ConfirmationEmailLegacyClass);
    if (!target) return { allowed: false, reason: 'unrecognized_input' };
    to = target.to;
    holdReason = target.holdReason;
  }

  // I-8 — a purged payload is structurally unsendable. Anything that would
  // otherwise authorize a provider call becomes a hold instead, which is what
  // makes purging safe: after the payload is gone there is no path to the
  // provider at all.
  if (permitsProviderCall && input.envelopeRequestPresent !== true) {
    to = 'RECONCILIATION_REQUIRED';
    holdReason = 'payload_purged';
    permitsProviderCall = false;
    writesFirstDispatchIntent = false;
  }

  return {
    allowed: true,
    to,
    holdReason,
    permitsProviderCall,
    writesFirstDispatchIntent,
    releasesClaim: row.releasesClaim === true,
  };
}
