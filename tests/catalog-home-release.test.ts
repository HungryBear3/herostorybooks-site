/**
 * Release parity between the public catalog and the shared homepage facts.
 *
 * The catalog (served at /api/public/v1/catalog, embedded in the homepage
 * JSON-LD, and rendered into /llms.txt) must state proof timing, the print
 * hold, and the printed refund / cancellation-request text exactly as the
 * homepage does. Identity is asserted against the shared constants, not by
 * keyword. Static source modules and node: APIs only; no service effects.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PUBLIC_CATALOG } from '../src/lib/public-catalog.ts';
import { PUBLIC_HOME_FAQS } from '../src/lib/public-faqs.ts';
import { buildPublicStructuredData } from '../src/lib/public-structured-data.ts';
import * as facts from '../src/lib/home-order-facts.ts';
import { PRINT_TIMING_AFTER_APPROVAL, PROOF_TURNAROUND_WINDOW } from '../src/lib/proof-turnaround.ts';
import * as catalogRoute from '../src/app/api/public/v1/catalog/route.ts';
import * as llmsRoute from '../src/app/llms.txt/route.ts';

const PRINTED_Q = 'What is the refund policy for printed books?';
const DIGITAL_Q = 'What is the refund policy for digital orders?';
const SUPPORT = 'support@herostorybooks.com';
const TERMS_URL = 'https://herostorybooks.com/terms';
const PRE_APPROVAL_REFUND = 'Printed books are refundable up until you approve the proof for print.';
const POST_APPROVAL_REMEDY = 'After proof approval, we can only replace books with printing defects or fulfillment errors.';
const AUTO_PRINT = [
  /\bgoes\s+to\s+print\b/i,
  /\bprinted\s+books?\s+ships?\s+after\b/i,
  /\bships\s+after\s+(?:proof\s+)?approval\b/i,
  /\bapprove,\s+then\s+we\s+print\b/i,
  /\bautomatically\s+(?:sent|submitted|printed)\b/i,
];

function faqAnswer(question: string): string {
  const entry = PUBLIC_HOME_FAQS.find(([q]) => q === question);
  assert.ok(entry, `missing homepage FAQ: ${question}`);
  return entry[1];
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value as Record<string, unknown>).forEach((v) => strings(v, out));
  return out;
}

test('catalog proof timing is the shared homepage estimate (payment plus photo or written description)', () => {
  const p = PUBLIC_CATALOG.policies;
  assert.equal(p.proofTurnaroundNote, facts.HOME_PROOF_ESTIMATE_SENTENCE);
  assert.match(p.proofTurnaroundNote, /payment/i);
  assert.match(p.proofTurnaroundNote, /photo or a written description/i);
  assert.equal(p.proofTurnaround, PROOF_TURNAROUND_WINDOW);
});

test('catalog print gate and dispatch use the shared facts and never imply automatic print', () => {
  const p = PUBLIC_CATALOG.policies;
  assert.equal(p.proofFirst, `Every order starts with a digital proof. ${facts.HOME_PRINT_APPROVAL_GATE}`);
  assert.equal(p.printDispatchAfterApproval, `${facts.HOME_PRINT_MANUAL_HOLD} ${PRINT_TIMING_AFTER_APPROVAL}`);
  const { brand, products, policies } = PUBLIC_CATALOG;
  for (const text of strings({ brand, products, policies })) {
    for (const pattern of AUTO_PRINT) assert.doesNotMatch(text, pattern, `catalog implies automatic print: ${text}`);
    for (const sentence of text.split(/[.!?\n]/)) {
      if (/automatic/i.test(sentence)) assert.match(sentence, /\b(?:not|never|no)\b/i, `un-negated automatic step: ${sentence}`);
    }
  }
});

test('catalog printed policy equals the homepage FAQ answer exactly and is procedural only', () => {
  const printed = PUBLIC_CATALOG.policies.refundPrinted;
  assert.equal(printed, faqAnswer(PRINTED_Q));
  assert.ok(printed.includes(PRE_APPROVAL_REFUND), 'pre-approval refund protection must stay literal');
  assert.ok(printed.includes(POST_APPROVAL_REMEDY), 'post-approval defect remedy must stay literal');
  assert.ok(printed.includes(facts.HOME_PRINT_MANUAL_HOLD), 'approval-is-not-submission must be the shared fact');
  assert.ok(printed.includes(SUPPORT), 'printed policy must name the support contact');
  assert.ok(printed.includes(TERMS_URL), 'printed policy must refer to the existing Terms');
  assert.equal(PUBLIC_CATALOG.brand.supportContact, SUPPORT);
  const TERMS_SENTENCE = 'Because each book is personalized, approved printed orders generally cannot be canceled once submitted to print fulfillment.';
  assert.doesNotMatch(printed, /goes to print/i);
  assert.ok(printed.includes(TERMS_SENTENCE), 'the cancellation limit must be the exact Terms sentence');
  assert.doesNotMatch(printed.replace(TERMS_SENTENCE, ''), /cannot be cancel/i, 'approval alone must not foreclose cancellation');
  assert.ok(printed.indexOf(POST_APPROVAL_REMEDY) < printed.indexOf('Cancellation requests:'), 'refund rules and cancellation requests are separate');
  assert.match(printed, /even after approval/i, 'support may be contacted even after approval');
  assert.match(printed, /ask whether it can still be stopped before it is actually submitted to print/i);
  assert.match(printed, /not a guaranteed cancellation/i);
  assert.doesNotMatch(printed, /\b(?:can|may)\s+(?:still\s+)?(?:be\s+)?cancel/i, 'no cancellation right');
  assert.doesNotMatch(printed, /\bwill\s+(?:be\s+)?cancel|\bwe\s+will\s+(?:stop|refund)|\bguarantee(?:s|d)?\s+(?:that|to|your)|\bentitle|\bright\s+to\b|\bwithin\s+\d|\bhours?\b|\bexception/i);
});

test('catalog cancellation language lives only in the shared printed disclosure', () => {
  const { refundPrinted: _printed, ...otherPolicies } = PUBLIC_CATALOG.policies;
  const payload = JSON.stringify({ ...PUBLIC_CATALOG, policies: otherPolicies });
  assert.doesNotMatch(payload, /cancel|goes to print/i);
});

test('digital refund finality and revision protection are unchanged', () => {
  assert.equal(
    PUBLIC_CATALOG.policies.refundDigital,
    'Digital orders are fully refundable up until the buyer approves the proof. Approving accepts the book, and the digital order is final from that point.',
  );
  assert.equal(
    faqAnswer(DIGITAL_Q),
    'Digital orders are fully refundable up until you approve the proof. Approving accepts the book, and the digital order is final from that point.',
  );
  assert.equal(
    PUBLIC_CATALOG.policies.revisionsBeforeApproval,
    'One consolidated revision round is included before approval. We also correct genuine identity, anatomy, text, and continuity errors we introduced. Nothing is printed until the buyer approves.',
  );
});

test('the existing Terms still carry the policy the public copy refers to', () => {
  const terms = readFileSync('src/app/terms/page.tsx', 'utf8');
  assert.ok(terms.includes(POST_APPROVAL_REMEDY));
  assert.ok(terms.includes('approved printed orders generally cannot be canceled once submitted to print fulfillment'));
  assert.ok(terms.includes('We do not print physical books until the proof is approved.'));
});

test('prices, schema version, and review date are not bumped', () => {
  assert.deepEqual(
    PUBLIC_CATALOG.products.map((p) => [p.id, p.priceMinorUnits, p.priceDisplay]),
    [['digital', 1900, '$19'], ['classic', 3900, '$39'], ['premium', 6400, '$64']],
  );
  assert.equal(PUBLIC_CATALOG.schemaVersion, '1.0.0');
  assert.equal(PUBLIC_CATALOG.lastReviewed, '2026-10-31');
});

test('catalog route, llms.txt, and FAQ JSON-LD serve the same aligned facts', async () => {
  const routeBody = JSON.parse(await catalogRoute.GET().text());
  assert.deepEqual(routeBody, JSON.parse(JSON.stringify(PUBLIC_CATALOG)));
  const llms = await llmsRoute.GET().text();
  const p = PUBLIC_CATALOG.policies;
  for (const fact of [p.proofFirst, p.proofTurnaroundNote, p.printDispatchAfterApproval, p.refundPrinted, p.refundDigital]) {
    assert.ok(llms.includes(fact), `llms.txt omits: ${fact}`);
  }
  const faq = (buildPublicStructuredData()['@graph'] as any[]).find((n) => n['@type'] === 'FAQPage');
  const pairs = faq.mainEntity.map((e: any) => [e.name, e.acceptedAnswer.text]);
  assert.deepEqual(pairs, PUBLIC_HOME_FAQS.map(([q, a]) => [q, a]));
  assert.equal(pairs.find(([q]: [string]) => q === PRINTED_Q)[1], p.refundPrinted);
});
