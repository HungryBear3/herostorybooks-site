import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

// Real component source with local hooks, transport and navigation. Synthetic data only;
// this is not a browser test and says nothing about any actual PDF.
const FILE = 'src/app/upgrade/[orderId]/upgrade-client.tsx';
const CODE = ts.transpileModule(readFileSync(FILE, 'utf8'), { fileName: FILE, compilerOptions: {
  jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const req = createRequire(import.meta.url);
const TOKEN = 'synthetic-token';

interface Case { name: string; purchaseKind: 'upgrade' | 'extra_copy'; kind?: string; source: number; classic: number; premium: number }
const CASES: Case[] = [
  { name: 'legacy upgrade', purchaseKind: 'upgrade', source: 25, classic: 32, premium: 26 },
  // Equal counts must not be presented as an identical or approved interior.
  { name: 'provider_cost upgrade', purchaseKind: 'upgrade', kind: 'provider_cost', source: 32, classic: 32, premium: 32 },
  { name: 'processing-inclusive upgrade', purchaseKind: 'upgrade', kind: 'processing_inclusive_upgrade', source: 14, classic: 32, premium: 24 },
  { name: 'extra copy', purchaseKind: 'extra_copy', kind: 'extra_copy_provider_cost', source: 33, classic: 34, premium: 34 },
];

const offerFor = (c: Case) => ({ status: 'offered', bookTitle: 'Synthetic Book', pageCount: c.source,
  purchaseKind: c.purchaseKind, ...(c.kind ? { pricingKind: c.kind } : {}), approvedProofVersion: 'proof-v5',
  expiresAt: '2027-01-08T12:00:00.000Z', formats: [
    { targetFormat: 'classic', label: 'Classic softcover', pageCount: c.classic },
    { targetFormat: 'premium', label: 'Premium hardcover', pageCount: c.premium }] });

const quotesFor = (c: Case, quantity: number) => (['classic', 'premium'] as const).map((targetFormat) => {
  const printCents = (targetFormat === 'classic' ? 1000 : 1800) * quantity;
  const provider = printCents + 500 + 75 + 40;
  const fee = c.kind === 'processing_inclusive_upgrade' ? 60 : 0;
  return { quoteId: `quote-${targetFormat}`, targetFormat, quantity, pageCount: c[targetFormat],
    label: targetFormat === 'classic' ? 'Classic softcover' : 'Premium hardcover',
    printCents, shippingCents: 500, fulfillmentCents: 75, taxCents: 40,
    ...(c.kind ? { providerTotalCents: provider, processingCents: fee } : {}), totalCents: provider + fee,
    estimatedDeliveryStart: '2027-01-15T12:00:00.000Z', estimatedDeliveryEnd: '2027-01-20T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z' };
});

function chooser(offer: unknown, quotes: unknown, quantity = 1, response: unknown = {}) {
  const state: unknown[] = [offer ? TOKEN : null, offer, null, {}, quantity, quotes, null, false, null, null];
  const requests: Array<{ url: string; body: any }> = [];
  const navigations: string[] = [];
  const scrubbed: string[] = [];
  const effects: Array<() => void> = [];
  let cursor = 0;
  const output: Record<string, any> = {};
  new Function('exports', 'require', 'fetch', 'window', CODE)(output, (name: string) => name === 'react' ? {
    useEffect(fn: () => void) { effects.push(fn); },
    useState() { const i = cursor++; return [state[i], (value: unknown) => { state[i] = value; }]; },
  } : req(name), async (url: string, options: { body: string }) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return { status: 200, json: async () => response };
  }, { history: { replaceState: (_s: unknown, _t: string, url: string) => scrubbed.push(url) },
    location: { hash: `#token=${TOKEN}`, pathname: '/upgrade/ord_synthetic', search: '', assign: (url: string) => navigations.push(url) } });
  const tree = () => { cursor = 0; return output.default({ orderId: 'ord_synthetic' }); };
  return { requests, navigations, scrubbed, effects, tree, html: () => renderToStaticMarkup(tree()) };
}

const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const sections = (html: string) => (html.match(/<section[\s\S]*?<\/section>/g) ?? []).map(plain);
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
/** One sentence must carry the whole claim, so unrelated words cannot satisfy it together. */
function states(text: string, claim: string, ...patterns: RegExp[]) {
  const sentences = text.match(/[^.!?]+[.!?]/g) ?? [];
  assert.ok(sentences.some((s) => patterns.every((p) => p.test(s))), `missing: ${claim}\nin: ${text}`);
}

for (const c of CASES) for (const quantity of [1, 3]) {
  const quotes = quotesFor(c, quantity);
  const stages = () => [null, quotes].map((q) => sections(chooser(offerFor(c), q, quantity).html()));
  const label = `${c.name}, quantity ${quantity}`;

  test(`copy: ${label} separates the approved source, planned counts and final interior`, () => {
    for (const [summary] of stages()) {
      assert.match(summary, new RegExp(`approved (?:book|source|digital book)[^.]* ${c.source} pages`, 'i'));
      states(summary, 'planned per-copy count for each format', /planned|quoted/i, /per copy/i,
        new RegExp(`softcover[^.]* ${c.classic} [^.]*hardcover[^.]* ${c.premium}[ .,]`, 'i'));
      states(summary, 'counts do not describe the final interior', /\bcounts?\b/i, /\bnot\b/i, /final interior/i);
      states(summary, 'added pages may carry printed content', /\bmay\b/i, /\badded\b/i, /\bprinted\b/i);
      states(summary, 'source approval or payment does not approve added pages',
        /approving|approval/i, /\bpay(?:ing|ment)?\b/i, /\b(?:does|do) not\b/i, /added pages/i);
      assert.doesNotMatch(summary, /\bblank (?:end )?pages?\b|pages (?:are|will be) blank/i);
    }
  });

  test(`copy: ${label} marks quote-card counts as planned per copy`, () => {
    const cards = stages()[1][2];
    for (const q of quotes) assert.match(cards, new RegExp(
      `${q.label} ${quantity} ${quantity === 1 ? 'copy' : 'copies'} · ${q.pageCount} (?:planned|quoted) interior pages per copy`));
  });

  test(`copy: ${label} states the final approval prerequisite without a new workflow`, () => {
    for (const all of stages()) {
      const after = all[all.length - 1];
      states(after, 'complete final interior needs approval before printing',
        /complete final interior/i, /added pages/i, /approv/i, /before/i, /print/i);
      assert.doesNotMatch(after, /\bwe(?:'ll| will)? (?:email|send|notify)\b|automatically (?:email|send|approve)|approve (?:it )?online/i);
    }
  });

  test(`preserved: ${label} keeps pricing, print policy, digital access and delivery terms`, () => {
    const inclusive = c.kind === 'processing_inclusive_upgrade';
    const before = stages()[0];
    const html = chooser(offerFor(c), quotes, quantity).html();
    const text = plain(html);
    assert.equal(before.length, 3);
    assert.equal(sections(html).length, 4);
    for (const q of quotes) for (const line of [`Print (provider cost) ${money(q.printCents)}`, 'Shipping and handling $5.00',
      'Provider fulfillment fee $0.75', 'Tax (provider) $0.40', `${inclusive ? 'Total' : 'Total — at cost'} ${money(q.totalCents)}`,
      `Continue to payment · ${money(q.totalCents)}`]) assert.ok(text.includes(line), line);
    assert.equal(text.includes('Payment processing $0.60'), inclusive);
    assert.equal(text.includes('No markup.'), !inclusive);
    assert.equal(text.includes('Extra copies at our cost'), c.purchaseKind === 'extra_copy');
    for (const line of ['Nothing is printed automatically', 'prepare the print files for the format you choose',
      'Your digital book stays yours either way.', 'Approved proof version: proof-v5',
      'if the final print proof is approved promptly. A later approval moves this window.']) assert.ok(text.includes(line), line);
    assert.ok(!html.includes(TOKEN));
  });
}

test('preserved: loading scrubs the fragment and sends the token only in the JSON body', async () => {
  const c = chooser(null, null, 1, offerFor(CASES[0]));
  c.tree();
  c.effects[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(c.scrubbed, ['/upgrade/ord_synthetic']);
  assert.deepEqual(c.requests, [{ url: '/api/order/ord_synthetic/print-upgrade/offer', body: { token: TOKEN } }]);
  const html = c.html();
  assert.match(html, /Synthetic Book/);
  assert.ok(!html.includes(TOKEN));
  assert.deepEqual(c.navigations, []);
});

test('preserved: choosing a format posts its quote and follows the returned URL', async () => {
  const url = 'https://checkout.example.invalid/synthetic';
  const c = chooser(offerFor(CASES[0]), quotesFor(CASES[0], 1), 1, { url });
  const buttons = (node: any): any[] => Array.isArray(node) ? node.flatMap(buttons)
    : !node || typeof node !== 'object' ? []
    : [...(node.type === 'button' && node.props.type === 'button' ? [node] : []), ...buttons(node.props?.children)];
  const found = buttons(c.tree());
  assert.equal(found.length, 2);
  await found[1].props.onClick();
  assert.deepEqual(c.requests, [{ url: '/api/order/ord_synthetic/print-upgrade/checkout', body: { token: TOKEN, quoteId: 'quote-premium' } }]);
  assert.deepEqual(c.navigations, [url]);
});
