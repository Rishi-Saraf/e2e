/**
 * Tabs in a real browser: a tab the app opens joins the tabs in the
 * background, `waitForPopup` and `screens.focus` show one, and when the
 * shown tab closes, the tab that opened it is shown again. Driven through
 * the engine methods core and the agent use, and the `browser` fixture's tab
 * calls.
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineSnapshot, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';
import type { Browser, BrowserTab } from '../../src/browser.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import type { WebEngine } from '../../src/engine.ts';
import { appAt, browserOf, call, openHandle, startWorker } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><title>Opener</title><h1>Opener</h1>
    <button onclick="window.open('/popup', '_blank')">Open window</button>
    <a href="/popup" target="_blank">Open link</a>
    <button onclick="const tab = window.open('', '_blank'); tab.document.write('<title>Written</title><p>Code TAB-88421</p>'); tab.document.close();">Write tab</button>
    <a href="/slow" target="_blank">Open slow</a>
    <a href="/hang" target="_blank">Open hang</a>
    <a href="/no-content" target="_blank">Open nothing</a>
    <a href="mailto:help@example.com" target="_blank">Email us</a>
    <a href="/export" target="_blank">Export</a>
    <button onclick="const tab = window.open('/popup', '_blank'); setTimeout(() => tab.close(), 400);">Open briefly</button>`,
  '/popup': `<!doctype html><title>Popup</title><h1>Popup</h1>
    <button onclick="window.close()">Close me</button>
    <button onclick="window.open('/nested', '_blank')">Open nested</button>
    <button onclick="window.open('/slow', '_blank'); window.close();">Hand off</button>`,
  '/nested': '<!doctype html><title>Nested</title><h1>Nested</h1><button onclick="window.close()">Close nested</button>',
  '/slow': '<!doctype html><title>Slow</title><h1>Slow</h1>',
};

const HEADING: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } };

/** A call on the tab shown. */
const shown = () => call({ timeoutMs: 30_000 });

/** Every node of a snapshot, depth first. */
function nodesOf(snapshot: EngineSnapshot): SemanticNode[] {
  const nodes: SemanticNode[] = [];
  const walk = (node: SemanticNode): void => {
    nodes.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(snapshot.root);
  return nodes;
}

describe('tabs', () => {
  let server: Server;
  let url: string;
  let projectRoot: string;
  let engine: WebEngine;
  let worker: WebWorker;
  /** Requests for `/hang`, answered only when a test lets them go. */
  const hanging = new Set<ServerResponse>();
  const loading = new Set<ServerResponse>();

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/hang') {
        hanging.add(response);
        return;
      }
      if (request.url === '/no-content') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.url === '/export') {
        response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
        response.end('a,b\n');
        return;
      }
      const page = PAGES[request.url ?? ''];
      if (request.url === '/slow') {
        loading.add(response);
        response.once('close', () => loading.delete(response));
        return;
      }
      response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(page ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-tabs-'));
    ({ engine, worker } = await startWorker({}, { projectRoot, app: appAt(`${url}/`) }));
  });

  afterAll(async () => {
    for (const response of [...hanging, ...loading]) response.destroy();
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  /** Runs `body` on one handle opened at `/opener`, with the `browser` fixture. */
  async function withAttempt(body: (handle: PlaywrightSurface, browser: Browser) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await opened.handle.navigate({ url: `${url}/opener` }, shown());
      await body(opened.handle, browserOf(opened.handle, [], { action: 30_000, test: 30_000 }));
    } finally {
      await opened.close();
    }
  }

  /** Waits for the slow page's request, runs `whileLoading` while it hangs, then answers it. */
  async function finishLoadingTab(whileLoading: () => Promise<void>): Promise<void> {
    await expect.poll(() => loading.size, { timeout: 10_000 }).toBe(1);
    for (const response of loading) {
      try {
        await whileLoading();
      } finally {
        loading.delete(response);
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(PAGES['/slow']);
      }
    }
  }

  /** Like `finishLoadingTab`, for a popup the slow page opens: resolves with the popup once its page has loaded. */
  async function finishLoadingPopup(popup: Promise<BrowserTab>, whileLoading: () => Promise<void>): Promise<BrowserTab> {
    const loadingTab = finishLoadingTab(whileLoading);
    try {
      const [tab] = await Promise.all([popup, loadingTab]);
      return tab;
    } finally {
      await Promise.allSettled([popup, loadingTab]);
    }
  }

  const observe = (handle: PlaywrightSurface): Promise<EngineSnapshot> => handle.observe({}, shown());

  /** Taps the node the current screen names `name`. */
  async function tap(handle: PlaywrightSurface, name: string): Promise<void> {
    const node = nodesOf(await observe(handle)).find((candidate) => candidate.name === name);
    if (node === undefined) throw new Error(`no node named ${name} on the screen`);
    await handle.perform(node.ref, { kind: 'tap' }, shown());
  }

  /** How many tabs are open, and the place in opening order of the one shown. */
  async function tabsOf(handle: PlaywrightSurface): Promise<{ count: number; focused: number }> {
    const screens = await handle.screens.list(shown());
    return { count: screens.length, focused: screens.findIndex((screen) => screen.focused) };
  }

  /** The id of the tab at `index` in opening order. */
  async function idAt(handle: PlaywrightSurface, index: number): Promise<string> {
    const screen = (await handle.screens.list(shown()))[index];
    if (screen === undefined) throw new Error(`no tab ${String(index)} is open`);
    return screen.id;
  }

  const focus = async (handle: PlaywrightSurface, index: number): Promise<void> => handle.screens.focus({ id: await idAt(handle, index) }, shown());

  /** The screen once its location ends with `suffix`. */
  async function screenAt(handle: PlaywrightSurface, suffix: string): Promise<EngineSnapshot> {
    let snapshot: EngineSnapshot | undefined;
    await expect.poll(async () => {
      snapshot = await observe(handle);
      return snapshot.location ?? '';
    }, { timeout: 10_000 }).toMatch(new RegExp(`${suffix}$`));
    return snapshot!;
  }

  /** Waits until `count` tabs are open. */
  async function withTabs(handle: PlaywrightSurface, count: number): Promise<void> {
    await expect.poll(async () => (await tabsOf(handle)).count, { timeout: 10_000 }).toBe(count);
  }

  it('a tab the app opens stays in the background until it is focused, and its close shows its opener', async () => {
    await withAttempt(async (handle) => {
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 0 });
      await focus(handle, 1);
      await screenAt(handle, '/popup');
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
      // The tap's only effect is closing the page it tapped on.
      await tap(handle, 'Close me');
      await screenAt(handle, '/opener');
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
    });
  });

  it('a call after a tap that opens a slow tab runs on the opener at once; waitForPopup waits for the page', async () => {
    await withAttempt(async (handle, browser) => {
      await tap(handle, 'Open slow');
      await finishLoadingTab(async () => {
        const started = Date.now();
        expect((await observe(handle)).location).toBe(`${url}/opener`);
        expect(Date.now() - started).toBeLessThan(1_000);
      });
      // It joins in the background once its page loads.
      await withTabs(handle, 2);
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 0 });
      const popup = browser.waitForPopup(() => tap(handle, 'Open slow'));
      const slow = await finishLoadingPopup(popup, async () => {
        expect(await Promise.race([popup, 'pending'])).toBe('pending');
      });
      expect(await slow.url()).toBe(`${url}/slow`);
      expect(await tabsOf(handle)).toEqual({ count: 3, focused: 2 });
    });
  });

  it('waitForPopup names the page a tab could not load when its time runs out, and the opener still answers', async () => {
    await withAttempt(async (handle, browser) => {
      // The wait keeps a margin of its timeout (a tenth, here) so its own failure lands before the step's.
      await expect(browser.waitForPopup(() => tap(handle, 'Open hang'), { timeout: 1_000 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringMatching(/^the tab the app opened did not load http:\/\/\S+\/hang within (?:89\d|9\d\d)ms$/),
      });
      expect(await browser.title()).toBe('Opener');
      for (const response of hanging) response.destroy();
      hanging.clear();
    });
  });

  it('a tab whose opener closed itself before the tab loaded joins the tabs', async () => {
    await withAttempt(async (handle, browser) => {
      const opener = await browser.waitForPopup(() => tap(handle, 'Open window'));
      const orphan = await finishLoadingPopup(browser.waitForPopup(() => tap(handle, 'Hand off')), async () => {
        await expect.poll(() => opener.isClosed(), { timeout: 10_000 }).toBe(true);
      });
      expect(await orphan.url()).toBe(`${url}/slow`);
      expect(orphan.isActive()).toBe(true);
      expect(browser.tabs()).toHaveLength(2);
      // It has no opener left, so its close hands the screen to the tab shown before it.
      await orphan.close();
      expect(await browser.url()).toBe(`${url}/opener`);
    });
  });

  it('a tab that never gets a document never joins the tabs', async () => {
    await withAttempt(async (handle, browser) => {
      for (const link of ['Open nothing', 'Email us', 'Export']) {
        await tap(handle, link);
        const started = Date.now();
        const snapshot = await observe(handle);
        expect(snapshot.location, link).toBe(`${url}/opener`);
        expect(Date.now() - started, link).toBeLessThan(1_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(browser.tabs(), link).toHaveLength(1);
        expect(await tabsOf(handle), link).toEqual({ count: 1, focused: 0 });
      }
    });
  });

  it('reads in flight when the app closes the shown tab repeat on the tab shown next', async () => {
    await withAttempt(async (handle, browser) => {
      await browser.waitForPopup(() => tap(handle, 'Open briefly'));
      await screenAt(handle, '/popup');
      // A retryable stale read is the runner's to repeat, as the locator engine does.
      const repeated = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await read();
        } catch (cause) {
          expect(cause).toMatchObject({ code: 'NODE_STALE', retryable: true, message: 'the tab closed while it was read' });
          return undefined;
        }
      };
      const until = Date.now() + 5_000;
      const locations = new Set<string>();
      while (!locations.has(`${url}/opener`) && Date.now() < until) {
        const [snapshot] = await Promise.all([
          repeated(() => observe(handle)),
          repeated(() => handle.locate(HEADING, shown())),
        ]);
        if (snapshot !== undefined) locations.add(snapshot.location ?? '');
      }
      expect([...locations]).toEqual([`${url}/popup`, `${url}/opener`]);
    });
  });

  it('a target="_blank" link opens a tab, and a tab the app wrote with no navigation reads once focused', async () => {
    await withAttempt(async (handle) => {
      await tap(handle, 'Open link');
      await withTabs(handle, 2);
      await tap(handle, 'Write tab');
      await withTabs(handle, 3);
      expect(await tabsOf(handle)).toEqual({ count: 3, focused: 0 });
      await focus(handle, 2);
      await expect.poll(async () => nodesOf(await observe(handle)).some((node) => node.text === 'Code TAB-88421'), { timeout: 10_000 }).toBe(true);
      expect(await tabsOf(handle)).toEqual({ count: 3, focused: 2 });
    });
  });

  it('waitForPopup resolves with the tab once it is active; activate and close move between tabs', async () => {
    await withAttempt(async (_handle, browser) => {
      const popup = await browser.waitForPopup(async () => { await browser.evaluate("document.querySelector('a').click()"); });
      expect(popup.isActive()).toBe(true);
      expect(await popup.url()).toBe(`${url}/popup`);
      expect(await browser.url()).toBe(`${url}/popup`);
      const [opener, second] = browser.tabs();
      expect(second).toBe(popup);
      await opener!.activate();
      expect(await browser.title()).toBe('Opener');
      expect(popup.isActive()).toBe(false);
      await popup.activate();
      expect(await browser.title()).toBe('Popup');
      await popup.close();
      expect(popup.isClosed()).toBe(true);
      expect(opener!.isActive()).toBe(true);
      expect(await browser.url()).toBe(`${url}/opener`);
      expect(browser.tabs()).toEqual([opener]);
      await expect(popup.activate()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    });
  });

  it('waitForPopup fails the wait when no tab opens', async () => {
    await withAttempt(async (_handle, browser) => {
      const failure = await browser.waitForPopup(async () => undefined, { timeout: 500 }).then(() => undefined, (cause: unknown) => cause);
      expect(failure).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/^no tab opened within \d+ms/) });
      // The wait gets what the 500 ms step budget leaves past its margin, less any time spent before the wait started.
      const waitedMs = Number(/within (\d+)ms/.exec((failure as Error).message)![1]);
      expect(waitedMs).toBeLessThanOrEqual(450);
      expect(waitedMs).toBeGreaterThan(300);
      expect(browser.tabs()).toHaveLength(1);
    });
  });

  it('screens.focus and screens.close take a tab by its id and refuse one that is not open', async () => {
    await withAttempt(async (handle) => {
      const closed = { code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' };
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      const popup = await idAt(handle, 1);
      await handle.screens.focus({ id: popup }, shown());
      await screenAt(handle, '/popup');
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
      await expect(handle.screens.focus({ id: 'no-such-tab' }, shown())).rejects.toMatchObject(closed);
      // Closing the tab on screen shows its opener.
      await handle.screens.close({ id: popup }, shown());
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      await expect(handle.screens.close({ id: popup }, shown())).rejects.toMatchObject(closed);
      await expect(handle.screens.focus({ id: popup }, shown())).rejects.toMatchObject(closed);
      // Closing a tab in the background leaves the screen where it is.
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      await handle.screens.close({ id: await idAt(handle, 1) }, shown());
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
    });
  });

  it('two closeTab calls at once leave one tab open: the second sees the first', async () => {
    const { session, open } = createHandleSession({ engine, targetName: 'web', artifactsDir: projectRoot });
    await open(worker, { signal: new AbortController().signal });
    try {
      await session.app.navigate(`${url}/opener`, shown());
      const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Open window', exact: true } } };
      const [node] = await session.locateNodes(button, shown());
      await session.perform(node!.ref, { kind: 'tap' }, shown());
      await expect.poll(async () => (await session.observe(shown())).tabs?.count, { timeout: 10_000 }).toBe(2);
      const closes = await Promise.allSettled([session.app.closeTab(1, shown()), session.app.closeTab(0, shown())]);
      expect(closes.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
      expect((closes[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'ACTION_FAILED', message: 'the last open tab cannot be closed' });
      const after = await session.observe(shown());
      expect(after.location).toBe(`${url}/opener`);
      expect(after.tabs).toBeUndefined();
    } finally {
      await session.close(shown());
    }
  });

  it('a tab closed out of order hands the screen to its nearest open opener', async () => {
    await withAttempt(async (handle, browser) => {
      const middle = await browser.waitForPopup(async () => { await browser.evaluate("document.querySelector('a').click()"); });
      const last = await browser.waitForPopup(async () => { await browser.evaluate("document.querySelectorAll('button')[1].click()"); });
      expect(await browser.url()).toBe(`${url}/nested`);
      // The tab in the middle closes in the background: the screen stays where it is.
      await middle.close();
      expect(last.isActive()).toBe(true);
      expect(browser.tabs()).toHaveLength(2);
      // The shown tab closes and its opener is gone: the screen returns to the opener's opener.
      await tap(handle, 'Close nested');
      await screenAt(handle, '/opener');
      expect(browser.tabs()).toHaveLength(1);
    });
  });

  it('newTab opens a blank tab in the same context and shows it', async () => {
    await withAttempt(async (_handle, browser) => {
      await browser.evaluate("document.cookie = 'shared=yes'");
      const tab = await browser.newTab();
      expect(tab.isActive()).toBe(true);
      expect(await browser.url()).toBe('about:blank');
      await browser.goto('/nested');
      expect(await browser.evaluate('document.cookie')).toBe('shared=yes');
      expect(browser.tabs()).toHaveLength(2);
    });
  });

  it('the video keeps a segment per tab shown and drops the one a tab that closed itself could not flush', async () => {
    await withAttempt(async (handle, browser) => {
      await handle.artifacts.startVideo!(shown());
      await browser.waitForPopup(() => tap(handle, 'Open window'));
      await screenAt(handle, '/popup');
      await tap(handle, 'Close me');
      await screenAt(handle, '/opener');
      const segments = await handle.artifacts.stopVideo!(shown());
      // A segment is handed over as a blob of its file, which stays in the handle's directory.
      const written = readdirSync(handle.dir).filter((name) => name.endsWith('.webm'));
      expect(written).toEqual(expect.arrayContaining(['video.webm', 'video-part3.webm']));
      expect(segments).toHaveLength(written.length);
      for (const segment of segments) {
        if (!('data' in segment)) throw new Error(`expected a video file, got a link to ${segment.url}`);
        expect(segment.data.size).toBeGreaterThan(0);
      }
    });
  });
});
