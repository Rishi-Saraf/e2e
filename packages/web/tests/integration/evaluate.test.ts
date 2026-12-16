import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { selectorNode } from '../../src/locators.ts';
import { driverOf, call, openHandle, startWorker, type OpenedHandle, type Driver } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

describe('screen.evaluate error boundaries', () => {
  let worker: WebWorker;
  let opened: OpenedHandle;
  let page: Page;
  let browser: Driver;

  beforeAll(async () => {
    ({ worker } = await startWorker());
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    page = await opened.handle.ensurePage();
    browser = driverOf(opened.handle, [], { action: 1_000 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await opened.close();
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
  });

  it.each([
    ['() => { throw new Error("cart is empty"); }', 'cart is empty'],
    ['() => { throw "cart is empty"; }', 'cart is empty'],
    ['() => { throw { message: "cart is empty" }; }', 'cart is empty'],
    ['() => { throw Object.create(null); }', 'Page evaluation threw an unprintable value'],
    ['() => { throw null; }', 'null'],
    ['() => { throw new Error("page.evaluate: Target closed"); }', 'page.evaluate: Target closed'],
  ])('preserves the message of a page exception: %s', async (source, message) => {
    await expect(browser.shown.evaluate(source)).rejects.toMatchObject({ code: 'EVALUATE_FAILED', message });
  });

  it.each([
    'page.evaluate: Target page, context or browser has been closed',
    'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
  ])('keeps a Playwright rejection as infrastructure: %s', async (message) => {
    vi.spyOn(page, 'evaluateHandle').mockRejectedValueOnce(new Error(message));
    await expect(browser.shown.evaluate('() => 1')).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('keeps a Playwright timeout as OPERATION_TIMEOUT', async () => {
    const error = new Error('page.evaluate: Timeout 1000ms exceeded.');
    error.name = 'TimeoutError';
    vi.spyOn(page, 'evaluateHandle').mockRejectedValueOnce(error);
    await expect(browser.shown.evaluate('() => 1')).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it.each(['page', 'context'] as const)('keeps a real %s closure during evaluation as infrastructure', async (target) => {
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    await page.exposeFunction('__e2eReady', ready);
    const pending = browser.shown.evaluate('async () => { await globalThis.__e2eReady(); await new Promise(() => {}); }');
    const rejected = pending.catch((cause: unknown) => cause);
    await started;
    if (target === 'page') await page.close();
    else await page.context().close();
    expect(await rejected).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('preserves JSON results, explicit arguments, and zero-argument invocation', async () => {
    await expect(browser.shown.evaluate((value: { count: number }) => ({ count: value.count + 1 }), { count: 4 }))
      .resolves.toEqual({ count: 5 });
    await expect(browser.shown.evaluate('async () => ({ success: false, message: "ordinary data" })'))
      .resolves.toEqual({ success: false, message: 'ordinary data' });
    await expect(browser.shown.evaluate('function () { return arguments.length; }')).resolves.toBe(0);
    await expect(browser.shown.evaluate('function () { return arguments.length; }', null)).resolves.toBe(1);
  });

  it('evaluates a string as an expression and calls a function it evaluates to', async () => {
    await page.setContent('<title>Cart</title>');
    await expect(browser.shown.evaluate('document.title')).resolves.toBe('Cart');
    await expect(browser.shown.evaluate('(() => document.title)()')).resolves.toBe('Cart');
    await expect(browser.shown.evaluate('fetch("data:text/plain,ok").then((response) => response.text())')).resolves.toBe('ok');
    await expect(browser.shown.evaluate('(name) => document[name]', 'title')).resolves.toBe('Cart');
  });

  it('rejects invalid JSON results and syntax as test errors', async () => {
    await expect(browser.shown.evaluate('() => Infinity')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => {')).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
    await expect(browser.shown.evaluate('() => {', null)).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
    await expect(browser.shown.evaluate('() => new Date()')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => { try { document.querySelector("!!"); } catch (error) { return error; } }'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => ({ missing: undefined })')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => { const cart = {}; cart.self = cart; return cart; }')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result contains a cycle' });
  });

  it('returns JSON only', async () => {
    await page.setContent('<div></div>');
    await expect(browser.shown.evaluate('() => document.querySelector("div").getBoundingClientRect()'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => document.body')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => document.querySelector("div").getBoundingClientRect().toJSON()'))
      .resolves.toMatchObject({ width: expect.any(Number) });
    await expect(browser.shown.evaluate('() => { const item = { sku: "a" }; return [item, item]; }'))
      .resolves.toEqual([{ sku: 'a' }, { sku: 'a' }]);
    await expect(browser.shown.evaluate('() => "quote \\" line\\n\\u2028 \\ud83d\\ude00 lone \\ud800"'))
      .resolves.toBe('quote " line\n\u2028 \ud83d\ude00 lone \ud800');
  });

  it('returns a result after the page deletes or replaces the globals the transport could use', async () => {
    await expect(browser.shown.evaluate(
      '() => { delete window.Array; window.Map = 1; window.JSON = 1; window.Object = 1; window.String = 1; return { items: [1, "two"], ok: true }; }',
    )).resolves.toEqual({ items: [1, 'two'], ok: true });
  });

  it('fails a later evaluate and a locate as EVALUATE_FAILED once the page replaced Map', async () => {
    await page.setContent('<div>cart</div><script>window.Map = 1;</script>');
    await expect(browser.shown.evaluate('() => 1')).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
    await expect(opened.handle.locate(selectorNode('div'), call({ timeoutMs: 5_000 })))
      .rejects.toMatchObject({ code: 'EVALUATE_FAILED', category: 'test' });
  });

  it('runs keepNames output after the code deleted Object', async () => {
    await expect(browser.shown.evaluate('() => { delete window.Object; return __name(() => 1, "pick").name; }')).resolves.toBe('pick');
  });

  it('keeps returning results on a page that deleted Array and JSON and hid __proto__', async () => {
    await page.setContent('<script>delete window.Array; delete window.JSON; delete Object.prototype.__proto__;</script>');
    await expect(browser.shown.evaluate((n: number) => ({ items: [n, 'two'] }), 1)).resolves.toEqual({ items: [1, 'two'] });
    await expect(browser.shown.evaluate('() => [1, 2]')).resolves.toEqual([1, 2]);
  });
});
