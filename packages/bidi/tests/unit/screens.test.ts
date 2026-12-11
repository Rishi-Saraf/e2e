import { tmpdir } from 'node:os';
import { launch } from '@e2e-dev/core';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { expect as expectFixture } from 'e2e';
import { FIRST_SCREEN, type EngineCall, type EngineStepFactory, type LocatorExpression, type Screen } from '@e2e-dev/core/engine';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { sessionHandle } from '../../src/handle.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { screenMembers } from '../../src/page-members.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { cleanup, deferred, fakeBrowser, operation, started, startedWorker, withTab, type Answer } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

type Fake = ReturnType<typeof fakeBrowser>;

const success = (result: unknown): Answer => ({ result: { type: 'success', realm: 'r', result } });
const text = (value: string): Answer => success({ type: 'string', value });
const contextOf = (params: Record<string, unknown>): string => String((params['target'] as { context?: unknown } | undefined)?.context ?? params['context'] ?? params['root']);

/**
 * Gives every tab of the fake a page of its own: a document and one button,
 * with ids, a URL, and a title that name the tab's browsing context, so a
 * test tells which tab a call read or acted on. A document says it is
 * visible while its tab is the one in front, as in a browser.
 */
function withPages(fake: Fake): void {
  fake.answers.set('browsingContext.getTree', (params) => ({ result: { contexts: [{ url: `http://app/${contextOf(params)}` }] } }));
  fake.answers.set('script.evaluate', (params) => {
    const context = contextOf(params);
    return text(params['expression'] === 'document.visibilityState' ? (fake.front() === context ? 'visible' : 'hidden') : `title of ${context}`);
  });
  fake.answers.set('script.callFunction', (params) => {
    const context = contextOf(params);
    const args = params['arguments'] as { value?: unknown }[] | undefined;
    // The library's install takes no arguments and answers the handle the library calls after it send.
    if (args === undefined) return success({ type: 'object', handle: `library-${context}` });
    // Test code `evaluate` runs takes one argument; a library call takes its entry's name and its arguments as JSON.
    if (args.length === 1) return text(JSON.stringify({ ok: true, value: context }));
    const name = args[0]?.value;
    if (name === 'read') {
      const node = { name: null, labels: null, text: null, value: null, selection: null, inputPurpose: 'none', level: null, attributes: { class: 'card' }, testId: null, rect: { x: 0, y: 0, width: 800, height: 600 }, origin: null };
      const states = { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null };
      const meta = {
        nodes: [{ ...node, states, parent: -1, role: 'document' }, { ...node, states, parent: 0, role: 'button', name: 'Go' }],
        ids: [`${context}-document`, `${context}-button`],
        truncated: false,
        href: `http://app/${context}`,
        title: '',
        baseURI: `http://app/${context}`,
        viewport: { width: 800, height: 600 },
        selected: { button: [`${context}-button`] },
        invalid: {},
        drawnFrames: {},
      };
      return success({ type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }] });
    }
    return text(name === 'op' ? JSON.stringify({ intersects: true, ratio: 1 }) : 'true');
  });
}

const BUTTON: LocatorExpression = { kind: 'custom', type: 'selector', value: 'button' };
const named = (screen: string) => operation(5_000, screen);
/** The browsing contexts a command went to, since `from`. */
const targets = (fake: Fake, method: string, from = 0): string[] => fake.sent.slice(from).filter((each) => each.method === method).map((each) => contextOf(each.params));
const popup = (fake: Fake, context: string): void =>
  fake.emit('browsingContext.contextCreated', { context, parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
const destroy = (fake: Fake, context: string): void =>
  fake.emit('browsingContext.contextDestroyed', { context, parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });

async function withTwoTabs(browser: 'chromium' | 'firefox' = 'chromium') {
  const fake = fakeBrowser(browser);
  withPages(fake);
  const surface = await started(fake, { browser });
  const second = await surface.openScreen(operation());
  const first = surface.openTabs()[0]!.context;
  const other = surface.openTabs()[1]!.context;
  return { fake, surface, second, first, other };
}

describe('browser step records', () => {
  async function launchBrowserFixture(fake = fakeBrowser()) {
    withPages(fake);
    vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
    return launch(bidi({ executablePath: process.execPath }), { app: { url: 'http://localhost/' } });
  }

  it('retries the configured URL after the first navigation fails and respects an explicit blank page', async () => {
    const fake = fakeBrowser();
    await using context = await launchBrowserFixture(fake);
    fake.answers.set('browsingContext.navigate', () => ({ error: 'unknown error' }));
    await expect(context.app.open()).rejects.toThrow();
    await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(await context.screens()).toHaveLength(0);
    let location = 'about:blank';
    fake.answers.set('browsingContext.navigate', ({ url }) => {
      location = String(url);
      return { result: { url, navigation: 'nav' } };
    });
    fake.answers.set('browsingContext.getTree', () => ({ result: { contexts: [{ url: location }] } }));
    await context.app.open();
    expect(await context.screen.url()).toBe('http://localhost/');
    await context.app.close();
    await context.screen.navigate('about:blank');
    await context.app.open();
    expect(await context.screen.url()).toBe('about:blank');
  });

  it('discards an initial tab when the browser never answers the navigation', async () => {
    const fake = fakeBrowser();
    await using context = await launchBrowserFixture(fake);
    fake.answers.set('browsingContext.navigate', () => deferred<Answer>().promise);
    await expect(context.app.open({ timeout: 100 })).rejects.toThrow();
    expect(fake.calls('browsingContext.navigate')).toHaveLength(1);
    await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(await context.screens()).toHaveLength(0);
  });

  it('records the positive and negated names for URL, title, and class assertions', async () => {
    using runs = vi.spyOn(StepRecorder.prototype, 'run');
    await using context = await launchBrowserFixture();
    await context.app.open();
    const matchers = expectFixture(context.screen);
    await matchers.toHaveURL('http://app/tab2');
    await matchers.not.toHaveURL('/other');
    await matchers.toHaveTitle('title of tab2');
    await matchers.not.toHaveTitle('Other');
    const button = context.screen.getByRole('button');
    await matchers.toHaveClass(button, 'card');
    await matchers.not.toHaveClass(button, 'hidden');
    const steps = runs.mock.contexts[0];
    assert.instanceOf(steps, StepRecorder);
    expect(steps.all().filter((step) => step.kind === 'assertion').map((step) => step.api)).toEqual([
      'expect.toHaveURL', 'expect.not.toHaveURL',
      'expect.toHaveTitle', 'expect.not.toHaveTitle',
      'expect.toHaveClass', 'expect.not.toHaveClass',
    ]);
  });

  it('navigates the named tab and validates the options before sending a command', async () => {
    const fake = fakeBrowser();
    await using context = await launchBrowserFixture(fake);
    await context.app.open();
    const behind = await context.newScreen();
    await behind.navigate('/next');
    await behind.navigate('/later', { timeout: 1_000 });
    await expect(behind.navigate('/next', { waitUntil: 'domcontentloaded' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/^screen\.navigate/) });
    await expect(behind.navigate('/next', { referer: 'x' } as never)).rejects.toThrow(/screen\.navigate/);
    expect(fake.calls('browsingContext.navigate').map((each) => each.params)).toEqual([
      { context: 'tab2', url: 'http://localhost/', wait: 'interactive' },
      { context: 'tab3', url: 'http://localhost/next', wait: 'interactive' },
      { context: 'tab3', url: 'http://localhost/later', wait: 'interactive' },
    ]);
    expect(await context.screen.isActive()).toBe(true);
  });

  it('rejects a screenshot before launch without capturing a blank tab', async () => {
    const fake = fakeBrowser();
    await using context = await launchBrowserFixture(fake);
    await expect(context.screen.screenshot()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(fake.calls('browsingContext.captureScreenshot')).toHaveLength(0);
  });

  it('rejects a class assertion with a locator from another tab', async () => {
    await using context = await launchBrowserFixture();
    await expect(context.newScreen('/other')).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await context.app.open();
    const other = await context.newScreen();
    await expect(expectFixture(other).toHaveClass(context.screen.locator('button'), 'card')).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });

  it('records the viewport only when the resize succeeds', async () => {
    const fake = fakeBrowser();
    using runs = vi.spyOn(StepRecorder.prototype, 'run');
    await using context = await launchBrowserFixture(fake);
    const size = { width: 640, height: 480 };
    const resize = context.setViewport(size);
    size.width = 800;
    await resize;
    expect(fake.calls('browsingContext.setViewport').at(-1)?.params['viewport']).toEqual({ width: 640, height: 480 });
    await expect(context.setViewport(null as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(context.setViewport({ width: -1, height: 480 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    fake.answers.set('browsingContext.setViewport', () => ({ error: 'unsupported operation' }));
    await expect(context.setViewport({ width: 800, height: 600 })).rejects.toThrow();
    const steps = runs.mock.contexts[0];
    assert.instanceOf(steps, StepRecorder);
    expect(steps.all().map(({ api, status, viewport }) => [api, status, viewport])).toEqual([
      ['context.setViewport', 'passed', { width: 640, height: 480, scale: 1 }],
      ['context.setViewport', 'failed', undefined],
      ['context.setViewport', 'failed', undefined],
      ['context.setViewport', 'failed', undefined],
    ]);
  });
});

describe('BidiSurface screens', () => {
  it('lists the open tabs in the order they opened, with the shown and the first one', async () => {
    const fake = fakeBrowser();
    withPages(fake);
    const surface = await started(fake);
    expect(await surface.listScreens(operation())).toEqual([{ id: 'tab-1', title: 'title of tab2', location: 'http://app/tab2', focused: true, first: true }]);
    popup(fake, 'popup');
    await surface.openTab(operation());
    expect(await surface.listScreens(operation())).toEqual([
      { id: 'tab-1', title: 'title of tab2', location: 'http://app/tab2', focused: false, first: true },
      { id: 'tab-2', title: 'title of popup', location: 'http://app/popup', focused: false, first: false },
      { id: 'tab-3', title: 'title of tab3', location: 'http://app/tab3', focused: true, first: false },
    ]);
  });

  it('leaves a tab that closes while it is read out of the list', async () => {
    const { fake, surface, other } = await withTwoTabs();
    const titles = fake.answers.get('script.evaluate')!;
    fake.answers.set('script.evaluate', (params) => {
      if (contextOf(params) !== other) return titles(params);
      destroy(fake, other);
      return { error: 'no such frame' };
    });
    expect((await surface.listScreens(operation())).map((screen) => screen.id)).toEqual(['tab-1']);
  });

  it('lists a tab too busy to say its title with an empty one, holding no other tab back', async () => {
    const { fake, surface, first, other } = await withTwoTabs();
    const titles = fake.answers.get('script.evaluate')!;
    fake.answers.set('script.evaluate', (params) => (contextOf(params) === other ? deferred<Answer>().promise : titles(params)));
    expect((await surface.listScreens(operation(3_000))).map((screen) => screen.title)).toEqual([`title of ${first}`, '']);
  });

  it('opens a blank tab behind the others that is neither shown nor first', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs();
    expect(second).toEqual({ id: 'tab-2', title: '', location: 'about:blank', focused: false, first: false });
    expect(fake.calls('browsingContext.create').at(-1)?.params).toMatchObject({ background: true });
    expect(surface.shownTab()!.context).toBe(first);
    expect((await surface.observe({}, named(FIRST_SCREEN))).location).toBe(`http://app/${first}`);
    // The pointer of a tab behind the others is not placed: only the first tab's was.
    expect(targets(fake, 'input.performActions')).not.toContain(other);
  });

  it('gives an id once in a context, and starts over in the next', async () => {
    const fake = fakeBrowser();
    withPages(fake);
    const worker = await startedWorker(fake);
    const surface = await withTab(worker);
    const second = await surface.openScreen(operation());
    await surface.closeScreen(second.id, operation());
    expect((await surface.openScreen(operation())).id).toBe('tab-3');
    await expect(surface.observe({}, named(second.id))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await surface.dispose(cleanup);
    const next = await withTab(worker);
    expect((await next.listScreens(operation())).map((screen) => screen.id)).toEqual(['tab-1']);
  });

  it('keeps reading the first tab after another one is shown', async () => {
    const { surface, second, first, other } = await withTwoTabs();
    await surface.focusScreen(second.id, operation());
    expect(surface.shownTab()!.context).toBe(other);
    expect((await surface.observe({}, operation())).location).toBe(`http://app/${other}`);
    const snapshot = await surface.observe({}, named(FIRST_SCREEN));
    expect(snapshot.location).toBe(`http://app/${first}`);
    expect((await surface.locate(BUTTON, named(FIRST_SCREEN))).map((node) => node.ref.id)).toEqual([`${first}-button`]);
    expect((await surface.listScreens(operation())).map((screen) => [screen.focused, screen.first])).toEqual([[false, true], [true, false]]);
  });

  it('reads and acts on a named tab behind the others without showing it', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs();
    const snapshot = await surface.observe({}, named(second.id));
    expect(snapshot.location).toBe(`http://app/${other}`);
    const [button] = await surface.locate(BUTTON, named(second.id));
    expect(button?.ref.id).toBe(`${other}-button`);
    const beforeMeasure = fake.sent.length;
    await surface.measureViewportIntersection(button!.ref, named(second.id));
    expect(targets(fake, 'script.callFunction', beforeMeasure)).toEqual([other]);

    const from = fake.sent.length;
    await surface.performAt({ x: 10, y: 10 }, { kind: 'tap' }, named(second.id));
    await surface.pressKey('Enter', named(second.id));
    await surface.typeText('a', false, named(second.id));
    await surface.input('mouse.down', (tab, budget) => budget.send(() => tab.mouse.down()), named(second.id));
    await surface.navigate('http://app/next', 'complete', named(second.id), 'navigation');
    await surface.screenshot({}, named(second.id)).catch(() => undefined);
    expect(new Set(targets(fake, 'input.performActions', from))).toEqual(new Set([other]));
    expect(targets(fake, 'browsingContext.navigate', from)).toEqual([other]);
    expect(new Set(targets(fake, 'browsingContext.captureScreenshot', from))).toEqual(new Set([other]));
    // Chromium sends input to the tab a command names, so nothing came to the front.
    expect(fake.calls('browsingContext.activate')).toHaveLength(0);
    expect(surface.shownTab()!.context).toBe(first);
    expect((await surface.observe({}, operation())).location).toBe(`http://app/${first}`);
  });

  it('sends a root action to the named tab, not the shown one', async () => {
    const { fake, surface, second, other } = await withTwoTabs();
    const { root } = await surface.observe({}, named(second.id));
    await surface.observe({}, operation());
    expect(root.ref.id).toBe('root');
    const from = fake.sent.length;
    await surface.perform(root.ref, { kind: 'scrollTo', edge: 'bottom' }, named(second.id));
    const calls = fake.sent.slice(from).filter((each) => each.method === 'script.callFunction');
    expect(calls.map((each) => contextOf(each.params))).toEqual([other]);
    expect(JSON.parse(String((calls[0]!.params['arguments'] as { value: string }[])[1]!.value))).toEqual([`${other}-document`, 'scrollToEdge', ['bottom']]);
  });

  it('refuses a node of one tab in a call that names another', async () => {
    const { fake, surface, second } = await withTwoTabs();
    const [button] = await surface.locate(BUTTON, named(second.id));
    const from = fake.sent.length;
    await expect(surface.perform(button!.ref, { kind: 'tap' }, named(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/not in the tab the call names/) });
    await expect(surface.measureViewportIntersection(button!.ref, named(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
    // With no screen named the call goes to the shown tab, the first: a node id read on the other reaches no background tab.
    await expect(surface.measureViewportIntersection(button!.ref, operation())).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/the shown one/) });
    expect(fake.sent.slice(from)).toEqual([]);
    await surface.focusScreen(second.id, operation());
    const beforeMeasure = fake.sent.length;
    await surface.measureViewportIntersection(button!.ref, operation());
    expect(targets(fake, 'script.callFunction', beforeMeasure)).toEqual([surface.openTabs()[1]!.context]);
  });

  it('fails a call that names a closed tab, and reads no other tab in its place', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs();
    const { root } = await surface.observe({}, named(second.id));
    destroy(fake, other);
    const from = fake.sent.length;
    const closed = { code: 'ACTION_FAILED' };
    await expect(surface.observe({}, named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.locate(BUTTON, named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.perform(root.ref, { kind: 'scrollTo', edge: 'top' }, named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.performAt({ x: 1, y: 1 }, { kind: 'tap' }, named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.pressKey('Enter', named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.navigate('http://app/next', 'complete', named(second.id), 'navigation')).rejects.toMatchObject(closed);
    await expect(surface.back(named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.screenshot({}, named(second.id))).rejects.toMatchObject(closed);
    await expect(surface.focusScreen(second.id, operation())).rejects.toMatchObject(closed);
    await expect(surface.closeScreen(second.id, operation())).rejects.toMatchObject(closed);
    await expect(surface.observe({}, named('tab-9'))).rejects.toMatchObject(closed);
    expect(fake.sent.slice(from)).toEqual([]);
    expect(surface.shownTab()!.context).toBe(first);
  });

  it('keeps the first tab closed until no tab is open and one opens again', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs();
    await surface.closeScreen(FIRST_SCREEN, operation());
    expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toEqual([first]);
    // The shown tab closed, so the one left is shown; it does not become the first.
    expect(surface.shownTab()!.context).toBe(other);
    await expect(surface.observe({}, named(FIRST_SCREEN))).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' });
    expect(await surface.listScreens(operation())).toMatchObject([{ id: second.id, focused: true, first: false }]);
    await surface.closeScreen(second.id, operation());
    expect(await surface.listScreens(operation())).toEqual([]);
    // With no tab open the first one is not lost, so a call that names it says what one that names none does.
    const none = { code: 'INVALID_STATE', message: expect.stringMatching(/no app page is open/) };
    await expect(surface.observe({}, named(FIRST_SCREEN))).rejects.toMatchObject(none);
    await expect(surface.pressKey('Enter', named(FIRST_SCREEN))).rejects.toMatchObject(none);
    await expect(surface.pressKey('Enter', operation())).rejects.toMatchObject(none);
    await expect(surface.openScreen(operation())).rejects.toMatchObject(none);
    expect(await surface.listScreens(operation())).toEqual([]);
    await surface.navigate('http://app/next', 'complete', named(FIRST_SCREEN), 'navigation');
    expect(await surface.listScreens(operation())).toMatchObject([{ id: 'tab-3', first: true, focused: true }]);
    expect(surface.shownTab()!.context).toBe(surface.openTabs()[0]!.context);
    expect((await surface.observe({}, named(FIRST_SCREEN))).location).toBe(`http://app/${surface.openTabs()[0]!.context}`);
  });

  it('never makes a tab the app opened the first one, whichever of it opening and the last tab closing came first', async () => {
    const closed = { code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' };
    for (const order of ['opened, then closed', 'closed, then opened'] as const) {
      const fake = fakeBrowser();
      withPages(fake);
      const surface = await started(fake);
      const first = surface.openTabs()[0]!.context;
      if (order === 'opened, then closed') popup(fake, 'popup');
      destroy(fake, first);
      if (order === 'closed, then opened') popup(fake, 'popup');
      expect(await surface.listScreens(operation()), order).toMatchObject([{ id: 'tab-2', first: false }]);
      await expect(surface.observe({}, named(FIRST_SCREEN)), order).rejects.toMatchObject(closed);
      await surface.navigate('http://app/next', 'complete', named(FIRST_SCREEN), 'navigation');
      expect(await surface.listScreens(operation()), order).toMatchObject([{ id: 'tab-2', first: false }, { id: 'tab-3', first: true }]);
      expect(fake.calls('browsingContext.navigate'), order).toMatchObject([{ params: { context: 'tab3' } }]);
    }
  });

  it('opens a first, shown tab for a navigation that names the first screen or none when no tab is open', async () => {
    for (const screen of [FIRST_SCREEN, undefined]) {
      const fake = fakeBrowser();
      withPages(fake);
      const surface = await started(fake);
      await surface.closeScreen(FIRST_SCREEN, operation());
      await surface.navigate('http://app/next', 'complete', operation(5_000, screen), 'navigation');
      const [opened] = surface.openTabs();
      expect(fake.calls('browsingContext.navigate').map((each) => each.params)).toEqual([{ context: opened!.context, url: 'http://app/next', wait: 'complete' }]);
      expect(await surface.listScreens(operation())).toMatchObject([{ id: 'tab-2', focused: true, first: true }]);
      expect((await surface.observe({}, named(FIRST_SCREEN))).location).toBe(`http://app/${opened!.context}`);
    }
  });

  it('opens one tab for the navigations that found none open together', async () => {
    const fake = fakeBrowser();
    withPages(fake);
    const surface = await started(fake);
    await surface.closeScreen(FIRST_SCREEN, operation());
    const from = fake.calls('browsingContext.create').length;
    await Promise.all([surface.navigate('http://app/a', 'complete', named(FIRST_SCREEN), 'navigation'), surface.navigate('http://app/b', 'complete', operation(), 'navigation')]);
    expect(fake.calls('browsingContext.create')).toHaveLength(from + 1);
    expect(new Set(targets(fake, 'browsingContext.navigate'))).toEqual(new Set([surface.shownTab()!.context]));
  });

  it('opens no tab for a navigation that names a screen that closed', async () => {
    const { fake, surface, second } = await withTwoTabs();
    await surface.closeScreen(second.id, operation());
    await surface.closeScreen(FIRST_SCREEN, operation());
    const from = fake.calls('browsingContext.create').length;
    await expect(surface.navigate('http://app/next', 'complete', named(second.id), 'navigation')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(fake.calls('browsingContext.create')).toHaveLength(from);
  });

  it('makes the tab a restart opens the first one', async () => {
    const { surface, second } = await withTwoTabs();
    await surface.focusScreen(second.id, operation());
    await surface.openApp({ restart: true }, named(second.id));
    const [only] = await surface.listScreens(operation());
    expect(only).toMatchObject({ id: 'tab-3', focused: true, first: true });
    expect((await surface.observe({}, named(FIRST_SCREEN))).location).toBe(`http://app/${surface.shownTab()!.context}`);
  });

  it('shows the tab the browser put in front, though its step ended as the browser answered', async () => {
    const { fake, surface, second, other } = await withTwoTabs();
    const step = new AbortController();
    fake.answers.set('browsingContext.activate', () => {
      step.abort();
      return { result: {} };
    });
    await expect(surface.focusScreen(second.id, { ...operation(), signal: step.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(surface.shownTab()!.context).toBe(other));
    expect(fake.front()).toBe(other);
  });

  it('keeps a tab the browser refused to close, so the close is not reported as one', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs();
    fake.answers.set('browsingContext.close', () => ({ error: 'unknown error' }));
    await expect(surface.closeScreen(second.id, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([first, other]);
    fake.answers.delete('browsingContext.close');
    await surface.closeScreen(second.id, operation());
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([first]);
  });

  it('never makes a blank tab the first one, though the only tab closed while it opened', async () => {
    const fake = fakeBrowser();
    withPages(fake);
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openScreen(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    await surface.closeScreen(FIRST_SCREEN, operation());
    created.resolve({ result: { context: 'blank' } });
    expect(await opening).toMatchObject({ first: false });
    await expect(surface.observe({}, named(FIRST_SCREEN))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });
});

describe('BidiSurface input on Firefox', () => {
  /** The commands that move the front or send input, since `from`, each with the tab it went to. */
  const frontAndInput = (fake: Fake, from: number): string[][] =>
    fake.sent.slice(from).filter((each) => each.method === 'browsingContext.activate' || each.method === 'input.performActions').map((each) => [each.method, contextOf(each.params)]);
  const activations = (fake: Fake, from: number): string[] => targets(fake, 'browsingContext.activate', from);
  /** Lets the commands on their way reach the fake, and their answers the surface. */
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  it('brings a hidden tab to the front for its gesture, then gives the front back to the shown tab', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs('firefox');
    const from = fake.sent.length;
    await surface.performAt({ x: 10, y: 10 }, { kind: 'tap' }, named(second.id));
    // In front first, its pointer placed there, then the tap; then the shown tab in front again, its pointer placed there.
    expect(frontAndInput(fake, from)).toEqual([
      ['browsingContext.activate', other],
      ['input.performActions', other],
      ['input.performActions', other],
      ['browsingContext.activate', first],
      ['input.performActions', first],
    ]);
    expect(surface.shownTab()!.context).toBe(first);
    expect(fake.front()).toBe(first);
  });

  it('gives the front back to the shown tab after a gesture on the first tab behind it, one that failed too', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs('firefox');
    await surface.focusScreen(second.id, operation());
    expect(fake.front()).toBe(other);
    let from = fake.sent.length;
    await surface.pressKey('Enter', named(FIRST_SCREEN));
    expect(activations(fake, from)).toEqual([first, other]);
    from = fake.sent.length;
    await expect(surface.input('mouse.down', () => Promise.reject(new Error('the gesture failed')), named(FIRST_SCREEN))).rejects.toThrow(/the gesture failed/);
    expect(frontAndInput(fake, from).at(-2)).toEqual(['browsingContext.activate', other]);
    expect(fake.front()).toBe(other);
  });

  it('brings the shown tab forward for its own gesture when a tab the app opened took the front, and keeps it there', async () => {
    const { fake, surface, first } = await withTwoTabs('firefox');
    popup(fake, 'popup');
    fake.bringToFront('popup');
    const from = fake.sent.length;
    await surface.pressKey('Enter', operation());
    expect(activations(fake, from)).toEqual([first]);
    expect(fake.front()).toBe(first);
  });

  it('moves nothing for a gesture on the tab in front, the shown one or not', async () => {
    const { fake, surface, first } = await withTwoTabs('firefox');
    popup(fake, 'popup');
    fake.bringToFront('popup');
    const from = fake.sent.length;
    await surface.pressKey('Enter', named('tab-3'));
    expect(activations(fake, from)).toEqual([]);
    expect(fake.front()).toBe('popup');
    expect(surface.shownTab()!.context).toBe(first);
  });

  it('leaves a visible tab, and the only tab of a context, where they are', async () => {
    const { fake, surface, second } = await withTwoTabs('firefox');
    await surface.pressKey('Enter', operation());
    await surface.closeScreen(second.id, operation());
    const from = fake.sent.length;
    await surface.pressKey('Enter', operation());
    expect(fake.calls('browsingContext.activate')).toHaveLength(0);
    // With one tab open nothing asks whether it is hidden.
    expect(fake.sent.slice(from).filter((each) => each.method === 'script.evaluate')).toEqual([]);
  });

  it('brings a handle\'s only tab to the front when another handle of the worker holds the window, one gesture at a time', async () => {
    const fake = fakeBrowser('firefox');
    withPages(fake);
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const one = await withTab(worker);
    const two = await withTab(worker);
    const mine = one.openTabs()[0]!.context;
    const theirs = two.openTabs()[0]!.context;
    expect(fake.front()).toBe(theirs);
    const from = fake.sent.length;
    await Promise.all([one.performAt({ x: 10, y: 10 }, { kind: 'tap' }, operation()), two.performAt({ x: 10, y: 10 }, { kind: 'tap' }, operation())]);
    expect(activations(fake, from)).toEqual([mine, theirs]);
    // Every input reached the tab it named, in the other handle's context too.
    const sent = targets(fake, 'input.performActions', from);
    expect(sent).toContain(mine);
    expect(fake.landed.slice(-sent.length)).toEqual(sent);
  });

  it("decides whether a handle's only tab shares the window once another handle's tab opening before the gesture opened", async () => {
    const fake = fakeBrowser('firefox');
    withPages(fake);
    const worker = await startedWorker(fake, { browser: 'firefox' });
    const one = await withTab(worker);
    const mine = one.openTabs()[0]!.context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = withTab(worker);
    await settled();
    const from = fake.sent.length;
    const tapping = one.performAt({ x: 10, y: 10 }, { kind: 'tap' }, operation());
    await settled();
    // The gesture waits for the tab in front to open: with one tab open so far, it would go out with no front to move.
    expect(frontAndInput(fake, from)).toEqual([]);
    fake.bringToFront('late');
    created.resolve({ result: { context: 'late' } });
    await opening;
    await tapping;
    expect(activations(fake, from)).toEqual([mine]);
    const sent = targets(fake, 'input.performActions', from);
    expect(sent).toContain(mine);
    expect(fake.landed.slice(-sent.length)).toEqual(sent);
  });

  it('opens no tab for a call that ended while it waited its turn', async () => {
    const { fake, surface, second } = await withTwoTabs('firefox');
    const gesture = deferred<void>();
    const acting = surface.input('mouse.down', () => gesture.promise, named(second.id));
    await settled();
    const from = fake.sent.length;
    await expect(surface.openTab(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    gesture.resolve();
    await acting;
    await settled();
    expect(fake.sent.slice(from).filter((each) => each.method === 'browsingContext.create')).toEqual([]);
    expect(surface.openTabs()).toHaveLength(2);
  });

  it('closes a tab the browser opened after its call ended, and gives the front back to the shown tab', async () => {
    const { fake, surface, first } = await withTwoTabs('firefox');
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const from = fake.sent.length;
    await expect(surface.openTab(operation(100))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.bringToFront('late');
    created.resolve({ result: { context: 'late' } });
    await settled();
    expect(targets(fake, 'browsingContext.close', from)).toEqual(['late']);
    expect(activations(fake, from)).toEqual([first]);
    expect(fake.front()).toBe(first);
    expect(surface.openTabs().map((tab) => tab.context)).not.toContain('late');
    expect(surface.shownTab()!.context).toBe(first);
  });

  it('ends a gesture as it ends, and holds the next one until the browser gave the front back', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs('firefox');
    const third = await surface.openScreen(operation());
    const last = surface.openTabs()[2]!.context;
    const restored = deferred<Answer>();
    fake.answers.set('browsingContext.activate', (params) => (contextOf(params) === first ? restored.promise : { result: {} }));
    const from = fake.sent.length;
    // The step is over with its gesture: the front going back is not its to wait for.
    await surface.pressKey('Enter', named(second.id));
    expect(activations(fake, from)).toEqual([other, first]);
    const before = fake.sent.length;
    const next = surface.pressKey('Enter', named(third.id));
    await settled();
    // A browser still moving the first tab forward would send this gesture's input there.
    expect(frontAndInput(fake, before)).toEqual([]);
    restored.resolve({ result: {} });
    await next;
    expect(activations(fake, from)).toEqual([other, first, last, first]);
    // Every input reached the tab it named.
    expect(fake.landed.slice(-fake.sent.slice(from).filter((each) => each.method === 'input.performActions').length)).toEqual(targets(fake, 'input.performActions', from));
    expect(fake.front()).toBe(first);
  });

  it('gives the front back after a tab that came forward later than its step waited', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs('firefox');
    const forward = deferred<Answer>();
    fake.answers.set('browsingContext.activate', (params) => (contextOf(params) === other ? forward.promise : { result: {} }));
    const from = fake.sent.length;
    await expect(surface.pressKey('Enter', operation(100, second.id))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const next = surface.pressKey('Enter', operation());
    await settled();
    expect(frontAndInput(fake, from)).toEqual([['browsingContext.activate', other]]);
    forward.resolve({ result: {} });
    await next;
    expect(activations(fake, from)).toEqual([other, first]);
    expect(targets(fake, 'input.performActions', from)).toEqual([first, first]);
    expect(fake.landed.slice(-2)).toEqual([first, first]);
  });

  it('gives the turn up when its tab does not come to the front in the time of the step, sending no input', async () => {
    const { fake, surface, second, first, other } = await withTwoTabs('firefox');
    const visibility = fake.answers.get('script.evaluate')!;
    const asked = deferred<Answer>();
    fake.answers.set('script.evaluate', (params) => (contextOf(params) === other && params['expression'] === 'document.visibilityState' ? asked.promise : visibility(params)));
    const from = fake.sent.length;
    await expect(surface.pressKey('Enter', operation(100, second.id))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await surface.pressKey('Enter', operation(500));
    expect(targets(fake, 'input.performActions', from)).toEqual([first]);
    // An answer that comes after the step ended moves no front.
    asked.resolve(text('hidden'));
    await settled();
    expect(activations(fake, from)).toEqual([]);
  });

  // A timer can fire a millisecond before `Date.now()` reaches the deadline it was set for: the step has ended once its timer fired, whatever the clock says.
  it('moves no front for a step whose timer fired before the clock reached its deadline', async () => {
    const { fake, surface, second, other } = await withTwoTabs('firefox');
    const visibility = fake.answers.get('script.evaluate')!;
    const asked = deferred<Answer>();
    fake.answers.set('script.evaluate', (params) => (contextOf(params) === other && params['expression'] === 'document.visibilityState' ? asked.promise : visibility(params)));
    const from = fake.sent.length;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await expect(surface.pressKey('Enter', operation(50, second.id))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      asked.resolve(text('hidden'));
      await settled();
      expect(activations(fake, from)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('shows a tab in turn with a gesture on it, so the tab shown is the one in front', async () => {
    const { fake, surface, second, other } = await withTwoTabs('firefox');
    const gesture = deferred<void>();
    const answered = deferred<Answer>();
    let activated = 0;
    // The second time the tab behind is asked forward is `screen.activate()`: the first is its gesture.
    fake.answers.set('browsingContext.activate', (params) => (contextOf(params) === other && (activated += 1) === 2 ? answered.promise : { result: {} }));
    const acting = surface.input('mouse.down', () => gesture.promise, named(second.id));
    await settled();
    expect(fake.front()).toBe(other);
    const showing = surface.focusScreen(second.id, operation());
    await settled();
    gesture.resolve();
    await acting;
    await settled();
    answered.resolve({ result: {} });
    await showing;
    expect(surface.shownTab()!.context).toBe(other);
    expect(fake.front()).toBe(other);
  });
});

describe('BidiSurface tabs that could not be set up', () => {
  const refuseSetup = (fake: Fake, refused: (context: string) => boolean): void => {
    fake.answers.set('input.performActions', (params) => (refused(contextOf(params)) ? { error: 'unknown error' } : { result: {} }));
  };

  it('closes and forgets a tab whose setup failed', async () => {
    const fake = fakeBrowser('firefox');
    withPages(fake);
    const surface = await started(fake, { browser: 'firefox' });
    const first = surface.openTabs()[0]!;
    await first.mouse.move(10, 10);
    refuseSetup(fake, (context) => context !== first.context);
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([first.context]);
    expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toEqual(['tab3']);
    expect((await surface.listScreens(operation())).map((screen) => screen.id)).toEqual(['tab-1']);
    expect(surface.shownTab()!.context).toBe(first.context);
  });

  it('leaves no first tab behind a navigation whose tab could not be set up, so the next one opens it', async () => {
    const fake = fakeBrowser('firefox');
    withPages(fake);
    const surface = await started(fake, { browser: 'firefox' });
    await surface.openTabs()[0]!.mouse.move(10, 10);
    await surface.closeScreen(FIRST_SCREEN, operation());
    refuseSetup(fake, () => true);
    await expect(surface.navigate('http://app/next', 'complete', named(FIRST_SCREEN), 'navigation')).rejects.toThrow(/navigation failed/);
    expect(surface.openTabs()).toEqual([]);
    expect(fake.calls('browsingContext.navigate')).toEqual([]);
    await expect(surface.observe({}, named(FIRST_SCREEN))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    fake.answers.delete('input.performActions');
    await surface.navigate('http://app/next', 'complete', named(FIRST_SCREEN), 'navigation');
    expect(await surface.listScreens(operation())).toMatchObject([{ focused: true, first: true }]);
  });
});

describe('the screen members', () => {
  /** A step factory whose every call names `screen` and takes the budget the step resolves, the action's by default. */
  function stepsOn(screen: string): EngineStepFactory {
    const budget = (timeout: unknown, args: unknown[]): number => {
      const resolved: unknown = typeof timeout === 'function' ? (timeout as (...each: unknown[]) => unknown)(...args) : timeout;
      if (typeof resolved === 'number') return resolved;
      return resolved === 'test' ? 30_000 : 5_000;
    };
    return (options, run) =>
      (...args) => {
        const call: EngineCall = operation(budget(options.timeout, args), screen);
        return run(call, ...args);
      };
  }

  /** Core mints a screen's locators; these tests reach no query, so no screen backs them. */
  const noScreen = {} as Screen;

  async function screens() {
    const { fake, surface, second, first, other } = await withTwoTabs();
    const members = (screen: string) => screenMembers(surface, noScreen, stepsOn(screen));
    return { fake, surface, second, first, other, pinned: members(FIRST_SCREEN), behind: members(second.id) };
  }

  it('read the URL of their own tab, whichever one is shown', async () => {
    const { surface, second, first, other, pinned, behind } = await screens();
    expect(await behind.url()).toBe(`http://app/${other}`);
    await surface.focusScreen(second.id, operation());
    expect(await pinned.url()).toBe(`http://app/${first}`);
  });

  it('evaluate in their own tab, and name themselves in a failure', async () => {
    const { fake, other, behind } = await screens();
    expect(await behind.evaluate(() => 'ignored')).toBe(other);
    expect(await behind.evaluate((value: number) => value, 1)).toBe(other);
    await expect(behind.evaluate(1 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'screen.evaluate takes a function or a string expression' });
    fake.answers.set('script.callFunction', () => ({ result: { type: 'exception', realm: 'r', exceptionDetails: { text: 'boom' } } }));
    await expect(behind.evaluate('1')).rejects.toMatchObject({ code: 'EVALUATE_FAILED', message: 'screen.evaluate: boom' });
  });

  it('refuse an empty selector before they mint a locator', async () => {
    const { behind } = await screens();
    expect(() => behind.locator('')).toThrow('screen.locator() requires a nonempty selector');
    expect(() => behind.frameLocator('')).toThrow('screen.frameLocator() requires a nonempty selector');
  });

  it('fail reads on the closed first tab until a navigation revives it', async () => {
    const { surface, pinned } = await screens();
    await surface.closeScreen(FIRST_SCREEN, operation());
    await expect(pinned.url()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(pinned.evaluate('1')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await surface.navigate('http://app/next', 'complete', named(FIRST_SCREEN), 'navigation');
    expect(await pinned.url()).toBe('http://app/tab4');
  });
});

describe('BidiSurface tabs on core\'s observations', () => {
  interface Watched {
    readonly fake: Fake;
    readonly session: TargetSession;
    readonly surface: BidiSurface;
    /** How many times core listed the screens. */
    readonly listed: () => number;
    /** Runs once after the next observation the surface answers, before core gets it. */
    afterObserve(hook: () => Promise<void>): void;
  }

  /** Core's session over a handle of a fake browser with its pages, its observations and listings watched. */
  async function watched(): Promise<Watched> {
    const fake = fakeBrowser();
    withPages(fake);
    const worker = await startedWorker(fake);
    let surface: BidiSurface | undefined;
    let listed = 0;
    let hook: (() => Promise<void>) | undefined;
    const { session, open } = createHandleSession({ engine: bidi(), targetName: 'bidi', artifactsDir: tmpdir() });
    await open({
      open: async (options) => {
        surface = await withTab(worker, options);
        const handle = sessionHandle(surface);
        return {
          ...handle,
          observe: async (observeOptions, call) => {
            const snapshot = await handle.observe!(observeOptions, call);
            const next = hook;
            hook = undefined;
            await next?.();
            return snapshot;
          },
          screens: { ...handle.screens!, list: (call) => (listed += 1, handle.screens!.list(call)) },
        };
      },
      dispose: async () => undefined,
    }, { signal: new AbortController().signal });
    return {
      fake,
      session,
      surface: surface!,
      listed: () => listed,
      afterObserve: (next) => {
        hook = next;
      },
    };
  }

  it('fails the attempt with a dialog nothing answered that opened while the tab was observed', async () => {
    const { fake, session, surface, afterObserve } = await watched();
    afterObserve(async () => {
      fake.emit('browsingContext.userPromptOpened', { context: surface.openTabs()[0]!.context, handler: 'ignore', message: 'nobody answers', type: 'alert', userContext: 'uc1' });
      await vi.waitFor(() => expect(fake.calls('browsingContext.handleUserPrompt')).toHaveLength(1));
    });
    await session.observe(operation());
    await expect(session.settle(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'unhandled alert dialog: nobody answers' });
  });

  it('reports the place of the tab a call names, the first one included, and no tabs for one alone, without listing the tabs', async () => {
    const { session, surface, listed } = await watched();
    expect((await session.observe(operation())).tabs).toBeUndefined();
    const second = await surface.openScreen(operation());
    expect((await session.observe(operation())).tabs).toEqual({ count: 2, active: 0 });
    expect((await session.observe(named(second.id))).tabs).toEqual({ count: 2, active: 1 });
    await surface.focusScreen(second.id, operation());
    expect((await session.observe(operation())).tabs).toEqual({ count: 2, active: 1 });
    expect((await session.observe(named(FIRST_SCREEN))).tabs).toEqual({ count: 2, active: 0 });
    expect(listed()).toBe(0);
  });
});
