/**
 * Post-payment page contract (/upgrade/[orderId]/done), rendered for real.
 *
 * The actual page, pending component and status projector run. Only the storage
 * read, the support address and the client router are replaced. Every record is
 * synthetic and test-only; no provider, database, PDF or network is touched.
 *
 * Assertions check what the copy commits us to, not its exact prose. This copy
 * is a requirement on the print flow; it does not activate or authorize one.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { OrderRecord } from '../src/lib/orders.ts';
import { printUpgradeCheckoutStatusView } from '../src/lib/print-upgrade-checkout.ts';

const require = createRequire(import.meta.url);
const DONE_DIR = 'src/app/upgrade/[orderId]/done';
const ORDER_ID = 'ord_synthetic_done';
const SESSION_ID = 'cs_test_synthetic_done';
const SUPPORT_EMAIL = 'help@example.invalid';

function loadModule(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports: Record<string, any> = {};
  new Function('exports', 'require', code)(exports, (name: string) => (name in mocks ? mocks[name] : require(name)));
  return exports;
}

interface RenderOptions {
  read?: () => Promise<OrderRecord | null>;
  /** null renders the page with no sessionId parameter. */
  sessionId?: string | null;
  orderId?: string;
}

async function renderDone(options: RenderOptions = {}) {
  const orderId = options.orderId ?? ORDER_ID;
  const sessionId = options.sessionId === undefined ? SESSION_ID : options.sessionId;
  const reads: string[] = [];
  const pending = loadModule(`${DONE_DIR}/pending-refresh.tsx`, {
    'next/navigation': { useRouter: () => ({ refresh: () => undefined }) },
  });
  const page = loadModule(`${DONE_DIR}/page.tsx`, {
    '@/lib/order-email': { getSupportEmail: () => SUPPORT_EMAIL },
    '@/lib/orders': {
      getOrder: async (id: string) => {
        reads.push(id);
        return options.read ? options.read() : null;
      },
    },
    '@/lib/print-upgrade-checkout': { printUpgradeCheckoutStatusView },
    './pending-refresh': pending,
  });
  const html = renderToStaticMarkup(await page.default({
    params: Promise.resolve({ orderId }),
    searchParams: Promise.resolve(sessionId === null ? {} : { sessionId }),
  }));
  return { html, text: visibleText(html), reads };
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replaceAll('\u2019', "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** At least one sentence must satisfy every pattern. */
function assertSentence(text: string, patterns: RegExp[], requirement: string) {
  const found = text.split(/[.!?]\s+/).some((sentence) => patterns.every((pattern) => pattern.test(sentence)));
  assert.ok(found, `${requirement}\nRendered text: ${text}`);
}

function receipt(targetFormat: 'premium' | 'classic', providerTotalCents: number, processingCents: number, stripeSessionId = SESSION_ID) {
  const totalCents = providerTotalCents + processingCents;
  return {
    stripeSessionId,
    targetFormat,
    totalCents,
    customerCharge: { providerTotalCents, processingCents, totalCents },
    shippingAddress: { name: 'Synthetic Recipient', line1: '1 Synthetic Way' },
    printStatus: 'awaiting_files',
    printJobId: null,
  };
}

function syntheticOrder(fields: Record<string, unknown>): OrderRecord {
  return {
    id: ORDER_ID,
    childName: 'Synthetic Child',
    email: 'buyer@example.invalid',
    ...fields,
  } as unknown as OrderRecord;
}

function lockedOrder(status: string, expiresInMs: number, fields: Record<string, unknown> = {}): OrderRecord {
  return syntheticOrder({
    printUpgradeLock: {
      status,
      stripeSessionId: SESSION_ID,
      targetFormat: 'premium',
      totalCents: 2108,
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    },
    ...fields,
  });
}

const HALF_HOUR_MS = 30 * 60 * 1000;

const paidCases = [
  {
    label: 'premium',
    order: syntheticOrder({ printCopyPurchases: [receipt('premium', 1733, 94)] }),
    formatName: 'hardcover',
    otherFormat: 'softcover',
    total: '$18.27',
    components: ['$17.33', '$0.94'],
  },
  {
    label: 'softcover',
    order: syntheticOrder({ printCopyPurchases: [receipt('classic', 1174, 67)] }),
    formatName: 'softcover',
    otherFormat: 'hardcover',
    total: '$12.41',
    components: ['$11.74', '$0.67'],
  },
];

for (const paid of paidCases) {
  const render = () => renderDone({ read: async () => paid.order });

  test(`paid ${paid.label}: reports the exact collected total and the chosen format only`, async () => {
    const { text, reads } = await render();
    assert.deepEqual(reads, [ORDER_ID]);
    assert.match(text, /payment received/i);
    assertSentence(text, [/received/i, new RegExp(paid.formatName, 'i')], 'the receipt names the chosen format');
    assert.ok(text.includes(paid.total), `shows ${paid.total}`);
    for (const component of paid.components) assert.ok(!text.includes(component), `does not present ${component} as the total`);
    assert.ok(!text.toLowerCase().includes(paid.otherFormat), `does not mention ${paid.otherFormat}`);
    assert.doesNotMatch(text, /Synthetic (Child|Recipient|Way)|buyer@example/);
  });

  test(`paid ${paid.label}: files are prepared by hand for the chosen format and nothing prints automatically`, async () => {
    const { text } = await render();
    assertSentence(text, [/prepare/i, /print files/i, new RegExp(paid.formatName, 'i')], 'print files are prepared for the chosen format');
    assert.match(text, /by hand|manually/i);
    assert.match(text, /nothing is printed automatically/i);
  });

  test(`paid ${paid.label}: the buyer must approve the complete final interior before printing`, async () => {
    const { text } = await render();
    assertSentence(
      text,
      [/complete final interior/i, /\byou(r)?\b/i, /approv/i, /before/i, /print/i],
      'the buyer approves the complete final interior before printing',
    );
  });

  test(`paid ${paid.label}: printed additions are disclosed and not approved by source approval or payment`, async () => {
    const { text } = await render();
    assertSentence(text, [/\bmay\b/i, /includ/i, /\badded\b|\badditions?\b|\badditional\b/i, /print/i], 'the interior may include printed additions');
    assertSentence(
      text,
      [/\b(pay|paying|paid|payment)\b/i, /\b(book|story|source)\b/i, /\b(does|do) not approve\b/i, /\badded\b|\badditions?\b|\badditional\b/i],
      'neither the earlier approval nor payment approves added content',
    );
  });

  test(`paid ${paid.label}: print readiness and release stay distinct from buyer approval`, async () => {
    const { text } = await render();
    assertSentence(
      text,
      [/approv/i, /print/i, /\bseparate(ly)?\b|\bdoes not\b.*\b(release|start|begin|send)\b/i],
      'buyer approval alone does not release the book to print',
    );
  });

  test(`paid ${paid.label}: promises no notification, channel, timing or approval workflow`, async () => {
    const { html, text } = await render();
    assert.doesNotMatch(text, /\be-?mails?\b|\bnotif|\btext message|\bsms\b/i, 'no message is promised');
    assert.doesNotMatch(text, /\bprint proof\b/i, 'no proof delivery is promised');
    assert.doesNotMatch(text, /\bship(s|ped|ping|ment)?\b|\btracking\b/i, 'no shipping update is promised');
    assert.doesNotMatch(text, /\bwe(?:'ll| will) (?:send|contact|tell|let you know|reach out|share)\b/i);
    assert.doesNotMatch(text, /\byou(?:'ll| will) (?:get|receive|hear|see|be (?:asked|sent|told|contacted))\b/i);
    assert.doesNotMatch(text, /\b(?:hours?|days?|weeks?|soon|shortly)\b/i, 'no timing is promised');
    assert.doesNotMatch(text, /\b(?:reply|click|button|link|portal)\b/i, 'no approval channel is described');
    assert.doesNotMatch(html, /<(?:a|button|form|input)\b/i, 'no approval control is rendered');
  });
}

test('paid receipt is selected by the returned Session, not by position', async () => {
  const order = syntheticOrder({
    printCopyPurchases: [receipt('classic', 1174, 67, 'cs_test_synthetic_earlier'), receipt('premium', 1733, 94)],
  });
  const { text } = await renderDone({ read: async () => order });
  assert.ok(text.includes('$18.27'));
  assert.ok(!text.includes('$12.41'));
  assert.doesNotMatch(text, /softcover/i);
});

test('paid lock without a receipt reports the settled amount', async () => {
  const order = lockedOrder('paid', HALF_HOUR_MS, {
    printUpgradeStatus: 'paid',
    printUpgradeStripeSessionId: SESSION_ID,
    printUpgradeAmountCents: 2108,
  });
  const { text } = await renderDone({ read: async () => order });
  assert.match(text, /payment received/i);
  assert.ok(text.includes('$21.08'));
  assert.match(text, /hardcover/i);
});

function assertNoPaidClaims(text: string) {
  assert.doesNotMatch(text, /payment received|we received a total/i);
  assert.doesNotMatch(text, /\$\d/, 'no amount without a settled record');
  assert.doesNotMatch(text, /print files|final interior/i, 'no post-payment preparation copy');
  assert.doesNotMatch(text, /nothing was charged|no payment was made|(?:was|were) not charged/i, 'no proof of non-payment is claimed');
}

function assertSupportPath(html: string, text: string) {
  assert.match(text, /do not start another checkout/i);
  assert.ok(html.includes(`mailto:${SUPPORT_EMAIL}`), 'links the configured support address');
}

test('pending Session stays uncertain and warns against a second checkout', async () => {
  const { text } = await renderDone({ read: async () => lockedOrder('open', HALF_HOUR_MS) });
  assertNoPaidClaims(text);
  assert.match(text, /confirming your order/i);
  assert.match(text, /may already have gone through/i);
  assert.match(text, /don't start another checkout/i);
});

for (const [label, order] of [
  ['a recorded expiry', lockedOrder('expired', -HALF_HOUR_MS)],
  ['an open lock past its Session TTL', lockedOrder('open', -HALF_HOUR_MS)],
] as Array<[string, OrderRecord]>) {
  test(`expired by ${label}: claims no payment outcome and offers support`, async () => {
    const { html, text } = await renderDone({ read: async () => order });
    assert.match(text, /expired/i);
    assert.match(text, /does not confirm whether a payment went through/i);
    assertNoPaidClaims(text);
    assertSupportPath(html, text);
  });
}

for (const [label, read, sessionId] of [
  ['an unmatched Session', async () => paidCases[0].order, 'cs_test_synthetic_unmatched'],
  ['a paid lock the order does not corroborate', async () => lockedOrder('paid', HALF_HOUR_MS), SESSION_ID],
  ['a missing order', async () => null, SESSION_ID],
  ['a storage read error', async () => { throw new Error('synthetic storage failure'); }, SESSION_ID],
] as Array<[string, () => Promise<OrderRecord | null>, string]>) {
  test(`unknown for ${label}: discloses nothing and offers support`, async () => {
    const { html, text, reads } = await renderDone({ read, sessionId });
    assert.deepEqual(reads, [ORDER_ID]);
    assert.match(text, /could not match this payment page/i);
    assert.doesNotMatch(text, /synthetic storage failure/);
    assertNoPaidClaims(text);
    assertSupportPath(html, text);
  });
}

for (const [label, sessionId] of [
  ['absent', null],
  ['blank', '   '],
  ['not a Checkout Session id', 'pi_synthetic_done'],
  ['overlong', `cs_${'a'.repeat(254)}`],
] as Array<[string, string | null]>) {
  test(`session id ${label}: never reads the order and stays unknown`, async () => {
    const { html, text, reads } = await renderDone({ read: async () => paidCases[0].order, sessionId });
    assert.deepEqual(reads, []);
    assert.match(text, /could not match this payment page/i);
    assertNoPaidClaims(text);
    assertSupportPath(html, text);
  });
}

test('overlong order id never reaches storage and stays unknown', async () => {
  const { html, text, reads } = await renderDone({ read: async () => paidCases[0].order, orderId: 'o'.repeat(129) });
  assert.deepEqual(reads, []);
  assertNoPaidClaims(text);
  assertSupportPath(html, text);
});
