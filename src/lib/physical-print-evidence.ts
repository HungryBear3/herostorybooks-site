/**
 * Physical print evidence, projected independently of payment state.
 *
 * Submission identity, shipment and provider status are three separate facts:
 *   - a known job resolves identity only, not printing, cancellation or delivery;
 *   - a shipment is what the order itself records in `shippedAt`;
 *   - a provider status is meaningful only when a job identity binds it.
 *
 * The unresolved-submission predicate lives in `order-incident.ts`, which must
 * have no runtime imports, so the dependency points from here to there.
 *
 * PURE and client-safe: no I/O, environment or node builtins. Output contains
 * only closed codes and booleans, never a job id or a raw provider status.
 */
import type { OrderRecord } from './orders.ts';
import {
  hasPrintAttemptRecord,
  hasPrintJobIdentity,
  hasShipmentRecord,
  isPrintSubmissionAmbiguous,
} from './order-incident.ts';

export type PrintProviderState =
  | 'absent'
  | 'created'
  | 'unpaid'
  | 'payment_in_progress'
  | 'production_delayed'
  | 'production_ready'
  /** Lulu IN_PRODUCTION: submitted to the printer. Not proof of printing. */
  | 'submitted_to_printer'
  | 'shipped'
  | 'delivered'
  | 'rejected'
  | 'canceled'
  | 'error'
  | 'unsupported';

/** Lulu's documented job vocabulary. QUEUED is not part of it. */
const PROVIDER_STATES: ReadonlyMap<string, PrintProviderState> = new Map<string, PrintProviderState>([
  ['CREATED', 'created'],
  ['UNPAID', 'unpaid'],
  ['PAYMENT_IN_PROGRESS', 'payment_in_progress'],
  ['PRODUCTION_DELAYED', 'production_delayed'],
  ['PRODUCTION_READY', 'production_ready'],
  ['IN_PRODUCTION', 'submitted_to_printer'],
  ['SHIPPED', 'shipped'],
  ['DELIVERED', 'delivered'],
  ['REJECTED', 'rejected'],
  ['CANCELED', 'canceled'],
  ['ERROR', 'error'],
]);

/** Accepts any stored value; anything unrecognised is `unsupported`, never echoed. */
export function readPrintProviderState(raw: unknown): PrintProviderState {
  if (raw === null || raw === undefined || raw === '') return 'absent';
  if (typeof raw !== 'string') return 'unsupported';
  return PROVIDER_STATES.get(raw.trim().toUpperCase()) ?? 'unsupported';
}

/** Whether a known job's state needs an operator rather than reading as progress. */
export function printProviderConcern(state: PrintProviderState): 'exception' | 'unsupported' | null {
  if (state === 'rejected' || state === 'canceled' || state === 'error') return 'exception';
  return state === 'unsupported' ? 'unsupported' : null;
}

export interface PhysicalPrintProjection {
  submission: 'none' | 'unresolved' | 'job_known' | 'shipment_recorded';
  /** The durable pre-POST fence exists. False when only a legacy ambiguity error
   *  or its latched boolean is known. */
  attemptRecorded: boolean;
  jobKnown: boolean;
  shipmentRecorded: boolean;
  providerState: PrintProviderState;
  /** False when a status is stored without the job identity that gives it meaning. */
  providerStateBound: boolean;
  reconciliationRequired: boolean;
}

export function projectPhysicalPrint(order: OrderRecord): PhysicalPrintProjection {
  const jobKnown = hasPrintJobIdentity(order);
  const shipmentRecorded = hasShipmentRecord(order);
  const reconciliationRequired = isPrintSubmissionAmbiguous(order);
  const providerState = readPrintProviderState(order.printJobStatus);

  let submission: PhysicalPrintProjection['submission'] = 'none';
  if (jobKnown) submission = 'job_known';
  else if (shipmentRecorded) submission = 'shipment_recorded';
  else if (reconciliationRequired) submission = 'unresolved';

  return {
    submission,
    attemptRecorded: hasPrintAttemptRecord(order),
    jobKnown,
    shipmentRecorded,
    providerState,
    providerStateBound: jobKnown && providerState !== 'absent',
    reconciliationRequired,
  };
}
