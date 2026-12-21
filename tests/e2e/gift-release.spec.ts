/**
 * Release regressions for gift entry, the step-1 format receipt, saved-draft
 * restoration and entry-theme telemetry, in a real browser at 390px and 1440px.
 *
 * Hermetic: installHandoffHarness mocks /api/order, serves checkout.stripe.com
 * from an in-memory stub and aborts every other off-origin request (analytics
 * vendors included). No real order, session or charge is possible. Local DOM
 * interaction here is synthetic UI evidence, not payment or backend proof.
 */
import { test, expect, type Page } from '@playwright/test';
import {
  STRIPE_SESSION_URL,
  STRIPE_STUB_MARKER,
  fillCheckoutToReview,
  installHandoffHarness,
} from './checkout-handoff-harness.ts';

type Draft = Record<string, unknown>;
type HsbEvent = { event: string } & Record<string, unknown>;

const DRAFT_KEY = 'hsb_order_v1';
const CONSENT_KEY = 'hsb:analytics:v1';
const SEEDED_KEY = 'e2e:gift-release:seeded';
const NOT_CHOSEN = 'Format: not chosen yet';
const CONFLICT = 'Your saved book and this link use different formats.';
const SAVED_FORMAT_DRAFT: Draft = { theme: 'space-voyager', childName: 'Testhero', bookFormat: 'classic' };
const MESSAGE_ONLY_DRAFT: Draft = { giftMessage: 'Happy birthday from all of us', occasion: 'birthday', childName: '', theme: '', bookFormat: '' };

async function seed(page: Page, draft: Draft | null, consent: string | null = null) {
  await page.addInitScript(
    ({ draft, consent, keys }) => {
      // Seed once per tab so a reload observes only what the app persisted.
      if (sessionStorage.getItem(keys.seeded)) return;
      sessionStorage.setItem(keys.seeded, '1');
      if (consent) localStorage.setItem(keys.consent, consent);
      if (draft) {
        localStorage.setItem(keys.draft, JSON.stringify({
          familyCharacters: [], mustInclude: [], mustIncludeOther: '', email: '',
          ...draft, savedAt: Date.now(),
        }));
      }
    },
    { draft, consent, keys: { seeded: SEEDED_KEY, consent: CONSENT_KEY, draft: DRAFT_KEY } },
  );
}

const savedDraft = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null') as Draft | null, DRAFT_KEY);

const hsbEvents = (page: Page) =>
  page.evaluate(() => (window as unknown as { hsbEvents?: HsbEvent[] }).hsbEvents ?? []);

const stepViews = async (page: Page) =>
  (await hsbEvents(page)).filter((record) => record.event === 'checkout_step_view');

/** The receipt renders only after the client entry effect ran: hydration proof. */
async function entryReady(page: Page) {
  await expect(page.getByRole('heading', { level: 1, name: 'Hero details' })).toBeVisible();
  const receipt = page.getByTestId('checkout-format-receipt');
  await expect(receipt).toBeVisible();
  return receipt;
}

async function expectNoHorizontalOverflow(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

/** Whole-page PNG evidence of the actual rendered state, written to this test's output dir. */
async function captureState(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
}

for (const width of [390, 1440] as const) {
  test.describe(`${width}px`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
    });

    test('fresh gift entry is neutral; an explicit premium link names Hardcover', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await page.goto('/checkout?occasion=birthday');
      let receipt = await entryReady(page);
      await expect(receipt).toContainText(NOT_CHOSEN);
      for (const price of ['$19', '$39', '$64']) await expect(receipt).toContainText(price);
      await expect(receipt).not.toContainText('Your format');
      const choices = receipt.getByRole('group', { name: 'Choose a format' });
      await expect(choices.getByRole('button')).toHaveCount(3);
      for (const name of ['Digital · $19', 'Softcover · $39', 'Hardcover · $64']) {
        await expect(choices.getByRole('button', { name, exact: true })).toBeEnabled();
      }
      await expectNoHorizontalOverflow(page, width);
      await captureState(page, `gift-fresh-neutral-${width}`);
      expect(await savedDraft(page)).toBeNull();

      await page.goto('/checkout?occasion=birthday&format=premium');
      receipt = await entryReady(page);
      await expect(receipt).toContainText('Your format: Hardcover · $64');
      await expect(receipt).not.toContainText(NOT_CHOSEN);
      await expect(receipt.getByRole('button', { name: 'Change format', exact: true })).toBeVisible();
      await expect(receipt.getByRole('status')).toHaveCount(0);
      await captureState(page, `gift-premium-receipt-${width}`);
      await expect.poll(() => savedDraft(page)).toMatchObject({ bookFormat: 'premium', theme: '' });
      expect(harness.orderRequests).toHaveLength(0);
    });

    test('saved format conflict: keyboard Keep holds the saved format and focuses Change', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await seed(page, SAVED_FORMAT_DRAFT);
      await page.goto('/checkout?format=premium');
      const receipt = await entryReady(page);
      await expect(receipt.getByRole('status')).toContainText(CONFLICT);
      const keep = receipt.getByRole('button', { name: 'Keep Softcover · $39', exact: true });
      const switchTo = receipt.getByRole('button', { name: 'Switch to Hardcover · $64', exact: true });
      const change = receipt.getByRole('button', { name: 'Change format', exact: true });
      await expect(change).toHaveCount(0);
      await expectNoHorizontalOverflow(page, width);
      await captureState(page, `gift-format-conflict-${width}`);
      await keep.focus();
      await page.keyboard.press('Tab');
      await expect(switchTo).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(keep).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(keep).toHaveCount(0);
      await expect(change).toBeFocused();
      await captureState(page, `gift-keep-change-focused-${width}`);
      await expect(receipt).toContainText('Saved book:');
      await expect(receipt).toContainText('Softcover · $39');
      await expect.poll(() => savedDraft(page)).toMatchObject({ bookFormat: 'classic', theme: 'space-voyager' });

      // Reload: the saved format still wins; the link format is offered again, never applied.
      await page.reload();
      await expect((await entryReady(page)).getByRole('status')).toContainText(CONFLICT);
      expect((await savedDraft(page))?.bookFormat).toBe('classic');
      expect(harness.orderRequests).toHaveLength(0);
    });

    test('saved format conflict: keyboard Switch applies the link format, focuses Change, survives reload', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await seed(page, SAVED_FORMAT_DRAFT);
      await page.goto('/checkout?format=premium');
      const receipt = await entryReady(page);
      const switchTo = receipt.getByRole('button', { name: 'Switch to Hardcover · $64', exact: true });
      const change = receipt.getByRole('button', { name: 'Change format', exact: true });
      await switchTo.focus();
      await page.keyboard.press('Space');
      await expect(switchTo).toHaveCount(0);
      await expect(change).toBeFocused();
      await captureState(page, `gift-switch-change-focused-${width}`);
      await expect(receipt).toContainText('Your format: Hardcover · $64');
      await expect.poll(() => savedDraft(page)).toMatchObject({ bookFormat: 'premium', theme: 'space-voyager', childName: 'Testhero' });

      await page.reload();
      const restored = await entryReady(page);
      await expect(restored.getByRole('status')).toHaveCount(0);
      await expect(restored).toContainText('Saved book:');
      await expect(restored).toContainText('Hardcover · $64');
      await expect(change).toBeVisible();
      // Passive restore never moves focus.
      await expect(change).not.toBeFocused();
      expect(harness.orderRequests).toHaveLength(0);
    });

    test('saved blank theme and format stay blank against URL direction, format and name, across reload', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await seed(page, { childName: 'Testhero', theme: '', bookFormat: '' });
      await page.goto('/checkout?direction=space&format=premium&occasion=birthday&childName=Urlname');
      for (const pass of ['entry', 'reload']) {
        if (pass === 'reload') await page.reload();
        const receipt = await entryReady(page);
        await expect(receipt).toContainText(NOT_CHOSEN);
        await expect(page.locator('#childName')).toHaveValue('Testhero');
        await expect(page.getByText('We saved your progress')).toBeVisible();
        await expect.poll(() => savedDraft(page)).toMatchObject({ childName: 'Testhero', theme: '', bookFormat: '' });
        await expectNoHorizontalOverflow(page, width);
      }
      await page.getByTestId('checkout-bottom-continue').click();
      await expect(page.getByText(/^Missing: Story direction/)).toBeVisible();
      expect(harness.orderRequests).toHaveLength(0);
    });

    test('message-only partial draft restores without URL theme, format or name, across reload', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await seed(page, MESSAGE_ONLY_DRAFT);
      await page.goto('/checkout?direction=space&format=premium&childName=Urlname');
      for (const pass of ['entry', 'reload']) {
        if (pass === 'reload') await page.reload();
        const receipt = await entryReady(page);
        await expect(receipt).toContainText(NOT_CHOSEN);
        await expect(page.locator('#childName')).toHaveValue('');
        await expect(page.getByText('We saved your progress')).toHaveCount(0);
        expect(await savedDraft(page)).toMatchObject({ giftMessage: MESSAGE_ONLY_DRAFT.giftMessage, theme: '', bookFormat: '' });
      }
      await page.getByTestId('checkout-bottom-continue').click();
      await expect(page.getByText(/^Missing: Story direction/)).toBeVisible();
      expect(harness.orderRequests).toHaveLength(0);
    });

    test('synthetic no-charge progression reaches only the in-memory Stripe stub', async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!, { redirectTo: STRIPE_SESSION_URL });
      const pay = await fillCheckoutToReview(page);
      await pay.click();
      await expect(page.locator(`#${STRIPE_STUB_MARKER}`)).toBeVisible();
      expect(page.url()).toBe(STRIPE_SESSION_URL);
      // One mocked request; no real order, session or charge exists.
      expect(harness.orderRequests).toEqual(['POST']);
    });
  });
}

const ENTRY_THEME_CASES: Array<{ name: string; url: string; draft: Draft | null; theme: string | null }> = [
  { name: 'fresh story direction', url: '/checkout?direction=dinosaur', draft: null, theme: 'dinosaur-discovery' },
  { name: 'saved story beats URL direction', url: '/checkout?direction=space', draft: { theme: 'ocean-dreams', childName: 'Testhero', bookFormat: '' }, theme: 'ocean-dreams' },
  { name: 'saved blank theme ignores trip entry', url: '/checkout?direction=trip&format=premium', draft: { theme: '', childName: 'Testhero', bookFormat: '' }, theme: null },
  { name: 'message-only draft ignores URL direction', url: '/checkout?direction=space&childName=Urlname', draft: MESSAGE_ONLY_DRAFT, theme: null },
];

for (const entry of ENTRY_THEME_CASES) {
  test(`permitted analytics: ${entry.name} reports the entered theme once`, async ({ page, baseURL }) => {
    const harness = await installHandoffHarness(page, baseURL!);
    await seed(page, entry.draft, 'yes');
    await page.goto(entry.url);
    await entryReady(page);
    await expect.poll(() => stepViews(page).then((list) => list.length)).toBe(1);
    const [view] = await stepViews(page);
    expect(view).toMatchObject({ step_id: 'hero-details', step_number: 1, total_steps: 4, pathname: '/checkout' });
    if (entry.theme) {
      expect(view).toMatchObject({ theme_preselected: true, theme: entry.theme });
    } else {
      expect(view.theme_preselected).toBe(false);
      expect(view).not.toHaveProperty('theme');
    }
    const serialized = JSON.stringify(await hsbEvents(page));
    for (const token of ['Testhero', 'Happy birthday', 'Urlname']) expect(serialized).not.toContain(token);
    expect(await page.evaluate((key) => localStorage.getItem(key), CONSENT_KEY)).toBe('yes');
    expect(harness.orderRequests).toHaveLength(0);
  });

  for (const choice of [null, 'no'] as const) {
    test(`${choice ?? 'unset'} consent: ${entry.name} emits zero events`, async ({ page, baseURL }) => {
      const harness = await installHandoffHarness(page, baseURL!);
      await seed(page, entry.draft, choice);
      await page.goto(entry.url);
      await entryReady(page);
      expect(JSON.stringify(await hsbEvents(page))).toBe('[]');
      // Consent is left exactly as the buyer set it.
      expect(await page.evaluate((key) => localStorage.getItem(key), CONSENT_KEY)).toBe(choice);
      expect(harness.orderRequests).toHaveLength(0);
    });
  }
}
