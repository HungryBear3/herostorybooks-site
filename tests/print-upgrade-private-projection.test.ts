import assert from 'node:assert/strict';
import test from 'node:test';
import { toAdminOrderDetail, toAdminOrderListItem } from '../src/lib/admin-order-dto.ts';
import { printUpgradeCheckoutStatusView } from '../src/lib/print-upgrade-checkout.ts';
import type { OrderRecord } from '../src/lib/orders.ts';

// Characterization of existing closed projections, not proof of private storage.
// No real order, provider, customer, or network is involved.
const marker = 'SYNTHETIC_PRIVATE_BILL_ADDRESS';
const order = {
  id: 'ord_synthetic_projection', childName: 'Synthetic', email: 'fixture@example.invalid',
  createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z',
  status: 'pending', paymentStatus: 'pending', bookFormat: 'digital', formatLabel: 'Digital',
  printUpgradeQuotes: [{ customerBill: { quote: { shippingAddress: { line1: marker } } } }],
  printUpgradeLock: { status: 'expired', stripeSessionId: 'cs_synthetic_projection',
    customerPricing: { bill: { quote: { shippingAddress: { line1: marker } } } } },
} as unknown as OrderRecord;

for (const [name, project] of [
  ['admin list', toAdminOrderListItem], ['admin detail', toAdminOrderDetail],
  ['payment return', (value: OrderRecord) => printUpgradeCheckoutStatusView(value, 'cs_synthetic_projection')],
] as const) test(`print upgrade private billing payload is absent from ${name}`, () => {
  const before = JSON.stringify(order);
  const view = project(order);
  assert.doesNotMatch(JSON.stringify(view), /SYNTHETIC_PRIVATE_BILL_ADDRESS|customerPricing|customerBill|shippingAddress|printUpgradeQuotes|printUpgradeLock/);
  assert.equal(JSON.stringify(order), before);
});
