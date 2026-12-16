/**
 * End-to-end integration tests for the pure-CDP `chromiumEngine`: launches real
 * local Chromium over `--remote-debugging-pipe` and verifies full WebEngine
 * parity across lifecycle, navigation, observation, locators, actions, input,
 * evaluate, network/routes/headers/basicAuth, cookies/storage, dialogs,
 * downloads, media, clock, initScripts, tabs, logs, screenshots, and video.
 */

import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  EngineError,
  TestError,
  type EngineCall,
  type EngineEvent,
  type EngineRuntime,
  type EngineStepFactory,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { createScreen, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import { ChromiumSurface } from '../../src/chromium/surface.ts';
import { chromiumEngine, surfaceOf, type WebExtension, type WebKeyboard, type WebLaunchOptions, type WebOptions, type WebScreenMembers } from '../../src/index.ts';
import { frameNode, selectorNode } from '../../src/locators.ts';
import { appAt, call, testStep } from '../helpers/harness.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';

interface TestServer {
  readonly url: string;
  close(): Promise<void>;
}

async function startTestServer(): Promise<TestServer> {
  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    switch (reqUrl.pathname) {
      case '/':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>CDP Home</title></head>
<body>
  <h1 data-testid="heading">Welcome CDP</h1>
  <a href="/second">Go Second</a>
  <button id="popup-btn" onclick="window.open('/popup', '_blank')">Open Popup</button>
  <label>Email <input id="email" name="email" placeholder="you@example.com" value="initial@example.com"></label>
  <label>Password <input id="pwd" type="password" value="s3cr3t"></label>
  <label><input id="agree" type="checkbox"> Agree</label>
  <label>Color
    <select id="color">
      <option value="r">Red</option>
      <option value="g">Green</option>
      <option value="b">Blue</option>
    </select>
  </label>
  <input id="file" type="file" multiple>
  <button id="alert-btn" onclick="window.__dialogResult = prompt('Your name?', 'Ada')">Prompt</button>
  <a id="dl" href="/download" download="hello.txt">Download</a>
  <div id="status">idle</div>
  <button id="click-me" onclick="document.getElementById('status').textContent = 'clicked'">Click Me</button>
  <button id="dbl-me" ondblclick="document.getElementById('status').textContent = 'dblclicked'">Double Me</button>
  <button id="log-btn" onclick="console.log('hello from cdp'); setTimeout(() => { throw new Error('boom-cdp'); }, 0);">Log</button>
  <iframe id="child" src="/frame" width="300" height="120"></iframe>
  <x-closed></x-closed>
  <div id="spacer" style="height: 1500px"></div>
  <div id="bottom">At Bottom</div>
  <script>
    const host = document.querySelector('x-closed');
    const root = host.attachShadow({ mode: 'closed' });
    const btn = document.createElement('button');
    btn.textContent = 'Shadow Action';
    btn.addEventListener('click', () => { document.getElementById('status').textContent = 'shadow-clicked'; });
    root.appendChild(btn);
  </script>
</body>
</html>`);
        return;
      case '/second':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Second Page</title></head><body><h1>Second</h1></body></html>');
        return;
      case '/popup':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Popup Tab</title></head><body><h1>Popup</h1></body></html>');
        return;
      case '/frame':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Inner Frame</title></head><body>
          <div role="row"><span>Active</span><button id="frame-btn" onclick="this.textContent = 'Frame Clicked'">In Frame</button></div>
        </body></html>`);
        return;
      case '/closed-pwd':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Closed Password</title></head><body>
          <x-pwd></x-pwd>
          <script>
            const host = document.querySelector('x-pwd');
            const root = host.attachShadow({ mode: 'closed' });
            const input = document.createElement('input');
            input.type = 'password';
            input.value = 'topsecret';
            root.appendChild(input);
          </script>
        </body></html>`);
        return;
      case '/api/404':
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('missing');
        return;
      case '/api/data':
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, header: req.headers['x-custom'] ?? null, method: req.method }));
        return;
      case '/basic-auth': {
        const auth = req.headers.authorization;
        const expected = `Basic ${Buffer.from('alice:secret').toString('base64')}`;
        if (auth !== expected) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' });
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><head><title>Authed</title></head><body><h1>Authenticated</h1></body></html>');
        return;
      }
      case '/download':
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="hello.txt"',
        });
        res.end('downloaded content 123');
        return;
      default:
        res.writeHead(404);
        res.end('Not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function* walkTree(node: SemanticNode): Generator<SemanticNode> {
  yield node;
  for (const child of node.children ?? []) yield* walkTree(child);
}

function op(overrides: Partial<EngineCall> = {}): EngineCall {
  return call({ timeoutMs: 20_000, ...overrides });
}

type ScreenExt = Omit<WebScreenMembers, 'url' | 'keyboard'>;

function bindScreen(ext: WebExtension, step: EngineStepFactory): ScreenExt {
  const coreScreen = createScreen({ engine: {} } as ScreenContext);
  return ext.screen!(coreScreen as never, step) as ScreenExt;
}

interface StartedCdp {
  readonly worker: EngineRuntime<WebExtension, WebLaunchOptions>;
  readonly handle: ChromiumSurface;
  readonly ext: WebExtension;
  readonly screenExt: ScreenExt;
  readonly keyboard: WebKeyboard;
  readonly events: EngineEvent[];
  readonly errors: unknown[];
  dispose(): Promise<void>;
}

async function bootCdp(
  baseUrl: string,
  options: WebOptions = {},
  launchOptions: { basicAuth?: { username: string; password: string }; overrides?: WebLaunchOptions } = {},
): Promise<StartedCdp> {
  const engine = chromiumEngine(options);
  const worker = await engine.start!({
    app: appAt(baseUrl),
    projectRoot: process.cwd(),
    headed: false,
    signal: new AbortController().signal,
    onEvent: () => undefined,
  });
  const events: EngineEvent[] = [];
  const errors: unknown[] = [];
  const rawHandle = await worker.launch({
    signal: new AbortController().signal,
    onEvent: (ev) => (ev.type === 'error' ? errors.push(ev.error) : events.push(ev)),
    ...launchOptions,
  });
  if (!(rawHandle instanceof ChromiumSurface)) throw new Error('expected ChromiumSurface');
  const handle = rawHandle;
  const step = testStep([], { action: 10_000, assertion: 10_000, test: 20_000 });
  const ext = handle.extend(step);
  const coreScreen = createScreen({ engine: {} } as ScreenContext);
  const screenExt = bindScreen(ext, step);
  const keyboard = ext.keyboard!({} as typeof coreScreen.keyboard, step) as WebKeyboard;
  return {
    worker,
    handle,
    ext,
    screenExt,
    keyboard,
    events,
    errors,
    dispose: async () => {
      await handle.dispose({ signal: AbortSignal.timeout(15_000) });
      await worker.dispose({ signal: AbortSignal.timeout(15_000) });
    },
  };
}

describe('chromiumEngine (pure CDP)', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startTestServer();
  });

  afterAll(async () => {
    await server.close();
  });

  it('rejects non-chromium browsers and remote connect at config time', () => {
    expect(() => chromiumEngine({ browser: 'firefox' })).toThrow(ConfigurationError);
    expect(() => chromiumEngine({ connect: { cdpEndpoint: () => 'ws://localhost:9222' } })).toThrow(ConfigurationError);
  });

  it('covers lifecycle, navigation, observation, locators (including shadow & iframe), actions, and input', async () => {
    const cdp = await bootCdp(server.url);
    try {
      // Metadata & surfaceOf
      expect(cdp.ext.metadata?.browser).toBe('chromium');
      expect(cdp.ext.metadata?.version).toMatch(/^\d+\./);
      expect(surfaceOf(cdp.handle)).toBeUndefined();
      expect(surfaceOf(cdp.ext.context)).toBeUndefined();

      // Navigation & history
      await cdp.handle.openApp!(undefined, op());
      expect(await cdp.handle.screens!.url(op())).toBe(`${server.url}/`);
      expect(await cdp.handle.screens!.title(op())).toBe('CDP Home');

      await cdp.handle.navigate!({ url: '/second', options: { waitUntil: 'load' } }, op());
      expect(await cdp.handle.screens!.title(op())).toBe('Second Page');
      await cdp.handle.back!(op());
      expect(await cdp.handle.screens!.title(op())).toBe('CDP Home');
      await cdp.screenExt.forward();
      expect(await cdp.handle.screens!.title(op())).toBe('Second Page');
      await cdp.handle.back!(op());
      await cdp.screenExt.reload();
      expect(await cdp.handle.screens!.title(op())).toBe('CDP Home');

      // Observation: main doc + nested on-site iframe + masked pixels
      const snapshot = await cdp.handle.observe({ pixels: true }, op());
      expect(snapshot.location).toBe(`${server.url}/`);
      expect(snapshot.viewport).toEqual({ width: 1280, height: 720 });
      expect(snapshot.pixels?.mediaType).toBe('image/png');
      expect(snapshot.maskedRegionCount).toBeGreaterThanOrEqual(1);
      const nodes = [...walkTree(snapshot.root)];
      expect(nodes.some((n) => n.name === 'Welcome CDP')).toBe(true);
      expect(nodes.some((n) => n.name === 'In Frame')).toBe(true);
      expect(nodes.some((n) => n.name === 'Shadow Action')).toBe(true);

      // Locate: testId, label, role, closed shadow root, frameLocator, CSS selector
      const heading = await cdp.handle.locate(
        { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'heading', exact: true } } },
        op(),
      );
      expect(heading).toHaveLength(1);
      expect(heading[0]?.text).toBe('Welcome CDP');

      // Closed shadow root button tap
      const shadowBtn = await cdp.handle.locate(
        {
          kind: 'query',
          query: {
            kind: 'role',
            value: { kind: 'string', value: 'button', exact: true },
            name: { kind: 'string', value: 'Shadow Action', exact: true },
          },
        },
        op(),
      );
      expect(shadowBtn).toHaveLength(1);
      await cdp.handle.perform(shadowBtn[0]!.ref, { kind: 'tap' }, op());
      expect(await cdp.screenExt.evaluate(() => document.getElementById('status')?.textContent ?? '')).toBe('shadow-clicked');

      // Iframe locator + tap inside iframe!
      const frameBtnExpr: LocatorExpression = frameNode(
        '#child',
        {
          kind: 'query',
          query: {
            kind: 'role',
            value: { kind: 'string', value: 'button', exact: true },
            name: { kind: 'string', value: 'In Frame', exact: true },
          },
        },
      );
      const frameBtns = await cdp.handle.locate(frameBtnExpr, op());
      expect(frameBtns).toHaveLength(1);
      await cdp.handle.perform(frameBtns[0]!.ref, { kind: 'tap' }, op());
      const frameBtnsAfter = await cdp.handle.locate(
        frameNode('#child', selectorNode('#frame-btn')),
        op(),
      );
      expect(frameBtnsAfter[0]?.text).toBe('Frame Clicked');

      // Fill, clear, check, uncheck, selectOption, doubleTap, setInputFilePayloads
      const emailNodes = await cdp.handle.locate(
        { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Email', exact: true } } },
        op(),
      );
      await cdp.handle.perform(emailNodes[0]!.ref, { kind: 'fill', value: 'cdp@example.com', sensitive: false }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('email') as HTMLInputElement).value)).toBe('cdp@example.com');
      await cdp.handle.perform(emailNodes[0]!.ref, { kind: 'clear' }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('email') as HTMLInputElement).value)).toBe('');

      // Keyboard type & press
      await cdp.handle.perform(emailNodes[0]!.ref, { kind: 'focus' }, op());
      await cdp.keyboard.type('typed');
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('email') as HTMLInputElement).value)).toBe('typed');
      await cdp.handle.keyboard!.type({ text: 'replaced', replace: true }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('email') as HTMLInputElement).value)).toBe('replaced');

      // Check / uncheck
      const agree = await cdp.handle.locate(selectorNode('#agree'), op());
      await cdp.handle.perform(agree[0]!.ref, { kind: 'check' }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('agree') as HTMLInputElement).checked)).toBe(true);
      await cdp.handle.perform(agree[0]!.ref, { kind: 'uncheck' }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('agree') as HTMLInputElement).checked)).toBe(false);

      // Select option
      const select = await cdp.handle.locate(selectorNode('#color'), op());
      await cdp.handle.perform(select[0]!.ref, { kind: 'selectOption', value: 'Green' }, op());
      expect(await cdp.screenExt.evaluate(() => (document.getElementById('color') as HTMLSelectElement).value)).toBe('g');

      // DoubleTap
      const dbl = await cdp.handle.locate(selectorNode('#dbl-me'), op());
      await cdp.handle.perform(dbl[0]!.ref, { kind: 'doubleTap' }, op());
      expect(await cdp.screenExt.evaluate(() => document.getElementById('status')?.textContent ?? '')).toBe('dblclicked');

      // In-memory file upload
      const fileInput = await cdp.handle.locate(selectorNode('#file'), op());
      await cdp.handle.perform(
        fileInput[0]!.ref,
        {
          kind: 'setInputFilePayloads',
          files: [{ name: 'note.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('hi cdp') }],
        },
        op(),
      );
      expect(
        await cdp.screenExt.evaluate(() => {
          const input = document.getElementById('file') as HTMLInputElement;
          return input.files?.[0]?.name ?? '';
        }),
      ).toBe('note.txt');

      // Viewport intersection & scrollTo
      const bottom = await cdp.handle.locate(selectorNode('#bottom'), op());
      const beforeScroll = await cdp.handle.measureViewportIntersection!(bottom[0]!.ref, op());
      expect(beforeScroll.intersects).toBe(false);
      await cdp.handle.perform({ id: 'root', revision: '' }, { kind: 'scrollTo', edge: 'bottom' }, op());
      const afterScroll = await cdp.handle.measureViewportIntersection!(bottom[0]!.ref, op());
      expect(afterScroll.intersects).toBe(true);

      // Evaluate with arg & thrown error
      expect(await cdp.screenExt.evaluate((n: number) => n * 2, 21)).toBe(42);
      await expect(cdp.screenExt.evaluate(() => { throw new Error('eval-boom'); })).rejects.toThrow(TestError);

      // Console & pageError events
      const logBtn = await cdp.handle.locate(selectorNode('#log-btn'), op());
      await cdp.handle.perform(logBtn[0]!.ref, { kind: 'tap' }, op());
      await new Promise((r) => setTimeout(r, 150));
      expect(cdp.events.some((e) => e.type === 'console' && e.text.includes('hello from cdp'))).toBe(true);
      expect(cdp.events.some((e) => e.type === 'pageError' && (e.error?.message.includes('boom-cdp') ?? false))).toBe(true);
    } finally {
      await cdp.dispose();
    }
  });

  it('covers network routes, waitForRequest/Response, headers, basicAuth, and offline mode', async () => {
    const cdp = await bootCdp(
      server.url,
      { headers: { 'x-custom': 'from-config' } },
      { basicAuth: { username: 'alice', password: 'secret' } },
    );
    try {
      // Basic auth challenge answered automatically
      await cdp.handle.navigate!({ url: '/basic-auth' }, op());
      expect(await cdp.handle.screens!.title(op())).toBe('Authed');

      // Configured headers reach app origin
      const rawData = await cdp.screenExt.evaluate(async () => {
        const res = await fetch('/api/data');
        return res.json();
      });
      expect(rawData).toEqual({ ok: true, header: 'from-config', method: 'GET' });

      // Route fulfill + waitForRequest / waitForResponse
      await cdp.ext.context!.route('**/api/mock', async (route) => {
        await route.fulfill({ status: 201, json: { mocked: true } });
      });
      const reqPromise = cdp.ext.context!.waitForRequest('**/api/mock');
      const resPromise = cdp.ext.context!.waitForResponse('**/api/mock');
      const mocked = await cdp.screenExt.evaluate(async () => {
        const res = await fetch('/api/mock', { method: 'POST', body: 'payload' });
        return { status: res.status, body: await res.json() };
      });
      expect(mocked).toEqual({ status: 201, body: { mocked: true } });
      const seenReq = await reqPromise;
      expect(seenReq.method).toBe('POST');
      const seenRes = await resPromise;
      expect(seenRes.status).toBe(201);
      expect(await seenRes.json()).toEqual({ mocked: true });

      // Unroute removes interception
      await cdp.ext.context!.unrouteAll();

      // Offline mode
      await cdp.ext.context!.setNetwork('offline');
      expect(await cdp.screenExt.evaluate(() => navigator.onLine)).toBe(false);
      await cdp.ext.context!.setNetwork('online');
      expect(await cdp.screenExt.evaluate(() => navigator.onLine)).toBe(true);
    } finally {
      await cdp.dispose();
    }
  });

  it('covers cookies, storage state round-trip, dialogs, downloads, media, initScripts, clock, tabs, screenshots, and video', async () => {
    const cdp = await bootCdp(server.url);
    try {
      // Init script + media + viewport + clock
      await cdp.ext.context!.addInitScript(() => {
        (globalThis as Record<string, unknown>)['__initRan'] = 'yes';
      });
      await cdp.ext.context!.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await cdp.ext.context!.setViewport({ width: 800, height: 600 });
      await cdp.ext.context!.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') });
      await cdp.ext.context!.clock.pauseAt('2026-01-01T00:00:00.000Z');

      await cdp.handle.openApp!(undefined, op());
      expect(await cdp.screenExt.evaluate(() => (globalThis as Record<string, unknown>)['__initRan'] as string)).toBe('yes');
      expect(await cdp.screenExt.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true);
      expect(await cdp.screenExt.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
      expect(await cdp.screenExt.evaluate(() => ({ w: innerWidth, h: innerHeight }))).toEqual({ w: 800, h: 600 });
      expect(await cdp.screenExt.evaluate(() => Date.now())).toBe(Date.parse('2026-01-01T00:00:00.000Z'));

      await cdp.ext.context!.clock.runFor(5_000);
      expect(await cdp.screenExt.evaluate(() => Date.now())).toBe(Date.parse('2026-01-01T00:00:05.000Z'));

      // Dialogs
      const unsubDialog = await cdp.ext.context!.onDialog(async (dialog) => {
        expect(dialog.type).toBe('prompt');
        expect(dialog.message).toBe('Your name?');
        await dialog.accept('Grace');
      });
      const alertBtn = await cdp.handle.locate(selectorNode('#alert-btn'), op());
      await cdp.handle.perform(alertBtn[0]!.ref, { kind: 'tap' }, op());
      await cdp.handle.flush!(op());
      expect(await cdp.screenExt.evaluate(() => (globalThis as Record<string, unknown>)['__dialogResult'] as string)).toBe('Grace');
      await unsubDialog();

      // Downloads
      const dlLink = await cdp.handle.locate(selectorNode('#dl'), op());
      const downloaded = await cdp.ext.context!.waitForDownload(async () => {
        await cdp.handle.perform(dlLink[0]!.ref, { kind: 'tap' }, op());
      });
      expect(downloaded.suggestedFilename).toBe('hello.txt');
      expect(await readFile(downloaded.path, 'utf8')).toBe('downloaded content 123');

      // Cookies & storage state round-trip
      await cdp.ext.context!.setCookies([{ name: 'session', value: 'abc123', url: server.url }]);
      await cdp.screenExt.evaluate(() => {
        localStorage.setItem('theme', 'dark');
        return null;
      });
      expect((await cdp.ext.context!.cookies(server.url)).find((c) => c.name === 'session')?.value).toBe('abc123');

      const saved = await cdp.handle.storage!.get(op());
      await cdp.ext.context!.clearCookies();
      expect(await cdp.ext.context!.cookies()).toHaveLength(0);

      await cdp.handle.storage!.set(saved, op());
      await cdp.handle.openApp!(undefined, op());
      expect((await cdp.ext.context!.cookies(server.url)).find((c) => c.name === 'session')?.value).toBe('abc123');
      expect(await cdp.screenExt.evaluate(() => localStorage.getItem('theme') ?? '')).toBe('dark');

      // Multi-tab (popup + open/focus/close)
      const popupBtn = await cdp.handle.locate(selectorNode('#popup-btn'), op());
      await cdp.handle.perform(popupBtn[0]!.ref, { kind: 'tap' }, op());
      await new Promise((r) => setTimeout(r, 300));
      const tabList = await cdp.handle.screens!.list(op());
      expect(tabList.screens.length).toBeGreaterThanOrEqual(2);
      const openedTab = await cdp.handle.screens!.open(op());
      await cdp.handle.screens!.focus({ id: openedTab.id }, op());
      await cdp.handle.screens!.close({ id: openedTab.id }, op());

      // Screenshot (viewport + clip)
      const shotBlob = await cdp.handle.artifacts!.screenshot!({}, op());
      const png = decodePng(await blobBytes(shotBlob));
      expect(png.width).toBe(800);
      expect(png.height).toBe(600);

      const clippedBlob = await cdp.handle.artifacts!.screenshot!({ clip: { x: 0, y: 0, width: 100, height: 80 } }, op());
      const clipped = decodePng(await blobBytes(clippedBlob));
      expect(clipped.width).toBe(100);
      expect(clipped.height).toBe(80);

      // Video recording over CDP screencast + ffmpeg
      await cdp.handle.artifacts!.startVideo!(op());
      await cdp.handle.navigate!({ url: '/second' }, op());
      const segments = await cdp.handle.artifacts!.stopVideo!(op());
      expect(segments.length).toBeGreaterThanOrEqual(1);
      const firstSeg = segments[0]!;
      expect('data' in firstSeg).toBe(true);
      if ('data' in firstSeg) {
        expect(firstSeg.data.size).toBeGreaterThan(0);
      }

      // Non-editable keyboard.type refusal
      await expect(cdp.handle.keyboard!.type({ text: 'oops', replace: false }, op())).rejects.toThrow(EngineError);
    } finally {
      await cdp.dispose();
    }
  });

  it('supports userAgent, locale, timezoneId, deviceScaleFactor, permissions, route chaining, context isolation, and reset', async () => {
    const engine = chromiumEngine({
      userAgent: 'E2E-CDP-TestAgent/1.0',
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      deviceScaleFactor: 2,
    });
    const worker = await engine.start!({
      app: appAt(server.url, { declared: { permissions: { notifications: 'grant' } } }),
      projectRoot: process.cwd(),
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    try {
      const raw1 = await worker.launch({ signal: new AbortController().signal, onEvent: () => undefined });
      const raw2 = await worker.launch({ signal: new AbortController().signal, onEvent: () => undefined });
      if (!(raw1 instanceof ChromiumSurface) || !(raw2 instanceof ChromiumSurface)) throw new Error('expected ChromiumSurface');
      const h1 = raw1;
      const h2 = raw2;
      try {
        const step1 = testStep([], { action: 10_000, assertion: 10_000, test: 20_000 });
        const ext1 = h1.extend(step1);
        const screen1 = bindScreen(ext1, step1);

        const step2 = testStep([], { action: 10_000, assertion: 10_000, test: 20_000 });
        const ext2 = h2.extend(step2);
        const screen2 = bindScreen(ext2, step2);

        await h1.openApp(undefined, op());
        await h2.openApp(undefined, op());

        // Environment overrides
        expect(await screen1.evaluate(() => navigator.userAgent)).toBe('E2E-CDP-TestAgent/1.0');
        expect(await screen1.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Europe/Berlin');
        expect(await screen1.evaluate(() => devicePixelRatio)).toBe(2);
        expect(await screen1.evaluate(async () => (await navigator.permissions.query({ name: 'notifications' })).state)).toBe('granted');

        // Context isolation: cookies & localStorage set in h1 do not appear in h2
        await ext1.context!.setCookies([{ name: 'isolated', value: 'only-h1', url: server.url }]);
        await screen1.evaluate(() => { localStorage.setItem('k', 'v1'); return null; });
        expect(await ext2.context!.cookies(server.url)).toHaveLength(0);
        expect(await screen2.evaluate(() => localStorage.getItem('k'))).toBeNull();

        // Route chaining: fallback -> continue with modified header, method matcher, route.fetch, and abort
        await ext1.context!.route('**/api/data', async (route) => {
          await route.continue({ headers: { ...route.request.headers, 'x-custom': 'from-continue' } });
        });
        await ext1.context!.route({ method: 'GET', url: '**/api/data' }, async (route) => {
          await route.fallback();
        });
        const chained = await screen1.evaluate(async () => (await fetch('/api/data')).json());
        expect(chained).toEqual({ ok: true, header: 'from-continue', method: 'GET' });

        await ext1.context!.unrouteAll();
        await ext1.context!.route('**/api/data', async (route) => {
          const upstream = await route.fetch();
          const body = (await upstream.json()) as Record<string, unknown>;
          await route.fulfill({ json: { ...body, patched: true } });
        });
        const fetched = await screen1.evaluate(async () => (await fetch('/api/data')).json());
        expect(fetched).toEqual({ ok: true, header: null, method: 'GET', patched: true });

        await ext1.context!.unroute('**/api/data');
        await ext1.context!.route('**/api/abort-me', async (route) => {
          await route.abort();
        });
        const aborted = await screen1.evaluate(async () => {
          try {
            await fetch('/api/abort-me');
            return false;
          } catch {
            return true;
          }
        });
        expect(aborted).toBe(true);

        // Reset clears cookies & localStorage
        await h1.reset!(op());
        await h1.openApp!(undefined, op());
        expect(await ext1.context!.cookies(server.url)).toHaveLength(0);
        expect(await screen1.evaluate(() => localStorage.getItem('k'))).toBeNull();

        // Sensitive fill failure redacts the secret
        const heading = await h1.locate(selectorNode('h1'), op());
        let caught: unknown;
        try {
          await h1.perform(heading[0]!.ref, { kind: 'fill', value: 'TOP_SECRET_999', sensitive: true }, op({ timeoutMs: 300 }));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(EngineError);
        expect(String(caught)).not.toContain('TOP_SECRET_999');
      } finally {
        await h1.dispose({ signal: AbortSignal.timeout(15_000) });
        await h2.dispose({ signal: AbortSignal.timeout(15_000) });
      }
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(15_000) });
    }
  });

  it('enforces fail-closed masking, history semantics, clock replay, frame filter({ has }), waitFor errors, transactional storage.set, and network log events', async () => {
    const cdp = await bootCdp(server.url);
    try {
      // Closed shadow root password masking succeeds when tracking is intact
      await cdp.handle.navigate({ url: '/closed-pwd' }, op());
      const obs = await cdp.handle.observe({ pixels: true }, op());
      expect(obs.pixels?.mediaType).toBe('image/png');
      expect(obs.maskedRegionCount).toBeGreaterThanOrEqual(1);
      const shot = await cdp.handle.artifacts.screenshot!({}, op());
      expect(shot.size).toBeGreaterThan(0);

      // Empty history throws NOT_ACTIONABLE, pushState path changes traverse cleanly
      await expect(cdp.screenExt.forward()).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      if ((await cdp.screenExt.evaluate(() => history.length)) > 1) await cdp.handle.back(op());
      await expect(cdp.handle.back(op())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      await cdp.screenExt.forward();
      await cdp.screenExt.evaluate(() => {
        history.pushState({}, '', '/pushed-path?x=1');
        return null;
      });
      expect(await cdp.handle.screens.url(op())).toBe(`${server.url}/pushed-path?x=1`);
      await cdp.handle.back(op());
      expect(await cdp.handle.screens.url(op())).toBe(`${server.url}/closed-pwd`);
      await cdp.screenExt.forward();
      expect(await cdp.handle.screens.url(op())).toBe(`${server.url}/pushed-path?x=1`);

      // Frame filter({ has }) inside frameLocator
      await cdp.handle.navigate({ url: '/' }, op());
      const filteredInFrame: LocatorExpression = {
        kind: 'filter',
        source: frameNode('#child', { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'row', exact: true } } }),
        has: frameNode('#child', { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Active', exact: true } } }),
      };
      expect(await cdp.handle.locate(filteredInFrame, op())).toHaveLength(1);

      // Repeated clock calls do not replay O(N^2) times across navigations
      const t0 = Date.parse('2026-06-01T00:00:00.000Z');
      await cdp.ext.context!.clock.pauseAt(t0);
      await cdp.ext.context!.clock.runFor(1_000);
      await cdp.ext.context!.clock.runFor(2_000);
      await cdp.handle.navigate({ url: '/second' }, op());
      expect(await cdp.screenExt.evaluate(() => Date.now())).toBe(t0 + 3_000);

      // waitForRequest timeout rejects with OPERATION_TIMEOUT; non-Error predicate throws are preserved
      await expect(cdp.ext.context!.waitForRequest('**/never-happens', { timeout: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      let nonErrorCaught: unknown;
      const waitResp = cdp.ext.context!.waitForResponse(() => {
        throw 'plain-string-error';
      });
      void cdp.screenExt.evaluate(() => fetch('/api/data').then(() => null));
      try {
        await waitResp;
      } catch (err) {
        nonErrorCaught = err;
      }
      expect(nonErrorCaught).toBe('plain-string-error');

      // 4xx responses emit network events rather than synthetic console errors
      const beforeEvents = cdp.events.length;
      await cdp.screenExt.evaluate(() => fetch('/api/404').then(() => null));
      await new Promise((r) => setTimeout(r, 100));
      const added = cdp.events.slice(beforeEvents);
      expect(added.some((e) => e.type === 'network' && e.url.endsWith('/api/404') && e.status === 404)).toBe(true);
      expect(added.some((e) => e.type === 'console' && e.text.includes('/api/404'))).toBe(false);

      // Invalid storage.set rejects with SESSION_INVALID and leaves live context intact
      await cdp.ext.context!.setCookies([{ name: 'keep', value: 'yes', url: server.url }]);
      const badBlob = new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state: { cookies: [], origins: [{ origin: 'file://', localStorage: [] }] } })], { type: 'application/json' });
      await expect(cdp.handle.storage.set({ data: badBlob }, op())).rejects.toThrow(ConfigurationError);
      expect((await cdp.ext.context!.cookies(server.url)).find((c) => c.name === 'keep')?.value).toBe('yes');
    } finally {
      await cdp.dispose();
    }
  });
});
