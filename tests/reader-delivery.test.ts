import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrderRecord } from '../src/lib/orders.ts';
import { deliveryAt, followup } from '../src/lib/reader-delivery.ts';

const DAY = 86_400_000;
const start = Date.parse('2026-12-01T00:00:00.000Z');
const now = start + 10 * DAY;
function order(patch: Partial<OrderRecord> = {}): OrderRecord {
  // Synthetic projection only: the resolver must never load an order store.
  return { id: 'synthetic-reader', bookFormat: 'digital', paymentStatus: 'paid',
    stripeSessionId: 'cs_live_synthetic', createdAt: new Date(start).toISOString(),
    paidAt: new Date(start).toISOString(), status: 'preview_ready',
    ...patch } as OrderRecord;
}
const delivered = start + DAY;

test('no existing order status proves final delivery or its timestamp', () => {
  for (const patch of [
    {}, { fulfillmentStatus: 'complete' }, { fulfillmentStatus: 'proof_ready' },
    { customerProofReleasedAt: new Date(delivered).toISOString() },
    { proofApprovedAt: new Date(delivered).toISOString() },
    { status: 'shipped', shippedAt: new Date(delivered).toISOString() },
    { printJobStatus: 'DELIVERED', updatedAt: new Date(delivered).toISOString() },
    { printJobStatus: 'delivered', updatedAt: new Date(delivered).toISOString() },
  ] as Partial<OrderRecord>[]) assert.equal(deliveryAt(order(patch), now), null);
  // Undeclared/ad hoc fields cannot become authoritative evidence.
  assert.equal(deliveryAt(order({ digitalDeliveredAt: delivered } as Partial<OrderRecord>), now), null);
});

test('owner-confirmed final digital delivery is explicit and bounded', () => {
  assert.equal(deliveryAt(order(), now, { digital: delivered }), delivered);
  assert.equal(deliveryAt(order(), now, { physical: delivered }), null);
  for (const digital of [NaN, Infinity, -1, 0, start - 1, now + 1, delivered + 0.5]) {
    assert.equal(deliveryAt(order(), now, { digital }), null);
  }
  assert.equal(deliveryAt(order(), NaN, { digital: delivered }), null);
  assert.equal(deliveryAt(order({ paidAt: 'invalid' }), now, { digital: delivered }), null);
});

test('print checkout includes PDF: both confirmed formats, latest completion wins', () => {
  for (const bookFormat of ['classic', 'premium'] as const) {
    assert.equal(deliveryAt(order({ bookFormat }), now, { physical: delivered }), null);
    assert.equal(deliveryAt(order({ bookFormat }), now, { digital: delivered }), null);
    assert.equal(deliveryAt(order({ bookFormat }), now,
      { digital: delivered, physical: delivered + DAY }), delivered + DAY);
  }
});

test('paid print upgrades and separate print copies cannot be treated as digital-only', () => {
  for (const patch of [
    { printUpgradeStatus: 'paid', printUpgradeTargetFormat: 'classic', printUpgradePaidAt: new Date(delivered).toISOString() },
    { printCopyPurchases: [{ version: 1, targetFormat: 'premium', paidAt: new Date(delivered).toISOString(), stripeSessionId: 'cs_live_copy' }] },
  ] as Partial<OrderRecord>[]) {
    assert.equal(deliveryAt(order(patch), now, { digital: delivered }), null);
    assert.equal(deliveryAt(order(patch), now, { digital: delivered, physical: delivered + DAY }), delivered + DAY);
  }
});

test('payment, test, refund and uncertainty gates cannot be overridden', () => {
  for (const patch of [
    { paymentStatus: 'pending' }, { paymentStatus: 'refunded' }, { paymentStatus: 'partially_refunded' },
    { stripeSessionId: 'cs_test_synthetic' }, { stripeSessionId: null },
    { internalDisposition: 'abandoned_internal_test' },
    { refundedAt: new Date(delivered).toISOString() }, { stripeRefundId: 're_synthetic' },
    { stripeRefundedAmountCents: 1 }, { stripeRefundedAmountCents: NaN },
    { refundClaimId: 'uncertain' }, { refundClaimAt: new Date(delivered).toISOString() },
    { manualInterventionRequired: true }, { qaBlockedReason: 'unresolved' },
    { fulfillmentStatus: 'failed_manual_review' }, { emailResendClaimId: 'uncertain' },
    { bookFormat: 'unknown' }, { printUpgradeStatus: 'paid' },
    { printUpgradeStripeSessionId: 'cs_test_upgrade' },
    { auditEvents: [{ type: 'payment_settlement_conflict', at: new Date(start).toISOString() }] },
  ] as Partial<OrderRecord>[]) {
    assert.equal(deliveryAt(order(patch), now, { digital: delivered, physical: delivered }), null, JSON.stringify(patch));
  }
});

test('resolver does not mutate inputs and rejects malformed purchase chronology', () => {
  const snapshot = Object.freeze(order());
  const confirmed = Object.freeze({ digital: delivered });
  assert.equal(deliveryAt(snapshot, now, confirmed), delivered);
  assert.equal(deliveryAt(order({ paidAt: null }), now, confirmed), delivered);
  for (const patch of [
    { createdAt: 'invalid' }, { paidAt: new Date(now + DAY).toISOString() },
    { paidAt: new Date(start - DAY).toISOString() },
    { printCopyPurchases: [{ version: 1, targetFormat: 'classic', paidAt: new Date(delivered).toISOString(), stripeSessionId: 'cs_test_copy' }] },
    { printUpgradeStatus: 'paid', printUpgradeTargetFormat: 'premium', printUpgradePaidAt: new Date(now + DAY).toISOString() },
  ] as Partial<OrderRecord>[]) {
    assert.equal(deliveryAt(order(patch), now, { digital: delivered, physical: delivered }), null);
  }
});

function input(patch: Partial<Parameters<typeof followup>[0]> = {}): Parameters<typeof followup>[0] {
  return { delivery: delivered, now: delivered + 3 * DAY, anchor: start,
    recent: false, contact: true, suppressed: false, reviewed: false,
    invited: null, reminded: false, ...patch };
}

test('invite starts exactly three days after final delivery', () => {
  assert.equal(followup(input({ now: delivered + 3 * DAY - 1 })), null);
  assert.equal(followup(input()), 'invite');
  assert.equal(followup(input({ now: delivered + 30 * DAY - 1 })), 'invite');
  assert.equal(followup(input({ now: delivered + 30 * DAY })), null);
  assert.equal(followup(input({ now: delivered + 30 * DAY + 1 })), null);
});

test('one reminder starts seven days after the actual invitation', () => {
  const invited = delivered + 3 * DAY;
  assert.equal(followup(input({ invited, now: invited + 7 * DAY - 1 })), null);
  assert.equal(followup(input({ invited, now: invited + 7 * DAY })), 'reminder');
  assert.equal(followup(input({ invited, now: invited + 7 * DAY, reminded: true })), null);
  assert.equal(followup(input({ invited: delivered - 1, now })), null);
});

test('historical delivery needs explicit recent-cohort approval and 30-day limit', () => {
  const anchor = delivered + DAY;
  assert.equal(followup(input({ anchor })), null);
  assert.equal(followup(input({ anchor, recent: true })), 'invite');
  assert.equal(followup(input({ anchor, recent: true, now: delivered + 31 * DAY })), null);
  assert.equal(followup(input({ anchor: delivered })), 'invite');
});

test('followup is fail closed for contact, suppression, reviews and invalid clocks', () => {
  for (const patch of [
    { delivery: null }, { contact: false }, { suppressed: true }, { reviewed: true },
    { reminded: true }, { now: NaN }, { delivery: Infinity }, { anchor: NaN },
    { anchor: now + DAY }, { invited: now + DAY }, { invited: NaN },
    { delivery: -1 }, { contact: undefined },
  ]) assert.equal(followup(input(patch)), null);
});
