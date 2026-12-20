/**
 * Homepage after-order facts: one shared source for the after-order block,
 * the visible FAQ, and the FAQPage JSON-LD.
 *
 * Locked facts: proof estimate usually PROOF_TURNAROUND_WINDOW from BOTH
 * payment AND a photo OR written description; no guaranteed proof/delivery
 * date; high volume can take longer; full Digital PDF with the proof email;
 * physical books need approval AND are held for manual print submission.
 *
 * The shared module is loaded dynamically so that, before it exists, these
 * tests fail on the contradictory public copy, not only on module loading.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as proofTurnaround from '../src/lib/proof-turnaround.ts';
import { PUBLIC_CATALOG } from '../src/lib/public-catalog.ts';
import { PUBLIC_HOME_FAQS } from '../src/lib/public-faqs.ts';
import { buildPublicStructuredData } from '../src/lib/public-structured-data.ts';

const ROOT = process.cwd();
const FACTS_FILE = 'src/lib/home-order-facts.ts';
const BLOCK_FILE = 'src/components/after-order-block.tsx';
const EDITORIAL_FILE = 'src/components/editorial-site.tsx';
const TIMING_Q = 'How long does it take from order to delivery?';
const PHOTO_Q = 'What if my photo isn’t ready yet — can I still order?';
const SAFEST_Q = 'Which option is safest for a gift with a deadline?';
const QUESTIONS = [
  'How personalized is the book?',
  'Do I approve it before printing? Can I request changes?',
  TIMING_Q,
  'Will it arrive in time for a birthday or gift deadline?',
  SAFEST_Q,
  PHOTO_Q,
  'Can I send it as a gift or surprise someone?',
  'What if my child doesn’t like the proof?',
  'What is the refund policy for digital orders?',
  'What is the refund policy for printed books?',
  'Do you ship internationally?',
  'Can I order multiple copies?',
  'What kind of photo should I upload?',
];

const PHOTO_ONLY_CLOCK = /(?:clock|estimate|timing|countdown)[^.]{0,40}(?:starts?|begins?)[^.]{0,40}(?:receive|get|have)\s+(?:your\s+)?(?:child.s\s+)?photo\b(?!\s+or\b)/i;
const GUARANTEE_CLAIMS = [
  /\bwe\s+guarantee\b/i,
  /\bguaranteed\s+(?:to\s+arrive|delivery|arrival|proof|dates?|by)\b/i,
  /\b(?:proof|delivery|arrival)\s+(?:dates?\s+)?(?:is|are)\s+guaranteed\b/i,
];
const AUTO_PRINT = [
  /\bgoes\s+to\s+print\b/i,
  /\bprinted\s+books?\s+ships?\s+after\b/i,
  /\bships\s+after\s+(?:proof\s+)?approval\b/i,
  /\bapprove,\s+then\s+we\s+print\b/i,
  /\bautomatically\s+(?:sent|submitted|printed)\b/i,
];
const MANUAL_QA = /\b(?:hand|manual(?:ly)?|personally|human)[- ]?(?:check|review|inspect|QA)\w*/i;

const read = (p: string) => readFileSync(p, 'utf8');
const withoutComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function faqAnswer(question: string): string {
  const entry = PUBLIC_HOME_FAQS.find(([q]) => q === question);
  assert.ok(entry, `missing homepage FAQ: ${question}`);
  return entry[1];
}

async function loadFacts(): Promise<Record<string, any>> {
  assert.ok(existsSync(FACTS_FILE), `${FACTS_FILE} is missing: homepage timing has no shared fact source`);
  return import('../src/lib/home-order-facts.ts');
}

function assertPublicCopySafe(label: string, text: string) {
  for (const pattern of GUARANTEE_CLAIMS) assert.doesNotMatch(text, pattern, `${label} implies a guaranteed date`);
  for (const pattern of AUTO_PRINT) assert.doesNotMatch(text, pattern, `${label} implies automatic print submission`);
  assert.doesNotMatch(text, PHOTO_ONLY_CLOCK, `${label} starts the proof clock at the photo alone`);
  for (const sentence of text.split(/[.!?\n]/)) {
    if (/automatic/i.test(sentence)) {
      assert.match(sentence, /\b(?:not|never|no)\b/i, `${label} states an un-negated automatic step: ${sentence}`);
    }
  }
}

test('the visible FAQ starts the proof estimate from payment plus a photo or written description', () => {
  const timing = faqAnswer(TIMING_Q);
  assert.ok(timing.includes(proofTurnaround.PROOF_TURNAROUND_WINDOW), 'timing answer must use the shared window');
  assert.match(timing, /payment/i, 'timing answer must count from payment');
  assert.match(timing, /photo/i);
  assert.match(timing, /written description/i, 'a written description must also satisfy personalization');
  for (const [q, a] of PUBLIC_HOME_FAQS) {
    assert.doesNotMatch(a, PHOTO_ONLY_CLOCK, `FAQ "${q}" starts the proof clock at the photo alone`);
  }
});

test('no homepage copy guarantees dates or implies automatic print submission', async () => {
  const corpus: Array<[string, string]> = PUBLIC_HOME_FAQS.map(([q, a]) => [`FAQ: ${q}`, a]);
  corpus.push([EDITORIAL_FILE, withoutComments(read(EDITORIAL_FILE))]);
  if (existsSync(FACTS_FILE)) {
    const facts = await loadFacts();
    for (const [name, value] of Object.entries(facts)) if (typeof value === 'string') corpus.push([name, value]);
  }
  if (existsSync(BLOCK_FILE)) corpus.push([BLOCK_FILE, withoutComments(read(BLOCK_FILE))]);
  for (const [label, text] of corpus) assertPublicCopySafe(label, text);
});

test('printed refund rules stay literal and cancellation requests use the shared separated disclosure', async () => {
  assert.deepEqual(PUBLIC_HOME_FAQS.map(([q]) => q), QUESTIONS, 'FAQ questions must not be added, removed, or reordered');
  const printed = faqAnswer('What is the refund policy for printed books?');
  assert.ok(!printed.includes('goes to print'), 'the false goes-to-print clause must be removed');
  assert.equal(
    faqAnswer('What is the refund policy for digital orders?'),
    'Digital orders are fully refundable up until you approve the proof. Approving accepts the book, and the digital order is final from that point.',
  );
  const facts = await loadFacts();
  const TERMS_SENTENCE = 'Because each book is personalized, approved printed orders generally cannot be canceled once submitted to print fulfillment.';
  // Owner-authorized redesign (Duet trust scope): refund rules and cancellation
  // requests are separate. Both Terms refund sentences stay literal; the only
  // cancellation limit is the exact Terms sentence; support may be asked, even
  // after approval, whether a book can still be stopped, with no promise.
  assert.equal(
    printed,
    `Refunds: Printed books are refundable up until you approve the proof for print. After proof approval, we can only replace books with printing defects or fulfillment errors. Cancellation requests: ${facts.HOME_PRINT_MANUAL_HOLD} ${TERMS_SENTENCE} If you need to stop a printed order, contact support@herostorybooks.com promptly, even after approval, to ask whether it can still be stopped before it is actually submitted to print. Contacting support is a request, not a guaranteed cancellation, and it does not change the refund rules above. Requests are handled under our Terms of Service (https://herostorybooks.com/terms).`,
  );
  assert.ok(printed.includes('Printed books are refundable up until you approve the proof for print.'), 'printed pre-approval refund protection must stay literal');
  assert.ok(printed.includes('After proof approval, we can only replace books with printing defects or fulfillment errors.'), 'post-approval defect remedy must stay literal');
  assert.ok(printed.includes(facts.HOME_PRINT_MANUAL_HOLD), 'approval-is-not-submission must come from the shared fact');
  assert.ok(printed.indexOf('After proof approval, we can only replace') < printed.indexOf('Cancellation requests:'), 'refund rules must precede, and stay separate from, cancellation requests');
  assert.doesNotMatch(printed.replace(TERMS_SENTENCE, ''), /cannot be cancel/i, 'approval alone must not be stated to foreclose cancellation');
  assert.match(printed, /even after approval/i);
  assert.match(printed, /not a guaranteed cancellation/i);
  for (const sentence of printed.split(/(?<=\.)\s+/).filter((s) => /refund/i.test(s))) {
    assert.ok(sentence.endsWith('Printed books are refundable up until you approve the proof for print.') || /\bdoes not\b/i.test(sentence), `refund sentence must not grant anything new: ${sentence}`);
  }
  assert.doesNotMatch(printed, /\bwill\s+(?:be\s+)?cancel|\bwe\s+will\s+(?:stop|refund)|\bguarantee(?:s|d)?\s+(?:that|to|your)|\bentitle|\bright\s+to\b|\bwithin\s+\d|\bhours?\b|\bexception/i, 'no cancellation assurance, entitlement, SLA, or exception');
  const revision = faqAnswer('What if my child doesn’t like the proof?');
  assert.ok(revision.includes('One consolidated revision round is included.'));
  assert.ok(revision.includes('$19 restart fee'));
  const all = PUBLIC_HOME_FAQS.map(([, a]) => a).join('\n');
  for (const [q, a] of PUBLIC_HOME_FAQS) {
    if (q !== 'What is the refund policy for printed books?') assert.doesNotMatch(a, /cancel/i, `cancellation language belongs only to the shared printed disclosure: ${q}`);
  }
  assert.doesNotMatch(all, /\b(?:can|may)\s+(?:still\s+)?(?:be\s+)?cancel/i, 'must not grant a cancellation right');
  assert.doesNotMatch(all, /\b(?:you\s+)?(?:can|may)\s+cancel\b|\bright\s+to\s+cancel/i, 'must not grant a cancellation right');
  assert.doesNotMatch(all, /\bfull refund\b|\b30 days\b/i);
  for (const [name, value] of Object.entries(facts)) {
    if (typeof value === 'string') assert.doesNotMatch(value, /refund|cancel/i, `${name} must not state policy`);
  }
});

test('the shared fact module is pure and imports only the proof-turnaround constants', async () => {
  assert.ok(existsSync(FACTS_FILE), `${FACTS_FILE} is missing`);
  const src = withoutComments(read(FACTS_FILE));
  const specifiers = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(specifiers, ['./proof-turnaround.ts']);
  assert.doesNotMatch(src, /process\.|\bDate\b|fetch\(|console\.|globalThis|import\(/);
  await loadFacts();
});

test('shared facts state the owner-approved timing and print-hold facts', async () => {
  const facts = await loadFacts();
  const window = proofTurnaround.PROOF_TURNAROUND_WINDOW;
  assert.equal(facts.HOME_PROOF_ESTIMATE, `usually ${window} after ${facts.HOME_PROOF_CLOCK_START}`);
  assert.ok(facts.HOME_PROOF_ESTIMATE_SENTENCE.includes(window));
  assert.ok(facts.HOME_PROOF_ESTIMATE_SENTENCE.includes(facts.HOME_PROOF_CLOCK_START));
  assert.match(facts.HOME_PROOF_CLOCK_START, /\bboth\b[^.]*payment[^.]*\band\b[^.]*photo\b[^.]*\bor\b[^.]*written description/i);
  assert.match(facts.HOME_NO_GUARANTEE, /not guarantee|do not promise/i);
  assert.match(facts.HOME_DIGITAL_DELIVERY, /full PDF with the proof email/i);
  assert.equal(facts.HOME_PRINT_HOLD, `${facts.HOME_PRINT_APPROVAL_GATE} ${facts.HOME_PRINT_MANUAL_HOLD}`);
  assert.match(facts.HOME_PRINT_APPROVAL_GATE, /only after you approve/i);
  assert.match(facts.HOME_PRINT_MANUAL_HOLD, /manual/i);
  assert.match(facts.HOME_PRINT_MANUAL_HOLD, /does not automatically/i);
  const steps = facts.HOME_AFTER_ORDER_STEPS;
  assert.ok(Array.isArray(steps) && steps.length >= 3);
  const body = steps.map((s: any) => s.body).join(' ');
  for (const fact of [facts.HOME_PROOF_ESTIMATE_SENTENCE, facts.HOME_NO_GUARANTEE, proofTurnaround.PROOF_VOLUME_NOTE, facts.HOME_DIGITAL_DELIVERY, facts.HOME_PRINT_HOLD]) {
    assert.ok(body.includes(fact), `after-order steps omit: ${fact}`);
  }
  assert.doesNotMatch(body, MANUAL_QA, 'no manual proof QA promise');
});

test('FAQ structured data carries the same shared facts the page renders', async () => {
  const facts = await loadFacts();
  const faq = (buildPublicStructuredData()['@graph'] as any[]).find((n) => n['@type'] === 'FAQPage');
  assert.deepEqual(
    faq.mainEntity.map((e: any) => [e.name, e.acceptedAnswer.text]),
    PUBLIC_HOME_FAQS.map(([q, a]) => [q, a]),
  );
  const timing = faqAnswer(TIMING_Q);
  for (const fact of [facts.HOME_PROOF_ESTIMATE_SENTENCE, facts.HOME_NO_GUARANTEE, proofTurnaround.PROOF_VOLUME_NOTE, facts.HOME_DIGITAL_DELIVERY, facts.HOME_PRINT_HOLD]) {
    assert.ok(timing.includes(fact), `timing FAQ omits shared fact: ${fact}`);
  }
  assert.ok(faqAnswer(PHOTO_Q).includes(facts.HOME_PROOF_ESTIMATE_SENTENCE));
  assert.ok(faqAnswer(SAFEST_Q).includes(facts.HOME_PRINT_HOLD));
  assert.doesNotMatch(timing, MANUAL_QA);
});

test('the homepage consumes the shared facts and mounts the after-order block before the FAQ', () => {
  const editorial = read(EDITORIAL_FILE);
  assert.match(editorial, /from '@\/lib\/home-order-facts'/);
  assert.match(editorial, /import \{ AfterOrderBlock \} from '@\/components\/after-order-block';/);
  assert.ok(!editorial.includes('PROOF_TURNAROUND_WINDOW'), 'homepage timing must come through the shared fact module');
  const home = editorial.slice(editorial.indexOf('export function EditorialHomePage'), editorial.indexOf('function HeroSection'));
  const blockAt = home.indexOf('<AfterOrderBlock />');
  assert.ok(blockAt > -1, 'after-order block is not mounted on the homepage');
  assert.ok(blockAt < home.indexOf('<FaqSection />'), 'after-order block must precede the FAQ');
  assert.ok(editorial.includes('href="#after-order"'), 'holiday delivery link should reach the after-order explanation');
  assert.ok(editorial.includes('href="/checkout?format=premium" prefetch={false} data-home-gift-format'), 'gift link semantics preserved');
  assert.ok(editorial.includes('Choose Hardcover · $64'));
  assert.ok(editorial.includes('Digital $19 · Softcover $39 · Hardcover $64'));
  assert.ok(editorial.includes('<HomeStoryTracking>'));
  assert.match(read('src/lib/public-faqs.ts'), /from '\.\/home-order-facts\.ts'/);
  assert.ok(existsSync(BLOCK_FILE), `${BLOCK_FILE} is missing`);
  const block = withoutComments(read(BLOCK_FILE));
  assert.match(block, /import \{ PUBLIC_CATALOG[^}]*\} from '@\/lib\/public-catalog';/);
  assert.match(block, /from '@\/lib\/home-order-facts'/);
  assert.doesNotMatch(block, /\$\d/, 'prices must come from PUBLIC_CATALOG, not literals');
  assert.doesNotMatch(block, /use client/);
  assert.doesNotMatch(block, /refund|cancel/i);
});

function componentSource(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start > -1, `missing component ${name}`);
  const next = /\n(?:export\s+)?function\s/g;
  next.lastIndex = start + 1;
  const m = next.exec(src);
  return src.slice(start, m ? m.index : undefined);
}

test('How it works, closing CTA and footer accept a photo or a written description', () => {
  const editorial = withoutComments(read(EDITORIAL_FILE));
  const how = componentSource(editorial, 'HowItWorksSection');
  assert.match(how, /photo or a written description/i, 'How it works must offer a written description');
  const cta = componentSource(editorial, 'FinalCta');
  assert.match(cta, /photo or a written description/i, 'closing CTA must offer a written description');
  assert.doesNotMatch(cta, /name and a photo\./i, 'closing CTA must not require a photo');
  assert.deepEqual([...cta.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ['/checkout'], 'closing CTA must link to neutral /checkout with no preselected format');
  const footer = componentSource(editorial, 'EditorialFooter');
  assert.doesNotMatch(footer, /made from your child&apos;s photo,/i, 'footer must not require a photo');
  assert.match(footer, /photo or a written description/i, 'footer must offer a written description');
  for (const [label, text] of [['HowItWorksSection', how], ['FinalCta', cta], ['EditorialFooter', footer]]) {
    assertPublicCopySafe(label, text);
  }
});

test('the shared proof-turnaround module is unchanged', () => {
  assert.equal(proofTurnaround.PROOF_TURNAROUND_WINDOW, '2–3 business days');
  assert.equal(proofTurnaround.PROOF_REVIEW_ASSURANCE, 'We write the story, illustrate every page, and build your proof before it reaches you.');
  assert.equal(proofTurnaround.PROOF_VOLUME_NOTE, 'When order volume is high, proofs can take longer than usual — we email you as soon as yours is ready.');
  assert.equal(proofTurnaround.PRINT_TIMING_AFTER_APPROVAL, 'After proof approval, timing depends on the print provider, destination, and shipping option.');
  assert.equal(proofTurnaround.PRINT_ARRIVAL_NOTE, 'Printed-book arrival dates are estimates and are not guaranteed.');
});

test('the after-order block server-renders shared facts with Hardcover first', async () => {
  assert.ok(existsSync(BLOCK_FILE), `${BLOCK_FILE} is missing`);
  const facts = await loadFacts();
  // typescript, react and react-dom are required project dependencies: a
  // missing toolchain must fail this test, never skip it.
  const ts: any = (await import('typescript')).default;
  const reactMod: any = await import('react');
  const serverMod: any = await import('react-dom/server');
  const createElement: any = reactMod.createElement ?? reactMod.default.createElement;
  const renderToStaticMarkup: any = serverMod.renderToStaticMarkup ?? serverMod.default.renderToStaticMarkup;
  const output = ts.transpileModule(read(BLOCK_FILE), {
    fileName: 'after-order-block.tsx',
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText as string;
  const rewritten = output.replace(/(['"])@\/lib\/([\w-]+)\1/g, (_m: string, _q: string, name: string) =>
    JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'lib', `${name}.ts`)).href));
  assert.doesNotMatch(rewritten, /['"]@\//, 'after-order block imports outside the pure src/lib facts');
  // Owner policy: the temporary SSR output is retained, not deleted.
  const dir = mkdtempSync(path.join(ROOT, '.tmp-after-order-ssr-'));
  {
    const file = path.join(dir, 'after-order-block.mjs');
    writeFileSync(file, rewritten);
    const mod = await import(pathToFileURL(file).href);
    const html: string = renderToStaticMarkup(createElement(mod.AfterOrderBlock));
    const text = html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.ok(text.includes('id="after-order"'));
    for (const step of facts.HOME_AFTER_ORDER_STEPS) {
      assert.ok(text.includes(step.title), `missing step title: ${step.title}`);
      assert.ok(text.includes(step.body), `missing step body: ${step.body}`);
    }
    const price = (id: string) => PUBLIC_CATALOG.products.find((p) => p.id === id)!.priceDisplay;
    for (const id of ['premium', 'digital', 'classic']) {
      assert.ok(text.includes(price(id)), `missing catalog price for ${id}`);
      assert.ok(text.includes(`href="/checkout?format=${id}"`), `missing checkout link for ${id}`);
    }
    assert.ok(text.indexOf(price('premium')) < text.indexOf(price('digital')), 'Hardcover must lead');
    assert.ok(text.indexOf(price('premium')) < text.indexOf(price('classic')), 'Hardcover must lead');
    assertPublicCopySafe('rendered after-order block', text.replace(/<[^>]+>/g, '\n'));
    assert.doesNotMatch(text, MANUAL_QA);
    assert.doesNotMatch(text, /refund|cancel/i);
  }
});
