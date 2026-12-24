import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { printUpgradeCheckoutStatusView } from '../src/lib/print-upgrade-checkout.ts';
import type { OrderRecord } from '../src/lib/orders.ts';

const require = createRequire(import.meta.url);
async function render(page: 'done' | 'cancelled', order: OrderRecord | null, sessionId = 'cs_test_synthetic_return', supportEmail = 'support@herostorybooks.com') {
  const file = `src/app/upgrade/[orderId]/${page}/page.tsx`;
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports: Record<string, any> = {};
  new Function('exports', 'require', code)(exports, (name: string) => {
    if (name === '@/lib/order-email') return { getSupportEmail: () => supportEmail };
    if (name === '@/lib/orders') return { getOrder: async () => order };
    if (name === '@/lib/print-upgrade-checkout') return { printUpgradeCheckoutStatusView };
    if (name === './pending-refresh') return { PendingPrintPaymentRefresh: () => null };
    return require(name);
  });
  return renderToStaticMarkup(await exports.default({ params: Promise.resolve({orderId:'ord_synthetic_return'}), searchParams: Promise.resolve({sessionId}) }));
}

// Only the storage transport is replaced. The actual page and status projector run.
const paid = { printCopyPurchases: [{ stripeSessionId:'cs_test_synthetic_return', targetFormat:'premium', totalCents:1827,
  customerCharge:{providerTotalCents:1733,processingCents:94,totalCents:1827} }] } as unknown as OrderRecord;

test('paid return reports the full collected total without mislabelling processing as provider cost', async () => {
  const html = await render('done', paid);
  assert.match(html, /Payment received/);
  assert.match(html, /\$18\.27/);
  assert.doesNotMatch(html, /at our cost|exactly our print provider|no markup/i);
  assert.match(html, /nothing is printed automatically/i);
});

test('expired local lock never claims proof of no charge and gives a safe reconciliation action', async () => {
  const order = { printUpgradeLock:{status:'expired',stripeSessionId:'cs_test_synthetic_return'} } as unknown as OrderRecord;
  const html = await render('done', order);
  assert.match(html, /expired/i);
  assert.doesNotMatch(html, /nothing was charged|no payment was made/i);
  assert.match(html, /do not start another checkout/i);
  assert.match(html, /mailto:support@herostorybooks.com/);
});

test('unknown payment return offers support without asking for another purchase', async () => {
  const html = await render('done', paid, 'cs_test_unmatched');
  assert.doesNotMatch(html, /Payment received|\$18\.27/);
  assert.match(html, /do not start another checkout/i);
  assert.match(html, /mailto:support@herostorybooks.com/);
});

for (const page of ['done', 'cancelled'] as const) test(`${page} return uses the configured support address`, async () => {
  const html = await render(page, null, 'cs_test_synthetic_return', 'help@example.invalid');
  assert.match(html, /href="mailto:help@example.invalid"/);
  assert.doesNotMatch(html, /support@herostorybooks.com/);
});

test('cancel return is navigation evidence only, never payment evidence', async () => {
  const html = await render('cancelled', null);
  assert.doesNotMatch(html, /nothing was charged|no payment was made|at our cost/i);
  assert.match(html, /do not start another checkout/i);
  assert.match(html, /mailto:support@herostorybooks.com/);
});
