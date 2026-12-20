/**
 * Homepage after-order block, mounted directly above the FAQ.
 *
 * Every timing sentence comes from src/lib/home-order-facts.ts (the same facts
 * the FAQ and its JSON-LD read) and every price comes from PUBLIC_CATALOG, so
 * this block cannot state a timing or a price the rest of the page does not.
 * Server component with plain links: no client state and no tracking hooks.
 */
import { PUBLIC_CATALOG, type PublicProductId } from '@/lib/public-catalog';
import { HOME_AFTER_ORDER_STEPS } from '@/lib/home-order-facts';

/** Checkout format ids are the catalog ids (digital / classic / premium). */
function offer(id: PublicProductId) {
  const product = PUBLIC_CATALOG.products.find((p) => p.id === id);
  if (!product) throw new Error(`No public catalog product ${id}`);
  return { id, name: product.name, price: product.priceDisplay, href: `/checkout?format=${id}` };
}

export function AfterOrderBlock() {
  const primary = offer('premium');
  const others = (['digital', 'classic'] as const).map(offer);
  return (
    <section id="after-order" aria-labelledby="after-order-heading" className="mx-auto max-w-4xl scroll-mt-24 px-5 pt-16 md:px-8">
      <div className="rounded-3xl border border-[#d8c6a2] bg-[#fff8ec] p-7 shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)] md:p-10">
        <div className="mb-3 text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">After you order</div>
        <h2 id="after-order-heading" className="font-serif text-3xl font-medium leading-tight text-[#1f1a16] md:text-4xl">What happens after you order</h2>
        <ol className="mt-6 space-y-5">
          {HOME_AFTER_ORDER_STEPS.map((step, index) => (
            <li key={step.title} className="flex gap-4">
              <span aria-hidden="true" className="inline-grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#a64c4c] font-serif text-base text-white">{index + 1}</span>
              <div>
                <h3 className="font-serif text-xl font-semibold text-[#1f1a16]">{step.title}</h3>
                <p className="mt-1 text-sm leading-6 text-[#695f54]">{step.body}</p>
              </div>
            </li>
          ))}
        </ol>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <a href={primary.href} className="inline-flex items-center justify-center rounded-full bg-[#1f1a16] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#fff8ec] transition hover:bg-[#332a22]">{`Choose ${primary.name} · ${primary.price}`}</a>
          {others.map((item) => (
            <a key={item.id} href={item.href} className="inline-flex items-center justify-center rounded-full border border-[#c9b891] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#1f1a16] transition hover:border-[#a64c4c] hover:text-[#a64c4c]">{`${item.name} · ${item.price}`}</a>
          ))}
        </div>
      </div>
    </section>
  );
}
