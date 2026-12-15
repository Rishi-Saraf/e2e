/**
 * The app log: what a page does on its own while a handle is open reaches
 * core as one event each, from a real browser: console output, exceptions
 * nothing caught, requests that failed, responses with an error status, and
 * where the page went. A console line and an exception name the tab they
 * came from. A console echo of a failed load, a request the page
 * abandoned, and a navigation the engine made itself are left out, so each
 * event is one line. A traced handle reports the screen each action and
 * navigation left, and `info` says which browser it runs on.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineEvent, EngineSnapshot } from '@e2e-dev/core/engine';
import { appAt, driverOf, call, openHandle, startWorker } from '../helpers/harness.ts';

const PAGE = `<!doctype html><html><body><h1>Todos</h1><script>
  console.log('ready');
  console.warn('deprecated prop');
  console.error('failed to load todos');
  fetch('/api/todos');
  fetch('/api/missing');
  fetch('/api/reset').catch(() => undefined);
  setTimeout(() => { throw new RangeError('render loop exceeded'); }, 0);
</script></body></html>`;

const TRACED_PAGE = `<!doctype html><html><body><h1>Traced</h1>
<script src="/static.js"></script>
<script src="/missing.js"></script>
<script>
  window.tracedDone = Promise.all([
    fetch('/api/ok'),
    fetch('/api/big'),
    fetch('/api/gzip-big'),
    fetch('/api/abort-mid').then((r) => r.text()).catch(() => undefined),
    fetch('/api/abort-late').then((r) => r.text()).catch(() => undefined),
    fetch('/api/sse-reset').then((r) => r.text()).catch(() => undefined),
    fetch('/api/todos'),
  ]).then(() => true);
</script></body></html>`;

const POLLING_PAGE = `<!doctype html><html><body><h1>Polling</h1><script>
  window.slowHeaders = 0;
  window.stalledHeaders = 0;
  fetch('/api/stalled-503').then(() => { window.stalledHeaders += 1; }).catch(() => undefined);
  const poll = () => {
    fetch('/api/slow-json')
      .then((response) => { window.slowHeaders += 1; return response.text(); })
      .catch(() => undefined);
  };
  poll();
  setInterval(poll, 30);
</script></body></html>`;

const MOVING = `<!doctype html><html><body><h1>Moving</h1><button onclick="this.textContent = 'Counted'">Count</button><script>
  const frame = document.createElement('iframe');
  frame.name = 'pay';
  frame.src = '/embed';
  document.body.append(frame);
  setTimeout(() => { location.href = '/next'; }, 1000);
</script></body></html>`;

/** The pages a navigation lands on, each naming its own path; served from here, never from the request. */
const LANDINGS: Readonly<Record<string, string>> = Object.fromEntries(
  ['/next', '/tab', '/embed'].map((landing) => [
    landing,
    `<!doctype html><h1>${landing}</h1>${landing === '/next' ? `<button onclick="window.open('/tab', '_blank')">Help</button>` : ''}`,
  ]),
);

const operation = () => call({ timeoutMs: 30_000 });

/** The app log's events among everything a handle reported: console, page errors, and network. */
function logOf(events: readonly EngineEvent[]): EngineEvent[] {
  return events.filter((event) => event.type === 'console' || event.type === 'pageError' || event.type === 'network');
}

describe('app log', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(PAGE);
      } else if (request.url === '/traced') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(TRACED_PAGE);
      } else if (request.url === '/static.js') {
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.end('window.__loaded = true;');
      } else if (request.url === '/api/ok') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true,"accessToken":"unregistered-jwt-token"}');
      } else if (request.url === '/api/big') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ pad: 'x'.repeat(70_000) }));
      } else if (request.url === '/api/gzip-big') {
        // Compressed 500 JSON skips inflation and omits responseBody.
        const payload = gzipSync(JSON.stringify({ blob: randomBytes(6_000).toString('base64') }));
        response.writeHead(500, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(payload.byteLength) });
        response.end(payload);
      } else if (request.url === '/api/abort-mid') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10000' });
        response.flushHeaders();
        response.write('partial');
        setTimeout(() => request.socket.destroy(), 15);
      } else if (request.url === '/api/abort-late') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10000' });
        response.flushHeaders();
        response.write('partial');
        // Reset after BODY_READ_TIMEOUT_MS (250 ms) so the late requestfailed still records a failure.
        setTimeout(() => request.socket.destroy(), 350);
      } else if (request.url === '/api/sse-reset') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'transfer-encoding': 'chunked' });
        response.flushHeaders();
        response.write('data: hello\n\n');
        setTimeout(() => request.socket.destroy(), 25);
      } else if (request.url === '/api/stalled-503') {
        response.writeHead(503, { 'content-type': 'application/json', 'content-length': '50' });
        response.flushHeaders();
        response.write('{"err":');
      } else if (request.url === '/polling') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(POLLING_PAGE);
      } else if (request.url === '/api/slow-json') {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '15' });
        response.flushHeaders();
        setTimeout(() => {
          if (!response.destroyed) response.end('{"poll":"ok!!"}');
        }, 200);
      } else if (request.url === '/moving') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(MOVING);
      } else if (request.url !== undefined && Object.hasOwn(LANDINGS, request.url)) {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(LANDINGS[request.url]);
      } else if (request.url === '/api/reset') {
        request.socket.destroy();
      } else if (request.url === '/api/todos') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{}');
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports console output, uncaught exceptions, and error responses, one event each', async () => {
    const { worker } = await startWorker({}, { app: appAt(`${url}/`) });
    try {
      const opened = await openHandle(worker);
      try {
        const browser = driverOf(opened.handle, [], { action: 30_000, test: 30_000 });
        await browser.shown.navigate('/');
        await expect.poll(() => logOf(opened.events).length, { timeout: 5_000 }).toBeGreaterThanOrEqual(7);
        const entries = logOf(opened.events);
        const page = { screenId: 'tab-1', firstScreen: true };
        expect(entries).toEqual(expect.arrayContaining([
          { type: 'console', level: 'info', text: 'ready', ...page, location: { url: `${url}/`, line: 2, column: 11 } },
          { type: 'console', level: 'warning', text: 'deprecated prop', ...page, location: { url: `${url}/`, line: 3, column: 11 } },
          { type: 'console', level: 'error', text: 'failed to load todos', ...page, location: { url: `${url}/`, line: 4, column: 11 } },
          { type: 'network', method: 'GET', url: `${url}/api/todos`, status: 500, statusText: 'Internal Server Error', resourceType: 'fetch', contentType: 'application/json', durationMs: expect.any(Number), startedAt: expect.any(String) },
          { type: 'network', method: 'GET', url: `${url}/api/missing`, status: 404, statusText: 'Not Found', resourceType: 'fetch', durationMs: expect.any(Number), startedAt: expect.any(String) },
          { type: 'pageError', error: { name: 'RangeError', message: 'render loop exceeded', stack: expect.stringContaining('RangeError: render loop exceeded') }, ...page },
          { type: 'network', method: 'GET', url: `${url}/api/reset`, error: expect.stringMatching(/^net::ERR_/), resourceType: 'fetch', durationMs: expect.any(Number), startedAt: expect.any(String) },
        ]));
        expect(entries).toHaveLength(7);
        // Untraced handles never read response bodies or emit 2xx requests.
        for (const entry of entries) {
          if (entry.type === 'network') expect(entry.responseBody).toBeUndefined();
        }
        expect(entries.some((entry) => 'text' in entry && entry.text?.startsWith('Failed to load resource') === true)).toBe(false);
      } finally {
        await opened.close();
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('captures 2xx API/document metadata and 4xx/5xx bounded bodies when traced while skipping 2xx bodies and static assets', async () => {
    const { worker } = await startWorker({}, { app: appAt(`${url}/`) });
    try {
      const opened = await openHandle(worker, { traced: true });
      try {
        const browser = driverOf(opened.handle, [], { action: 30_000, test: 30_000 });
        await browser.shown.navigate('/traced');
        await browser.shown.evaluate(() => (window as unknown as { tracedDone: Promise<boolean> }).tracedDone);
        await opened.handle.flush(operation());
        const network = opened.events.filter((event): event is Extract<EngineEvent, { type: 'network' }> => event.type === 'network');
        // 2xx static subresource is skipped; 404 script is kept.
        expect(network.some((entry) => entry.url.endsWith('/static.js'))).toBe(false);
        expect(network).toEqual(expect.arrayContaining([
          expect.objectContaining({ method: 'GET', url: `${url}/traced`, status: 200, resourceType: 'document', contentType: 'text/html', startedAt: expect.any(String), durationMs: expect.any(Number) }),
          expect.objectContaining({ method: 'GET', url: `${url}/missing.js`, status: 404, resourceType: 'script', startedAt: expect.any(String), durationMs: expect.any(Number) }),
          expect.objectContaining({ method: 'GET', url: `${url}/api/ok`, status: 200, resourceType: 'fetch', contentType: 'application/json', startedAt: expect.any(String), durationMs: expect.any(Number) }),
          expect.objectContaining({ method: 'GET', url: `${url}/api/todos`, status: 500, resourceType: 'fetch', contentType: 'application/json', responseBody: '{}', responseBytes: 2, startedAt: expect.any(String), durationMs: expect.any(Number) }),
        ]));
        // 2xx JSON response bodies are never captured, so unregistered tokens never reach trace events.
        const ok = network.find((entry) => entry.url.endsWith('/api/ok'));
        expect(ok?.responseBody).toBeUndefined();
        expect(JSON.stringify(network)).not.toContain('unregistered-jwt-token');
        // Oversized chunked 5xx JSON omits responseBody while reporting wire responseBytes.
        const big = network.find((entry) => entry.url.endsWith('/api/big'));
        expect(big).toMatchObject({ method: 'GET', status: 500, resourceType: 'fetch', contentType: 'application/json' });
        expect(big?.responseBytes).toBeGreaterThan(64_000);
        expect(big?.responseBody).toBeUndefined();
        // Compressed 5xx JSON skips inflation and omits responseBody.
        const gzipBig = network.find((entry) => entry.url.endsWith('/api/gzip-big'));
        expect(gzipBig).toMatchObject({ method: 'GET', status: 500, resourceType: 'fetch', contentType: 'application/json' });
        expect(gzipBig?.responseBody).toBeUndefined();
        // A transfer that aborts within BODY_READ_TIMEOUT_MS emits one terminal error event.
        const aborted = network.filter((entry) => entry.url.endsWith('/api/abort-mid'));
        expect(aborted).toHaveLength(1);
        expect(aborted[0]!.error).toMatch(/^net::ERR_/);
        // A transfer that resets after BODY_READ_TIMEOUT_MS emits exactly one failed event (no duplicate 200).
        const lateAborted = network.filter((entry) => entry.url.endsWith('/api/abort-late'));
        expect(lateAborted).toHaveLength(1);
        expect(lateAborted[0]!.error).toMatch(/^net::ERR_/);
        expect(lateAborted[0]!.status).toBe(200);
        // A text/event-stream that resets after 200 headers still emits its transport failure.
        const sseReset = network.filter((entry) => entry.url.endsWith('/api/sse-reset'));
        expect(sseReset.some((entry) => entry.status === 200)).toBe(true);
        expect(sseReset.some((entry) => typeof entry.error === 'string' && entry.error.startsWith('net::ERR_'))).toBe(true);
      } finally {
        await opened.close();
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('never reads response bodies from file: URLs and bounds flush under continuous polling', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'e2e-web-net-file-'));
    try {
      const appDir = path.join(dir, 'app');
      await mkdir(appDir);
      const secretFile = path.join(dir, 'secret.json');
      await writeFile(secretFile, '{"secret":"do-not-read"}', 'utf8');
      const indexFile = path.join(appDir, 'index.html');
      const secretUrl = pathToFileURL(secretFile).href;
      await writeFile(indexFile, `<!doctype html><iframe src="${secretUrl}"></iframe>`, 'utf8');
      const fileApp = await startWorker({}, { app: appAt(pathToFileURL(indexFile).href) });
      try {
        const opened = await openHandle(fileApp.worker, { traced: true });
        try {
          await opened.handle.navigate({ url: pathToFileURL(indexFile).href }, operation());
          await opened.handle.flush(operation());
          const fileEvents = opened.events.filter((event) => event.type === 'network' && event.url === secretUrl);
          for (const event of fileEvents) {
            if (event.type === 'network') expect(event.responseBody).toBeUndefined();
          }
          expect(JSON.stringify(opened.events)).not.toContain('do-not-read');
        } finally {
          await opened.close();
        }
      } finally {
        await fileApp.worker.dispose({ signal: AbortSignal.timeout(30_000) });
      }

      // Continuous overlapping JSON polling with flushed headers must not hold flush past its short deadline.
      const httpApp = await startWorker({}, { app: appAt(`${url}/`) });
      try {
        const opened = await openHandle(httpApp.worker, { traced: true });
        try {
          const browser = driverOf(opened.handle, [], { action: 30_000, test: 30_000 });
          await browser.shown.navigate('/polling');
          // Continuous overlapping JSON polling with flushed headers must not hold flush past its short deadline,
          // and a stalled 503 with open body must still be emitted by flush().
          await expect.poll(
            () => browser.shown.evaluate(() => ({
              slow: (window as unknown as { slowHeaders?: number }).slowHeaders ?? 0,
              stalled: (window as unknown as { stalledHeaders?: number }).stalledHeaders ?? 0,
            })),
            { timeout: 5_000 },
          ).toEqual({ slow: expect.any(Number), stalled: 1 });
          await expect.poll(
            () => browser.shown.evaluate(() => (window as unknown as { slowHeaders?: number }).slowHeaders ?? 0),
            { timeout: 5_000 },
          ).toBeGreaterThanOrEqual(2);
          const started = Date.now();
          await opened.handle.flush(operation());
          expect(Date.now() - started).toBeLessThan(1_500);
          const stalled = opened.events.filter((event): event is Extract<EngineEvent, { type: 'network' }> => event.type === 'network' && event.url.endsWith('/api/stalled-503'));
          expect(stalled).toHaveLength(1);
          expect(stalled[0]).toMatchObject({ status: 503, contentType: 'application/json', responseBytes: 50 });
        } finally {
          await opened.close();
        }
      } finally {
        await httpApp.worker.dispose({ signal: AbortSignal.timeout(30_000) });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('tells where the page went, apart from its own navigations, the screen each action left, and the browser', async () => {
    const { worker } = await startWorker({}, { app: appAt(`${url}/`) });
    try {
      const opened = await openHandle(worker, { traced: true });
      const surface = opened.handle;
      const went = () => opened.events.flatMap((event) => event.type === 'navigation' ? [event.line] : []);
      const screens = (): EngineSnapshot[] => opened.events.flatMap((event) => event.type === 'snapshot' ? [event.snapshot] : []);
      try {
        await surface.navigate({ url: `${url}/moving` }, operation());
        expect(screens()).toHaveLength(1);
        expect(screens()[0]!.location).toBe(`${url}/moving`);
        // The screen is the trace's, never published: a ref from the observation acts after it, twice.
        const observed = await surface.observe({}, operation());
        const count = observed.root.children?.find((node) => node.role === 'button');
        await surface.perform(count!.ref, { kind: 'tap' }, operation());
        await surface.perform(count!.ref, { kind: 'tap' }, operation());
        expect(screens()).toHaveLength(3);
        await expect.poll(went, { timeout: 5_000 }).toContain(`navigated to ${url}/next`);
        const help = (await surface.observe({}, operation())).root.children?.find((node) => node.role === 'button');
        await surface.perform(help!.ref, { kind: 'tap' }, operation());
        await expect.poll(went, { timeout: 5_000 }).toContain(`the app opened a new tab at ${url}/tab`);
        expect(went()).toContain(`frame "pay" loaded ${url}/embed`);
        expect(went().some((text) => text.includes('/moving'))).toBe(false);
        // The tab's first document is told by its opening.
        expect(went().some((text) => text.includes('navigated to') && text.endsWith('/tab'))).toBe(false);
        await expect(surface.info(operation())).resolves.toEqual({
          browser: expect.stringMatching(/^chromium \d+\./),
          'user agent': expect.stringContaining('Chrome/'),
        });
      } finally {
        await opened.close();
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});
