/**
 * Duet trust + competitive gift-value scope (owner-authorized, local only).
 *
 * RED on the previous copy: the "Most loved" badge; a gift CTA with no value,
 * no-photo route, or real-book demo next to it; a no-photo FAQ that implied
 * "order now, photo later"; a checkout summary with no written-description
 * state; and a printed policy with no separation between refund rules and
 * cancellation requests. The optional shared policy module is imported
 * dynamically AFTER copy assertions, so a missing module is never the only
 * failure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { PUBLIC_CATALOG } from '../src/lib/public-catalog.ts';
import { PUBLIC_HOME_FAQS } from '../src/lib/public-faqs.ts';
import { buildPublicStructuredData } from '../src/lib/public-structured-data.ts';
import * as facts from '../src/lib/home-order-facts.ts';
import { checkoutDraftHasDirectMediaFiles, sanitizeSavedCheckoutDraft } from '../src/lib/checkout-saved-draft.ts';
import * as catalogRoute from '../src/app/api/public/v1/catalog/route.ts';
import * as llmsRoute from '../src/app/llms.txt/route.ts';

const EDITORIAL_FILE = 'src/components/editorial-site.tsx';
const CHECKOUT_FILE = 'src/app/checkout/checkout-form.tsx';
const POLICY_FILE = 'src/lib/public-order-policy.ts';
const PRINTED_Q = 'What is the refund policy for printed books?';
const DIGITAL_Q = 'What is the refund policy for digital orders?';
const PHOTO_Q = 'What if my photo isn’t ready yet — can I still order?';
const PRE = 'Printed books are refundable up until you approve the proof for print.';
const POST = 'After proof approval, we can only replace books with printing defects or fulfillment errors.';
const TERMS_SENTENCE = 'Because each book is personalized, approved printed orders generally cannot be canceled once submitted to print fulfillment.';

const read = (p: string) => readFileSync(p, 'utf8');
const withoutComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function faqAnswer(question: string): string {
  const entry = PUBLIC_HOME_FAQS.find(([q]) => q === question);
  assert.ok(entry, `missing homepage FAQ: ${question}`);
  return entry[1];
}

function componentSource(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start > -1, `missing component ${name}`);
  const next = /\n(?:export\s+)?function\s/g;
  next.lastIndex = start + 1;
  const m = next.exec(src);
  return src.slice(start, m ? m.index : undefined);
}

test('pricing carries no unsupported "Most loved" badge or competitor superlative; all three tiers remain', () => {
  const editorial = withoutComments(read(EDITORIAL_FILE));
  assert.doesNotMatch(editorial, /most loved/i);
  assert.doesNotMatch(editorial, /\bbest[- ]?sell|\bmost popular\b|\bnumber one\b|\bbetter than\b|\bcheaper than\b|\bcompetitor/i);
  for (const id of ['digital', 'softcover', 'hardcover']) assert.ok(editorial.includes(`catalogPrice('${id}')`), `tier ${id} missing`);
  assert.ok(editorial.includes("href={`/checkout?format=${tier.id === 'softcover' ? 'classic' : tier.id === 'hardcover' ? 'premium' : 'digital'}`}"), 'tier format query preserved');
  assert.deepEqual(
    PUBLIC_CATALOG.products.map((p) => [p.id, p.priceMinorUnits, p.priceDisplay]),
    [['digital', 1900, '$19'], ['classic', 3900, '$39'], ['premium', 6400, '$64']],
  );
});

test('the gift CTA explains hardcover value, surfaces the no-photo route, and links the existing real-book demo', () => {
  const raw = read(EDITORIAL_FILE);
  const editorial = withoutComments(raw);
  const hero = componentSource(editorial, 'HeroSection');
  const giftAt = hero.indexOf('data-home-gift-format');
  assert.ok(giftAt > -1, 'gift CTA missing');
  const end = hero.indexOf('Need inspiration?', giftAt);
  assert.ok(end > giftAt, 'story-idea picker must still follow the gift CTA');
  const near = hero.slice(giftAt, end);
  assert.ok(near.includes('Choose Hardcover · $64'), 'hardcover stays $64');
  const value: Array<[string, RegExp]> = [
    ['Custom Story option', /Custom Story option/],
    ['included PDF', /\bPDF\b/],
    ['full proof', /full digital proof/i],
    ['one consolidated revision round', /one consolidated revision round/i],
    ['US shipping', /US shipping/],
  ];
  for (const [label, pattern] of value) assert.match(near, pattern, `gift value omits ${label}`);
  assert.match(near, /no photo/i, 'no-photo route must sit next to the gift CTA');
  assert.match(near, /photo or a written description/i);
  assert.match(near, /before payment/i);
  assert.match(near, /href="#real-books"/, 'link the existing real-book demonstration');
  assert.doesNotMatch(near, /<img|<video|<source|\/assets\/|\/videos\//, 'no new or reused media near the gift CTA');
  assert.doesNotMatch(near, /discount|% off|\bsale\b|coupon|promo|free shipping|guarantee|arriv|\b\d+\s*pages?\b|privacy|private|secure|\bsafe/i, 'no discount, arrival, page, or privacy claims');
  assert.ok(raw.includes('href="/checkout?format=premium" prefetch={false} data-home-gift-format'), 'gift link query preserved');
  assert.ok(raw.includes('href="/checkout?direction=custom" prefetch={false}'), 'Custom Story link preserved');
  assert.ok(read('src/components/real-book-videos.tsx').includes('id="real-books"'), 'existing demo anchor');
  assert.ok(componentSource(editorial, 'EditorialHomePage').includes('<RealBookVideos compact />'), 'demo still mounted on the homepage');
  assert.match(editorial, /\['PDF copy', true, true, true\]/, 'comparison table must not contradict the included-PDF value');
  for (const asset of ['/assets/showcase/kings/page-15.jpg', '/assets/kind-dragon-v5/cover.jpg']) assert.ok(raw.includes(asset), `existing asset removed: ${asset}`);
});

test('the no-photo FAQ requires a photo or a written description before payment, not a photo later', () => {
  const answer = faqAnswer(PHOTO_Q);
  assert.match(answer, /before payment/i);
  assert.match(answer, /written description/i);
  assert.match(answer, /photo is not required/i);
  assert.doesNotMatch(answer, /place the order when you are ready/i);
  assert.doesNotMatch(answer, /photo later|later photo|add (?:the |your )?photo after/i);
  assert.ok(answer.includes(facts.HOME_PROOF_ESTIMATE_SENTENCE));
  const faq = (buildPublicStructuredData()['@graph'] as any[]).find((n) => n['@type'] === 'FAQPage');
  assert.deepEqual(faq.mainEntity.map((e: any) => [e.name, e.acceptedAnswer.text]), PUBLIC_HOME_FAQS.map(([q, a]) => [q, a]));
});

test('printed refund rules and cancellation requests share one separated canonical disclosure', async () => {
  const printed = faqAnswer(PRINTED_Q);
  assert.ok(printed.includes(PRE), 'pre-approval refund stays verbatim');
  assert.ok(printed.includes(POST), 'post-approval remedy stays verbatim');
  const cancelAt = printed.indexOf('Cancellation requests:');
  assert.equal(printed.indexOf('Refunds:'), 0, 'refund rules must be labeled first');
  assert.ok(cancelAt > printed.indexOf(POST), 'cancellation requests must be a separate later section');
  const requestPart = printed.slice(cancelAt);
  assert.ok(requestPart.includes(facts.HOME_PRINT_MANUAL_HOLD), 'approval is not printer submission');
  assert.ok(requestPart.includes(TERMS_SENTENCE), 'exact Terms sentence');
  assert.match(requestPart, /contact support@herostorybooks\.com promptly, even after approval/);
  assert.match(requestPart, /ask whether it can still be stopped before it is actually submitted to print/);
  assert.match(requestPart, /not a guaranteed cancellation/);
  assert.doesNotMatch(requestPart, /\brefundable\b|\bwill (?:be )?(?:cancel|refund|stop)|\b(?:can|may) (?:still )?(?:be )?cancel|\bentitle|\bright to\b|\bwithin \d|\bhours?\b/i, 'no cancellation or post-approval refund promise');
  assert.equal(PUBLIC_CATALOG.policies.refundPrinted, printed, 'catalog equals FAQ');
  for (const file of ['src/lib/public-faqs.ts', 'src/lib/public-catalog.ts']) {
    const src = read(file);
    assert.ok(!src.includes(PRE), `${file} must consume the shared disclosure, not restate it`);
    assert.match(src, /from '\.\/public-order-policy\.ts'/);
  }
  assert.ok(existsSync(POLICY_FILE), `${POLICY_FILE} is missing`);
  const policySrc = withoutComments(read(POLICY_FILE));
  assert.deepEqual([...policySrc.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]), ['./home-order-facts.ts', './site-url.ts']);
  assert.doesNotMatch(policySrc, /process\.|\bDate\b|fetch\(|console\.|import\(/);
  const policy: Record<string, any> = await import('../src/lib/public-order-policy.ts');
  assert.equal(policy.PRINTED_ORDER_POLICY, printed);
  assert.equal(policy.TERMS_PRINT_SUBMISSION_CANCELLATION, TERMS_SENTENCE);
  assert.equal(policy.PRINTED_PRE_APPROVAL_REFUND, PRE);
  assert.equal(policy.PRINTED_POST_APPROVAL_REMEDY, POST);
  const routeBody = JSON.parse(await catalogRoute.GET().text());
  assert.equal(routeBody.policies.refundPrinted, printed);
  assert.ok((await llmsRoute.GET().text()).includes(printed), 'llms.txt serves the shared disclosure');
  const faq = (buildPublicStructuredData()['@graph'] as any[]).find((n) => n['@type'] === 'FAQPage');
  assert.equal(faq.mainEntity.find((e: any) => e.name === PRINTED_Q).acceptedAnswer.text, printed);
});

test('Terms, digital finality, and revision protections are preserved', () => {
  const terms = read('src/app/terms/page.tsx');
  for (const sentence of [
    TERMS_SENTENCE,
    POST,
    'We do not print physical books until the proof is approved.',
    'Each order includes one consolidated revision round after the first proof',
    'Proof approval closes the book: later changes require a paid restart and cannot be made after printing begins.',
    'Last updated October 31, 2026',
  ]) assert.ok(terms.includes(sentence), `Terms changed: ${sentence}`);
  assert.equal((terms.match(/cancel/gi) ?? []).length, 2, 'Terms cancellation language unchanged');
  assert.equal(faqAnswer(DIGITAL_Q), 'Digital orders are fully refundable up until you approve the proof. Approving accepts the book, and the digital order is final from that point.');
  assert.equal(PUBLIC_CATALOG.policies.refundDigital, 'Digital orders are fully refundable up until the buyer approves the proof. Approving accepts the book, and the digital order is final from that point.');
  assert.equal(PUBLIC_CATALOG.policies.revisionsBeforeApproval, 'One consolidated revision round is included before approval. We also correct genuine identity, anatomy, text, and continuity errors we introduced. Nothing is printed until the buyer approves.');
  const revision = faqAnswer('What if my child doesn’t like the proof?');
  assert.ok(revision.includes('One consolidated revision round is included.'));
  assert.ok(revision.includes('$19 restart fee'));
});

test('checkout summary distinguishes photo added, written description added, or required before payment', () => {
  const src = read(CHECKOUT_FILE);
  const aside = src.slice(src.indexOf('data-testid="checkout-secondary-summary"'), src.indexOf('data-testid="checkout-primary-review"'));
  assert.match(aside, />\s*Hero appearance\s*</);
  assert.doesNotMatch(aside, />\s*Photos\s*</);
  assert.doesNotMatch(aside, /Add before proof/);
  assert.match(aside, /form\.photoFile\s*\?\s*"Photo added"\s*:\s*form\.characterNotes\.trim\(\)\s*\?\s*"Written description added"\s*:\s*"Required before payment"/);
  assert.ok(src.includes('Boolean(form.photoFile || form.characterNotes.trim()) &&'), 'payment gate unchanged');
  assert.ok(src.includes('const missingVoiceConsent = form.voiceFile != null && !form.voiceConsent;'), 'voice consent gate unchanged');
  assert.ok(src.includes('directUploadEnabled && directMediaFilesPresent && !directMediaConsent'), 'media consent gate unchanged');
  assert.ok(src.includes('I have permission to provide these photos, recordings, or documents and authorize'), 'consent copy unchanged');
  const progressive = read('src/lib/checkout-progressive.ts');
  assert.ok(progressive.includes('return Boolean(form.photoFile || form.characterNotes.trim());'));
  assert.ok(progressive.includes('customStorySelected && attachmentIsCoherent && !form.voiceConsent'));
});

test('checkout intro states accurate pre-payment requirements and saved-draft limits', () => {
  const src = read(CHECKOUT_FILE);
  const start = src.indexOf('id="checkout-story-direction-heading"');
  assert.ok(start > -1);
  const intro = src.slice(start, src.indexOf('{customStoryTheme &&', start));
  assert.doesNotMatch(intro, /Only a few things are required to start/);
  for (const pattern of [
    /Required before payment/,
    /book format/,
    /name/,
    /story direction/,
    /email/,
    /hero photo or a written appearance description/,
    /Custom Story also needs a memory, voice recording, or document/,
    /Printed books need delivery details before completing payment/,
    /person or pet you add/,
    /required details/,
    /save or cancel any open person draft/,
    /permission for any photos, recordings, or documents you attach/,
    /saved draft is not an order or payment/,
    /selected again after a reload/,
  ]) assert.match(intro, pattern);
  assert.doesNotMatch(intro, /at the payment step/, 'delivery details are not always collected at the payment step');
  assert.doesNotMatch(intro, /Custom Story also needs[^.]*permission/, 'permission must not read as Custom-Story-only');
  assert.doesNotMatch(intro, /permission for any file you attach/);
  assert.doesNotMatch(intro, /optional/i, 'remaining fields are not categorically optional');
});

test('saved drafts keep text and format but no files or consents, so files must be reselected', () => {
  const restored = sanitizeSavedCheckoutDraft({
    childName: 'Sam',
    characterNotes: 'curly hair',
    bookFormat: 'premium',
    photoFile: { name: 'a.jpg', size: 1 },
    photoDataUrl: 'data:image/jpeg;base64,AA',
    voiceFile: { name: 'a.m4a', size: 1 },
    voiceConsent: true,
    familyCharacters: [{ id: 'c1', role: 'sibling', photoFile: { name: 'b.jpg', size: 1 }, photoDataUrl: 'data:x' }],
  });
  assert.equal(restored.photoFile, null);
  assert.equal(restored.photoDataUrl, null);
  assert.equal(restored.voiceFile, null);
  assert.equal(restored.voiceConsent, false);
  assert.equal(restored.characterNotes, 'curly hair');
  assert.equal(restored.bookFormat, 'premium');
  assert.equal((restored.familyCharacters as any[])[0].photoFile, null);
  assert.equal(checkoutDraftHasDirectMediaFiles(restored as any), false);
  const src = read(CHECKOUT_FILE);
  assert.ok(src.includes('normalizeBookFormat(saved.bookFormat) || DEFAULT_BOOK_FORMAT'), 'saved-format restore unchanged');
  assert.ok(src.includes('resolveEntryFormatPreference(savedFormat, nextFormat, hasRestorableSaved)'), 'saved vs URL format choice unchanged');
});
