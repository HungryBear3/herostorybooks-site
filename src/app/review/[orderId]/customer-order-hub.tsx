import type { CustomerOrderProgress } from '@/lib/customer-order-progress';

const steps: Record<CustomerOrderProgress['stage'], { title: string; detail: string }> = {
  details: { title: 'Check your book details', detail: 'We could not confirm a photo or appearance description in this order. If you still need to provide one, reply to your order email for help with the existing order. Do not place another order.' },
  waiting: { title: 'Waiting for your proof', detail: 'Your current proof is not ready to review here yet. For a first proof, allow 2–3 business days after payment AND receipt of your photo or description. If you just made changes, wait for the updated proof; the first-proof estimate is not a revision deadline.' },
  review: { title: 'Your next step: review the proof', detail: 'Review every page and the full current PDF below. Submit any changes together as one revision round. Approve only when the whole book is ready.' },
  revision: { title: 'Your changes are with the team', detail: 'Wait for the revised proof before your final check. Final approval stays paused while requested wording changes are unresolved.' },
  approved: { title: 'Proof approved', detail: 'Your approval is recorded. Approval is not confirmation of printing, shipping, or delivery. Contact support if you need an update. There’s no need to order again.' },
  delivery: { title: 'Your digital book is ready', detail: 'The order is marked complete. This page does not confirm that a delivery email was sent. If you received a delivery link, use it for your final PDF; otherwise contact support rather than paying again.' },
  production: { title: 'Your book is in print production', detail: 'A print job is recorded as in production. This page does not confirm that an update email was sent or that tracking is available. Contact support if you need an update; do not place another order.' },
  shipped: { title: 'Your book has shipped', detail: 'The order is marked shipped. This page does not confirm that a shipping email was sent or that tracking is available. If you received a tracking link, use it for carrier updates; otherwise contact support. Shipping is not confirmation that the parcel has been delivered.' },
  support: { title: 'Your order needs a status check', detail: 'Please reply to your order email so the team can confirm the next step. Do not pay again or assume a print submission succeeded while the outcome is being checked.' },
};

export default function CustomerOrderHub({ progress }: { progress?: CustomerOrderProgress }) {
  const step = progress && Object.prototype.hasOwnProperty.call(steps, progress.stage) ? steps[progress.stage] : steps.support;
  return (
    <section aria-labelledby="order-hub-title" className="mb-6 rounded-2xl border border-forest/20 bg-white p-5 shadow-sm sm:p-6" data-testid="customer-order-hub">
      <p className="text-xs font-semibold uppercase tracking-widest text-gray-500">Your private order hub</p>
      <h2 id="order-hub-title" className="mt-2 font-serif text-2xl text-forest">{step.title}</h2>
      <p className="mt-3 text-sm leading-relaxed text-gray-700">{step.detail}</p>
      <div className="mt-4 flex flex-wrap gap-3">
        {progress?.stage === 'review' && <a href="#proof-review" className="rounded-xl bg-forest px-5 py-3 text-sm font-semibold text-white">Review your book below</a>}
        <a href="mailto:support@herostorybooks.com" className="rounded-xl border border-gray-300 px-5 py-3 text-sm font-semibold text-forest">Contact support</a>
        <a href="/" rel="noreferrer" className="rounded-xl px-5 py-3 text-sm text-gray-600 underline">Return to home</a>
      </div>
      <div className="mt-5 border-t border-gray-100 pt-4">
        <h3 className="text-sm font-semibold text-forest">Want a printed copy?</h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-600">
          {progress?.printUpgrade === 'already_paid'
            ? 'Your print-upgrade payment is recorded. This is not confirmation of printing or shipping. Do not pay again; contact support about the next step for your existing upgrade.'
            : progress?.printUpgrade === 'separate_offer'
            ? 'A print upgrade requires a separate private offer and an eligibility check. If the team has sent you an offer, open that original email link. This review link does not authorize an upgrade or a payment.'
            : 'A print upgrade is not available from this page. Contact support about your existing order; do not start another checkout to resolve a payment or print-status question.'}
        </p>
      </div>
      <p className="mt-4 text-xs leading-relaxed text-gray-500">Keep your private order link to yourself. Returning home does not revoke it or end access in other tabs.</p>
    </section>
  );
}
