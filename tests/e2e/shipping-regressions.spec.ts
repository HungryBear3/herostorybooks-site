/**
 * Expedited shipping regressions that belong to the ordinary feature-off run.
 *
 * 1. The default-off browser case, adapted from
 *    tests/initial-shipping-browser.spec.ts. The feature-on cases stay there and
 *    run through playwright.layout.config.ts.
 * 2. tests/initial-shipping-presentation.spec.ts. It is a node:test file, so
 *    neither Playwright nor the tests/*.test.ts Node suite collects it. It runs
 *    here in a child Node process with a closed, credential-free environment and
 *    the existing offline preload.
 */
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect, type Page } from '@playwright/test';

import { fillCheckoutToReview, installHandoffHarness } from './checkout-handoff-harness.ts';

const PRESENTATION_FILE = 'tests/initial-shipping-presentation.spec.ts';
const PRESENTATION_EXPECTED = 2;

/** Stub diagnostics locally: the synthetic order response has no Stripe redirect. */
async function harness(page: Page, baseURL: string) {
  await page.addInitScript(() => {
    // Opted in, so an empty shipping event list is not just missing consent.
    try { localStorage.setItem('hsb:analytics:v1', 'yes'); } catch { /* opaque origin */ }
    (window as any).dataLayer = [];
    (window as any).gtag = (...args: unknown[]) => (window as any).dataLayer.push(args);
  });
  const order = await installHandoffHarness(page, baseURL);
  const ops: string[] = [];
  await page.route('**/api/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/order' || pathname.includes('attempt')) return route.fallback();
    if (pathname.startsWith('/api/checkout/') && pathname !== '/api/checkout/diagnostics') ops.push(pathname);
    return route.fulfill({ json: {} });
  });
  return { ...order, ops };
}
async function shippingEvents(page: Page) {
  return page.evaluate(() => ((window as any).dataLayer ?? []).filter((e: any[]) => e[0] === 'event' && e[1].startsWith('shipping_')));
}
async function printReview(page: Page) {
  const pay = await fillCheckoutToReview(page);
  await page.getByRole('button', { name: /^Softcover Classic/ }).click();
  return pay;
}

test('default-off print exposes no expedited option or requests', async ({ page, baseURL }) => {
  const h = await harness(page, baseURL!); const pay = await printReview(page);
  await expect(page.getByRole('group', { name: 'Shipping options' })).toHaveCount(0);
  await pay.click(); await expect.poll(() => h.orderBodies.length).toBe(1);
  expect(await shippingEvents(page)).toEqual([]);
  expect(h.ops).toEqual([]); expect(h.orderBodies[0]).not.toContain('expeditedQuoteId');
});

test('shipping presentation node:test file passes in full', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const root = process.cwd();
  const home = path.join(testInfo.outputDir, 'home');
  const tmp = path.join(testInfo.outputDir, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  // Nothing else is inherited from the launching process.
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TMPDIR: tmp,
    NEXT_TELEMETRY_DISABLED: '1',
  } as unknown as NodeJS.ProcessEnv;
  const args = [
    '--experimental-strip-types', '--experimental-test-module-mocks',
    '--import', pathToFileURL(path.join(root, 'tests', 'helpers', 'ci-offline-preload.mjs')).href,
    '--test', '--test-concurrency=1', '--test-reporter=tap',
    PRESENTATION_FILE,
  ];
  const result = await new Promise<{ failure: string | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, args, {
      cwd: root, env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ failure: error ? error.message : null, stdout, stderr }));
  });

  const evidence = `${result.stdout.slice(-20_000)}\n${result.stderr.slice(-5_000)}`;
  expect(result.failure, evidence).toBeNull();
  const expected = { tests: PRESENTATION_EXPECTED, pass: PRESENTATION_EXPECTED, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const [name, count] of Object.entries(expected)) {
    const found = [...result.stdout.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))].map((match) => Number(match[1]));
    expect(found, `${name}\n${evidence}`).toEqual([count]);
  }
});
