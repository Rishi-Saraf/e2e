import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screenMembers } from '../../src/page-members.ts';
import type { EngineStepFactory, ScreenScope } from '@e2e-dev/core/engine';
import { contextMembers } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, deferred, fakeBrowser, listening, operation, signal, started, startedWorker, withTab, type Answer, type Heard } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
  vi.unstubAllEnvs();
});

/** A top-level context the browser reports created or destroyed. */
const topLevel = (context: string, userContext: string, url = 'about:blank') => ({ context, parent: null, url, userContext, children: null, clientWindow: 'w', originalOpener: null });

/** Chromium's DevTools telling the mapper an execution context of `frame` was created in `session`. */
const createdIn = (fake: ReturnType<typeof fakeBrowser>, session: string, id: number, frame: string): void =>
  fake.emit('goog:cdp.Runtime.executionContextCreated', { event: 'Runtime.executionContextCreated', session, params: { context: { id, origin: 'http://app', name: '', uniqueId: `${session}.${String(id)}`, auxData: { isDefault: true, type: 'default', frameId: frame } } } });

/** A console call with one string argument in execution context `id` of `session`, as the mapper forwards it from Chromium's DevTools. */
const logIn = (fake: ReturnType<typeof fakeBrowser>, session: string, id: number, type: string, text: string): void =>
  fake.emit('goog:cdp.Runtime.consoleAPICalled', { event: 'Runtime.consoleAPICalled', session, params: { type, args: [{ type: 'string', value: text }], executionContextId: id, timestamp: 0 } });

/** A worker of `type` attached under `parent` with the DevTools session `session`, started by `frame` when it is a dedicated worker. */
const attachedIn = (fake: ReturnType<typeof fakeBrowser>, parent: string, session: string, type: string, frame?: string): void =>
  fake.emit('goog:cdp.Target.attachedToTarget', {
    event: 'Target.attachedToTarget',
    session: parent,
    params: { sessionId: session, waitingForDebugger: false, targetInfo: { targetId: `${session}-target`, type, title: '', url: 'http://app/worker.js', attached: true, canAccessOpener: false, ...(frame === undefined ? {} : { parentFrameId: frame }) } },
  });

/** An error nothing caught in execution context `id` of `session`, with `stack` as its description. */
const throwIn = (fake: ReturnType<typeof fakeBrowser>, session: string, id: number, stack: string): void =>
  fake.emit('goog:cdp.Runtime.exceptionThrown', {
    event: 'Runtime.exceptionThrown',
    session,
    params: { timestamp: 0, exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, executionContextId: id, exception: { type: 'object', subtype: 'error', className: 'Error', description: stack } } },
  });

describe('BidiSurface handles', () => {
  it('changes nothing once its handle closed under a new tab, a restart, or a clear', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    // The handle closes right after `newTab` made its last check, before its caller resumes: nothing is shown.
    for (const run of [(surface: BidiSurface) => surface.openTab(operation()), (surface: BidiSurface) => surface.openApp({ restart: true }, operation())]) {
      const surface = await withTab(worker);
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
    const surface = await withTab(worker);
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.dispose(cleanup);
    const next = await withTab(worker);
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
    const first = await withTab(worker);
    const pressed = deferred<Answer>();
    const before = fake.calls('input.performActions').length;
    fake.answers.set('input.performActions', () => pressed.promise);
    const gesture = first.pressKey('Enter', operation());
    await vi.waitFor(() => expect(fake.calls('input.performActions')).toHaveLength(before + 1));
    fake.answers.delete('input.performActions');
    const tabs = fake.calls('browsingContext.create').length;
    const opening = withTab(worker);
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
    const c1 = await withTab(chromiumWorker);
    await c1.openTabs()[0]!.mouse.move(50, 50);
    const c2 = await withTab(chromiumWorker);
    expect(chromiumFake.calls('input.performActions')).toHaveLength(1);
    await c1.dispose(cleanup);
    await c2.dispose(cleanup);

    const firefoxFake = fakeBrowser('firefox');
    const firefoxWorker = await startedWorker(firefoxFake, { browser: 'firefox' });
    const f1 = await withTab(firefoxWorker);
    // First tab in a fresh Firefox window resets the pointer once.
    expect(firefoxFake.calls('input.performActions')).toHaveLength(1);
    // Next handle skips the reset because the pointer is still at (0, 0).
    const f2 = await withTab(firefoxWorker);
    expect(firefoxFake.calls('input.performActions')).toHaveLength(1);
    // Moving the pointer marks it dirty, so the next handle resets it again.
    await f2.openTabs()[0]!.mouse.move(80, 40);
    const f3 = await withTab(firefoxWorker);
    expect(firefoxFake.calls('input.performActions')).toHaveLength(3);
    // Subsequent handle without another move skips the reset again.
    const f4 = await withTab(firefoxWorker);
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
    const h1 = await withTab(worker);
    const h2 = await withTab(worker);
    expect(fake.calls('input.performActions')).toHaveLength(2);
    await h1.dispose(cleanup);
    await h2.dispose(cleanup);
  });

  it('opens a plain handle', async () => {
    const handle = await (await startedWorker(fakeBrowser())).open(listening());
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
    await handle.dispose(cleanup);
  });

  it('adds the browser members to context flat, and names the browser in metadata', async () => {
    const surface = await started(fakeBrowser());
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members, metadata } = contextMembers(surface, steps, (url: string) => url);
    expect(Object.keys(members).toSorted()).toEqual(['clearCookies', 'cookies', 'onDialog', 'setCookies', 'setViewport']);
    expect({ ...metadata }).toEqual({ browser: surface.identity().name, version: surface.identity().version });
    const brand = Symbol.for('e2e.expectation.v1');
    expect(Reflect.has(members, brand)).toBe(false);
    await surface.dispose(cleanup);
  });

  it('syncs a painted frame in an isolated sandbox before screen.mouse.wheel on Firefox only, and caps stalled waits below the budget', async () => {
    const chromiumFake = fakeBrowser();
    const chromiumSurface = await started(chromiumFake, { browser: 'chromium' });
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const chromium = screenMembers(chromiumSurface, {} as ScreenScope, steps);
    const beforeChromium = chromiumFake.sent.length;
    await chromium.mouse.wheel(0, 240);
    const chromiumSent = chromiumFake.sent.slice(beforeChromium);
    expect(chromiumSent.some((call) => call.method === 'script.callFunction')).toBe(false);
    expect(
      chromiumSent.some(
        (call) => call.method === 'input.performActions' && (call.params['actions'] as { type?: string }[] | undefined)?.some((action) => action.type === 'wheel'),
      ),
    ).toBe(true);
    await chromiumSurface.dispose(cleanup);

    const firefoxFake = fakeBrowser();
    const firefoxSurface = await started(firefoxFake, { browser: 'firefox' });
    const firefox = screenMembers(firefoxSurface, {} as ScreenScope, steps);
    const beforeFirefox = firefoxFake.sent.length;
    await firefox.mouse.wheel(0, 240);
    const firefoxSent = firefoxFake.sent.slice(beforeFirefox);
    const frameIndex = firefoxSent.findIndex(
      (call) => call.method === 'script.callFunction' && (call.params['target'] as { sandbox?: string } | undefined)?.sandbox === 'e2e-frame',
    );
    const wheelIndex = firefoxSent.findIndex(
      (call) => call.method === 'input.performActions' && (call.params['actions'] as { type?: string }[] | undefined)?.some((action) => action.type === 'wheel'),
    );
    expect(frameIndex).toBeGreaterThanOrEqual(0);
    expect(wheelIndex).toBeGreaterThan(frameIndex);

    // A stalled frame sync (e.g. paused/frozen timers) must cap below the step budget so wheel still dispatches.
    const stalled = deferred<Answer>();
    firefoxFake.answers.set('script.callFunction', (params) => {
      if ((params['target'] as { sandbox?: string } | undefined)?.sandbox === 'e2e-frame') return stalled.promise;
      return { result: { type: 'success', result: { type: 'null' }, realm: 'r' } };
    });
    const shortSteps: EngineStepFactory = (_options, run) => (...args) => run(operation(120), ...args);
    const shortFirefox = screenMembers(firefoxSurface, {} as ScreenScope, shortSteps);
    const beforeStalled = firefoxFake.sent.length;
    await shortFirefox.mouse.wheel(0, 120);
    const stalledSent = firefoxFake.sent.slice(beforeStalled);
    expect(
      stalledSent.some(
        (call) => call.method === 'input.performActions' && (call.params['actions'] as { type?: string }[] | undefined)?.some((action) => action.type === 'wheel'),
      ),
    ).toBe(true);
    stalled.resolve({ result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } });
    firefoxFake.answers.delete('script.callFunction');
    await firefoxSurface.dispose(cleanup);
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
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc2']);
    await (await worker.open(listening())).dispose(cleanup);
    // Confirmed gone, it is not asked for again.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc2', 'uc3']);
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

  it('reports what a popup and its frame logged while the engine opened a tab, once the popup is adopted, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1', 'http://app/help'));
    fake.emit('browsingContext.contextCreated', { ...topLevel('frame', 'uc1'), parent: 'popup' });
    createdIn(fake, 'session-popup', 1, 'popup');
    createdIn(fake, 'session-frame', 1, 'frame');
    logIn(fake, 'session-popup', 1, 'warning', 'from the popup');
    throwIn(fake, 'session-frame', 1, 'TypeError: x is undefined\n    at http://app/frame:1:1');
    expect(heard.events.filter((event) => event.type === 'console' || event.type === 'pageError')).toEqual([]);

    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'popup', 'mine']);
    expect(heard.events.filter((event) => event.type === 'console' || event.type === 'pageError')).toEqual([
      { type: 'console', level: 'warning', text: 'from the popup', screenId: 'tab-2' },
      { type: 'pageError', screenId: 'tab-2', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at http://app/frame:1:1' } },
    ]);

    logIn(fake, 'session-frame', 1, 'log', 'after');
    expect(heard.events).toContainEqual({ type: 'console', level: 'info', text: 'after', screenId: 'tab-2' });
  });

  it('reports what a frame of a popup logged while the engine opened a tab, though the frame closed before the popup was adopted, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1', 'http://app/help'));
    fake.emit('browsingContext.contextCreated', { ...topLevel('frame', 'uc1'), parent: 'popup' });
    createdIn(fake, 'session-frame', 1, 'frame');
    throwIn(fake, 'session-frame', 1, 'TypeError: x is undefined\n    at http://app/frame:1:1');
    fake.emit('browsingContext.contextDestroyed', { ...topLevel('frame', 'uc1'), parent: 'popup' });

    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(heard.events.filter((event) => event.type === 'pageError')).toEqual([
      { type: 'pageError', screenId: 'tab-2', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at http://app/frame:1:1' } },
    ]);
    expect(surface.holds('frame')).toBe(false);
  });

  it('reports what a popup logged while the engine opened a tab, once the popup is adopted, on Firefox', async () => {
    const fake = fakeBrowser('firefox');
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1', 'http://app/help'));
    fake.emit('log.entryAdded', { type: 'console', level: 'warn', text: 'from the popup', source: { realm: 'r', context: 'popup' }, timestamp: 0, method: 'warn', args: [] });
    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(heard.events).toContainEqual({ type: 'console', level: 'warning', text: 'from the popup', screenId: 'tab-2' });
  });

  it('drops what a context logged while the engine opened a tab when no tab of the handle turns out to hold it', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    // A popup that closes before it is judged, and a tab of another user context.
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    createdIn(fake, 'session-popup', 1, 'popup');
    logIn(fake, 'session-popup', 1, 'log', 'closed popup');
    fake.emit('browsingContext.contextDestroyed', topLevel('popup', 'uc1'));
    createdIn(fake, 'session-other', 1, 'other');
    logIn(fake, 'session-other', 1, 'log', 'elsewhere');

    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(heard.events.filter((event) => event.type === 'console')).toEqual([]);

    logIn(fake, 'session-other', 1, 'log', 'still elsewhere');
    expect(heard.events.filter((event) => event.type === 'console')).toEqual([]);
  });

  it('keeps only the latest entries of a popup that logged more than it holds while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    createdIn(fake, 'session-popup', 1, 'popup');
    for (let line = 0; line < 600; line += 1) logIn(fake, 'session-popup', 1, 'log', `line ${String(line)}`);
    created.resolve({ result: { context: 'mine' } });
    await opening;

    const texts = heard.events.flatMap((event) => (event.type === 'console' ? [event.text] : []));
    expect(texts).toHaveLength(500);
    expect(texts[0]).toBe('line 100');
    expect(texts.at(-1)).toBe('line 599');
  });

  it('keeps the errors and warnings a popup logged while the engine opened a tab when it logged more other lines than it holds', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    const surface = await withTab(worker, listening(heard));
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));

    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    createdIn(fake, 'session-popup', 1, 'popup');
    throwIn(fake, 'session-popup', 1, 'TypeError: x is undefined');
    logIn(fake, 'session-popup', 1, 'warning', 'careful');
    logIn(fake, 'session-popup', 1, 'error', 'broke');
    for (let line = 0; line < 600; line += 1) logIn(fake, 'session-popup', 1, 'log', `line ${String(line)}`);
    created.resolve({ result: { context: 'mine' } });
    await opening;

    const logged = heard.events.filter((event) => event.type === 'console' || event.type === 'pageError');
    expect(logged).toHaveLength(503);
    expect(logged.slice(0, 3)).toEqual([
      { type: 'pageError', screenId: 'tab-2', error: { name: 'TypeError', message: 'x is undefined', stack: '' } },
      { type: 'console', level: 'warning', text: 'careful', screenId: 'tab-2' },
      { type: 'console', level: 'error', text: 'broke', screenId: 'tab-2' },
    ]);
    expect(logged[3]).toMatchObject({ type: 'console', text: 'line 100' });
  });

  it('keeps the error its own popup threw while both handles opened a tab, though the other handle\'s popup threw more than it holds', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const first = await withTab(worker, listening(heardFirst));
    const second = await withTab(worker, listening({ events: [], errors: [] }));
    const firstCreated = deferred<Answer>();
    const secondCreated = deferred<Answer>();
    const answers = [firstCreated.promise, secondCreated.promise];
    fake.answers.set('browsingContext.create', () => answers.shift() ?? deferred<Answer>().promise);
    const openingFirst = first.openTab(operation());
    const openingSecond = second.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(4));

    fake.emit('browsingContext.contextCreated', topLevel('mine-popup', 'uc1'));
    fake.emit('browsingContext.contextCreated', topLevel('their-popup', 'uc3'));
    createdIn(fake, 'session-mine', 1, 'mine-popup');
    createdIn(fake, 'session-theirs', 1, 'their-popup');
    throwIn(fake, 'session-mine', 1, 'TypeError: mine');
    for (let index = 0; index < 600; index += 1) throwIn(fake, 'session-theirs', 1, `TypeError: theirs ${String(index)}`);

    firstCreated.resolve({ result: { context: 'first-tab' } });
    await openingFirst;
    expect(heardFirst.events.filter((event) => event.type === 'pageError')).toEqual([
      { type: 'pageError', screenId: 'tab-2', error: { name: 'TypeError', message: 'mine', stack: '' } },
    ]);

    secondCreated.resolve({ result: { context: 'second-tab' } });
    await openingSecond;
  });

  it('runs two handles side by side on one browser, each with its own user context, tabs, and events', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const heardSecond: Heard = { events: [], errors: [] };
    const first = await withTab(worker, listening(heardFirst));
    const second = await withTab(worker, listening(heardSecond));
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
    createdIn(fake, 'session-tab2', 1, 'tab2');
    createdIn(fake, 'session-popup', 1, 'popup');
    createdIn(fake, 'session-tab4', 1, 'tab4');
    logIn(fake, 'session-tab2', 1, 'warning', 'careful');
    throwIn(fake, 'session-popup', 1, 'TypeError: x is undefined\n    at http://app/help:1:1');
    expect(heardFirst.events).toEqual([{ type: 'console', level: 'warning', text: 'careful', screenId: 'tab-1', firstScreen: true }]);
    expect(heardSecond.events).toContainEqual({ type: 'pageError', screenId: 'tab-2', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at http://app/help:1:1' } });

    // Closing one leaves the other running.
    await first.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    logIn(fake, 'session-tab4', 1, 'log', 'still here');
    expect(heardSecond.events).toContainEqual({ type: 'console', level: 'info', text: 'still here', screenId: 'tab-1', firstScreen: true });
  });

  it('reports what a frame in another process and a worker logged to the handle whose tab holds them, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    await withTab(worker, listening(heard));
    fake.emit('browsingContext.contextCreated', { ...topLevel('frame', 'uc1'), parent: 'tab2' });
    createdIn(fake, 'session-tab2', 1, 'tab2');
    createdIn(fake, 'session-frame', 1, 'frame');
    attachedIn(fake, 'session-tab2', 'session-worker', 'worker', 'tab2');
    // A service worker is attached under the page it serves, and again under a session of no page.
    attachedIn(fake, 'session-tab2', 'session-service', 'service_worker');
    attachedIn(fake, 'session-elsewhere', 'session-service-again', 'service_worker');
    logIn(fake, 'session-frame', 1, 'error', 'from the frame');
    logIn(fake, 'session-worker', 1, 'log', 'from the worker');
    throwIn(fake, 'session-worker', 1, 'Error: worker boom\n    at blob:1:1');
    logIn(fake, 'session-service', 1, 'log', 'from the service worker');
    // web() reports no uncaught error of a service worker.
    throwIn(fake, 'session-service', 1, 'Error: service boom\n    at sw:1:1');
    logIn(fake, 'session-service-again', 1, 'log', 'from the same service worker');
    // A context the worker never saw created belongs to no frame.
    logIn(fake, 'session-tab2', 7, 'log', 'from nowhere');
    const tab = { screenId: 'tab-1', firstScreen: true };
    expect(heard.events).toEqual([
      { type: 'console', level: 'error', text: 'from the frame', ...tab },
      { type: 'console', level: 'info', text: 'from the worker', ...tab },
      { type: 'pageError', ...tab, error: { name: 'Error', message: 'worker boom', stack: 'Error: worker boom\n    at blob:1:1' } },
      { type: 'console', level: 'info', text: 'from the service worker' },
    ]);
    const subscribed = fake.calls('session.subscribe').flatMap((each) => each.params['events']);
    expect(subscribed).not.toContain('log.entryAdded');
    expect(subscribed).not.toContain('log');
  });

  it('reports where a console call was made from its top frame, counted from 1, and skips a blank one, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    await withTab(worker, listening(heard));
    createdIn(fake, 'session-tab2', 1, 'tab2');
    const stackTrace = { callFrames: [{ functionName: 'load', scriptId: '1', url: 'http://app/app.js', lineNumber: 11, columnNumber: 4 }] };
    fake.emit('goog:cdp.Runtime.consoleAPICalled', { event: 'Runtime.consoleAPICalled', session: 'session-tab2', params: { type: 'warning', args: [{ type: 'string', value: 'slow' }], executionContextId: 1, timestamp: 0, stackTrace } });
    logIn(fake, 'session-tab2', 1, 'log', ' ');
    expect(heard.events).toEqual([{ type: 'console', level: 'warning', text: 'slow', location: { url: 'http://app/app.js', line: 12, column: 5 }, screenId: 'tab-1', firstScreen: true }]);
  });

  it('stops reporting for a context, a session, or a frame once it is gone, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    await withTab(worker, listening(heard));
    fake.emit('browsingContext.contextCreated', { ...topLevel('frame', 'uc1'), parent: 'tab2' });
    createdIn(fake, 'session-tab2', 1, 'tab2');
    createdIn(fake, 'session-tab2', 2, 'tab2');
    createdIn(fake, 'session-tab2', 3, 'frame');
    attachedIn(fake, 'session-tab2', 'session-worker', 'worker', 'tab2');
    fake.emit('goog:cdp.Runtime.executionContextDestroyed', { event: 'Runtime.executionContextDestroyed', session: 'session-tab2', params: { executionContextId: 2, executionContextUniqueId: 'u2' } });
    fake.emit('goog:cdp.Target.detachedFromTarget', { event: 'Target.detachedFromTarget', session: 'session-tab2', params: { sessionId: 'session-worker' } });
    fake.emit('browsingContext.contextDestroyed', { ...topLevel('frame', 'uc1'), parent: 'tab2' });
    logIn(fake, 'session-tab2', 1, 'log', 'still here');
    logIn(fake, 'session-tab2', 2, 'log', 'from a destroyed context');
    logIn(fake, 'session-tab2', 3, 'log', 'from a removed frame');
    logIn(fake, 'session-worker', 1, 'log', 'from a finished worker');
    // A reload clears every context of the tab's session.
    fake.emit('goog:cdp.Runtime.executionContextsCleared', { event: 'Runtime.executionContextsCleared', session: 'session-tab2' });
    logIn(fake, 'session-tab2', 1, 'log', 'from before the reload');
    expect(heard.events).toEqual([{ type: 'console', level: 'info', text: 'still here', screenId: 'tab-1', firstScreen: true }]);
  });

  it('stops reporting for the frames and workers of a closed tab, which go with it unannounced, on Chromium', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heard: Heard = { events: [], errors: [] };
    await withTab(worker, listening(heard));
    fake.emit('browsingContext.contextCreated', { ...topLevel('frame', 'uc1'), parent: 'tab2' });
    fake.emit('browsingContext.contextCreated', { ...topLevel('nested', 'uc1'), parent: 'frame' });
    createdIn(fake, 'session-tab2', 1, 'tab2');
    createdIn(fake, 'session-tab2', 2, 'frame');
    createdIn(fake, 'session-nested', 1, 'nested');
    attachedIn(fake, 'session-nested', 'session-worker', 'worker', 'nested');
    fake.emit('browsingContext.contextDestroyed', topLevel('tab2', 'uc1'));
    logIn(fake, 'session-tab2', 2, 'log', 'from a frame of the closed tab');
    logIn(fake, 'session-nested', 1, 'log', 'from a frame in another process');
    logIn(fake, 'session-worker', 1, 'log', 'from a worker of that frame');
    expect(heard.events).toEqual([]);
  });

  it('reports what a page logged from log.entryAdded on Firefox', async () => {
    const fake = fakeBrowser('firefox');
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const heard: Heard = { events: [], errors: [] };
    await withTab(worker, listening(heard));
    fake.emit('log.entryAdded', { type: 'console', level: 'warn', text: 'careful', source: { realm: 'r', context: 'tab2' }, timestamp: 0, method: 'warn', args: [] });
    fake.emit('log.entryAdded', { type: 'javascript', level: 'error', text: 'TypeError: x is undefined', source: { realm: 'r', context: 'tab2' }, timestamp: 0 });
    expect(heard.events).toEqual([
      { type: 'console', level: 'warning', text: 'careful', screenId: 'tab-1', firstScreen: true },
      { type: 'pageError', screenId: 'tab-1', firstScreen: true, error: { name: 'TypeError', message: 'x is undefined', stack: '' } },
    ]);
    expect(fake.calls('session.subscribe').flatMap((each) => each.params['events'])).toContain('log.entryAdded');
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

  it('serializes a close behind a storage restore that is still removing the old user context', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const removed = deferred<Answer>();
    fake.answers.set('browser.removeUserContext', () => removed.promise);
    const data = new Blob([JSON.stringify({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [], origins: [] } })]);
    const restoring = surface.setStorage({ data }, operation());
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext')).toHaveLength(1));
    const closing = surface.closeApp(operation());
    fake.answers.delete('browser.removeUserContext');
    removed.resolve({ result: {} });
    await Promise.all([restoring, closing]);
    await surface.openApp(undefined, operation());
    expect(surface.openTabs()).toHaveLength(1);
  });

  it.each(['close', 'timeout'])('retires a background screen created after %s', async (reason) => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = expect(surface.openScreen(operation(reason === 'close' ? 5_000 : 30))).rejects.toThrow();
    if (reason === 'close') await surface.closeApp(operation());
    else await opening;
    created.resolve({ result: { context: 'late' } });
    await opening;
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').at(-1)?.params['context']).toBe('late'));
    expect(surface.openTabs()).toHaveLength(reason === 'close' ? 0 : 1);
  });

  it('closes the tab of a pending first navigation before reporting the app closed', async () => {
    const fake = fakeBrowser();
    const surface = await (await startedWorker(fake)).openSurface(listening());
    const created = deferred<Answer>();
    const requested = deferred<void>();
    fake.answers.set('browsingContext.create', () => {
      requested.resolve();
      return created.promise;
    });
    const opening = surface.openApp(undefined, operation());
    await requested.promise;
    const closing = surface.closeApp(operation());
    created.resolve({ result: { context: 'pending' } });
    await Promise.all([opening, closing]);
    expect(surface.openTabs()).toEqual([]);
    expect(fake.calls('browsingContext.close').at(-1)?.params['context']).toBe('pending');
  });

  it('disposes a timed-out create that answers after close without reviving the first tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.openApp({ restart: true }, operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await surface.closeApp(operation());
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab()).toBeUndefined();
    expect(surface.openTabs()).toEqual([]);
    await surface.openApp(undefined, operation());
    expect(surface.openTabs()).toHaveLength(1);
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

describe('BidiSurface touchscreen', () => {
  it('makes every user context it opens report a touchscreen, a cleared one too', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake, { touchscreen: true });
    await surface.reset(operation());
    expect(fake.calls('emulation.setTouchOverride').map((each) => each.params)).toEqual([
      { maxTouchPoints: 1, userContexts: ['uc1'] },
      { maxTouchPoints: 1, userContexts: ['uc3'] },
    ]);
    await surface.dispose(cleanup);
  });

  it('removes a cleared user context the touchscreen could not be emulated in, and opens no tab in it', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake, { touchscreen: true });
    fake.answers.set('emulation.setTouchOverride', () => ({ error: 'unknown error' }));
    await expect(surface.reset(operation())).rejects.toThrow();
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc3']);
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('uc3');
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await surface.dispose(cleanup);
  });

  it('removes a user context it is still setting up when the handle closes, and never shows it', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake, { touchscreen: true });
    const held = deferred<Answer>();
    let settingUp: unknown;
    fake.answers.set('emulation.setTouchOverride', (params) => {
      const contexts = params['userContexts'];
      const context: unknown = Array.isArray(contexts) ? contexts[0] : undefined;
      settingUp ??= context;
      return settingUp === context ? held.promise : { result: {} };
    });
    const clearing = surface.reset(operation());
    await vi.waitFor(() => expect(settingUp).toBeDefined());
    const disposing = surface.dispose(cleanup);
    // Removed while its setup still waits on the browser, not once the setup gives up.
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain(settingUp));
    held.resolve({ result: {} });
    await expect(clearing).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain(settingUp);
    expect(surface.openTabs()).toHaveLength(0);
  });

  it('emulates no touchscreen by default', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    expect(fake.calls('emulation.setTouchOverride')).toEqual([]);
    await surface.dispose(cleanup);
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

describe('Firefox client window sizing', () => {
  it('grows the Firefox client window when a viewport plus browser chrome exceeds the window bounds', async () => {
    const fake = fakeBrowser();
    fake.answers.set('browser.getClientWindows', () => ({
      result: { clientWindows: [{ active: true, clientWindow: 'win-1', state: 'maximized', x: 0, y: 0, width: 1366, height: 768 }] },
    }));
    fake.answers.set('browser.setClientWindowState', () => ({ result: {} }));
    const surface = await started(fake, { browser: 'firefox' });
    expect(fake.calls('browser.setClientWindowState').map((c) => c.params)).toEqual([{ clientWindow: 'win-1', state: 'normal', width: 1366, height: 880 }]);

    // A smaller viewport does not shrink or issue another resize.
    await surface.resize({ width: 800, height: 600 }, operation());
    expect(fake.calls('browser.setClientWindowState')).toHaveLength(1);

    // A larger viewport grows the window further.
    await surface.resize({ width: 1440, height: 900 }, operation());
    expect(fake.calls('browser.setClientWindowState').map((c) => c.params)).toEqual([
      { clientWindow: 'win-1', state: 'normal', width: 1366, height: 880 },
      { clientWindow: 'win-1', state: 'normal', width: 1480, height: 1060 },
    ]);
  });

  it('serializes concurrent Firefox window resizes and caches returned clamped bounds', async () => {
    const fake = fakeBrowser();
    let winWidth = 1366;
    let winHeight = 768;
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resizeCount = 0;
    fake.answers.set('browser.getClientWindows', () => ({
      result: { clientWindows: [{ active: true, clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: winWidth, height: winHeight }] },
    }));
    fake.answers.set('browser.setClientWindowState', async (params) => {
      resizeCount += 1;
      if (resizeCount === 2) await firstPending;
      const req = params as { width: number; height: number };
      // Simulate an OS clamp on the third resize to verify returned bounds are cached.
      winWidth = Math.min(req.width, 1600);
      winHeight = Math.min(req.height, 1100);
      return { result: { clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: winWidth, height: winHeight, active: true } };
    });
    const surface = await started(fake, { browser: 'firefox' });

    const large = surface.resize({ width: 1440, height: 900 }, operation());
    const medium = surface.resize({ width: 1300, height: 800 }, operation());
    releaseFirst();
    await Promise.all([large, medium]);
    // Medium waited behind large and saw the enlarged window, so it issued no shrinking resize.
    expect(fake.calls('browser.setClientWindowState').map((c) => c.params)).toEqual([
      { clientWindow: 'win-1', state: 'normal', width: 1366, height: 880 },
      { clientWindow: 'win-1', state: 'normal', width: 1480, height: 1060 },
    ]);

    // Requesting larger than the OS clamp (1600x1100) caches the returned clamped size, not the requested size.
    await surface.resize({ width: 1800, height: 1200 }, operation());
    await surface.resize({ width: 1700, height: 1150 }, operation());
    expect(fake.calls('browser.setClientWindowState')).toHaveLength(4);
  });

  it('does not send setViewport or overwrite viewport when a resize expires during window sizing', async () => {
    const fake = fakeBrowser();
    let releaseResize!: () => void;
    const pendingResize = new Promise<void>((resolve) => {
      releaseResize = resolve;
    });
    let resizeCalls = 0;
    fake.answers.set('browser.getClientWindows', () => ({
      result: { clientWindows: [{ active: true, clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: 1366, height: 768 }] },
    }));
    fake.answers.set('browser.setClientWindowState', async (params) => {
      resizeCalls += 1;
      if (resizeCalls === 2) await pendingResize;
      const req = params as { width: number; height: number };
      return { result: { clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: req.width, height: req.height, active: true } };
    });
    const surface = await started(fake, { browser: 'firefox' });

    const expired = surface.resize({ width: 1440, height: 900 }, { signal, timeoutMs: 15, origin: 'test' });
    await expect(expired).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    // While expired's window sizing resolves late, a smaller resize (no window growth needed) applies its viewport.
    await surface.resize({ width: 800, height: 600 }, operation());
    releaseResize();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const viewports = fake.calls('browsingContext.setViewport').map((c) => {
      const params = c.params as { viewport: { width: number; height: number } };
      return params.viewport;
    });
    expect(viewports).toEqual([
      { width: 1280, height: 720 },
      { width: 800, height: 600 },
    ]);
  });

  it('aborts queued Firefox window growth when the caller budget expires before its turn runs', async () => {
    const fake = fakeBrowser();
    let releaseFirst!: () => void;
    const blockFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resizeCalls = 0;
    fake.answers.set('browser.getClientWindows', () => ({
      result: { clientWindows: [{ active: true, clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: 1366, height: 768 }] },
    }));
    fake.answers.set('browser.setClientWindowState', async (params) => {
      resizeCalls += 1;
      if (resizeCalls === 2) await blockFirst;
      const req = params as { width: number; height: number };
      return { result: { clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: req.width, height: req.height, active: true } };
    });
    const surface = await started(fake, { browser: 'firefox' });

    const first = surface.resize({ width: 1400, height: 850 }, operation());
    const queuedExpired = surface.resize({ width: 1920, height: 1200 }, { signal, timeoutMs: 15, origin: 'test' });
    await expect(queuedExpired).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    releaseFirst();
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Only the initial open (1280x720) and `first` (1400x850) should have resized the window; `queuedExpired` must not.
    expect(fake.calls('browser.setClientWindowState')).toHaveLength(2);
  });

  it('starts Firefox window sizing during worker startup without blocking launch, and awaits it on first open', async () => {
    const fake = fakeBrowser();
    let releaseResize!: () => void;
    const blockResize = new Promise<void>((resolve) => {
      releaseResize = resolve;
    });
    fake.answers.set('browser.getClientWindows', () => ({
      result: { clientWindows: [{ active: true, clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: 1366, height: 768 }] },
    }));
    fake.answers.set('browser.setClientWindowState', async (params) => {
      await blockResize;
      const req = params as { width: number; height: number };
      return { result: { clientWindow: 'win-1', state: 'normal', x: 0, y: 0, width: req.width, height: req.height, active: true } };
    });
    const worker = await startedWorker(fake, { browser: 'firefox' });
    // Worker launch completed while initial window sizing is still in flight.
    await vi.waitFor(() => expect(fake.calls('browser.setClientWindowState')).toHaveLength(1));

    let opened = false;
    const opening = worker.openSurface(listening()).then((handle) => {
      opened = true;
      return handle;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(opened).toBe(false);

    releaseResize();
    const handle = await opening;
    expect(fake.calls('browser.setClientWindowState')).toHaveLength(1);
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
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
