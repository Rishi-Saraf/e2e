import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, deferred, fakeBrowser, listening, operation, signal, started, startedWorker, type Answer, type Heard } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
  vi.unstubAllEnvs();
});

/** A top-level context the browser reports created or destroyed. */
const topLevel = (context: string, userContext: string, url = 'about:blank') => ({ context, parent: null, url, userContext, children: null, clientWindow: 'w', originalOpener: null });

describe('BidiSurface handles', () => {
  it('changes nothing once its handle closed under a new tab, a restart, or a clear', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    // The handle closes right after `newTab` made its last check, before its caller resumes: nothing is shown.
    for (const run of [(surface: BidiSurface) => surface.openTab(operation()), (surface: BidiSurface) => surface.restart(operation())]) {
      const surface = await worker.openSurface(listening());
      const inner = surface as unknown as { newTab: (generation?: number) => Promise<unknown> };
      const original = inner.newTab.bind(surface);
      let ending: Promise<void> | undefined;
      inner.newTab = async (generation) => {
        const tab = await original(generation);
        ending = surface.dispose(cleanup);
        return tab;
      };
      await expect(run(surface)).rejects.toMatchObject({ code: 'INVALID_STATE' });
      await ending;
      expect(surface.shownTab()).toBeUndefined();
      expect(() => surface.tabFor({})).toThrow(/no app page is open/);
    }

    // A clear that outlived its budget: the user context it got after its handle closed is removed, and the next handle's stands.
    const surface = await worker.openSurface(listening());
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.dispose(cleanup);
    const next = await worker.openSurface(listening());
    const shown = next.shownTab()!.context;
    created.resolve({ result: { userContext: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain('late'));
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('late');
    expect(next.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('opens no user context again once its handle closed, a restore that read its Blob across the close too', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const surface = await worker.openSurface(listening());
    await surface.dispose(cleanup);
    const contexts = fake.calls('browser.createUserContext').length;
    await expect(surface.reset(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const restoring = await worker.openSurface(listening());
    const read = deferred<ArrayBuffer>();
    const data = { arrayBuffer: () => read.promise } as unknown as Blob;
    const restore = restoring.setStorage({ data }, operation());
    await restoring.dispose(cleanup);
    // A well-formed snapshot, so what refuses it is the closed handle and not its bytes.
    read.resolve(new TextEncoder().encode(JSON.stringify({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [], origins: [] } })).buffer);
    await expect(restore).rejects.toMatchObject({ code: 'INVALID_STATE' });
    // The second handle's own user context, and none after either close.
    expect(fake.calls('browser.createUserContext')).toHaveLength(contexts + 1);
  });

  it('opens a tab in front only once the gesture under way on Firefox ended, so the new tab takes none of its input', async () => {
    const fake = fakeBrowser('firefox');
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const first = await worker.openSurface(listening());
    const pressed = deferred<Answer>();
    const before = fake.calls('input.performActions').length;
    fake.answers.set('input.performActions', () => pressed.promise);
    const gesture = first.pressKey('Enter', operation());
    await vi.waitFor(() => expect(fake.calls('input.performActions')).toHaveLength(before + 1));
    fake.answers.delete('input.performActions');
    const tabs = fake.calls('browsingContext.create').length;
    const opening = worker.openSurface(listening());
    await vi.waitFor(() => expect(fake.calls('browser.createUserContext').length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.create')).toHaveLength(tabs);
    pressed.resolve({ result: {} });
    await gesture;
    await opening;
    expect(fake.calls('browsingContext.create')).toHaveLength(tabs + 1);
    // The key went to the first handle's tab, the one in front while it was pressed.
    expect(fake.landed[before]).toBe(first.openTabs()[0]!.context);
  });

  it('registers preload scripts once per browser session rather than per handle', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const preloadsAfterStart = fake.calls('script.addPreloadScript');
    expect(preloadsAfterStart.length).toBeGreaterThan(0);
    for (const call of preloadsAfterStart) expect(call.params).not.toHaveProperty('userContexts');
    const first = await worker.openSurface(listening());
    const second = await worker.openSurface(listening());
    await first.reset(operation());
    expect(fake.calls('script.addPreloadScript')).toHaveLength(preloadsAfterStart.length);
    await first.dispose(cleanup);
    await second.dispose(cleanup);
  });

  it('closes the browser if startup is cancelled while preload scripts register', async () => {
    const fake = fakeBrowser();
    const closed = vi.fn(() => Promise.resolve());
    fake.browser.close = closed;
    const stalled = deferred<Answer>();
    fake.answers.set('script.addPreloadScript', () => stalled.promise);
    vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
    const controller = new AbortController();
    const starting = BidiWorker.start(resolveOptions({ executablePath: process.execPath }), { projectRoot: process.cwd(), app: { declared: {} }, headed: false, signal: controller.signal, onEvent: () => undefined });
    await vi.waitFor(() => expect(fake.calls('script.addPreloadScript').length).toBeGreaterThan(0));
    controller.abort(new Error('cancelled'));
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('skips pointer reset on Chromium and resets on Firefox only after a pointer move', async () => {
    const chromiumFake = fakeBrowser('chromium');
    const chromiumWorker = await startedWorker(chromiumFake, { browser: 'chromium' });
    const c1 = await chromiumWorker.openSurface(listening());
    await c1.openTabs()[0]!.mouse.move(50, 50);
    const c2 = await chromiumWorker.openSurface(listening());
    expect(chromiumFake.calls('input.performActions')).toHaveLength(1);
    await c1.dispose(cleanup);
    await c2.dispose(cleanup);

    const firefoxFake = fakeBrowser('firefox');
    const firefoxWorker = await startedWorker(firefoxFake, { browser: 'firefox' });
    const f1 = await firefoxWorker.openSurface(listening());
    // First tab in a fresh Firefox window resets the pointer once.
    expect(firefoxFake.calls('input.performActions')).toHaveLength(1);
    // Next handle skips the reset because the pointer is still at (0, 0).
    const f2 = await firefoxWorker.openSurface(listening());
    expect(firefoxFake.calls('input.performActions')).toHaveLength(1);
    // Moving the pointer marks it dirty, so the next handle resets it again.
    await f2.openTabs()[0]!.mouse.move(80, 40);
    const f3 = await firefoxWorker.openSurface(listening());
    expect(firefoxFake.calls('input.performActions')).toHaveLength(3);
    // Subsequent handle without another move skips the reset again.
    const f4 = await firefoxWorker.openSurface(listening());
    expect(firefoxFake.calls('input.performActions')).toHaveLength(3);
    await f1.dispose(cleanup);
    await f2.dispose(cleanup);
    await f3.dispose(cleanup);
    await f4.dispose(cleanup);
  });

  it('always resets the window pointer on headed Firefox because physical cursor moves bypass Mouse', async () => {
    const fake = fakeBrowser('firefox');
    vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
    const worker = await BidiWorker.start(resolveOptions({ browser: 'firefox', executablePath: process.execPath }), {
      projectRoot: process.cwd(),
      app: { declared: {} },
      headed: true,
      signal,
      onEvent: () => undefined,
    });
    const h1 = await worker.openSurface(listening());
    const h2 = await worker.openSurface(listening());
    expect(fake.calls('input.performActions')).toHaveLength(2);
    await h1.dispose(cleanup);
    await h2.dispose(cleanup);
  });

  it('opens a plain handle', async () => {
    const handle = await (await startedWorker(fakeBrowser())).open(listening());
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
    await handle.dispose(cleanup);
  });

  it('adds the browser members to context flat, names the browser in metadata, and keeps browser as the deprecated alias', async () => {
    const surface = await started(fakeBrowser());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members, metadata, browser } = createBrowser(surface, steps, (url) => url);
    expect(Object.keys(members)).not.toContain('name');
    expect(Object.keys(members)).not.toContain('version');
    // Deprecated on arrival: screens replace them on `context`, so only the alias keeps them.
    for (const deprecated of ['tabs', 'newTab', 'waitForPopup']) expect(Object.keys(members)).not.toContain(deprecated);
    expect(browser.newTab).toBeTypeOf('function');
    expect(members.cookies).toBe(browser.cookies);
    expect({ ...metadata }).toEqual({ browser: browser.name, version: browser.version });
    expect(metadata.browser).toBe(surface.identity().name);
    // `expect(context)` and `expect(browser)` reach the same matchers.
    const brand = Symbol.for('e2e.expectation.v1');
    expect(Object.keys(Reflect.get(members, brand) as object).toSorted()).toEqual(Object.keys(Reflect.get(browser, brand) as object).toSorted());
    await surface.dispose(cleanup);
  });

  it('forgets the tabs it opened once they closed or the handle closed', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const own = (surface as unknown as { ownContexts: Set<string> }).ownContexts;
    await surface.openTab(operation());
    fake.emit('browsingContext.contextDestroyed', topLevel('tab3', 'uc1'));
    expect([...own]).toEqual(['tab2']);
    await surface.dispose(cleanup);
    expect(own.size).toBe(0);
  });

  it('asks again at the next teardown for a user context the browser did not remove', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    fake.answers.set('browser.removeUserContext', () => ({ error: 'unknown error' }));
    await (await worker.open(listening())).dispose(cleanup);
    fake.answers.delete('browser.removeUserContext');
    await (await worker.open(listening())).dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3']);
    await (await worker.open(listening())).dispose(cleanup);
    // Confirmed gone, it is not asked for again.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3', 'uc5']);
  });

  it('adopts no popup that closed while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    fake.emit('browsingContext.contextDestroyed', topLevel('popup', 'uc1'));
    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'mine']);
  });

  it('runs two handles side by side on one browser, each with its own user context, tabs, and events', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const heardSecond: Heard = { events: [], errors: [] };
    const first = await worker.openSurface(listening(heardFirst));
    const second = await worker.openSurface(listening(heardSecond));
    expect(vi.mocked(launchBrowser)).toHaveBeenCalledTimes(1);
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4']);

    // A popup goes to the handle whose user context it opened in, and nowhere else.
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc3', 'http://app/help'));
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    expect(heardSecond.events).toContainEqual({ type: 'navigation', line: 'the app opened a new tab at http://app/help' });
    expect(heardFirst.events).toEqual([]);

    // Console lines and page errors go to the handle whose tab logged them.
    fake.emit('log.entryAdded', { type: 'console', level: 'warn', text: 'careful', source: { realm: 'r', context: 'tab2' }, timestamp: 0, method: 'warn', args: [] });
    fake.emit('log.entryAdded', { type: 'javascript', level: 'error', text: 'TypeError: x is undefined', source: { realm: 'r', context: 'popup' }, timestamp: 0 });
    expect(heardFirst.events).toEqual([{ type: 'console', level: 'warning', text: 'careful' }]);
    expect(heardSecond.events).toContainEqual({ type: 'pageError', text: 'TypeError: x is undefined' });

    // Closing one leaves the other running.
    await first.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    fake.emit('log.entryAdded', { type: 'console', level: 'info', text: 'still here', source: { realm: 'r', context: 'tab4' }, timestamp: 0, method: 'log', args: [] });
    expect(heardSecond.events).toContainEqual({ type: 'console', level: 'info', text: 'still here' });
  });

  it('reports a failed request and an error status to the handle whose tab sent it', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    await started(fake, {}, listening(heard));
    const request = { request: 'r1', url: 'http://app/api', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, destination: '', initiatorType: null, timings: {} };
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 200, url: 'http://app/api' } });
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 503, url: 'http://app/api' } });
    fake.emit('network.fetchError', { context: 'tab2', request, errorText: 'net::ERR_CONNECTION_REFUSED' });
    fake.emit('network.fetchError', { context: 'elsewhere', request, errorText: 'net::ERR_FAILED' });
    expect(heard.events).toEqual([
      { type: 'network', method: 'GET', url: 'http://app/api', status: 503 },
      { type: 'network', method: 'GET', url: 'http://app/api', error: 'net::ERR_CONNECTION_REFUSED' },
    ]);
  });

  it('reports an unhandled dialog as an error event at once, leaves the next step to core, and flushes a running handler without throwing', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'are you sure?', type: 'confirm', userContext: 'uc1' });
    await surface.flush(operation());
    expect(heard.errors).toMatchObject([{ code: 'INVALID_STATE', message: 'unhandled confirm dialog: are you sure?' }]);
    expect(fake.calls('browsingContext.handleUserPrompt').map((each) => each.params['accept'])).toEqual([false]);
    // The next step runs as it would have.
    fake.answers.set('browsingContext.getTree', () => ({ result: { contexts: [{ url: 'http://app/' }] } }));
    await expect(surface.listScreens(operation())).resolves.toHaveLength(1);

    let release: () => void = () => undefined;
    surface.onDialog(async (dialog) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error(`the handler broke on ${dialog.message}`);
    });
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'again', type: 'alert', userContext: 'uc1' });
    const flushing = surface.flush(operation());
    release();
    await expect(flushing).resolves.toBeUndefined();
    expect(heard.errors).toHaveLength(2);
    expect(String(heard.errors[1])).toMatch(/the handler broke on again/);
  });

  it('fails every call of a handle whose browser went away, and says so on its events', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    (fake.browser.connection as unknown as { shutDown(reason: string): void }).shutDown('the browser crashed');
    expect(heard.events).toContainEqual({ type: 'system', level: 'error', text: 'the browser went away: the browser crashed' });
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: /the browser crashed/ });
  });
});

describe('BidiSurface tabs', () => {
  it('keeps the shown tab when the one being shown closes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const activated = deferred<Answer>();
    fake.answers.set('browsingContext.activate', () => activated.promise);
    const switching = surface.showTab(surface.openTabs()[0]!, operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.activate')).toHaveLength(1));
    fake.emit('browsingContext.contextDestroyed', topLevel('tab2', 'uc1'));
    activated.resolve({ error: 'no such frame' });
    await expect(switching).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(surface.shownTab()!.context).toBe('tab3');
  });
});

describe('BidiSurface budgets', () => {
  /** Long enough that the first command goes out before the budget ends on a loaded machine; the stalled answer is what ends it. */
  const BUDGET_MS = 400;
  const cookie = (name: string) => ({ name, value: 'v', domain: 'localhost', path: '/' });

  it('sends no more cookies once the step timed out, and says one may have reached the browser', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    await expect(surface.setCookies([cookie('a'), cookie('b'), cookie('c')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.setCookie');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.setCookie')).toHaveLength(1);
  });

  it('deletes no more cookies once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.deleteCookies', () => stalled.promise);
    await expect(surface.clearCookies([cookie('a'), cookie('b')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.deleteCookies');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.deleteCookies')).toHaveLength(1);
  });

  it('reads the call timing out as OPERATION_TIMEOUT before input went out, and as ACTION_MAY_HAVE_COMMITTED after', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    const timeout = new AbortController();
    const reason = { name: 'EngineError', code: 'OPERATION_TIMEOUT', message: 'the operation exceeded its 5000ms budget' };
    const setting = surface.setCookies([cookie('a')], { signal: timeout.signal, timeoutMs: 5_000, origin: 'test' });
    await vi.waitFor(() => expect(fake.calls('storage.setCookie')).toHaveLength(1));
    timeout.abort(reason);
    await expect(setting).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const aborted = new AbortController();
    aborted.abort(reason);
    await expect(surface.cookies({ signal: aborted.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const cancelled = new AbortController();
    cancelled.abort(new Error('the test ended'));
    await expect(surface.cookies({ signal: cancelled.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'CANCELLED' });
    stalled.resolve({ result: {} });
  });

  it('shows and keeps no tab a restart opened after its step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shown = surface.shownTab()!.context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.restart(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab()!.context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('sizes the user context in one command and reports ACTION_MAY_HAVE_COMMITTED on timeout', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const before = fake.calls('browsingContext.setViewport').length;
    expect(before).toBe(1);
    expect(fake.calls('browsingContext.setViewport')[0]!.params['userContexts']).toEqual(['uc1']);
    const stalled = deferred<Answer>();
    fake.answers.set('browsingContext.setViewport', () => stalled.promise);
    await expect(surface.resize({ width: 800, height: 600 }, operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.setViewport');
    stalled.resolve({ result: {} });
    await Promise.resolve();
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(before + 1);
    expect(fake.calls('browsingContext.setViewport')[before]!.params['userContexts']).toEqual(['uc1']);
  });

  it('keeps the previous viewport when resize fails or expires before sending', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.setViewport', () => ({ error: 'unknown error' }));
    await expect(surface.resize({ width: 800, height: 600 }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.setViewport');
    const aborted = new AbortController();
    aborted.abort(new Error('expired'));
    await expect(surface.resize({ width: 640, height: 480 }, { signal: aborted.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'CANCELLED' });
    await surface.reset(operation());
    const last = fake.calls('browsingContext.setViewport').at(-1)!;
    expect(last.params['viewport']).toEqual({ width: 1280, height: 720 });
  });

  it('waits for an in-flight user context replacement before applying resize', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const removed = deferred<Answer>();
    fake.answers.set('browser.removeUserContext', () => removed.promise);
    const resetting = surface.reset(operation());
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext')).toHaveLength(1));
    const resizing = surface.resize({ width: 900, height: 700 }, operation());
    fake.answers.delete('browser.removeUserContext');
    removed.resolve({ result: {} });
    await Promise.all([resetting, resizing]);
    const last = fake.calls('browsingContext.setViewport').at(-1)!;
    expect(last.params['userContexts']).toEqual(['uc3']);
    expect(last.params['viewport']).toEqual({ width: 900, height: 700 });
  });

  it('discards the user context when initial viewport sizing fails during reset', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.setViewport', () => ({ error: 'unknown error' }));
    await expect(surface.reset(operation())).rejects.toThrow();
    fake.answers.delete('browsingContext.setViewport');
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc3']);
    // Subsequent tab creation cannot reuse the unsized context.
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('removes the created user context if open is cancelled while setViewport is still pending', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('browsingContext.setViewport', () => stalled.promise);
    const controller = new AbortController();
    const opening = worker.openSurface(listening(undefined, { signal: controller.signal }));
    await vi.waitFor(() => expect(fake.calls('browsingContext.setViewport')).toHaveLength(1));
    controller.abort(new Error('cancelled'));
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    // Even while `setViewport` never resolves, teardown removes the created user context.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1']);
    // Resolving the stale `setViewport` later does not double-remove the context.
    stalled.resolve({ result: {} });
    await Promise.resolve();
    expect(fake.calls('browser.removeUserContext')).toHaveLength(1);
  });
});

describe('BidiSurface history', () => {
  it('waits until the tab shows another entry, not for the document it leaves', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    // The page answers `complete` throughout; only the sandbox's mark tells the entry moved, on the third read.
    const states = ['here', 'here', 'complete'];
    fake.answers.set('script.callFunction', (params) => {
      const target = params['target'];
      const sandbox = typeof target === 'object' && target !== null && 'sandbox' in target ? target.sandbox : undefined;
      const declaration = String(params['functionDeclaration']);
      if (sandbox === undefined) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify('complete') }, realm: 'r' } };
      if (declaration.includes('popstate')) return { result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } };
      return { result: { type: 'success', result: { type: 'string', value: states.shift() ?? 'complete' }, realm: 'r' } };
    });
    await surface.traverse(surface.shownTab()!, -1, operation());
    expect(states).toEqual([]);
    expect(fake.calls('browsingContext.traverseHistory')).toHaveLength(1);
  });

  it('says there is no page to go back to', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.traverseHistory', () => ({ error: 'no such history entry' }));
    await expect(surface.back(operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no page to go back to/) });
  });

  it('says there is no page to go forward to', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.traverseHistory', () => ({ error: 'no such history entry' }));
    await expect(surface.traverse(surface.shownTab()!, 1, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no page to go forward to/) });
  });
});

describe('bidi().doctor', () => {
  const doctorOptions = (headed: boolean) => ({ app: { declared: {} }, projectRoot: process.cwd(), headed, signal, onEvent: () => undefined });

  it('fails an executablePath that names no executable file', async () => {
    const [check] = await bidi({ executablePath: '/nowhere/chrome' }).doctor!(doctorOptions(false));
    expect(check).toMatchObject({ id: 'browser', status: 'fail' });
    const [found] = await bidi({ executablePath: process.execPath }).doctor!(doctorOptions(false));
    expect(found).toMatchObject({ id: 'browser', status: 'pass' });
  });

  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))('describes the build the run takes: the headless shell, or full Chrome when headed', async () => {
    vi.stubEnv('E2E_BIDI_BROWSERS_PATH', path.join(tmpdir(), `e2e-bidi-doctor-${process.pid}`));
    const engine = bidi();
    const [headless] = await engine.doctor!(doctorOptions(false));
    expect(headless?.message).toContain('headless shell');
    const [headed] = await engine.doctor!(doctorOptions(true));
    expect(headed?.message).not.toContain('headless shell');
  });
});
