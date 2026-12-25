import { getSupportEmail } from '@/lib/order-email';
import { getOrder } from '@/lib/orders';
import { printUpgradeCheckoutStatusView } from '@/lib/print-upgrade-checkout';
import { PendingPrintPaymentRefresh } from './pending-refresh';

// Honest about payment state: the view is derived from the persisted record
// keyed by the Session id Stripe redirected with, never from the URL alone.
// It carries no name, email or address.
export const dynamic = 'force-dynamic';
export const metadata = {
  title: 'Printed copy · Hero Story Books',
  robots: { index: false, follow: false },
};

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export default async function UpgradeDonePage({
  params,
  searchParams,
}: {
  params: Promise<{ orderId: string }>;
  searchParams?: Promise<{ sessionId?: string }>;
}) {
  const { orderId } = await params;
  const supportEmail = getSupportEmail();
  const sessionId = ((await searchParams) ?? {}).sessionId?.trim() || null;
  const validSession = sessionId && sessionId.startsWith('cs_') && sessionId.length <= 256 ? sessionId : null;
  const order = validSession && orderId.length <= 128 ? await getOrder(orderId).catch(() => null) : null;
  const view = order ? printUpgradeCheckoutStatusView(order, validSession) : { status: 'unknown' as const };
  const formatName = 'targetFormat' in view ? (view.targetFormat === 'premium' ? 'hardcover' : 'softcover') : null;

  return (
    <main className="min-h-screen bg-cream px-4 py-12 sm:py-16">
      <div className="max-w-xl mx-auto space-y-6 text-center">
        <p className="text-xs uppercase tracking-widest text-gray-500">Printed copy payment status</p>
        {view.status === 'paid' && (
          <>
            <h1 className="font-serif text-3xl sm:text-4xl font-bold text-forest">Payment received — thank you</h1>
            <p className="text-gray-700">
              We received a total of {dollars(view.amountTotalCents)} for your {formatName} copy, under the terms shown at checkout.
            </p>
            <p className="text-gray-700">
              Next, we prepare the print files for the {formatName} and check them by hand. Nothing is printed automatically. The final interior may include added pages with printed content. Approving your book or paying does not approve any added pages. The complete final interior, including any added pages, must be approved by you before printing. Your approval alone does not release the book to print: our print-readiness check and the release to print are separate steps.
            </p>
          </>
        )}
        {view.status === 'pending' && (
          <>
            <h1 className="font-serif text-3xl font-bold text-forest">Confirming your order…</h1>
            <PendingPrintPaymentRefresh />
          </>
        )}
        {view.status === 'expired' && (
          <>
            <h1 className="font-serif text-3xl font-bold text-forest">That payment page expired</h1>
            <p className="text-gray-700">This payment page is no longer active. Expiry alone does not confirm whether a payment went through.</p>
          </>
        )}
        {view.status === 'unknown' && (
          <>
            <h1 className="font-serif text-3xl font-bold text-forest">We could not match this payment page</h1>
            <p className="text-gray-700">If you just paid, give it a minute and open the confirmation from Stripe again.</p>
          </>
        )}
        {(view.status === 'expired' || view.status === 'unknown') && (
          <p className="text-gray-700">If you submitted payment or are unsure, do not start another checkout. Contact <a className="underline" href={`mailto:${supportEmail}`}>{supportEmail}</a> with the order ID below so we can check first.</p>
        )}
        <p className="text-xs text-gray-400 pt-2">Order ID · {orderId}</p>
      </div>
    </main>
  );
}
