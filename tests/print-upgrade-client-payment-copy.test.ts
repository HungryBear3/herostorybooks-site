import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

// Actual component callbacks and JSX, with local hooks/transport/navigation only.
// This is an instrumented component test, not a browser or mounted HTTP test.
function fixture(response: { status: number; body: unknown } | Error) {
  const file = 'src/app/upgrade/[orderId]/upgrade-client.tsx';
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const req = createRequire(import.meta.url);
  const quote = { quoteId: 'synthetic-quote', targetFormat: 'classic', label: 'Classic softcover',
    quantity: 1, pageCount: 32, printCents: 1000, shippingCents: 0, fulfillmentCents: 0, taxCents: 0,
    totalCents: 1000, expiresAt: '2026-12-25T00:00:00.000Z',
    estimatedDeliveryStart: '2026-12-28', estimatedDeliveryEnd: '2026-12-30' };
  const state: unknown[] = ['synthetic-token', { purchaseKind: 'upgrade', formats: [],
    expiresAt: quote.expiresAt }, null, {}, 1, [quote], null, false, null, null];
  const requests: unknown[] = [];
  const navigations: string[] = [];
  const effects: Array<() => void> = [];
  let cursor = 0;
  const output: Record<string, any> = {};
  new Function('exports', 'require', 'fetch', 'window', code)(output,
    (name: string) => name === 'react' ? {
      useEffect(fn: () => void) { effects.push(fn); },
      useState(initial: unknown) {
        const index = cursor++;
        if (index >= state.length) state[index] = initial;
        return [state[index], (value: unknown) => { state[index] = value; }];
      },
    } : req(name),
    async (url: string, options: { body: string }) => {
      requests.push({ url, body: JSON.parse(options.body) });
      if (response instanceof Error) throw response;
      return { status: response.status, json: async () => response.body };
    }, { history: { replaceState() {} }, location: { hash: '#token=synthetic-token', pathname: '/upgrade/ord_synthetic_copy', search: '', assign: (url: string) => navigations.push(url) } });
  const render = () => { cursor = 0; return output.default({ orderId: 'ord_synthetic_copy' }); };
  function buttons(node: any): any[] {
    if (Array.isArray(node)) return node.flatMap(buttons);
    if (!node || typeof node !== 'object') return [];
    return [...(node.type === 'button' && node.props.type === 'button' ? [node] : []), ...buttons(node.props?.children)];
  }
  function forms(node: any): any[] {
    if (Array.isArray(node)) return node.flatMap(forms);
    if (!node || typeof node !== 'object') return [];
    return [...(node.type === 'form' ? [node] : []), ...forms(node.props?.children)];
  }
  return { requests, navigations, async load() {
    state[0] = null; state[1] = null; state[5] = null;
    render(); effects[0]();
    await new Promise(resolve => setImmediate(resolve));
    return renderToStaticMarkup(render());
  }, async submit() {
    await forms(render())[0].props.onSubmit({ preventDefault() {} });
    return renderToStaticMarkup(render());
  }, html() { return renderToStaticMarkup(render()); }, deny() { state[2] = 'This link is not valid any more.'; }, async click() {
    const candidates = buttons(render());
    assert.equal(candidates.length, 1);
    await candidates[0].props.onClick();
    return renderToStaticMarkup(render());
  } };
}

for (const [label, response] of [
  ['gateway failure', { status: 502, body: {} }],
  ['malformed success', { status: 200, body: {} }],
  ['unresolved open checkout', { status: 409, body: { error: 'checkout_already_open', open: { url: null } } }],
  ['provider failure', { status: 503, body: { error: 'provider_failed' } }],
  ['unresolved checkout', { status: 409, body: { error: 'checkout_busy' } }],
  ['lost response', new Error('synthetic transport failure')],
] as const) test(`upgrade ${label} provides reconciliation rather than a no-charge promise`, async () => {
  const f = fixture(response);
  const html = await f.click();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.navigations, []);
  assert.doesNotMatch(html, /nothing (?:was|has been) charged|nothing has been charged|try again in a moment/i);
  assert.match(html, /do not pay again/i);
  assert.match(html, /reply to our email|contact.*support/i);
});

for (const action of ['load', 'submit'] as const) test(`upgrade ${action} busy response preserves reconciliation guidance`, async () => {
  const f = fixture({ status: 409, body: { error: 'checkout_busy' } });
  const html = await f[action]();
  assert.match(html, /do not pay again/i);
  assert.match(html, /reply to our email/i);
  assert.doesNotMatch(html, /link is not valid/i);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.navigations, []);
  if (action === 'load') assert.doesNotMatch(html, /ord_synthetic_copy/);
});

test('upgrade checkout denial hides the previously loaded order reference', async () => {
  const f = fixture({ status: 404, body: { error: 'not_found' } });
  const html = await f.click();
  assert.match(html, /link is not valid/i);
  assert.doesNotMatch(html, /ord_synthetic_copy/);
});

test('upgrade authorized chooser shows the order reference requested by support', () => {
  const f = fixture({ status: 200, body: {} });
  assert.match(f.html(), /Order reference[^<]*.*ord_synthetic_copy/);
  f.deny();
  assert.doesNotMatch(f.html(), /ord_synthetic_copy/);
});

test('upgrade delivery refusal explains the missing estimate without inventing payment status', async () => {
  const f = fixture({ status: 503, body: { error: 'delivery_unavailable' } });
  const html = await f.click();
  assert.match(html, /delivery estimate.*unavailable|cannot verify.*delivery estimate/i);
  assert.doesNotMatch(html, /could not confirm your payment status|nothing (?:was|has been) charged/i);
  assert.match(html, /earlier payment|earlier attempt/i);
  assert.match(html, /reply to our email/i);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.navigations, []);
});

test('upgrade successful checkout still navigates to the exact returned URL', async () => {
  const url = 'https://checkout.example.invalid/synthetic';
  const f = fixture({ status: 200, body: { url } });
  await f.click();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.navigations, [url]);
});
