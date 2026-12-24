import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOrderRecord, type OrderRecord } from '../src/lib/orders.ts';
import { reviewSnapshotFromOrder, hasReviewAccess } from '../src/lib/page-review.ts';

function order(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return { ...createOrderRecord({ childName: 'Synthetic', email: 'synthetic@example.invalid', bookFormat: 'digital' }, { id: 'hub-synthetic', now: '2026-12-01T00:00:00.000Z' }), paymentStatus: 'paid', ...overrides };
}
function hub(overrides: Partial<OrderRecord> = {}) {
  return (reviewSnapshotFromOrder(order(overrides)) as unknown as { customerProgress?: { stage: string; printUpgrade: string } }).customerProgress;
}

test('authorized snapshot adds a closed next-action projection without raw intake or financial data', () => {
  const progress = hub({ characterNotes: 'PRIVATE DESCRIPTION', email: 'private@example.invalid', photoBlobUrl: 'https://private.invalid/photo', proofApprovalToken: 'PRIVATE TOKEN' });
  assert.deepEqual(progress, { stage: 'waiting', printUpgrade: 'separate_offer' });
  assert.doesNotMatch(JSON.stringify(progress), /PRIVATE|private|https/);
});
for (const [name, input, expected] of [
  ['missing intake', {}, 'details'],
  ['waiting proof', { characterNotes: 'description' }, 'waiting'],
  ['self-service revision pending proof', { reviewStatus: 'customer_changes_requested' }, 'waiting'],
  ['approved', { reviewStatus: 'approved' }, 'approved'],
  ['digital delivery', { fulfillmentStatus: 'complete', reviewStatus: 'approved' }, 'delivery'],
  ['print production', { bookFormat: 'classic', status: 'print_in_production', printJobId: 'synthetic-job' }, 'production'],
  ['shipped', { bookFormat: 'classic', status: 'shipped', printJobId: 'synthetic-job' }, 'shipped'],
  ['ambiguous print', { printSubmissionAttemptedAt: '2026-12-01', reviewStatus: 'approved' }, 'support'],
  ['refund', { refundedAt: '2026-12-01', fulfillmentStatus: 'complete' }, 'support'],
  ['unpaid', { paymentStatus: 'pending' }, 'support'],
  ['failure', { fulfillmentStatus: 'failed_manual_review' }, 'support'],
] as const) {
  test(`hub next action: ${name}`, () => assert.equal(hub(input as Partial<OrderRecord>)?.stage, expected));
}
test('print upgrade guidance fails closed for print, refunded and already paid upgrades', () => {
  for (const input of [{ bookFormat: 'classic' }, { refundedAt: '2026-12-01' }, { paymentStatus: 'pending' }]) {
    assert.equal(hub(input as Partial<OrderRecord>)?.printUpgrade, 'not_available');
  }
});
test('hub does not grant access by order id or email', () => {
  assert.equal(hasReviewAccess(order()), false);
  assert.equal(hasReviewAccess(order({ proofApprovalToken: 'valid-synthetic' }), { reviewToken: 'wrong-synthetic' }), false);
});
test('real review client mounts the hub ahead of the existing proof controls', () => {
  const source = readFileSync(new URL('../src/app/review/[orderId]/review-client.tsx', import.meta.url), 'utf8');
  assert.match(source, /<CustomerOrderHub progress=\{snapshot.customerProgress\}/);
  assert.match(source, /id="proof-review"/);
  const route = readFileSync(new URL('../src/app/review/[orderId]/page.tsx', import.meta.url), 'utf8');
  assert.ok(route.indexOf('if (!snapshot) notFound()') < route.indexOf('<ReviewClient'));
});
