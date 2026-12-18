import { test, expect } from '@playwright/test';

for (const width of [320, 375, 390, 1440]) {
  test(`home pricing row fits at ${width}px and Custom Story retains premium`, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const unexpected: string[] = [];
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== new URL(baseURL!).origin || request.method() !== 'GET' || url.pathname.startsWith('/api/')) {
        unexpected.push(request.method() + ' ' + url.pathname);
        return route.abort();
      }
      return route.continue();
    });
    await page.goto('/');
    const picker = page.locator('[data-home-story-picker]');
    const row = picker.locator(':scope > p');
    const cta = picker.getByRole('link', { name: 'Start your Custom Story →' });
    await expect(row).toHaveText('Digital $19 · Softcover $39 · Hardcover $64');
    await expect(picker.locator('details')).not.toHaveAttribute('open');
    const geometry = await row.evaluate(element => {
      const box = element.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      const rects = Array.from(range.getClientRects());
      const before = element.previousElementSibling!.getBoundingClientRect();
      const after = element.nextElementSibling!.getBoundingClientRect();
      return { width: innerWidth, hidden: document.hidden, visibility: document.visibilityState,
        lines: new Set(rects.map(r => r.top)).size, left: text.left, right: text.right,
        centerDelta: Math.abs((text.left + text.right) / 2 - (box.left + box.right) / 2),
        contained: text.left >= box.left && text.right <= box.right,
        belowCta: box.top >= before.bottom, aboveThemes: box.bottom <= after.top,
        scrollWidth: document.documentElement.scrollWidth, fontSize: getComputedStyle(element).fontSize };
    });
    expect(geometry.width).toBe(width);
    expect(geometry.lines).toBe(1);
    expect(geometry.contained).toBe(true);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(width);
    expect(geometry.centerDelta).toBeLessThan(1);
    expect(geometry.belowCta && geometry.aboveThemes).toBe(true);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(width);
    console.log('HOME_PRICING_GEOMETRY', JSON.stringify(geometry));
    await page.screenshot({ path: testInfo.outputPath(`pricing-${width}.png`), fullPage: false });
    await cta.click();
    await expect(page).toHaveURL(/\/checkout\?format=premium&direction=custom$/);
    await expect(page.getByRole('heading', { name: 'Hero details', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('hsb_order_v1') || '{}');
      return saved;
    })).toMatchObject({ bookFormat: 'premium', theme: 'custom-voice-story' });
    const summary = page.getByRole('complementary').filter({ has: page.getByRole('heading', { name: 'Order summary', exact: true }) });
    await expect(summary.locator('dd').filter({ hasText: /^Premium hardcover$/ })).toBeVisible();
    await expect(summary.getByText('$64.00', { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`checkout-${width}.png`), fullPage: false });
    expect(unexpected).toEqual([]);
  });
}
