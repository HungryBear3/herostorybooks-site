/**
 * Homepage after-order facts: the single source for the homepage after-order
 * block (src/components/after-order-block.tsx), the visible FAQ, and the
 * FAQPage JSON-LD (both read src/lib/public-faqs.ts, which reads this file).
 *
 * Pure string constants only. The only import is the shared proof-turnaround
 * module, which this file consumes but never redefines; that module is shared
 * with checkout, email, and status surfaces and is deliberately not edited.
 *
 * Facts (owner brief):
 *   - the proof estimate is usually PROOF_TURNAROUND_WINDOW counted from BOTH
 *     payment AND the required personalization (a photo OR a written
 *     description), never from the photo alone;
 *   - no proof or delivery date is guaranteed; high volume can take longer;
 *   - the full Digital PDF arrives with the proof email;
 *   - physical books need proof approval AND are then held for manual print
 *     submission, so approval does not automatically send a book to print.
 *
 * No manual proof QA is promised here (see PROOF_REVIEW_ASSURANCE), and no
 * refund or cancellation right is stated or implied.
 */
import {
  PRINT_ARRIVAL_NOTE,
  PRINT_TIMING_AFTER_APPROVAL,
  PROOF_TURNAROUND_WINDOW,
  PROOF_VOLUME_NOTE,
} from './proof-turnaround.ts';

/** What must be in hand before the proof estimate starts. */
export const HOME_PROOF_CLOCK_START =
  'we have both your payment and the required personalization (a photo or a written description of your child)';

/** Inline phrase, e.g. "We email your digital proof first, <this>." */
export const HOME_PROOF_ESTIMATE = `usually ${PROOF_TURNAROUND_WINDOW} after ${HOME_PROOF_CLOCK_START}`;

export const HOME_PROOF_ESTIMATE_SENTENCE = `Digital proofs are usually ready ${PROOF_TURNAROUND_WINDOW} after ${HOME_PROOF_CLOCK_START}.`;

export const HOME_NO_GUARANTEE =
  'These are estimates, not guarantees: we do not promise a specific proof date or delivery date.';

export const HOME_DIGITAL_DELIVERY =
  'Digital orders get the full PDF with the proof email, so there is no printing or shipping step.';

export const HOME_PRINT_APPROVAL_GATE = 'Physical books are printed only after you approve the proof.';

export const HOME_PRINT_MANUAL_HOLD =
  'Approved print orders are then held for manual submission to our print partner, so approval does not automatically send a book to the printer.';

export const HOME_PRINT_HOLD = `${HOME_PRINT_APPROVAL_GATE} ${HOME_PRINT_MANUAL_HOLD}`;

export type HomeAfterOrderStep = { title: string; body: string };

export const HOME_AFTER_ORDER_STEPS: ReadonlyArray<HomeAfterOrderStep> = [
  {
    title: 'Your proof estimate starts with payment and personalization',
    body: [HOME_PROOF_ESTIMATE_SENTENCE, HOME_NO_GUARANTEE, PROOF_VOLUME_NOTE].join(' '),
  },
  {
    title: 'Your proof email',
    body: [HOME_DIGITAL_DELIVERY, 'Printed orders receive the same digital proof to review.'].join(' '),
  },
  {
    title: 'Printed books wait for your approval',
    body: [HOME_PRINT_HOLD, PRINT_TIMING_AFTER_APPROVAL, PRINT_ARRIVAL_NOTE].join(' '),
  },
];
