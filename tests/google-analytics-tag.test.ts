import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const layoutSource = readFileSync(new URL('../src/app/layout.tsx', import.meta.url), 'utf8');
const analyticsSource = readFileSync(new URL('../src/lib/analytics.ts', import.meta.url), 'utf8');
const pageViewSource = readFileSync(new URL('../src/components/analytics-page-view.tsx', import.meta.url), 'utf8');

test('provider bootstrap remains disabled pending separate activation', () => {
  const layout = readFileSync(new URL('../src/app/layout.tsx', import.meta.url), 'utf8');
  const consent = readFileSync(new URL('../src/components/analytics-choices.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(layout + consent, /<Script|googletagmanager\.com|gtag\('config'/);
  assert.match(layout, /<AnalyticsChoices/);
});

test('shared analytics layer forwards HSB funnel events to gtag once when available', () => {
  assert.match(analyticsSource, /window\.gtag\('event', event, googleSafeProps\(record\)\)/);
  assert.doesNotMatch(analyticsSource, /dataLayer\.push\(record\)/);
  assert.match(analyticsSource, /props\.page_location = pageLocation/);
  assert.match(analyticsSource, /props\.page_referrer = sanitizedPageReferrer\(\)/);
  assert.doesNotMatch(analyticsSource, /trackVercelEvent|@vercel\/analytics/);
});

test('malformed analytics cookies cannot abort checkout payload construction', async () => {
  const { safeDecodeCookieValue } = await import('../src/lib/analytics.ts');
  assert.equal(safeDecodeCookieValue('GA1.1.123.456'), 'GA1.1.123.456');
  assert.equal(safeDecodeCookieValue('broken%cookie'), '');
  assert.match(analyticsSource, /safeDecodeCookieValue\(gaCookie\.slice\(4\)\)/);
});

test('global page views track pathname changes without query strings', () => {
  assert.match(pageViewSource, /usePathname\(\)/);
  assert.match(pageViewSource, /trackPageView\(pathname\)/);
  assert.doesNotMatch(pageViewSource, /useSearchParams|window\.location\.search/);
  assert.doesNotMatch(analyticsSource, /window\.location\.href/);
  assert.match(analyticsSource, /window\.location\.origin/);
});

test('runtime payload strips PII and preserves first-touch campaign attribution across navigation', async () => {
  const calls: unknown[][] = [];
  const storage = new Map<string, string>([['hsb:analytics:v1','yes']]);
  const mockWindow = {
    location: new URL(
      'https://herostorybooks.com/checkout?childName=PrivateName&utm_source=telegram&utm_medium=social&utm_campaign=launch',
    ),
    gtag: (...args: unknown[]) => calls.push(args),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  };
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: mockWindow,
  });
  const mockDocument = {
    referrer: 'https://herostorybooks.com/?childName=PriorName&utm_source=telegram',
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: mockDocument,
  });

  try {
    const { track, trackPageView } = await import('../src/lib/analytics.ts');
    const { recordBrowserAttributionLanding } = await import('../src/lib/attribution-contract.ts');
    recordBrowserAttributionLanding();
    trackPageView('/checkout');
    mockWindow.location = new URL('https://herostorybooks.com/thank-you');
    track('purchase_intent', { bookFormat: 'digital' });
    mockDocument.referrer = '';
    track('start_checkout');

    const eventCall = calls.find((call) => call[0] === 'event' && call[1] === 'page_view');
    assert.ok(eventCall);
    const eventParams = eventCall[2] as Record<string, unknown>;
    assert.equal(eventParams.page_location, 'https://herostorybooks.com/checkout');
    assert.equal(eventParams.page_referrer, 'https://herostorybooks.com');
    assert.equal(eventParams.pathname, '/checkout');

    const purchaseCall = calls.find(
      (call) => call[0] === 'event' && call[1] === 'purchase_intent',
    );
    assert.ok(purchaseCall);
    const purchaseParams = purchaseCall[2] as Record<string, unknown>;
    assert.equal(purchaseParams.utm_source, 'telegram');
    assert.equal(purchaseParams.utm_medium, 'social');
    assert.equal(purchaseParams.utm_campaign, 'launch');
    assert.equal(purchaseParams.page_location, 'https://herostorybooks.com/thank-you');

    const directVisitCall = calls.find(
      (call) => call[0] === 'event' && call[1] === 'start_checkout',
    );
    assert.ok(directVisitCall);
    assert.equal((directVisitCall[2] as Record<string, unknown>).page_referrer, '');

    assert.equal(calls.some((call) => call[0] === 'set'), false);
    for (const call of calls.filter((call) => call[0] === 'event')) {
      const campaign = Object.fromEntries(Object.entries(call[2] as Record<string, unknown>)
        .filter(([key]) => key.startsWith('campaign_')));
      assert.deepEqual(campaign, {
        campaign_source: 'telegram',
        campaign_medium: 'social',
        campaign_name: 'launch',
        campaign_content: '',
      });
    }

    const serialized = JSON.stringify(calls);
    assert.match(serialized, /page_view/);
    assert.match(serialized, /utm_source/);
    assert.doesNotMatch(serialized, /PrivateName|PriorName|childName/);
  } finally {
    if (priorWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window');
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: priorWindow });
    }
    if (priorDocument === undefined) {
      Reflect.deleteProperty(globalThis, 'document');
    } else {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: priorDocument,
      });
    }
  }
});

test('Stripe Checkout returns preserve the original session attribution', async () => {
  const calls: unknown[][] = [];
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {getItem: (key: string) => key === 'hsb:analytics:v1' ? 'yes' : null},
      location: new URL('https://herostorybooks.com/thank-you'),
      gtag: (...args: unknown[]) => calls.push(args),
      sessionStorage: { getItem: () => null, setItem: () => undefined },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { referrer: 'https://checkout.stripe.com/c/pay/cs_live_private' },
  });

  try {
    const { isUnwantedReferral, trackPageView } = await import('../src/lib/analytics.ts');
    assert.equal(isUnwantedReferral('https://checkout.stripe.com/c/pay/private'), true);
    assert.equal(isUnwantedReferral('https://facebook.com/story'), false);
    trackPageView('/thank-you');
    const eventCall = calls.find((call) => call[0] === 'event' && call[1] === 'page_view');
    assert.ok(eventCall);
    assert.equal((eventCall[2] as Record<string, unknown>).page_referrer, '');
    assert.equal((eventCall[2] as Record<string, unknown>).ignore_referrer, true);
    assert.doesNotMatch(JSON.stringify(calls), /cs_live_private/);
  } finally {
    if (priorWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: priorWindow });
    if (priorDocument === undefined) Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: priorDocument });
  }
});

test('GA cookie parsing refuses access without browser consent', async () => {
  const priorDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { cookie: 'other=x; _ga=GA1.1.123456789.987654321; consent=yes' },
  });
  try {
    const { currentGaClientId } = await import('../src/lib/analytics.ts');
    assert.equal(currentGaClientId(), null);
  } finally {
    if (priorDocument === undefined) Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: priorDocument });
  }
});
