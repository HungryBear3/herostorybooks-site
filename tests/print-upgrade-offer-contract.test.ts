/**
 * Copy contract for the print-upgrade offer email and its operator runbook.
 * Runs the real pure builder on in-memory drafts. No store, transport or network.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createOrderRecord, type OrderRecord, type PrintUpgradeOfferV1 } from '../src/lib/orders.ts';
import { buildPrintUpgradeOfferEmail, type PrintUpgradeOfferEmailDraft } from '../src/lib/print-upgrade-email.ts';
import { bindPrintUpgradeOfferPricing, type PrintUpgradeOfferPricingInput } from '../src/lib/print-upgrade-pricing.ts';

const TOKEN = 'c0ffee'.repeat(8);
const CHOOSER_URL = `https://example.test/upgrade/ord_contract_0001#token=${TOKEN}`;
const INPUT = { chooserUrl: CHOOSER_URL, expiresAt: '2026-10-28T12:00:00.000Z', supportEmail: 'help@example.test' };
const OFFER_ID = 'puo_0123456789abcdef';
const TOKEN_HASH = 'a'.repeat(64);
const SOURCE_SHA = 'b'.repeat(64);

interface Variant {
  label: string;
  kind: 'upgrade' | 'extra_copy' | null;
  policy?: PrintUpgradeOfferPricingInput['policy'];
}

const VARIANTS: Variant[] = [
  { label: 'legacy order without an offer', kind: null },
  { label: 'legacy upgrade offer', kind: 'upgrade' },
  { label: 'provider_cost upgrade', kind: 'upgrade', policy: { kind: 'provider_cost' } },
  // Synthetic terms, not any processor's actual rate.
  { label: 'processing-inclusive upgrade', kind: 'upgrade', policy: { kind: 'processing_inclusive_upgrade', rate: { rateId: 'rate_synthetic', bps: 350, fixedCents: 30 } } },
  { label: 'legacy extra copy', kind: 'extra_copy' },
  { label: 'provider-cost extra copy', kind: 'extra_copy', policy: { kind: 'extra_copy_provider_cost' } },
];

function draftOrder(variant: Variant, overrides: Partial<OrderRecord> = {}): OrderRecord {
  const base = createOrderRecord(
    { childName: 'Lukas', bookFormat: 'digital', email: 'parent@example.test' },
    { id: 'ord_contract_0001', now: '2026-09-01T12:00:00Z' },
  );
  const { kind, policy } = variant;
  const offer = kind && ({
    version: 1,
    offerId: OFFER_ID,
    purchaseKind: kind,
    tokenHash: TOKEN_HASH,
    expiresAt: INPUT.expiresAt,
    approvedSource: { sha256: SOURCE_SHA, pageCount: 25, label: null },
    quotePageCounts: { classic: 32, premium: 26 },
    ...(policy ? { pricing: bindPrintUpgradeOfferPricing({ version: 1, digitalAccess: 'purchased', policy }, OFFER_ID, kind) } : {}),
  } as unknown as PrintUpgradeOfferV1);
  return { ...base, printTitle: 'Lukas, King of Dino Earth', ...(offer ? { printUpgradeOffer: offer } : {}), ...overrides };
}

const flat = (value: string) => value.replace(/\s+/g, ' ').trim();

function htmlText(html: string): string {
  return flat(html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, `'`)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
}

function bodies(email: PrintUpgradeOfferEmailDraft): Array<[string, string]> {
  return [['text', flat(email.text)], ['html', htmlText(email.html)]];
}

/** One sentence or line must carry every fact, so scattered words cannot pass. */
function someUnit(units: string[], label: string, ...patterns: RegExp[]): void {
  assert.ok(units.some((unit) => patterns.every((pattern) => pattern.test(unit))), label);
}

for (const variant of VARIANTS) {
  test(`offer email (${variant.label}): the buyer approves the complete final interior`, () => {
    for (const [part, body] of bodies(buildPrintUpgradeOfferEmail(draftOrder(variant), INPUT))) {
      const sentences = body.split(/[.!?]\s+/);
      someUnit(sentences, `${part}: buyer approval before printing`, /complete final interior/i, /including any added pages/i, /approved by you|you (must )?approve|your approval/i, /before [^.]*print/i);
      someUnit(sentences, `${part}: additions may be printed`, /final interior/i, /added pages/i, /printed content/i);
      someUnit(sentences, `${part}: earlier approval or payment is not approval`, /added pages/i, /approv/i, /\bpay(ing|ment)\b/i, /\b(not|nor|neither)\b/i);
      assert.doesNotMatch(body, /blank/i, part);
    }
  });

  test(`offer email (${variant.label}): promises no unimplemented proof or notification`, () => {
    for (const [part, body] of bodies(buildPrintUpgradeOfferEmail(draftOrder(variant), INPUT))) {
      for (const promise of [
        /\bwe(?:'ll| will)? (?:\w+ )?(?:email|send|notify|message|text|contact) you\b/i,
        /\bwe(?:'ll| will)? (?:\w+ )?confirm\b/i,
        /\bprint proof\b/i,
        /\bwhen it ships\b/i,
        /\b(?:approval|proof) (?:link|page|form|button)\b/i,
      ]) assert.doesNotMatch(body, promise, part);
    }
  });

  test(`offer email (${variant.label}): pricing and format preparation copy is preserved`, () => {
    const email = buildPrintUpgradeOfferEmail(draftOrder(variant), INPUT);
    const extra = variant.kind === 'extra_copy';
    const inclusive = variant.policy?.kind === 'processing_inclusive_upgrade';
    assert.equal(email.subject, extra
      ? `Share Lukas's approved book with family — extra copies at print cost`
      : `Want a printed copy of Lukas's book?${inclusive ? '' : ' Pay only our print cost'}`);
    const intro = extra
      ? 'This reuses the approved story; you are not buying digital production again.'
      : inclusive
        ? 'you can order one for what our print provider charges us plus payment processing, which is listed separately.'
        : 'you can order one at exactly what our print provider charges us — no markup.';
    const covered = inclusive
      ? `print, shipping and handling, the provider's fulfillment fee, any tax the provider charges, and a separately listed payment processing charge`
      : `only print, shipping and handling, the provider's fulfillment fee, and any tax the provider charges`;
    for (const [part, body] of bodies(email)) {
      assert.ok(body.includes(intro), `${part}: intro`);
      assert.ok(body.includes(`The price is quoted live from our print provider and covers ${covered}. You see the exact total and delivery estimate before you pay.`), `${part}: price terms`);
      assert.equal(body.includes(`A printed copy of Lukas's book, at our cost`), !inclusive, `${part}: heading`);
      assert.match(body, /After you pay, we prepare the print files for the format you choose and check them by hand/);
      assert.match(body, /Nothing is printed automatically/);
      assert.match(body, /Your digital book stays yours either way/);
      assert.doesNotMatch(body, /\$\d/, `${part}: no amount before the live quote`);
    }
  });
}

test('offer email: private link, recipient and expiry are preserved', () => {
  for (const variant of VARIANTS) {
    const email = buildPrintUpgradeOfferEmail(draftOrder(variant), INPUT);
    assert.equal(email.to, 'parent@example.test');
    assert.ok(email.html.includes(`href="${CHOOSER_URL}"`));
    for (const raw of [email.text, email.html]) {
      assert.ok(raw.includes(CHOOSER_URL));
      assert.equal(raw.split(TOKEN).length, raw.split(CHOOSER_URL).length, 'token appears only inside the link');
      for (const secret of [email.to, TOKEN_HASH, SOURCE_SHA]) assert.equal(raw.includes(secret), false);
      assert.match(raw, /private link is for this order only and expires on October 28, 2026/);
    }
  }
  const late = buildPrintUpgradeOfferEmail(draftOrder(VARIANTS[0]), { ...INPUT, expiresAt: '2026-10-28T02:00:00.000Z' });
  assert.match(late.text, /expires on October 27, 2026/);
});

test('offer email: customer-supplied names and titles stay escaped in HTML', () => {
  const order = draftOrder(VARIANTS[0], { childName: '<Zoe>', printTitle: '<b>Zoe</b> & "Co"' });
  const { html, text } = buildPrintUpgradeOfferEmail(order, INPUT);
  assert.ok(html.includes('&lt;b&gt;Zoe&lt;/b&gt; &amp; &quot;Co&quot;'));
  assert.ok(html.includes('&lt;Zoe&gt;'));
  assert.doesNotMatch(html, /<Zoe>|<b>Zoe/);
  assert.ok(text.includes('<b>Zoe</b> & "Co"'));
});

const runbook = readFileSync('docs/runbooks/customer-print-upgrade-at-cost.md', 'utf8').replace(/[*`]/g, '');
const lines = runbook.split('\n');
const steps = runbook.slice(runbook.indexOf('## Operator sequence'), runbook.indexOf('## Stop conditions')).split('\n');

test('runbook: quote page counts are planning figures, not measured final pages', () => {
  someUnit(steps, 'planned counts', /softcover 32 \/ hardcover 26/i, /25-page/i, /\bplan(ned|ning)?\b/i, /story[- ]page/i, /measured/i, /\bnot\b/i);
});

test('runbook: added pages may be printed and are not already approved', () => {
  assert.doesNotMatch(runbook, /blank end pages/i);
  someUnit(steps, 'printed additions', /added pages/i, /printed content/i);
  someUnit(steps, 'source approval and payment are not approval', /added pages/i, /payment/i, /approv/i, /\bnot\b/i);
});

test('runbook: buyer approval and operator print release are separate gates', () => {
  someUnit(steps, 'buyer approval', /buyer/i, /approv/i, /complete final interior/i, /added pages/i);
  someUnit(steps, 'operator release', /operator/i, /separate/i, /print-readiness/i, /print-go/i, /(buyer|customer)[^.]*approval/i);
});

test('runbook: a paid page-count mismatch stays on hold without new money authority', () => {
  assert.doesNotMatch(runbook, /or be re-quoted/i);
  someUnit(steps, 'paid mismatch holds', /\bpaid\b/i, /mismatch|differ|does not match/i, /\bhold\b/i);
  someUnit(steps, 'paid facts are kept', /\b(not|never)\b/i, /rewrite|change|alter|edit/i, /\bpaid\b|receipt/i);
  someUnit(steps, 'no implied authority', /authori/i, /re-quote/i, /charge/i, /refund/i, /\b(no|not|never)\b/i);
});

test('runbook: missing final-interior approval and release integration is disclosed', () => {
  someUnit(lines, 'unresolved prerequisite', /unresolved/i, /prerequisite/i, /final[- ]interior/i, /approval/i, /releas/i);
});

test('runbook: provider-cost scope and no-automatic-print facts are preserved', () => {
  assert.equal(lines[0], '# Approved-book print purchases at provider cost');
  assert.ok(runbook.includes('(print + shipping/handling + provider fulfillment fee + provider tax, no markup, never the retail price difference)'));
  assert.ok(runbook.includes('Print files are prepared manually after the customer has chosen and paid, for the chosen format only.'));
  assert.ok(runbook.includes('Nothing submits a print job; nothing starts fulfillment; no email is sent automatically.'));
  assert.doesNotMatch(runbook, /processing_inclusive_upgrade|processing-inclusive/i);
});
