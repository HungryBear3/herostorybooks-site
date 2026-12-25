/**
 * Physical print reconciliation is independent of payment state.
 *
 * Post-payment states come from the real Stripe terminal-state writer and are
 * read back from the filesystem order store. All fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildPaidOrderExceptionsReport } from '../scripts/paid-order-exceptions.ts';
import { GET as listRoute } from '../src/app/api/admin/orders/route.ts';
import {
  ADMIN_ORDER_DETAIL_KEYS,
  ADMIN_ORDER_LIST_ITEM_KEYS,
  toAdminOrderDetail,
  toAdminOrderListItem,
} from '../src/lib/admin-order-dto.ts';
import { buildOrderDiagnostics, classifyPaidOrderOpsIssue } from '../src/lib/order-diagnostics.ts';
import { classifyOrderIncident, isPrintSubmissionAmbiguous } from '../src/lib/order-incident.ts';
import { deriveOrderAttention, deriveOrderStage } from '../src/lib/order-stage.ts';
import {
  createOrderRecord,
  getOrder,
  persistOrder,
  recordStripeTerminalPaymentState,
  type OrderRecord,
} from '../src/lib/orders.ts';

const ADMIN_KEY = 'synthetic-physical-operator-key';
const STAMP = '2026-01-01T00:00:00.000Z';
const REVERSED_AT = '2026-01-01T06:00:00.000Z';
const NOW = new Date('2026-01-02T00:00:00.000Z');
const ENV_KEYS = [
  'HSB_ORDER_STORE_DIR',
  'BLOB_READ_WRITE_TOKEN',
  'HSB_REQUIRE_DURABLE_PERSISTENCE',
  'HSB_ORDER_ADMIN_KEY',
  'HSB_BLOB_NAMESPACE',
  'VERCEL',
];
const PHYSICAL_KEYS = [
  'attemptRecorded',
  'jobKnown',
  'providerState',
  'providerStateBound',
  'reconciliationRequired',
  'shipmentRecorded',
  'submission',
];
const UNRESOLVED_ATTENTION = {
  severity: 'blocked',
  reason: 'print_submission_ambiguous',
  queue: 'print_ops',
  nextActionOwner: 'print_ops',
};

type Reversal = 'full' | 'partial' | 'dispute';
type Row = Record<string, unknown>;

async function withStore(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-physical-print-'));
  const previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HSB_ORDER_STORE_DIR = dir;
  process.env.HSB_REQUIRE_DURABLE_PERSISTENCE = 'false';
  process.env.HSB_ORDER_ADMIN_KEY = ADMIN_KEY;
  try {
    await run(dir);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixture(id: string, overrides: Row = {}): OrderRecord {
  return {
    ...createOrderRecord(
      { childName: 'Synthetic', bookFormat: 'classic', email: 'fixture@example.invalid' },
      { id, now: STAMP, fulfillmentMode: 'auto' },
    ),
    paymentStatus: 'paid',
    paidAt: STAMP,
    settledAmountCents: 3900,
    stripeSessionId: `synthetic_session_${id}`,
    stripePaymentIntentId: `synthetic_payment_${id}`,
    shippingAddress: { line1: '1 Example Way', city: 'Exampleton', state: 'EX', zip: '00000', country: 'US' },
    storyArtifactUrl: 'https://example.invalid/synthetic-proof.pdf',
    fulfillmentStatus: 'submitting_to_print',
    printSubmissionAttemptedAt: STAMP,
    printSubmissionProofVersion: 'synthetic-proof-version',
    ...overrides,
  } as unknown as OrderRecord;
}

async function reload(dir: string, id: string): Promise<OrderRecord> {
  const order = await getOrder(id);
  assert.ok(order, 'the order must reload');
  const durable = JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8'));
  assert.deepEqual(order, durable, 'the reloaded order must equal the durable record');
  return order;
}

async function reverse(order: OrderRecord, reversal: Reversal) {
  const dispute = reversal === 'dispute';
  return recordStripeTerminalPaymentState(order.id, {
    stripeEventId: `synthetic_event_${order.id}`,
    eventType: dispute ? 'charge.dispute.created' : 'charge.refunded',
    providerObjectId: `synthetic_object_${order.id}`,
    paymentIntentId: order.stripePaymentIntentId,
    identitySource: 'payment_intent_index',
    refundKind: reversal === 'dispute' ? null : reversal,
    refundedAmountCents: dispute ? null : reversal === 'partial' ? 100 : 3900,
    reversalId: dispute ? null : `synthetic_reversal_${order.id}`,
    occurredAt: REVERSED_AT,
  });
}

async function listRows(query = ''): Promise<Row[]> {
  const response = await listRoute(new Request(`https://hsb.test/api/admin/orders${query}`, {
    headers: { 'x-hsb-order-admin-key': ADMIN_KEY },
  }));
  assert.equal(response.status, 200);
  return ((await response.json()) as { orders: Row[] }).orders;
}

function physicalOf(order: OrderRecord): Row | undefined {
  return (toAdminOrderListItem(order) as unknown as Row).physicalPrint as Row | undefined;
}

const incidentOf = (order: OrderRecord) => classifyOrderIncident(order, { nowMs: NOW.getTime() });
const attentionOf = (order: OrderRecord) => deriveOrderAttention(order, { now: NOW });
const ambiguityChecks = (order: OrderRecord) =>
  buildOrderDiagnostics(order).checks.filter((check) => check.id === 'print-submission-ambiguous');

function assertUnresolved(order: OrderRecord, where: string): void {
  assert.equal(isPrintSubmissionAmbiguous(order), true, `${where}: must stay unresolved`);
  assert.deepEqual(attentionOf(order), UNRESOLVED_ATTENTION, `${where}: attention`);
  const incident = incidentOf(order);
  assert.equal(incident?.incidentClass, 'print_submission_ambiguous', `${where}: incident`);
  assert.equal(incident?.severity, 'critical', where);
  assert.equal(incident?.retryable, false, where);
  const checks = ambiguityChecks(order);
  assert.equal(checks.length, 1, `${where}: exactly one dedicated diagnostic`);
  assert.equal(checks[0].severity, 'fail', where);
  assert.equal(toAdminOrderListItem(order).automaticRetryAvailable, false, `${where}: retry`);
}

function assertNoMissingArtifactClaim(order: OrderRecord, where: string): void {
  const diagnostics = buildOrderDiagnostics(order);
  assert.equal(diagnostics.flags.paidWithoutArtifact, false, where);
  assert.equal(diagnostics.flags.paidArtifactNeedsAttention, false, where);
  assert.equal(diagnostics.checks.some((check) => check.id === 'paid-artifact'), false, where);
}

/** The paid-order exceptions report is a list consumer with its own payment gate. */
function assertExceptionsReport(order: OrderRecord, unresolved: boolean, where: string): void {
  const report = buildPaidOrderExceptionsReport([order], { now: NOW });
  assert.equal(report.totalOrders, 1, where);
  assert.equal(report.paidOrders, order.paymentStatus === 'paid' ? 1 : 0, `${where}: paidOrders stays financial`);
  if (!unresolved) {
    assert.equal(
      report.exceptions.some((entry) => entry.reason === 'print_submission_ambiguous'),
      false,
      `${where}: report must not claim ambiguity`,
    );
    return;
  }
  // Exact shape: no retry affordance or new action may ride along.
  assert.deepEqual(report.exceptions, [{
    orderId: order.id,
    stage: deriveOrderStage(order),
    ...UNRESOLVED_ATTENTION,
    bookFormat: order.bookFormat,
    fulfillmentStatus: order.fulfillmentStatus ?? null,
    orderStatus: order.status,
    pageArtifactCount: 0,
    hasStoryArtifact: Boolean(order.storyArtifactUrl),
    hasProofToken: false,
    hasShippingAddress: Boolean(order.shippingAddress),
    updatedAt: order.updatedAt,
  }], `${where}: report entry`);
  const markdown = report.toMarkdown();
  assert.ok(markdown.includes(`BLOCKED ${order.id}: print_submission_ambiguous`), `${where}: markdown entry`);
  assert.equal(markdown.toLowerCase().includes('retry'), false, `${where}: markdown offers no retry`);
  assert.equal(markdown.includes(order.email), false, `${where}: markdown stays metadata-safe`);
}

// Reversal lifecycle matrix

for (const status of [null, 'REJECTED']) {
  for (const control of ['no_job', 'job', 'shipped'] as const) {
    for (const reversal of ['full', 'partial', 'dispute'] as const) {
      for (const disposed of [false, true]) {
        const name = `${status ?? 'absent'}_${control}_${reversal}_${disposed ? 'disposed' : 'open'}`;
        test(`reversal matrix: ${name}`, async () => {
          await withStore(async (dir) => {
            const id = `ord_phys_${name}`;
            const unresolved = control === 'no_job';
            await persistOrder(fixture(id, {
              printJobStatus: status,
              printJobId: control === 'job' ? 'synthetic-print-job' : null,
              shippedAt: control === 'shipped' ? STAMP : null,
              ...(disposed ? { internalDisposition: 'abandoned_internal_test' } : {}),
            }));

            const expectedPhysical = {
              submission: unresolved ? 'unresolved' : control === 'job' ? 'job_known' : 'shipment_recorded',
              attemptRecorded: true,
              jobKnown: control === 'job',
              shipmentRecorded: control === 'shipped',
              providerState: status === null ? 'absent' : 'rejected',
              providerStateBound: status !== null && control === 'job',
              reconciliationRequired: unresolved,
            };

            const assertProjection = async (order: OrderRecord, where: string) => {
              if (unresolved) {
                assertUnresolved(order, where);
              } else {
                assert.equal(isPrintSubmissionAmbiguous(order), false, where);
                assert.notEqual(attentionOf(order).reason, 'print_submission_ambiguous', where);
                assert.notEqual(incidentOf(order)?.incidentClass, 'print_submission_ambiguous', where);
                assert.equal(ambiguityChecks(order).length, 0, where);
              }
              assertNoMissingArtifactClaim(order, where);

              const rows = await listRows();
              assert.equal(rows.length, 1);
              assert.equal(rows[0].id, id);
              assert.equal(rows[0].automaticRetryAvailable, false, `${where}: route retry`);
              if (unresolved) assert.deepEqual(rows[0].attention, UNRESOLVED_ATTENTION, `${where}: route attention`);
              assert.deepEqual(rows[0].physicalPrint, expectedPhysical, `${where}: route projection`);
              const queue = await listRows('?opsIssue=physical_reconciliation');
              assert.equal(queue.length, unresolved ? 1 : 0, `${where}: reconciliation filter`);
              assert.equal((await listRows('?opsIssue=paid_artifact')).length, 0, `${where}: artifact filter`);
              assertExceptionsReport(order, unresolved, where);
            };

            const before = await reload(dir, id);
            const beforeStage = control === 'job' ? 'print_submitted' : control === 'shipped' ? 'shipped' : 'in_production';
            await assertProjection(before, 'before reversal');
            assert.equal(deriveOrderStage(before), disposed ? 'cancelled' : beforeStage);
            assert.equal(
              classifyPaidOrderOpsIssue(before, NOW)?.kind ?? null,
              unresolved ? 'paid_print_submission_ambiguous' : null,
            );

            const result = await reverse(before, reversal);
            assert.equal(result?.outcome, 'converged');
            const after = await reload(dir, id);
            const reason = {
              full: 'stripe_charge_refunded',
              partial: 'stripe_partial_refund',
              dispute: 'stripe_dispute_created',
            }[reversal];

            // Financial writer outcomes and receipts are unchanged.
            assert.equal(after.paymentStatus, reversal === 'partial' ? 'partially_refunded' : 'refunded');
            assert.equal(after.refundedAt, reversal === 'partial' ? null : REVERSED_AT);
            assert.equal(after.refundReason, reason);
            assert.equal(after.stripeRefundedAmountCents, { full: 3900, partial: 100, dispute: 0 }[reversal]);
            assert.equal(
              after.stripeRefundId,
              reversal === 'dispute' ? `synthetic_object_${id}` : `synthetic_reversal_${id}`,
            );
            assert.equal(after.fulfillmentStatus, 'failed_manual_review');
            assert.equal(after.fulfillmentLastError, `${reason}: synthetic_object_${id}`);
            assert.equal(after.settledAmountCents, 3900);
            assert.equal(after.auditEvents?.length, 1);
            assert.equal(after.auditEvents?.[0].type, 'payment_terminal_state_recorded');
            assert.equal(after.auditEvents?.[0].meta?.stripeEventId, `synthetic_event_${id}`);
            assert.equal(
              after.auditEvents?.[0].meta?.refundedAmountCents,
              { full: 3900, partial: 100, dispute: null }[reversal],
            );

            // Physical evidence is untouched by the financial writer.
            for (const key of [
              'printSubmissionAttemptedAt', 'printSubmissionProofVersion', 'printJobId',
              'printJobStatus', 'shippedAt', 'internalDisposition',
            ] as const) {
              assert.deepEqual(after[key], before[key], `${key} must survive the reversal`);
            }

            await assertProjection(after, 'after reversal');
            assert.equal(
              deriveOrderStage(after),
              reversal !== 'partial' ? 'refunded' : disposed ? 'cancelled' : 'payment_pending',
            );
            assert.equal(classifyPaidOrderOpsIssue(after, NOW), null, 'the paid-only classifier stays paid-only');
            if (unresolved) {
              assert.equal(incidentOf(after)?.dedupKey, incidentOf(before)?.dedupKey, 'incident identity must not churn');
            } else {
              assert.equal(incidentOf(after), null);
              if (reversal !== 'partial') assert.equal(attentionOf(after).severity, 'none');
            }

            assert.equal((await reverse(after, reversal))?.outcome, 'already_terminal');
            assert.deepEqual(await reload(dir, id), after, 'a replayed event must not change the record');
          });
        });
      }
    }
  }
}

test('the list route, including the reconciliation filter, still requires authentication', async () => {
  await withStore(async () => {
    await persistOrder(fixture('ord_phys_auth'));
    for (const query of ['', '?opsIssue=physical_reconciliation']) {
      const response = await listRoute(new Request(`https://hsb.test/api/admin/orders${query}`));
      assert.equal(response.status, 401);
      assert.equal((await response.text()).includes('ord_phys_auth'), false);
    }
  });
});

// Mutable labels and incident identity

test('no mutable fulfillment label clears a durable attempt or changes its identity', () => {
  const keys = new Set<string | undefined>();
  for (const fulfillmentStatus of [
    undefined, 'not_started', 'generating_story', 'generating_images', 'building_pdf', 'proof_ready',
    'proof_approved', 'submitting_to_print', 'complete', 'failed_manual_review', 'delivery_email_failed',
  ]) {
    const order = fixture('ord_phys_label', { fulfillmentStatus });
    assertUnresolved(order, `label ${fulfillmentStatus}`);
    assertNoMissingArtifactClaim(order, `label ${fulfillmentStatus}`);
    keys.add(incidentOf(order)?.dedupKey);
  }
  assert.equal(keys.size, 1);
});

test('incident identity follows the attempt, not the error or the payment state', () => {
  const base = incidentOf(fixture('ord_phys_identity'));
  const changed = incidentOf(fixture('ord_phys_identity', {
    fulfillmentStatus: 'failed_manual_review',
    fulfillmentLastError: 'provider_timeout: synthetic detail',
    paymentStatus: 'refunded',
    fulfillmentAttempts: 4,
  }));
  const newAttempt = incidentOf(fixture('ord_phys_identity', {
    printSubmissionAttemptedAt: '2026-01-01T03:00:00.000Z',
  }));
  assert.ok(base);
  assert.equal(changed?.dedupKey, base.dedupKey);
  assert.ok(newAttempt);
  assert.notEqual(newAttempt.dedupKey, base.dedupKey);
});

test('malformed durable evidence fails closed', () => {
  assertUnresolved(fixture('ord_phys_bad_attempt', {
    fulfillmentStatus: 'complete',
    printSubmissionAttemptedAt: 'not-a-date',
  }), 'unparseable attempt timestamp');
  assertUnresolved(fixture('ord_phys_blank_job', { printJobId: '   ' }), 'blank job id');
  assertUnresolved(fixture('ord_phys_bad_shipment', { shippedAt: 'not-a-date' }), 'unparseable shipment timestamp');
});

// Legacy explicit ambiguity error without a timestamp

test('a legacy ambiguity error is visible without a timestamp and offers no retry', async () => {
  await withStore(async (dir) => {
    const id = 'ord_phys_legacy';
    await persistOrder(fixture(id, {
      fulfillmentStatus: 'failed_manual_review',
      fulfillmentLastError: 'print_submission_ambiguous: synthetic timeout',
      printSubmissionAttemptedAt: null,
      printSubmissionProofVersion: null,
    }));
    const before = await reload(dir, id);
    assertUnresolved(before, 'legacy error');
    assertNoMissingArtifactClaim(before, 'legacy error');
    const [row] = await listRows();
    assert.equal(row.automaticRetryAvailable, false);
    assert.deepEqual(row.attention, UNRESOLVED_ATTENTION);
    assert.equal((row.physicalPrint as Row).submission, 'unresolved');
    assert.equal((row.physicalPrint as Row).attemptRecorded, false, 'no attempt history may be invented');

    // The financial writer replaces the error text but must latch what it proved.
    assert.equal((await reverse(before, 'full'))?.outcome, 'converged');
    const after = await reload(dir, id);
    assert.equal(after.paymentStatus, 'refunded');
    assert.equal(after.stripeRefundedAmountCents, 3900);
    assert.equal(after.fulfillmentLastError, `stripe_charge_refunded: synthetic_object_${id}`);
    assert.equal((after as unknown as Row).printLegacyAmbiguityObserved, true);
    assert.equal(JSON.stringify(after).includes('synthetic timeout'), false, 'raw error text is not preserved');
    assert.equal(after.printSubmissionAttemptedAt, null, 'no attempt time may be invented');
    assert.equal(after.printSubmissionProofVersion, null, 'no proof version may be invented');
    assertUnresolved(after, 'legacy error after reversal');
    assertNoMissingArtifactClaim(after, 'legacy error after reversal');
    assertExceptionsReport(after, true, 'legacy error after reversal');
    assert.equal(incidentOf(after)?.dedupKey, incidentOf(before)?.dedupKey, 'incident identity must not churn');
    assert.deepEqual(physicalOf(after), physicalOf(before));
    assert.equal(physicalOf(after)?.attemptRecorded, false);
    assert.equal((await listRows('?opsIssue=physical_reconciliation')).length, 1);
    assert.equal((await reverse(after, 'full'))?.outcome, 'already_terminal');
    assert.deepEqual(await reload(dir, id), after, 'a replayed event must not change the record');
  });
});

// Provider vocabulary

const PRIVATE_STATUS = 'PRIVATE-PROVIDER-MARKER-71';
const VOCABULARY: Array<[unknown, string, string, string]> = [
  ['CREATED', 'created', 'print_submitted', 'none'],
  ['created', 'created', 'print_submitted', 'none'],
  ['UNPAID', 'unpaid', 'print_submitted', 'none'],
  ['PAYMENT_IN_PROGRESS', 'payment_in_progress', 'print_submitted', 'none'],
  ['PRODUCTION_DELAYED', 'production_delayed', 'print_submitted', 'none'],
  ['PRODUCTION_READY', 'production_ready', 'print_submitted', 'none'],
  ['IN_PRODUCTION', 'submitted_to_printer', 'in_print_production', 'none'],
  ['SHIPPED', 'shipped', 'shipped', 'none'],
  ['DELIVERED', 'delivered', 'delivered', 'none'],
  ['REJECTED', 'rejected', 'print_submitted', 'print_job_exception'],
  ['CANCELED', 'canceled', 'print_submitted', 'print_job_exception'],
  ['ERROR', 'error', 'print_submitted', 'print_job_exception'],
  ['QUEUED', 'unsupported', 'print_submitted', 'print_status_unsupported'],
  [PRIVATE_STATUS, 'unsupported', 'print_submitted', 'print_status_unsupported'],
  [42, 'unsupported', 'print_submitted', 'print_status_unsupported'],
  [true, 'unsupported', 'print_submitted', 'print_status_unsupported'],
  [{ name: 'SHIPPED', note: PRIVATE_STATUS }, 'unsupported', 'print_submitted', 'print_status_unsupported'],
  [['DELIVERED'], 'unsupported', 'print_submitted', 'print_status_unsupported'],
];

test('an unbound provider status never reconciles an attempt', async () => {
  await withStore(async (dir) => {
    for (const [index, [status, providerState]] of VOCABULARY.entries()) {
      const where = `unbound ${JSON.stringify(status)}`;
      const id = `ord_phys_unbound_${index}`;
      await persistOrder(fixture(id, { printJobStatus: status }));
      const order = await reload(dir, id);
      assertUnresolved(order, where);
      assertNoMissingArtifactClaim(order, where);
      assert.equal(deriveOrderStage(order), 'in_production', where);
      const physical = physicalOf(order);
      assert.ok(physical, where);
      assert.deepEqual(Object.keys(physical).sort(), PHYSICAL_KEYS, where);
      assert.equal(physical.providerState, providerState, where);
      assert.equal(physical.providerStateBound, false, where);
      assert.equal(JSON.stringify(toAdminOrderListItem(order)).includes(PRIVATE_STATUS), false, where);
      assert.equal(JSON.stringify(incidentOf(order)).includes(PRIVATE_STATUS), false, where);
      assert.equal(JSON.stringify(ambiguityChecks(order)).includes(PRIVATE_STATUS), false, where);
    }
    assert.equal((await listRows('?opsIssue=physical_reconciliation')).length, VOCABULARY.length);
  });
});

test('a known job resolves identity only, and its status keeps its exact meaning', () => {
  for (const [status, providerState, stage, reason] of VOCABULARY) {
    const where = `known job ${JSON.stringify(status)}`;
    const order = fixture('ord_phys_known', { printJobId: 'synthetic-print-job', printJobStatus: status });
    assert.equal(isPrintSubmissionAmbiguous(order), false, where);
    assert.equal(deriveOrderStage(order), stage, where);
    const attention = attentionOf(order);
    assert.equal(attention.reason, reason, where);
    if (reason !== 'none') assert.equal(attention.queue, 'print_ops', where);
    assert.deepEqual(physicalOf(order), {
      submission: 'job_known',
      attemptRecorded: true,
      jobKnown: true,
      shipmentRecorded: false,
      providerState,
      providerStateBound: true,
      reconciliationRequired: false,
    }, where);
    const check = buildOrderDiagnostics(order).checks.find((entry) => entry.id === 'print-job');
    assert.equal(
      check?.severity,
      reason === 'print_job_exception' ? 'fail' : reason === 'print_status_unsupported' ? 'warn' : 'ok',
      where,
    );
    assert.equal(check?.detail, `status=${providerState}`, where);
    const serialized = JSON.stringify(toAdminOrderListItem(order));
    assert.equal(serialized.includes(PRIVATE_STATUS), false, where);
    assert.equal(serialized.includes('synthetic-print-job'), false, where);
  }
});

test('a recorded shipment is reported separately from job identity', () => {
  const physical = physicalOf(fixture('ord_phys_shipment', {
    printJobId: 'synthetic-print-job',
    printJobStatus: 'SHIPPED',
    shippedAt: STAMP,
  }));
  assert.equal(physical?.jobKnown, true);
  assert.equal(physical?.shipmentRecorded, true);
  assert.equal(physical?.submission, 'job_known');
});

test('an unbound DELIVERED status does not turn a recorded shipment into a delivery', () => {
  for (const status of ['DELIVERED', 'delivered']) {
    for (const attemptedAt of [STAMP, null]) {
      for (const jobId of [null, '   ']) {
        const where = `${status} attempt=${attemptedAt} job=${JSON.stringify(jobId)}`;
        const order = fixture('ord_phys_unbound_delivery', {
          printJobId: jobId,
          printJobStatus: status,
          shippedAt: STAMP,
          printSubmissionAttemptedAt: attemptedAt,
        });
        assert.equal(deriveOrderStage(order), 'shipped', where);
        assert.equal(attentionOf(order).severity, 'none', where);
        const physical = physicalOf(order);
        assert.equal(physical?.submission, 'shipment_recorded', where);
        assert.equal(physical?.providerState, 'delivered', where);
        assert.equal(physical?.providerStateBound, false, where);
      }
    }
    const bound = fixture('ord_phys_bound_delivery', {
      printJobId: 'synthetic-print-job',
      printJobStatus: status,
      shippedAt: STAMP,
    });
    assert.equal(deriveOrderStage(bound), 'delivered', status);
    assert.equal(physicalOf(bound)?.providerStateBound, true, status);
  }
});

// Job identity values

test('an unusable numeric job id is not an identity', () => {
  for (const jobId of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 1.5]) {
    const where = `job id ${jobId}`;
    const order = fixture('ord_phys_bad_number', { printJobId: jobId, printJobStatus: 'IN_PRODUCTION' });
    assertUnresolved(order, where);
    assertExceptionsReport(order, true, where);
    assert.equal(deriveOrderStage(order), 'in_production', where);
    assert.equal(physicalOf(order)?.jobKnown, false, where);
    assert.equal(physicalOf(order)?.providerStateBound, false, where);
    const shipped = fixture('ord_phys_bad_number_shipped', {
      printJobId: jobId,
      printJobStatus: 'DELIVERED',
      shippedAt: STAMP,
    });
    assert.equal(deriveOrderStage(shipped), 'shipped', where);
  }
});

test('positive integer and legacy string job ids remain identities', () => {
  for (const jobId of [1, 1234567, 'synthetic-print-job', 'PJ-123', 'legacy/job#7', '0']) {
    const where = `job id ${JSON.stringify(jobId)}`;
    const order = fixture('ord_phys_good_id', { printJobId: jobId, printJobStatus: 'DELIVERED' });
    assert.equal(isPrintSubmissionAmbiguous(order), false, where);
    assert.equal(deriveOrderStage(order), 'delivered', where);
    assert.equal(physicalOf(order)?.submission, 'job_known', where);
    assert.equal(physicalOf(order)?.providerStateBound, true, where);
  }
});

// Exceptions report outside the paid print path

test('the exceptions report keeps physical ambiguity for pending and digital orders only', () => {
  const unresolved = [
    fixture('ord_phys_report_pending', { paymentStatus: 'pending', paidAt: null }),
    fixture('ord_phys_report_failed', { paymentStatus: 'failed', paidAt: null }),
    fixture('ord_phys_report_digital_paid', { bookFormat: 'digital', fulfillmentStatus: 'complete' }),
    fixture('ord_phys_report_digital_partial', {
      bookFormat: 'digital',
      paymentStatus: 'partially_refunded',
      refundedAt: null,
      fulfillmentStatus: 'failed_manual_review',
    }),
    fixture('ord_phys_report_digital_pending', { bookFormat: 'digital', paymentStatus: 'pending', paidAt: null }),
  ];
  for (const order of unresolved) assertExceptionsReport(order, true, order.id);

  const digital = (id: string, overrides: Row) => fixture(id, {
    bookFormat: 'digital',
    shippingAddress: null,
    printSubmissionAttemptedAt: null,
    printSubmissionProofVersion: null,
    ...overrides,
  });
  const controls = [
    digital('ord_phys_report_plain_pending', {
      paymentStatus: 'pending', paidAt: null, storyArtifactUrl: null, fulfillmentStatus: 'not_started',
    }),
    digital('ord_phys_report_plain_partial', {
      paymentStatus: 'partially_refunded', refundedAt: null, fulfillmentStatus: 'failed_manual_review',
    }),
    digital('ord_phys_report_plain_refunded', {
      paymentStatus: 'refunded', refundedAt: REVERSED_AT, fulfillmentStatus: 'failed_manual_review',
    }),
    digital('ord_phys_report_plain_clean', {
      fulfillmentStatus: 'complete', customerProofReleasedAt: STAMP,
    }),
    digital('ord_phys_report_plain_stuck', { storyArtifactUrl: null, fulfillmentStatus: 'not_started' }),
  ];
  const report = buildPaidOrderExceptionsReport([...unresolved, ...controls], { now: NOW });
  assert.equal(report.totalOrders, 10);
  assert.equal(report.paidOrders, 3, 'only orders whose payment state is paid are counted');
  assert.deepEqual(
    report.exceptions.map((entry) => [entry.orderId, entry.reason]),
    [
      ...unresolved.map((order) => [order.id, 'print_submission_ambiguous']),
      ['ord_phys_report_plain_stuck', 'paid_no_artifact'],
    ],
  );
});

// Digital controls

test('digital orders without physical evidence are unchanged', async () => {
  await withStore(async (dir) => {
    const id = 'ord_phys_digital';
    await persistOrder(fixture(id, {
      bookFormat: 'digital',
      shippingAddress: null,
      storyArtifactUrl: null,
      fulfillmentStatus: 'not_started',
      printSubmissionAttemptedAt: null,
      printSubmissionProofVersion: null,
    }));
    const before = await reload(dir, id);
    assert.equal(isPrintSubmissionAmbiguous(before), false);
    assert.equal(attentionOf(before).reason, 'paid_no_artifact');
    assert.equal(ambiguityChecks(before).length, 0);
    assert.deepEqual(Object.keys(toAdminOrderListItem(before)).sort(), [...ADMIN_ORDER_LIST_ITEM_KEYS].sort());
    assert.deepEqual(Object.keys(toAdminOrderDetail(before)).sort(), [...ADMIN_ORDER_DETAIL_KEYS].sort());
    assert.equal((await listRows('?opsIssue=paid_artifact')).length, 1);

    assert.equal((await reverse(before, 'full'))?.outcome, 'converged');
    const after = await reload(dir, id);
    assert.equal(incidentOf(after), null);
    assert.equal(attentionOf(after).severity, 'none');
    assert.equal(ambiguityChecks(after).length, 0);
  });
});

test('physical evidence on a digital order does not disappear', () => {
  const unresolved = fixture('ord_phys_digital_attempt', { bookFormat: 'digital', fulfillmentStatus: 'complete' });
  assertUnresolved(unresolved, 'digital attempt');
  const detail = toAdminOrderDetail(unresolved) as unknown as Row;
  assert.deepEqual(detail.physicalPrint, physicalOf(unresolved));
  assert.equal((detail.physicalPrint as Row).submission, 'unresolved');

  const known = fixture('ord_phys_digital_job', { bookFormat: 'digital', printJobId: 'synthetic-print-job' });
  assert.ok(buildOrderDiagnostics(known).checks.some((check) => check.id === 'print-job'));
  assert.equal(physicalOf(known)?.submission, 'job_known');
});
