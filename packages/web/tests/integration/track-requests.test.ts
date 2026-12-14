/**
 * Integration tests for `context.trackRequests` (ENG-1219) and `context.route(..., { times })`:
 * post-action waits, Cypress-style cursor semantics, history inspection,
 * eager bounded body capture surviving navigation, cancelled/failed requests,
 * route interactions and call limits, service-worker exclusion, `expect(tracker)`
 * matchers (including fail-fast on monotonic counts and redacted diagnostics),
 * and lifecycle across `restart()`, `reset()` (`clearState`), `stop()`, `clear()`,
 * `await using`, and multi-tab contexts.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { expect as e2eExpect } from 'e2e';
import { TestError } from '@e2e-dev/core/engine';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { createBrowser, type Browser } from '../../src/browser.ts';
import type { RequestTracker } from '../../src/request-tracker.ts';
import { urlResolver } from '../../src/page-members.ts';
import { appAt, call, openHandle, startWorker, testStep, type OpenedHandle, type RecordedStep } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

/** Deterministic high-entropy JSON payload (> 64 KiB gzipped, < 512 KiB decoded). */
function buildLargeGzipJson(): { readonly decoded: string; readonly compressed: Buffer } {
  // Deterministic xorshift32 bytes encoded as base64 so gzip cannot collapse it below 64 KiB.
  let state = 0x12345678;
  const raw = Buffer.alloc(120 * 1024);
  for (let i = 0; i < raw.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    raw[i] = state & 0xff;
  }
  const decoded = JSON.stringify({ blob: raw.toString('base64') });
  return { decoded, compressed: gzipSync(Buffer.from(decoded)) };
}

const LARGE_GZIP_JSON = buildLargeGzipJson();

function releaseHeld(): void {
  for (const response of held.splice(0)) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ released: true }));
  }
}

const PWA_PAGE = `<!doctype html><title>PWA</title><h1>PWA</h1><script>
  window.controlled = navigator.serviceWorker.register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => navigator.serviceWorker.controller ?? new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    }))
    .then(() => true);
</script>`;

const PASSTHROUGH_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request).then((reply) => {
    const headers = new Headers(reply.headers);
    headers.set('x-via', 'worker');
    return new Response(reply.body, { status: reply.status, headers });
  }));
});
`;

const held: ServerResponse[] = [];

function startTestServer(hits: Map<string, number>): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    if (pathname === '/api/held') {
      held.push(response);
      return;
    }
    if (pathname === '/api/orders') {
      let raw = '';
      request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      request.on('end', () => {
        const status = request.method === 'POST' ? 201 : 200;
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method, seq: url.searchParams.get('seq'), received: raw }));
      });
      return;
    }
    if (pathname === '/api/empty') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '0' });
      response.end();
      return;
    }
    if (pathname === '/api/no-content') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (pathname === '/api/redirect') {
      response.writeHead(302, { location: '/api/orders', 'content-type': 'text/plain' });
      response.end('moved');
      return;
    }
    if (pathname === '/api/cut') {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      response.write('{"partial":', () => {
        setTimeout(() => response.socket?.destroy(), 40);
      });
      return;
    }
    if (pathname === '/api/inline-named-attachment') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'inline; filename="attachment.txt"',
      });
      response.end('inline-body');
      return;
    }
    if (pathname === '/api/gzip-large') {
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(LARGE_GZIP_JSON.compressed.byteLength),
      });
      response.end(LARGE_GZIP_JSON.compressed);
      return;
    }
    if (pathname === '/api/half-meg') {
      const buf = Buffer.alloc(512 * 1024, 0x78);
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(buf.byteLength),
      });
      response.end(buf);
      return;
    }
    if (pathname === '/api/echo') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`network:${hits.get(pathname)}`);
      return;
    }
    if (pathname === '/logo.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(Buffer.from([137, 80, 78, 71]));
      return;
    }
    if (pathname === '/api/missing') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (pathname === '/pwa') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PWA_PAGE);
      return;
    }
    if (pathname === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(PASSTHROUGH_WORKER);
      return;
    }
    if (pathname === '/other') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Other</title><h1>Other</h1>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Home</title><h1>Home</h1>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('context.trackRequests and route times', () => {
  let server: Server;
  let origin: string;
  let worker: WebWorker;
  let opened: OpenedHandle;
  let surface: PlaywrightSurface;
  let browser: Browser;
  const steps: RecordedStep[] = [];
  const hits = new Map<string, number>();

  /** The failure a route or tracker handler reported as the handle's error event, once handlers ran. */
  const reportedFailure = async (): Promise<unknown> => {
    await surface.flush(call());
    expect(opened.errors).toHaveLength(1);
    return opened.errors.shift();
  };

  beforeAll(async () => {
    const started = await startTestServer(hits);
    server = started.server;
    origin = started.url;
    ({ worker } = await startWorker({}, { app: appAt(`${origin}/`) }));
  });

  afterAll(async () => {
    releaseHeld();
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    hits.clear();
    steps.length = 0;
    opened = await openHandle(worker);
    surface = opened.handle;
    const step = testStep(steps, { action: 2_000, assertion: 2_000 });
    browser = createBrowser(surface, step, urlResolver(worker.app)).browser;
  });

  afterEach(async () => {
    releaseHeld();
    await opened.close();
  });

  it('waits after the action completes and exposes request/response metadata and bodies', async () => {
    await browser.goto('/');
    const orders = await browser.trackRequests({ method: 'POST', url: '**/api/orders*' });

    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custom': 'yes' },
        body: JSON.stringify({ sku: 'A-1', qty: 2 }),
      });
      return null;
    });

    // Request already completed before waitFor() is called.
    const entry = await orders.waitFor();
    expect(entry.method).toBe('POST');
    expect(entry.url).toBe(`${origin}/api/orders?seq=1`);
    expect(entry.headers['x-custom']).toBe('yes');
    expect(entry.postData).toBe('{"sku":"A-1","qty":2}');
    expect(entry.resourceType).toBe('fetch');
    expect(Date.parse(entry.startedAt)).not.toBeNaN();
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.state).toBe('responded');
    expect(entry.error).toBeUndefined();
    expect(entry.response?.status).toBe(201);
    e2eExpect(entry.response!).toBeOK();
    await expect(entry.response!.json()).resolves.toEqual({
      method: 'POST',
      seq: '1',
      received: '{"sku":"A-1","qty":2}',
    });
  });

  it('advances a cursor across sequential and concurrent waitFor calls and resets on clear()', async () => {
    await browser.goto('/');
    const tracker = await browser.trackRequests('**/api/orders*');

    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=1');
      await fetch('/api/orders?seq=2');
      return null;
    });

    expect(tracker.count).toBe(2);
    expect(tracker.first()?.url).toBe(`${origin}/api/orders?seq=1`);
    expect(tracker.last()?.url).toBe(`${origin}/api/orders?seq=2`);
    expect(tracker.at(0)?.url).toBe(`${origin}/api/orders?seq=1`);
    expect(tracker.at(-1)?.url).toBe(`${origin}/api/orders?seq=2`);
    expect(tracker.at(5)).toBeUndefined();

    // Snapshot array is independent from internal state.
    const snapshot = tracker.requests();
    expect(snapshot).toHaveLength(2);

    // Sequential cursor reads already-recorded requests in order.
    const first = await tracker.waitFor();
    const second = await tracker.waitFor();
    expect(first.url).toBe(`${origin}/api/orders?seq=1`);
    expect(second.url).toBe(`${origin}/api/orders?seq=2`);

    // Concurrent waits consume distinct upcoming requests without duplicates.
    const waiting = Promise.all([tracker.waitFor(), tracker.waitFor()]);
    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=3');
      await fetch('/api/orders?seq=4');
      return null;
    });
    const [third, fourth] = await waiting;
    expect(third.url).toBe(`${origin}/api/orders?seq=3`);
    expect(fourth.url).toBe(`${origin}/api/orders?seq=4`);

    // clear() empties history and resets the cursor without stopping tracking.
    tracker.clear();
    expect(tracker.count).toBe(0);
    expect(tracker.requests()).toEqual([]);
    expect(tracker.first()).toBeUndefined();

    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=5');
      return null;
    });
    const fifth = await tracker.waitFor();
    expect(fifth.url).toBe(`${origin}/api/orders?seq=5`);
    expect(tracker.count).toBe(1);
  });

  it('supports RegExp, omitted pattern, sync filter predicates, and async waitFor predicates', async () => {
    await browser.goto('/');
    const all = await browser.trackRequests();
    const regex = await browser.trackRequests(/\/api\/orders\?seq=2$/);
    const filtered = await browser.trackRequests((req) => req.method === 'POST' && req.postData?.includes('target') === true);

    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=1', { method: 'POST', body: 'other' });
      await fetch('/api/orders?seq=2', { method: 'POST', body: 'target-payload' });
      return null;
    });

    await e2eExpect(regex).toHaveCount(1);
    await e2eExpect(filtered).toHaveCount(1);
    expect(all.count).toBeGreaterThanOrEqual(2);

    // Async predicate on waitFor can inspect response JSON and labels the step as 'predicate'.
    const matched = await all.waitFor(async (entry) => {
      if (!entry.url.includes('/api/orders')) return false;
      const body = await entry.response?.json<{ seq: string }>();
      return body?.seq === '2';
    });
    expect(matched.url).toBe(`${origin}/api/orders?seq=2`);

    const predicateSteps = steps.filter((s) => s.name === 'context.trackRequests' || s.name === 'context.trackRequests.waitFor');
    expect(predicateSteps.some((s) => s.label === 'predicate')).toBe(true);
    expect(predicateSteps.every((s) => !s.label.includes('target'))).toBe(true);

    // A predicate that throws fails waitFor with its own error unchanged.
    const boom = new TestError('ASSERTION_FAILED', 'custom predicate error');
    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=3');
      return null;
    });
    await expect(
      all.waitFor(() => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it('supports stage: "request" vs default stage: "settled"', async () => {
    await browser.goto('/');
    const sent = await browser.trackRequests('**/api/held');
    const settled = await browser.trackRequests('**/api/held');

    void browser.evaluate(() => fetch('/api/held').then((r) => r.text())).catch(() => undefined);

    const pending = await sent.waitFor({ stage: 'request' });
    expect(pending.state).toBe('pending');
    expect(pending.response).toBeUndefined();
    expect(pending.durationMs).toBeUndefined();

    // Settled wait stays pending until headers arrive, then resolves once released.
    const waitingSettled = settled.waitFor();
    await new Promise((r) => setTimeout(r, 80));
    expect(settled.first()?.state).toBe('pending');
    releaseHeld();

    const done = await waitingSettled;
    expect(done.state).toBe('responded');
    expect(done.response?.status).toBe(200);
    await expect(done.response!.json()).resolves.toEqual({ released: true });
  });

  it('eagerly buffers bounded response bodies across navigation and handles empty, redirect, and cut responses', async () => {
    await browser.goto('/');
    const orders = await browser.trackRequests('**/api/orders*');
    const specials = await browser.trackRequests('**/api/{empty,no-content,redirect,cut}');

    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=nav', { method: 'POST', body: 'hello' })).text();
      await (await fetch('/api/empty')).text();
      await (await fetch('/api/no-content')).text();
      await (await fetch('/api/redirect')).text();
      await fetch('/api/cut').then((r) => r.text()).catch(() => undefined);
      return null;
    });

    // Wait for responses to settle, then navigate away to a different document.
    const orderEntry = await orders.waitFor();
    await e2eExpect(specials).toHaveCount(4);
    await browser.goto('/other');

    // Eagerly buffered response body still reads cleanly after navigation.
    await expect(orderEntry.response!.json()).resolves.toEqual({
      method: 'POST',
      seq: 'nav',
      received: 'hello',
    });

    const empty = specials.requests().find((r) => r.url.endsWith('/api/empty'))!;
    const noContent = specials.requests().find((r) => r.url.endsWith('/api/no-content'))!;
    const redirect = specials.requests().find((r) => r.url.endsWith('/api/redirect'))!;
    const cut = specials.requests().find((r) => r.url.endsWith('/api/cut'))!;

    await expect(empty.response!.text()).resolves.toBe('');
    await expect(noContent.response!.text()).resolves.toBe('');
    await expect(redirect.response!.text()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(cut.response!.text()).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    // With captureBodies: false, live reads still work before navigation and fail cleanly after.
    await browser.goto('/');
    const unbuffered = await browser.trackRequests('**/api/orders*', { captureBodies: false });
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=live')).text();
      return null;
    });
    const liveEntry = await unbuffered.waitFor();
    await expect(liveEntry.response!.json()).resolves.toMatchObject({ seq: 'live' });
  });

  it('records cancelled requests, static assets, 404s, and route-fulfilled/aborted requests', async () => {
    await browser.goto('/');
    const cancelled = await browser.trackRequests('**/api/held');
    const missing = await browser.trackRequests('**/api/missing');
    const image = await browser.trackRequests('**/logo.png');
    const mocked = await browser.trackRequests('**/api/mocked');
    const aborted = await browser.trackRequests('**/api/aborted');

    await browser.route('**/api/mocked', (route) => route.fulfill({ status: 202, json: { mocked: true } }));
    await browser.route('**/api/aborted', (route) => route.abort());

    await browser.evaluate(async () => {
      const img = document.createElement('img');
      const loaded = new Promise<void>((resolve) => {
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
      });
      img.src = '/logo.png';
      document.body.append(img);
      await loaded;
      await (await fetch('/api/missing')).text();
      await (await fetch('/api/mocked')).text();
      await fetch('/api/aborted').catch(() => undefined);
      const controller = new AbortController();
      const pending = fetch('/api/held', { signal: controller.signal }).catch(() => undefined);
      setTimeout(() => controller.abort(), 40);
      await pending;
      return null;
    });

    const cancelledEntry = await cancelled.waitFor();
    expect(cancelledEntry.state).toBe('failed');
    expect(cancelledEntry.error).toBeDefined();

    const missingEntry = await missing.waitFor();
    expect(missingEntry.state).toBe('responded');
    expect(missingEntry.response?.status).toBe(404);

    const imgEntry = await image.waitFor();
    expect(imgEntry.state).toBe('responded');
    expect(imgEntry.resourceType).toBe('image');
    expect(imgEntry.response?.status).toBe(200);

    const mockEntry = await mocked.waitFor();
    expect(mockEntry.state).toBe('responded');
    expect(mockEntry.response?.status).toBe(202);
    await expect(mockEntry.response!.json()).resolves.toEqual({ mocked: true });

    const abortEntry = await aborted.waitFor();
    expect(abortEntry.state).toBe('failed');
    expect(abortEntry.error).toBeDefined();
  });

  it('ignores service worker internal fetches', async () => {
    await browser.goto('/pwa');
    await browser.evaluate(async () => {
      await (window as unknown as { controlled: Promise<boolean> }).controlled;
      return null;
    });
    const tracker = await browser.trackRequests('**/api/orders*');

    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=sw');
      return null;
    });

    const entry = await tracker.waitFor();
    expect(entry.response?.headers['x-via']).toBe('worker');
    expect(tracker.count).toBe(1);
  });

  it('supports expect(tracker) matchers, fails fast on unreachable counts, and keeps secrets out of diagnostics', async () => {
    await browser.goto('/');
    const analytics = await browser.trackRequests('**/api/analytics');
    const orders = await browser.trackRequests('**/api/orders*');

    // Negative assertion passes immediately when count is 0.
    const t0 = Date.now();
    await e2eExpect(analytics).not.toHaveBeenCalled({ timeout: 1_500 });
    await e2eExpect(analytics).toHaveCount(0, { timeout: 1_500 });
    expect(Date.now() - t0).toBeLessThan(500);

    // Positive assertion waits for async request to arrive.
    const waitAssertion = e2eExpect(orders).toHaveCount(2, { timeout: 2_000 });
    await browser.evaluate(async () => {
      await fetch('/api/orders?seq=a', {
        method: 'POST',
        headers: { authorization: 'Bearer super-secret-token' },
        body: JSON.stringify({ secretField: 'never-print-body' }),
      });
      await fetch('/api/orders?seq=b');
      return null;
    });
    await waitAssertion;
    await e2eExpect(orders).toHaveBeenCalled();

    // Fail fast when monotonic count already exceeds expected (no 1.5s wait).
    const failStart = Date.now();
    const countFailure = await e2eExpect(orders).toHaveCount(1, { timeout: 1_500 }).catch((e: unknown) => e);
    expect(Date.now() - failStart).toBeLessThan(500);
    expect(countFailure).toMatchObject({ code: 'ASSERTION_FAILED' });
    const message = (countFailure as Error).message;
    expect(message).toContain('/api/orders?…');
    expect(message).not.toContain('seq=a');
    expect(message).not.toContain('super-secret-token');
    expect(message).not.toContain('never-print-body');

    // Fail fast on .not.toHaveBeenCalled() when count > 0.
    const negStart = Date.now();
    await expect(e2eExpect(orders).not.toHaveBeenCalled({ timeout: 1_500 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
    });
    expect(Date.now() - negStart).toBeLessThan(500);
  });

  it('works before first navigation, across restart/clearState, across tabs, and stops cleanly with stop() / await using', async () => {
    // Started before any navigation.
    const docs = await browser.trackRequests('**/other');
    await browser.goto('/other');
    await e2eExpect(docs).toHaveCount(1);

    // Survives openApp({ restart: true }) (same context, new page) and reset() (replacement BrowserContext).
    const orders = await browser.trackRequests('**/api/orders*');
    await surface.openApp({ restart: true }, call());
    await browser.goto('/');
    await browser.evaluate(() => fetch('/api/orders?seq=after-restart').then((r) => r.text()));
    await e2eExpect(orders).toHaveCount(1);

    await surface.reset(call());
    await browser.goto('/');
    await browser.evaluate(() => fetch('/api/orders?seq=after-reset').then((r) => r.text()));
    await e2eExpect(orders).toHaveCount(2);

    // Captures requests across additional tabs.
    const secondTab = await browser.newTab();
    await browser.goto('/');
    await browser.evaluate(() => fetch('/api/orders?seq=tab2').then((r) => r.text()));
    await e2eExpect(orders).toHaveCount(3);
    await secondTab.close();

    // stop() halts recording while keeping recorded entries readable, and waitFor fails fast.
    await orders.stop();
    await orders.stop(); // idempotent
    await browser.evaluate(() => fetch('/api/orders?seq=after-stop').then((r) => r.text()));
    expect(orders.count).toBe(3);

    // Consuming the 3 already-recorded requests still works after stop(); a 4th fails fast.
    expect((await orders.waitFor()).url).toContain('after-restart');
    expect((await orders.waitFor()).url).toContain('after-reset');
    expect((await orders.waitFor()).url).toContain('tab2');
    const stopWaitStart = Date.now();
    await expect(orders.waitFor({ timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - stopWaitStart).toBeLessThan(500);

    // await using stops the tracker when leaving scope, so later requests are ignored.
    let scopedRef: RequestTracker | undefined;
    {
      await using scoped = await browser.trackRequests('**/api/orders*');
      scopedRef = scoped;
      await browser.evaluate(() => fetch('/api/orders?seq=in-scope').then((r) => r.text()));
      await e2eExpect(scoped).toHaveCount(1);
    }
    await browser.evaluate(() => fetch('/api/orders?seq=after-using').then((r) => r.text()));
    expect(scopedRef?.count).toBe(1);
  });

  it('validates arguments and latches async filter predicates', async () => {
    await expect(browser.trackRequests(123 as unknown as string)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.trackRequests('**/api/*', { bad: true } as unknown as { captureBodies: boolean })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(browser.trackRequests('**/api/*', { captureBodies: 'yes' as unknown as boolean })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await browser.goto('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    await expect(tracker.waitFor({ stage: 'bogus' as 'settled' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(e2eExpect(tracker).toHaveCount(-1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // Async filter predicate on trackRequests reports INVALID_ARGUMENT instead of matching everything.
    await browser.trackRequests((async () => false) as unknown as () => boolean);
    await browser.evaluate(() => fetch('/api/orders?seq=async-pred').then((r) => r.text()));
    expect(await reportedFailure()).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('supports context.route(..., { times }) to handle only the first N matching requests', async () => {
    await browser.goto('/');
    await expect(
      browser.route('**/api/echo', (r) => r.fulfill({ body: 'x' }), { times: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      browser.route('**/api/echo', (r) => r.fulfill({ body: 'x' }), { times: 1.5 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      browser.route('**/api/echo', (r) => r.fulfill({ body: 'x' }), { extra: 1 } as unknown as { times: number }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await browser.route('**/api/echo', (route) => route.fulfill({ body: 'mocked' }), { times: 2 });

    const replies = await browser.evaluate(async () => [
      await (await fetch('/api/echo')).text(),
      await (await fetch('/api/echo')).text(),
      await (await fetch('/api/echo')).text(),
    ]);
    expect(replies).toEqual(['mocked', 'mocked', 'network:1']);
    expect(hits.get('/api/echo')).toBe(1);
  });

  it('preserves latched handler errors when a { times: 1 } route throws or fails to decide', async () => {
    await browser.goto('/');
    await browser.route(
      '**/api/echo',
      () => {
        throw new Error('one-shot boom');
      },
      { times: 1 },
    );
    await browser.evaluate(() => fetch('/api/echo').then((r) => r.text()).catch(() => 'failed'));
    expect(await reportedFailure()).toMatchObject({ message: 'one-shot boom' });

    // Follow-up request hits the network because the exhausted route was detached.
    await expect(browser.evaluate(() => fetch('/api/echo').then((r) => r.text()))).resolves.toBe('network:1');

    // When a { times: 2 } route's second handler finishes before its first handler,
    // detaching must wait until the first handler also settles so Playwright does not
    // continue the still-open first request to the network.
    let callNum = 0;
    await browser.route(
      '**/api/echo*',
      async (route) => {
        callNum += 1;
        const current = callNum;
        if (current === 1) await new Promise((r) => setTimeout(r, 120));
        await route.fulfill({ body: `mocked:${current}` });
      },
      { times: 2 },
    );
    const concurrent = await browser.evaluate(async () =>
      Promise.all([
        fetch('/api/echo?first=1').then((r) => r.text()),
        fetch('/api/echo?second=2').then((r) => r.text()),
      ]),
    );
    expect(concurrent).toEqual(['mocked:1', 'mocked:2']);
    await expect(browser.evaluate(() => fetch('/api/echo?third=3').then((r) => r.text()))).resolves.toBe('network:2');
    // No handler error from premature detachment.
    await surface.flush(call());
    expect(opened.errors).toHaveLength(0);
  });

  it('does not let a timed-out predicate consume entries, invalidates pre-clear predicates, lets pending entries settle after stop(), and labels throwing filter predicates', async () => {
    await browser.goto('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=late')).text();
      return null;
    });

    // Timed-out async predicate must not consume the entry after rejecting.
    await expect(
      tracker.waitFor(
        async () => {
          await new Promise((r) => setTimeout(r, 250));
          return true;
        },
        { timeout: 100 },
      ),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await new Promise((r) => setTimeout(r, 220));
    expect((await tracker.waitFor({ timeout: 500 })).url).toContain('seq=late');

    // clear() invalidates an in-flight async predicate evaluating a pre-clear entry.
    tracker.clear();
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=before-clear')).text();
      return null;
    });
    let sawFirst!: () => void;
    const firstSeen = new Promise<void>((resolve) => { sawFirst = resolve; });
    const waitAfterClear = tracker.waitFor(async (entry) => {
      if (entry.url.includes('before-clear')) {
        sawFirst();
        await new Promise((r) => setTimeout(r, 150));
        return true;
      }
      return entry.url.includes('after-clear');
    });
    await firstSeen;
    tracker.clear();
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=after-clear')).text();
      return null;
    });
    expect((await waitAfterClear).url).toContain('seq=after-clear');

    // stop() lets an already-recorded in-flight request settle instead of stranding it in pending,
    // even if a pre-clear in-flight request settles before the post-clear one.
    const heldTracker = await browser.trackRequests('**/api/held*');
    void browser.evaluate(() => fetch('/api/held?old=1').then((r) => r.text())).catch(() => undefined);
    await vi.waitFor(() => expect(heldTracker.count).toBe(1));
    heldTracker.clear();
    void browser.evaluate(() => fetch('/api/held?new=1').then((r) => r.text())).catch(() => undefined);
    await vi.waitFor(() => expect(heldTracker.count).toBe(1));
    const waitSettled = heldTracker.waitFor({ timeout: 1_500 });
    await heldTracker.stop();
    // Release the cleared first request before the active second request.
    const firstHeld = held.shift();
    firstHeld?.writeHead(200, { 'content-type': 'application/json' });
    firstHeld?.end(JSON.stringify({ released: 'old' }));
    await new Promise((r) => setTimeout(r, 40));
    releaseHeld();
    const settledEntry = await waitSettled;
    expect(settledEntry.url).toContain('new=1');
    expect(settledEntry.state).toBe('responded');
    expect(settledEntry.response?.status).toBe(200);

    // clear() + stop() fails fast even when a pre-clear async predicate is still running.
    const hangingTracker = await browser.trackRequests('**/api/orders*');
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=pre-clear-hang')).text();
      return null;
    });
    let startedHang!: () => void;
    const hangStarted = new Promise<void>((resolve) => { startedHang = resolve; });
    const hangWait = hangingTracker.waitFor(async () => {
      startedHang();
      await new Promise((r) => setTimeout(r, 1_000));
      return false;
    }, { timeout: 1_500 });
    await hangStarted;
    const hangStopStart = Date.now();
    hangingTracker.clear();
    await hangingTracker.stop();
    await expect(hangWait).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - hangStopStart).toBeLessThan(500);

    // Throwing sync filter predicate surfaces ACTION_FAILED naming trackRequests.
    await browser.trackRequests(() => {
      throw new Error('filter boom');
    });
    await browser.evaluate(async () => {
      await (await fetch('/api/orders?seq=throw-filter')).text();
      return null;
    });
    expect(await reportedFailure()).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('trackRequests predicate failed: filter boom'),
    });
  });

  it('captures inline filename=attachment and <512KiB gzip bodies across navigation, and enforces the 16MiB concurrent body budget', async () => {
    await browser.goto('/');
    const inlineTracker = await browser.trackRequests('**/api/inline-named-attachment');
    const gzipTracker = await browser.trackRequests('**/api/gzip-large');
    await browser.evaluate(async () => {
      await (await fetch('/api/inline-named-attachment')).text();
      await (await fetch('/api/gzip-large')).text();
      return null;
    });
    const inlineEntry = await inlineTracker.waitFor();
    const gzipEntry = await gzipTracker.waitFor();
    await new Promise((r) => setTimeout(r, 100));
    await browser.goto('/other');

    expect(LARGE_GZIP_JSON.compressed.byteLength).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(LARGE_GZIP_JSON.decoded)).toBeLessThan(512 * 1024);
    await expect(inlineEntry.response!.text()).resolves.toBe('inline-body');
    const decoded = await gzipEntry.response!.json<{ blob: string }>();
    expect(decoded.blob).toBe(JSON.parse(LARGE_GZIP_JSON.decoded).blob);

    // 40 concurrent 512 KiB responses (20 MiB total) must cap buffered bodies at <= 16 MiB (<= 32 bodies).
    await browser.goto('/');
    const burst = await browser.trackRequests('**/api/half-meg*');
    await browser.evaluate(async () => {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) => fetch(`/api/half-meg?i=${i}`).then((r) => r.arrayBuffer())),
      );
      return null;
    });
    await e2eExpect(burst).toHaveCount(40);
    await new Promise((r) => setTimeout(r, 150));
    await browser.goto('/other');

    const results = await Promise.allSettled(burst.requests().map((entry) => entry.response!.body()));
    const survived = results.filter((r) => r.status === 'fulfilled').length;
    expect(survived).toBeGreaterThan(0);
    expect(survived).toBeLessThanOrEqual(32);
  });

  it('rejects a waitFor with an in-flight async predicate immediately when the handle is disposed', async () => {
    await browser.goto('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    await browser.evaluate(() => fetch('/api/orders?seq=dispose-pred').then((r) => r.text()));
    await e2eExpect(tracker).toHaveCount(1);

    let entered!: () => void;
    let release!: () => void;
    const predicateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const predicateGate = new Promise<void>((resolve) => { release = resolve; });

    const waiting = tracker.waitFor(async () => {
      entered();
      await predicateGate;
      return true;
    }, { timeout: 2_000 });

    await predicateEntered;
    const rejection = expect(waiting).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('browser context was closed'),
    });
    const startedAt = Date.now();
    await surface.dispose(call());
    await rejection;
    expect(Date.now() - startedAt).toBeLessThan(500);

    // Resolving the predicate truthy after disposal must remain a no-op.
    release();
    await Promise.resolve();
  });
});
