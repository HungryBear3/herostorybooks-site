import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createOrderRecord,
  getOrder,
  persistOrder,
  type OrderRecord,
} from '../src/lib/orders.ts';
import {
  calculatePrintUpgrade,
  recordPrintUpgradePayment,
  recordPrintUpgradeSettlementConflict,
} from '../src/lib/print-upgrades.ts';

function makeDigitalOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    ...createOrderRecord(
      { childName: 'Dog City', bookFormat: 'digital', email: 'alexy@example.com' },
      { id: 'ord_dog_city_upgrade', now: '2026-07-07T12:00:00Z' },
    ),
    paymentStatus: 'paid',
    settledAmountCents: 1900,
    stripeSessionId: 'cs_original_digital',
    printUpgradeStatus: 'checkout_open',
    printUpgradeStripeSessionId: 'cs_upgrade_premium',
    printUpgradeTargetFormat: 'premium',
    printUpgradeAmountCents: 4500,
    fulfillmentStatus: 'proof_ready',
    storyArtifactUrl: 'https://example.com/proof.pdf',
    ...overrides,
  };
}

function legacyReceiptOf(order: OrderRecord | null | undefined): Record<string, unknown> | null {
  return ((order as unknown as Record<string, unknown> | null)?.legacyPrintUpgradeSettlement ?? null) as Record<string, unknown> | null;
}

async function withUpgradeStore(run: () => Promise<void>): Promise<void> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-legacy-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    await run();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.HSB_ORDER_STORE_DIR;
  }
}

const LEGACY_PAYMENT = {
  stripeSessionId: 'cs_upgrade_premium',
  amountCents: 4500,
  targetFormat: 'premium' as const,
  paidAt: '2026-07-07T13:00:00Z',
};

test('calculatePrintUpgrade: paid digital to premium charges only hardcover delta', () => {
  const order = makeDigitalOrder();
  const result = calculatePrintUpgrade(order, 'premium');

  assert.equal(result.ok, true);
  assert.equal(result.amountCents, 4500);
  assert.equal(result.sourceFormat, 'digital');
  assert.equal(result.targetFormat, 'premium');
  assert.match(result.description, /Digital proof/i);
  assert.match(result.description, /Premium hardcover/i);
});

test('calculatePrintUpgrade: uses actual settled total and fails closed without it', () => {
  const discounted = calculatePrintUpgrade(makeDigitalOrder({ settledAmountCents: 950 }), 'premium');
  const free = calculatePrintUpgrade(makeDigitalOrder({ settledAmountCents: 0 }), 'premium');
  assert.equal(discounted.ok === true && discounted.amountCents, 5450);
  assert.equal(free.ok === true && free.amountCents, 6400);
  assert.deepEqual(calculatePrintUpgrade(makeDigitalOrder({ settledAmountCents: null }), 'premium'), {
    ok: false,
    status: 409,
    error: 'original_settled_amount_unknown',
  });
});

test('calculatePrintUpgrade: refuses unpaid, already-print, and non-upgrade targets', () => {
  assert.deepEqual(calculatePrintUpgrade(makeDigitalOrder({ paymentStatus: 'pending' }), 'premium'), {
    ok: false,
    status: 409,
    error: 'original_order_not_paid',
  });
  assert.deepEqual(calculatePrintUpgrade(makeDigitalOrder({ bookFormat: 'classic', formatLabel: 'Classic softcover', priceCents: 3900 }), 'premium'), {
    ok: false,
    status: 409,
    error: 'already_print_order',
  });
  assert.deepEqual(calculatePrintUpgrade(makeDigitalOrder(), 'digital'), {
    ok: false,
    status: 400,
    error: 'target_must_be_print_format',
  });
});

test('recordPrintUpgradePayment: records upgrade payment without starting fulfillment or print submission', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;

  try {
    await persistOrder(makeDigitalOrder());

    const updated = await recordPrintUpgradePayment('ord_dog_city_upgrade', {
      stripeSessionId: 'cs_upgrade_premium',
      amountCents: 4500,
      targetFormat: 'premium',
      printProvider: 'rpi',
      shippingAddress: {
        line1: '123 Dog City Ave',
        line2: null,
        city: 'Chicago',
        state: 'IL',
        zip: '60601',
        country: 'US',
      },
      paidAt: '2026-07-07T13:00:00Z',
    });

    assert.ok(updated);
    // A print purchase is a receipt beside the order, never a rewrite of it.
    const original = makeDigitalOrder();
    for (const field of [
      'bookFormat', 'formatLabel', 'priceCents', 'deliveryExpectation', 'settledAmountCents', 'stripeSessionId',
      'shippingAddress', 'storyArtifactUrl', 'paymentStatus',
    ] as const) assert.deepEqual(updated![field], original[field], field);
    for (const field of ['proofVersion', 'proofApprovedAt', 'proofReviewedVersion', 'proofSourceFingerprint'] as const) {
      assert.equal(updated![field] ?? null, null, field);
    }
    const receipt = legacyReceiptOf(updated)!;
    assert.ok(receipt, 'separate settlement receipt');
    assert.equal(receipt.model, 'retail_delta');
    assert.equal(receipt.stripeSessionId, 'cs_upgrade_premium');
    assert.equal(receipt.sourceFormat, 'digital');
    assert.equal(receipt.targetFormat, 'premium');
    assert.equal(receipt.targetListPriceCents, 6400);
    assert.equal(receipt.originalSettledAmountCents, 1900);
    assert.equal(receipt.deltaCents, 4500);
    assert.equal(receipt.shippingCents, 0);
    assert.equal(receipt.taxCents, 0);
    assert.equal(receipt.totalCents, 4500);
    assert.equal(receipt.printStatus, 'awaiting_files');
    assert.equal(receipt.printJobId, null);
    assert.equal(updated!.printUpgradeStatus, 'paid');
    assert.equal(updated!.printUpgradeSourceFormat, 'digital');
    assert.equal(updated!.printUpgradeTargetFormat, 'premium');
    assert.equal(updated!.printUpgradeAmountCents, 4500);
    assert.equal(updated!.printUpgradeStripeSessionId, 'cs_upgrade_premium');
    assert.equal(updated!.printUpgradePrintProvider, 'rpi');
    assert.equal((receipt.shippingAddress as { line1: string }).line1, '123 Dog City Ave');
    assert.equal(JSON.stringify(updated!.auditEvents).includes('Dog City Ave'), false, 'no address in the audit trail');
    assert.equal(updated!.fulfillmentStatus, 'proof_ready');
    assert.equal(updated!.printJobId ?? null, null);
    assert.equal(updated!.printJobStatus ?? null, null);

    const reloaded = await getOrder('ord_dog_city_upgrade');
    assert.equal(reloaded?.printUpgradeStatus, 'paid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.HSB_ORDER_STORE_DIR;
  }
});

test('recordPrintUpgradePayment: the same session is a no-op replay even after the upgrade status moved on', async () => {
  await withUpgradeStore(async () => {
    await persistOrder(makeDigitalOrder());
    await recordPrintUpgradePayment('ord_dog_city_upgrade', LEGACY_PAYMENT);
    const settled = (await getOrder('ord_dog_city_upgrade'))!;
    await persistOrder({
      ...settled,
      printUpgradeStatus: 'offered',
      printUpgradeStripeSessionId: null,
      printUpgradeTargetFormat: null,
      printUpgradeAmountCents: null,
    });
    const moved = (await getOrder('ord_dog_city_upgrade'))!;
    const replay = await recordPrintUpgradePayment('ord_dog_city_upgrade', { ...LEGACY_PAYMENT, paidAt: '2026-07-08T13:00:00Z' });
    assert.ok(replay);
    const after = (await getOrder('ord_dog_city_upgrade'))!;
    assert.deepEqual(after, moved, 'replay writes nothing');
    assert.equal(legacyReceiptOf(after)?.paidAt, LEGACY_PAYMENT.paidAt);
    assert.equal((after.auditEvents ?? []).filter((event) => event.type === 'print_upgrade_paid').length, 1);
    // The durable receipt, not the mutable status, blocks a second upgrade.
    assert.deepEqual(calculatePrintUpgrade(after, 'premium'), { ok: false, status: 409, error: 'print_upgrade_already_paid' });
    assert.deepEqual(calculatePrintUpgrade({ ...after, auditEvents: [] }, 'premium'), { ok: false, status: 409, error: 'print_upgrade_already_paid' });
    // Same session with different money is not a replay.
    await assert.rejects(
      recordPrintUpgradePayment('ord_dog_city_upgrade', { ...LEGACY_PAYMENT, amountCents: 4400 }),
      /settled_session_facts_contradiction/,
    );
    assert.deepEqual(await getOrder('ord_dog_city_upgrade'), moved);
  });
});

test('recordPrintUpgradePayment: separately itemized shipping and tax are stored beside the delta', async () => {
  await withUpgradeStore(async () => {
    await persistOrder(makeDigitalOrder());
    const input = { ...LEGACY_PAYMENT, shippingCents: 500, taxCents: 300, totalCents: 5300, paymentIntentId: 'pi_upgrade' };
    await recordPrintUpgradePayment('ord_dog_city_upgrade', input);
    const stored = (await getOrder('ord_dog_city_upgrade'))!;
    const receipt = legacyReceiptOf(stored);
    assert.ok(receipt);
    assert.deepEqual(
      [receipt.deltaCents, receipt.shippingCents, receipt.taxCents, receipt.totalCents, receipt.paymentIntentId],
      [4500, 500, 300, 5300, 'pi_upgrade'],
    );
    assert.equal(stored.settledAmountCents, 1900);
    assert.equal(stored.priceCents, 1900);
  });
});

test('recordPrintUpgradePayment: refunded, disposed, unknown-settlement and non-adding facts are refused with nothing written', async () => {
  await withUpgradeStore(async () => {
    const cases: Array<[string, Partial<OrderRecord>, Record<string, number>]> = [
      ['refund claim', { refundClaimId: 'claim_1' }, {}],
      ['refunded at', { refundedAt: '2026-07-07T12:30:00Z' }, {}],
      ['refund id', { stripeRefundId: 're_1' }, {}],
      ['disposition', { internalDisposition: 'abandoned_internal_test' }, {}],
      ['unknown original settlement', { settledAmountCents: null }, {}],
      ['stored amount is not the current delta', { settledAmountCents: 1800 }, {}],
      ['discounted total', {}, { totalCents: 4000 }],
      ['total does not add up', {}, { shippingCents: 500, taxCents: 300, totalCents: 5301 }],
      ['negative tax', {}, { shippingCents: 100, taxCents: -100, totalCents: 4500 }],
      ['fractional shipping', {}, { shippingCents: 0.5, totalCents: 4500.5 }],
    ];
    for (const [label, overrides, facts] of cases) {
      await persistOrder(makeDigitalOrder(overrides));
      const before = await getOrder('ord_dog_city_upgrade');
      await assert.rejects(
        recordPrintUpgradePayment('ord_dog_city_upgrade', { ...LEGACY_PAYMENT, ...facts }),
        /print upgrade refused/,
        label,
      );
      assert.deepEqual(await getOrder('ord_dog_city_upgrade'), before, label);
    }
  });
});

test('recordPrintUpgradePayment refuses a different session inside the transaction', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-binding-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    await persistOrder(makeDigitalOrder());
    await assert.rejects(
      recordPrintUpgradePayment('ord_dog_city_upgrade', {
        stripeSessionId: 'cs_different',
        amountCents: 4500,
        targetFormat: 'premium',
      }),
      /durable_upgrade_contract_mismatch/,
    );
    const reloaded = await getOrder('ord_dog_city_upgrade');
    assert.equal(reloaded?.bookFormat, 'digital');
    assert.equal(reloaded?.printUpgradeStatus, 'checkout_open');
    assert.equal(reloaded?.printUpgradeStripeSessionId, 'cs_upgrade_premium');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.HSB_ORDER_STORE_DIR;
  }
});

test('recordPrintUpgradePayment refuses same-session target or amount drift', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-contract-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    await persistOrder(makeDigitalOrder());
    for (const input of [
      { stripeSessionId: 'cs_upgrade_premium', amountCents: 2000, targetFormat: 'premium' as const },
      { stripeSessionId: 'cs_upgrade_premium', amountCents: 4500, targetFormat: 'classic' as const },
    ]) {
      await assert.rejects(
        recordPrintUpgradePayment('ord_dog_city_upgrade', input),
        /durable_upgrade_contract_mismatch/,
      );
    }
    const reloaded = await getOrder('ord_dog_city_upgrade');
    assert.equal(reloaded?.bookFormat, 'digital');
    assert.equal(reloaded?.printUpgradeStatus, 'checkout_open');
    assert.equal(reloaded?.printUpgradeTargetFormat, 'premium');
    assert.equal(reloaded?.printUpgradeAmountCents, 4500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.HSB_ORDER_STORE_DIR;
  }
});

test('settled upgrade conflict is durably idempotent by incoming session', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsb-upgrade-conflict-'));
  process.env.HSB_ORDER_STORE_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    await persistOrder(makeDigitalOrder());
    const input = {
      stripeSessionId: 'cs_legacy_discount_delta',
      targetFormat: 'premium' as const,
      amountSubtotalCents: 4500,
      amountTotalCents: 4500,
      reason: 'settlement_facts_mismatch',
    };
    await recordPrintUpgradeSettlementConflict('ord_dog_city_upgrade', input);
    await recordPrintUpgradeSettlementConflict('ord_dog_city_upgrade', input);
    const reloaded = await getOrder('ord_dog_city_upgrade');
    const events = reloaded?.auditEvents?.filter((event) =>
      event.type === 'print_upgrade_settlement_conflict'
      && event.meta?.stripeSessionId === input.stripeSessionId,
    );
    assert.equal(events?.length, 1);
    assert.equal(events?.[0]?.meta?.amountTotalCents, 4500);
    assert.equal(reloaded?.bookFormat, 'digital');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.HSB_ORDER_STORE_DIR;
  }
});

test('admin print-upgrade route: remains preview-only and retires checkout creation', () => {
  const src = readFileSync('src/app/api/admin/orders/[orderId]/print-upgrade/route.ts', 'utf8');

  assert.match(src, /isAdminAuthedFromRequest\(request\)/);
  assert.match(src, /body\.createCheckout === true && body\.confirmCreateCheckout === true/);
  assert.match(src, /dryRun: true/);
  assert.match(src, /No Stripe Checkout Session, email, print job, or provider action was created/);
  assert.match(src, /print_upgrade_checkout_retired/);
  assert.match(src, /status:\s*410/);
  assert.doesNotMatch(src, /new Stripe|checkout\.sessions\.create|scheduleFulfillmentKickoff|triggerFulfillment|submitPrintJob/);
});

test('stripe webhook route: print upgrade sessions record payment but do not kick off fulfillment', () => {
  const src = readFileSync('src/app/api/webhooks/stripe/route.ts', 'utf8');

  assert.match(src, /kind\s*===\s*'print_upgrade'/);
  assert.match(src, /upgradeOrder\.printUpgradeStripeSessionId !== session\.id/);
  assert.match(src, /recordPrintUpgradeSettlementConflict/);
  assert.match(src, /recordPrintUpgradePayment/);
  const upgradeBranch = src.slice(src.indexOf("kind === 'print_upgrade'"), src.indexOf('const orderId', src.indexOf("kind === 'print_upgrade'")));
  assert.doesNotMatch(upgradeBranch, /scheduleFulfillmentKickoff|sendOrderConfirmationEmail|updateOrderPayment/);
});
