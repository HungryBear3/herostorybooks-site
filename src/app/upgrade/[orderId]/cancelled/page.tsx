import { getSupportEmail } from '@/lib/order-email';
export const dynamic = 'force-dynamic';
export const metadata = {
  title: 'Printed copy · Hero Story Books',
  robots: { index: false, follow: false },
};

// Stripe's cancel target. The chooser token lives only in the email link's
// fragment, so this page cannot and does not re-open the chooser itself.
export default async function UpgradeCancelledPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const supportEmail = getSupportEmail();
  return (
    <main className="min-h-screen bg-cream px-4 py-12 sm:py-16">
      <div className="max-w-xl mx-auto space-y-6 text-center">
        <p className="text-xs uppercase tracking-widest text-gray-500">Printed copy payment status</p>
        <h1 className="font-serif text-3xl font-bold text-forest">You left the payment page</h1>
        <p className="text-gray-700">This page does not confirm whether a payment went through. If you submitted payment or are unsure, do not start another checkout. Contact <a className="underline" href={`mailto:${supportEmail}`}>{supportEmail}</a> with the order ID below so we can check first.</p>
        <p className="text-gray-700">If you did not submit payment, you can return using the private link from our email. The live price may have changed.</p>
        <p className="text-xs text-gray-400 pt-2">Order ID · {orderId}</p>
      </div>
    </main>
  );
}
