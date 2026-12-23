/** Pre-pay Stripe authority for expedited checkout only. Verifies the configured key's mode, the intended
 * Lulu environment and the actual account before any lock, provisioning marker or create, then binds every
 * Session call to that exact key. Only the SDK transport is injectable; nothing here qualifies by default.
 */
import { getOptionalStripeSecretKey } from './stripe-env.ts';
import { refuse, sha256, type InitialShippingProviderQualificationV1 } from './initial-shipping-contract.ts';
import type { ProviderCheckoutSession, ProviderCheckoutSessionRequest } from './checkout-session-provisioning.ts';

export interface ShippingStripeTransport {
  retrieveAccount(): Promise<{ id: string }>;
  createCheckoutSession(request: ProviderCheckoutSessionRequest): Promise<ProviderCheckoutSession>;
  retrieveCheckoutSession(stripeSessionId: string): Promise<ProviderCheckoutSession>;
}
/** Must construct a client for exactly this key, never re-read configuration. */
export type OpenShippingStripe = (secretKey: string) => ShippingStripeTransport;

const LULU_LIVE_ORIGIN = 'https://api.lulu.com';
const LULU_SANDBOX_ORIGIN = 'https://api.sandbox.lulu.com';

export async function qualifyShippingStripe(provider: InitialShippingProviderQualificationV1, open: OpenShippingStripe | undefined) {
  const livemode = provider.stripeLivemode;
  const key = getOptionalStripeSecretKey();
  if (!open || !key || !key.startsWith(livemode ? 'sk_live_' : 'sk_test_') ||
    provider.endpointOrigin !== (livemode ? LULU_LIVE_ORIGIN : LULU_SANDBOX_ORIGIN)) return refuse('provider_unqualified');
  const assertCurrent = (): void => { if (getOptionalStripeSecretKey() !== key) refuse('provider_unqualified'); };
  let transport: ShippingStripeTransport;
  let accountId: unknown;
  try { transport = open(key); accountId = (await transport.retrieveAccount())?.id; }
  catch { return refuse('provider_unqualified'); }
  assertCurrent();
  if (typeof accountId !== 'string' || !/^acct_[A-Za-z0-9]+$/.test(accountId) ||
    sha256(accountId) !== provider.stripeAccountBinding) return refuse('provider_unqualified');
  const bound = transport;
  return Object.freeze({
    livemode,
    assertCurrent,
    // Drift is checked before the call only: a created Session must reach the durable candidate write.
    async createCheckoutSession(request: ProviderCheckoutSessionRequest): Promise<ProviderCheckoutSession> {
      assertCurrent(); return bound.createCheckoutSession(request);
    },
    async retrieveCheckoutSession(stripeSessionId: string): Promise<ProviderCheckoutSession> {
      assertCurrent(); return bound.retrieveCheckoutSession(stripeSessionId);
    },
  });
}
