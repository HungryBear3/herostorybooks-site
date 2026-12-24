import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { createOrderRecord, type OrderRecord } from '../src/lib/orders.ts';
import { reviewSnapshotFromOrder } from '../src/lib/page-review.ts';
import { customerOrderProgress } from '../src/lib/customer-order-progress.ts';

const require = createRequire(import.meta.url);
function load(file: string, dependencies: Record<string, unknown> = {}) {
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports: Record<string, any> = {};
  new Function('exports', 'require', code)(exports, (name: string) => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith('@/lib/')) return require(`../src/lib/${name.slice(6)}.ts`);
    return require(name);
  });
  return exports.default;
}
const Hub = load('src/app/review/[orderId]/customer-order-hub.tsx');
const Client = load('src/app/review/[orderId]/review-client.tsx', {
  './customer-order-hub': { default: Hub },
  './inline-proof-preview': { InlineProofPreview: () => null },
  './customer-proof-layout-editor': { default: () => null },
  '@/lib/analytics': { track: () => {} },
});
const base = { ...createOrderRecord({ childName: 'Synthetic', email: 'synthetic@example.invalid', bookFormat: 'digital' }, { id: 'hub-render', now: '2026-12-01T00:00:00.000Z' }), paymentStatus: 'paid' } as OrderRecord;

test('actual review client SSR displays integrated waiting, support, approved and delivery next actions', () => {
  for (const [fields, copy] of [
    [{ characterNotes: 'PRIVATE_DESCRIPTION' }, 'Waiting for your proof'],
    [{ reviewStatus: 'approved' }, 'Proof approved'],
    [{ fulfillmentStatus: 'complete' }, 'Your digital book is ready'],
    [{ refundedAt: '2026-12-01' }, 'Your order needs a status check'],
  ] as const) {
    const html = renderToStaticMarkup(createElement(Client, { initial: reviewSnapshotFromOrder({ ...base, ...fields }) }));
    assert.match(html, /Your private order hub/);
    assert.ok(html.includes(copy));
    assert.doesNotMatch(html, /PRIVATE_DESCRIPTION|synthetic@example.invalid/);
    assert.match(html, /id="proof-review"/);
    assert.doesNotMatch(html, /href="\/upgrade|href="\/status/);
  }
});
test('proof navigation is available only for a fresh review, never a missing or unknown hub state', () => {
  assert.equal(customerOrderProgress(base, true).stage, 'review');
  for (const progress of [undefined, { stage: 'future', printUpgrade: 'future' }, { stage: 'waiting', printUpgrade: 'separate_offer' }]) {
    const html = renderToStaticMarkup(Hub({ progress }));
    assert.doesNotMatch(html, /href="#proof-review"/);
    assert.doesNotMatch(html, /Sign out|logged out/i);
  }
  assert.match(renderToStaticMarkup(Hub({ progress: customerOrderProgress(base, true) })), /href="#proof-review"/);
});
test('waiting copy retains payment AND photo/description timing; exit never claims revocation', () => {
  const html = renderToStaticMarkup(Hub({ progress: { stage: 'waiting', printUpgrade: 'separate_offer' } }));
  assert.match(html, /2–3 business days after payment AND receipt of your photo or description/);
  assert.match(html, /does not revoke it or end access in other tabs/);
  assert.match(html, /separate private offer and an eligibility check/);
  assert.doesNotMatch(html, /token=|orderId=|checkout|Buy now/);
});
test('self-service regeneration is not mistaken for a pending team wording revision', () => {
  const changed = { ...base, reviewStatus: 'customer_changes_requested' as const };
  assert.equal(customerOrderProgress(changed, true).stage, 'review');
  assert.equal(customerOrderProgress(changed, false).stage, 'waiting');
  const pending = { ...changed, pageArtifacts: [{ customerReviewStatus: 'changes_requested' }] } as OrderRecord;
  assert.equal(customerOrderProgress(pending, true).stage, 'revision');
  assert.equal(customerOrderProgress(pending, false).stage, 'revision');
});
test('contradictory approval evidence is a status check, never a new approval invitation', () => {
  for (const fields of [
    { proofApprovedAt: '2026-12-01', reviewStatus: 'customer_changes_requested' },
    { printApprovedAt: '2026-12-01', reviewStatus: 'in_review' },
    { reviewStatus: 'approved', pageArtifacts: [{ customerReviewStatus: 'changes_requested' }] },
    { fulfillmentStatus: 'complete', reviewStatus: 'customer_changes_requested' },
  ]) assert.equal(customerOrderProgress({ ...base, ...fields } as OrderRecord, true).stage, 'support');
});
test('unsupported and unbound print states fail closed; canonical approval evidence is recognized', () => {
  for (const fields of [
    { status: 'cancelled' }, { status: 'future' }, { reviewStatus: 'future' },
    { status: 'shipped', bookFormat: 'classic' },
    { status: 'print_in_production', bookFormat: 'digital', printJobId: 'synthetic-job' },
    { fulfillmentStatus: 'submitting_to_print' },
  ]) assert.equal(customerOrderProgress({ ...base, ...fields } as OrderRecord, false).stage, 'support');
  assert.equal(customerOrderProgress({ ...base, fulfillmentStatus: 'proof_approved' }, false).stage, 'approved');
});
test('approval receipt confirms only the proof and offers support without promising a notification', () => {
  for (const printUpgrade of ['already_paid', 'separate_offer', 'not_available']) {
    const html = renderToStaticMarkup(Hub({ progress: { stage: 'approved', printUpgrade } }));
    const detail = html.split('</h2>')[1].split('</p>')[0];
    assert.match(detail, /Your approval is recorded/);
    assert.match(detail, /not confirmation of printing, shipping, or delivery/);
    assert.doesNotMatch(detail, /email|inbox|notification|fulfillment update/i);
    assert.match(detail, /Contact support/);
    assert.match(html, /href="mailto:support@herostorybooks.com"/);
  }
});
test('hub delivery and tracking wording never asserts a notification was sent', () => {
  for (const stage of ['delivery', 'production', 'shipped']) {
    const html = renderToStaticMarkup(Hub({ progress: { stage, printUpgrade: 'not_available' } }));
    assert.match(html, /does not confirm.*email|does not confirm.*notification/);
    assert.doesNotMatch(html, /Use the (delivery|tracking) link in your .*email|tracking follows/);
  }
});
test('paid upgrade guidance prevents duplicate checkout without promising dispatch', () => {
  const progress = customerOrderProgress({ ...base, printUpgradeStatus: 'paid' }, false);
  assert.equal(progress.printUpgrade, 'already_paid');
  const html = renderToStaticMarkup(Hub({ progress }));
  assert.match(html, /print-upgrade payment is recorded/);
  assert.match(html, /not confirmation of printing or shipping/);
  assert.match(html, /Do not pay again/);
});
test('paid upgrade guidance follows durable settlement even after format or summary changes', () => {
  for (const fields of [
    { bookFormat: 'classic', printUpgradeStatus: 'paid' },
    { bookFormat: 'premium', printUpgradeStatus: 'offered', auditEvents: [{ type: 'print_upgrade_paid' }] },
  ]) assert.equal(customerOrderProgress({ ...base, ...fields } as OrderRecord, false).printUpgrade, 'already_paid');
  assert.equal(customerOrderProgress({ ...base, printUpgradeStatus: 'paid', refundedAt: '2026-12-01' }, false).printUpgrade, 'not_available');
});
test('post-review header does not invite another approval or claim email delivery', () => {
  for (const fields of [{ reviewStatus: 'approved' }, { refundedAt: '2026-12-01' }, { fulfillmentStatus: 'complete' }]) {
    const html = renderToStaticMarkup(createElement(Client, { initial: reviewSnapshotFromOrder({ ...base, ...fields } as OrderRecord) }));
    assert.doesNotMatch(html, /approve only when the whole book feels ready|PDF that was emailed to you/);
  }
});
test('home navigation explicitly suppresses the private referrer', () => {
  assert.match(renderToStaticMarkup(Hub({})), /href="\/"[^>]*rel="noreferrer"/);
});
test('unrecognized fulfillment status must not claim ordinary queue progress', () => {
  assert.equal(customerOrderProgress({ ...base, characterNotes: 'description', fulfillmentStatus: 'future_state' as OrderRecord['fulfillmentStatus'] }, false).stage, 'support');
});
