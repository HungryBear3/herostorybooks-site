import {
  PRINT_ARRIVAL_NOTE,
  PRINT_TIMING_AFTER_APPROVAL,
  PROOF_REVIEW_ASSURANCE,
  PROOF_VOLUME_NOTE,
} from './proof-turnaround.ts';
import {
  HOME_DIGITAL_DELIVERY,
  HOME_NO_GUARANTEE,
  HOME_PRINT_HOLD,
  HOME_PROOF_ESTIMATE_SENTENCE,
} from './home-order-facts.ts';
import { PRINTED_ORDER_POLICY } from './public-order-policy.ts';

/**
 * The homepage FAQ, verbatim — the single source for both the rendered
 * accordion in src/components/editorial-site.tsx and the FAQPage JSON-LD in
 * src/lib/public-structured-data.ts.
 *
 * Google requires a structured FAQ answer to match what a visitor can actually
 * read on the page. Sharing this array makes that identity structural rather
 * than something a test has to police after the two copies drift.
 *
 * Every answer here is public-facing copy. Nothing about a specific order,
 * customer, or child belongs in this file.
 */
export const PUBLIC_HOME_FAQS: Array<[string, string]> = [
  ['How personalized is the book?', 'Fully customizable. Every book can use your child’s name, age, interests, dedication, photo/character notes, and an optional 30-second voice note so the story can reflect their own ideas and phrases. We make the child the hero of the story instead of dropping their name into a generic template.'],
  ['Do I approve it before printing? Can I request changes?', 'Yes. Physical books are not printed until you approve the digital proof. Your order includes one consolidated revision round, followed by a final check for anything we missed from that request. We always correct genuine identity, anatomy, text, and continuity errors we introduced.'],
  ['How long does it take from order to delivery?', `${HOME_PROOF_ESTIMATE_SENTENCE} ${HOME_NO_GUARANTEE} ${PROOF_REVIEW_ASSURANCE} ${PROOF_VOLUME_NOTE} ${HOME_DIGITAL_DELIVERY} ${HOME_PRINT_HOLD} ${PRINT_TIMING_AFTER_APPROVAL} ${PRINT_ARRIVAL_NOTE}`],
  ['Will it arrive in time for a birthday or gift deadline?', `We do not promise a printed-book arrival date. ${PRINT_TIMING_AFTER_APPROVAL} ${PRINT_ARRIVAL_NOTE} If timing is tight, the Digital PDF is the safer option because it has no printing or shipping step.`],
  ['Which option is safest for a gift with a deadline?', `The Digital PDF. The full file arrives with your proof email and there is no printing or shipping step, so there’s no carrier timing risk — you can print it at home or share the downloaded file. A printed softcover or hardcover is an optional upgrade. ${HOME_PRINT_HOLD} Arrival depends on the order date, proof approval timing, print submission, and your carrier.`],
  ['What if my photo isn’t ready yet — can I still order?', `Yes — a photo is not required. Before payment, checkout needs either one clear photo of the hero or a written description of their appearance, such as age, hair, skin tone, and a favorite outfit. Prefer not to upload a photo? Describe the hero instead, and we draw them as a storybook character from your description rather than matching a real face. ${HOME_PROOF_ESTIMATE_SENTENCE} ${HOME_DIGITAL_DELIVERY}`],
  ['Can I send it as a gift or surprise someone?', 'Yes. Add a dedication and gift message at checkout. The proof email goes to whoever you list as the buyer, not the recipient, so the surprise stays intact.'],
  ['What if my child doesn’t like the proof?', 'Review the full proof and send one complete list of requested changes. One consolidated revision round is included. After production begins, new photos, characters, scenes, major story changes, or a new creative direction require a $19 restart fee and reset the timeline. Once you approve, later changes require a paid restart and cannot be made after printing begins.'],
  ['What is the refund policy for digital orders?', 'Digital orders are fully refundable up until you approve the proof. Approving accepts the book, and the digital order is final from that point.'],
  ['What is the refund policy for printed books?', PRINTED_ORDER_POLICY],
  ['Do you ship internationally?', 'For launch, printed books ship within the US only. International buyers can order the Digital PDF from anywhere with a US-billed payment method.'],
  ['Can I order multiple copies?', 'Yes. Add the book to checkout once for the personalization, then email support after approval and we’ll arrange additional softcover or hardcover prints at a reduced rate.'],
  ['What kind of photo should I upload?', 'One clear, well-lit, front-facing photo where your child’s face is in focus. Phone snapshots are fine — we don’t need a studio portrait. A recent everyday photo usually works best.'],
];
