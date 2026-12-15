/**
 * The app's windows as screens: a real app with three windows, driven
 * through the engine as the harness drives it, with operations that name a
 * window (`EngineCall.screenId`) and ones that name none.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeSync } from '@swc/anyfiles-image';
import { afterEach, describe, expect, it } from 'vitest';
import { FIRST_SCREEN } from '@e2e-dev/core/engine';
import type { EngineCall, EngineScreen, EngineSessionHandle, EngineSnapshot, LocatorExpression, Screen, SemanticNode } from '@e2e-dev/core/engine';
import { AppProcess, type AppEvents } from '../../src/app-process.ts';
import { DevTools } from '../../src/devtools.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { electron } from '../../src/engine.ts';
import type { ElectronExtension } from '../../src/fixtures.ts';
import { selectorExpression } from '../../src/locate.ts';
import { resolveOptions } from '../../src/options.ts';
import type { PageTarget } from '../../src/page.ts';
import type { ElectronScreenMembers } from '../../src/screen-members.ts';
import { ElectronSurface } from '../../src/surface.ts';
import { screenId, Windows } from '../../src/windows.ts';
import { testSteps } from '../unit/helpers/steps.ts';
import { electronBinary } from './electron-binary.ts';

const TITLES = ['First', 'Second', 'Third'] as const;

/** A page per window: a heading that names it, a button that counts its taps, a field, and room to scroll. */
function pageOf(title: string): string {
  return `<title>${title}</title><h1>${title}</h1><button onclick="globalThis.taps = (globalThis.taps ?? 0) + 1">Tap</button><input aria-label="Note" class="note" /><div style="height: 3000px"></div>`;
}

const MAIN = `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.whenReady().then(async () => {
  for (const html of ${JSON.stringify(TITLES.map(pageOf))}) await new BrowserWindow({ show: false, width: 500, height: 400 }).loadURL('data:text/html,' + encodeURIComponent(html));
});
`;

interface Running {
  readonly handle: EngineSessionHandle<ElectronExtension>;
  /** The screens the trace was handed. */
  readonly traced: EngineSnapshot[];
  /** A call that names `screen`, or none. */
  call(screen?: string): EngineCall;
  /** The open windows once there are `count` of them. */
  screens(count: number): Promise<readonly EngineScreen[]>;
  /** What the engine adds to the screen `screen` names. */
  members(screen: string): ElectronScreenMembers;
  find(role: string, screen?: string): Promise<SemanticNode>;
}

const disposables: (() => Promise<void>)[] = [];
const apps: AppProcess[] = [];
const directories: string[] = [];
const signal = new AbortController().signal;

function callOf(screen?: string): EngineCall {
  return { signal, timeoutMs: 10_000, origin: 'test', ...(screen === undefined ? {} : { screenId: screen }) };
}

function appDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-screens-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), MAIN);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'screens-test', main: 'main.js' }));
  return directory;
}

function role(value: string): LocatorExpression {
  return { kind: 'query', query: { kind: 'role', value: { kind: 'string', value, exact: true } } };
}

async function launchApp(): Promise<Running> {
  const directory = appDirectory();
  const engine = electron({ executablePath: electronBinary() });
  const traced: EngineSnapshot[] = [];
  const worker = await engine.start!({ app: { declared: { appPath: '.' } }, projectRoot: directory, headed: false, signal, onEvent: () => undefined });
  disposables.push(() => worker.dispose({ signal }));
  const handle = await worker.open({ signal, traced: true, onEvent: (event) => void (event.type === 'snapshot' && traced.push(event.snapshot)) });
  await handle.openApp!({ restart: true }, { ...callOf(), timeoutMs: 20_000 });
  const screens = async (count: number): Promise<readonly EngineScreen[]> => {
    await expect.poll(async () => (await handle.screens!.list(callOf())).length, { timeout: 10_000 }).toBe(count);
    return await handle.screens!.list(callOf());
  };
  // What the harness copies onto a screen: the handle's extension, its step bound to the window the screen names.
  const members = (screen: string): ElectronScreenMembers =>
    handle.extend!(testSteps(10_000), {} as Screen).screen!({} as Screen, {} as EngineScreen, testSteps(10_000, { screenId: screen })) as ElectronScreenMembers;
  const find = async (value: string, screen?: string): Promise<SemanticNode> => {
    const [node] = await handle.locate!(role(value), callOf(screen));
    if (node === undefined) throw new Error(`no ${value} in the window`);
    return node;
  };
  return { handle, traced, call: callOf, screens, members, find };
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.quit({ timeoutMs: 1000 }, 1000);
  for (const dispose of disposables.splice(0)) await dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('screens', () => {
  it('relaunches immediately after the app quits on its own and refuses observations after close', async () => {
    const { handle, call, screens } = await launchApp();
    const { app } = handle.extend!(testSteps(10_000), {} as Screen);
    const pid = await app.evaluate(() => process.pid);
    await app.evaluate(({ app: main }) => main.quit());
    await handle.openApp!(undefined, call());
    expect(await app.evaluate(() => process.pid)).not.toBe(pid);
    await screens(3);
    await handle.closeApp!(call());
    await expect(handle.observe!({}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('lists the open windows in the order they opened, with the first and the focused one', async () => {
    const { handle, call, screens } = await launchApp();
    const listed = await screens(3);
    expect(listed.map(({ title, focused, first }) => ({ title, focused, first }))).toEqual([
      { title: 'First', focused: true, first: true },
      { title: 'Second', focused: false, first: false },
      { title: 'Third', focused: false, first: false },
    ]);
    expect(new Set(listed.map(({ id }) => id)).size).toBe(3);
    expect(listed.every(({ id }) => id !== FIRST_SCREEN && id !== '')).toBe(true);
    expect(listed[1]!.location).toMatch(/^data:text\/html,/);

    await handle.screens!.focus({ id: listed[2]!.id }, call());
    expect((await screens(3)).map(({ focused, first }) => [focused, first])).toEqual([[false, true], [false, false], [true, false]]);
    // FIRST_SCREEN is an id too.
    await handle.screens!.focus({ id: FIRST_SCREEN }, call());
    expect((await screens(3)).map(({ focused }) => focused)).toEqual([true, false, false]);

    await handle.screens!.close({ id: listed[1]!.id }, call());
    const left = await screens(2);
    expect(left.map(({ id, title }) => [id, title])).toEqual([[listed[0]!.id, 'First'], [listed[2]!.id, 'Third']]);
    await expect(handle.screens!.focus({ id: listed[1]!.id }, call())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.screens!.close({ id: listed[1]!.id }, call())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.screens!.focus({ id: 'no-such-window' }, call())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('keeps FIRST_SCREEN on the first window after another is shown, and a call that names none on the shown one', async () => {
    const { handle, call, screens, find } = await launchApp();
    const [first, second] = await screens(3);
    await handle.screens!.focus({ id: second!.id }, call());
    expect((await find('heading')).name).toBe('Second');
    expect((await find('heading', FIRST_SCREEN)).name).toBe('First');
    expect((await find('heading', first!.id)).name).toBe('First');
    expect((await handle.observe!({}, call())).location).toBe(second!.location);
    expect((await handle.observe!({}, call(FIRST_SCREEN))).location).toBe(first!.location);
    // A ref the first window gave is the first window's, whatever is shown: acted on there with the screen named.
    await handle.perform!((await find('button', FIRST_SCREEN)).ref, { kind: 'tap' }, call(FIRST_SCREEN));
    await expect(handle.perform!((await find('button', FIRST_SCREEN)).ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/not shown now/) });
  });

  it('places the window an observation read among the open ones, a background one or the first, not the focused one', async () => {
    const { handle, call, screens } = await launchApp();
    const [, second, third] = await screens(3);
    expect((await handle.observe!({}, call())).screens).toEqual({ count: 3, active: 0 });
    expect((await handle.observe!({}, call(second!.id))).screens).toEqual({ count: 3, active: 1 });
    await handle.screens!.focus({ id: third!.id }, call());
    expect((await handle.observe!({}, call())).screens).toEqual({ count: 3, active: 2 });
    expect((await handle.observe!({}, call(FIRST_SCREEN))).screens).toEqual({ count: 3, active: 0 });
  });

  it('reads and drives a named background window without showing it', async () => {
    const { handle, traced, call, screens, members, find } = await launchApp();
    const [first, second, third] = await screens(3);
    const inSecond = members(second!.id);
    const inFirst = members(first!.id);

    const button = await find('button', second!.id);
    await handle.perform!(button.ref, { kind: 'tap' }, call(second!.id));
    expect(await inSecond.evaluate(() => (globalThis as { taps?: number }).taps ?? 0)).toBe(1);
    expect(await inFirst.evaluate(() => (globalThis as { taps?: number }).taps ?? 0)).toBe(0);
    // The trace gets the screen the action left: the named window's.
    expect(traced.at(-1)?.location).toBe(second!.location);

    const field = await find('textbox', second!.id);
    await handle.perform!(field.ref, { kind: 'tap' }, call(second!.id));
    await handle.keyboard!.type({ text: 'hello', replace: false }, call(second!.id));
    await handle.keyboard!.press({ key: '!' }, call(second!.id));
    expect(await inSecond.evaluate(() => document.querySelector('input')!.value)).toBe('hello!');
    expect(await inFirst.evaluate(() => document.querySelector('input')!.value)).toBe('');

    expect((await handle.measureViewportIntersection!(field.ref, call(second!.id))).ratio).toBeGreaterThan(0);
    await handle.performAt!({ x: button.rect!.x + button.rect!.width / 2, y: button.rect!.y + button.rect!.height / 2 }, { kind: 'tap' }, call(second!.id));
    expect(await inSecond.evaluate(() => (globalThis as { taps?: number }).taps ?? 0)).toBe(2);

    // The root is every window's: its swipe scrolls the one the call names.
    await handle.perform!({ id: 'window', revision: '' }, { kind: 'swipe', direction: 'down' }, call(third!.id));
    await expect.poll(() => members(third!.id).evaluate(() => scrollY)).toBeGreaterThan(0);
    expect(await inFirst.evaluate(() => scrollY)).toBe(0);
    expect(await inSecond.evaluate(() => scrollY)).toBe(0);

    expect((await screens(3)).map(({ focused }) => focused)).toEqual([true, false, false]);
  });

  it('refuses a ref of one window in a call that names another', async () => {
    const { handle, call, screens, find, members } = await launchApp();
    const [first, second] = await screens(3);
    const button = await find('button', second!.id);
    await expect(handle.perform!(button.ref, { kind: 'tap' }, call(first!.id))).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/another window than the one the call names/) });
    await expect(handle.perform!(button.ref, { kind: 'tap' }, call(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(handle.measureViewportIntersection!(button.ref, call(first!.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
    // A drag from one window never drops in another.
    const source = await find('button', first!.id);
    await expect(handle.perform!(source.ref, { kind: 'dragTo', target: button.ref }, call(first!.id))).rejects.toMatchObject({ message: expect.stringMatching(/another window than the one the call names/) });
    expect(await members(second!.id).evaluate(() => (globalThis as { taps?: number }).taps ?? 0)).toBe(0);
  });

  it('fails a call that names a window that has closed, and never reads another in its place', async () => {
    const { handle, call, screens, find } = await launchApp();
    const [first, second] = await screens(3);
    const button = await find('button', second!.id);
    await handle.screens!.close({ id: second!.id }, call());
    await screens(2);
    const closed = call(second!.id);
    await expect(handle.locate!(role('heading'), closed)).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/has closed/) });
    await expect(handle.observe!({}, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.perform!(button.ref, { kind: 'tap' }, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.perform!({ id: 'window', revision: '' }, { kind: 'swipe', direction: 'down' }, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.performAt!({ x: 10, y: 10 }, { kind: 'tap' }, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.keyboard!.press({ key: 'a' }, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.back!(closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(handle.artifacts!.screenshot({}, closed)).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    // The first window closes while the third stays open: the name stays closed, and the shown window moves on.
    await handle.screens!.close({ id: first!.id }, call());
    const [left] = await screens(1);
    expect(left).toMatchObject({ title: 'Third', focused: true, first: false });
    await expect(handle.locate!(role('heading'), call(FIRST_SCREEN))).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' });
    expect((await find('heading')).name).toBe('Third');

    // With no window left none has closed under the name: it reads as an app with no window does, and the next window to open is first.
    await handle.screens!.close({ id: left!.id }, call());
    await screens(0);
    expect(await handle.observe!({}, call())).toMatchObject({ viewport: { width: 0, height: 0 } });
    expect(await handle.locate!(role('heading'), call(FIRST_SCREEN))).toEqual([]);
  });

  it('fails the read of a named window that closes while it is read, where a read that names none moves on', async () => {
    const directory = appDirectory();
    const windows = new Windows();
    const dialogs = new DialogRouter();
    const app = new AppProcess(resolveOptions({}), windows, dialogs);
    apps.push(app);
    const events: AppEvents = { log: () => undefined, navigated: () => undefined, versions: () => undefined };
    await app.launch({ executable: electronBinary(), projectRoot: directory, app: { appPath: '.' }, env: process.env, userDataDir: path.join(directory, 'data'), events }, { ...callOf(), timeoutMs: 20_000 });
    await expect.poll(() => windows.open().length, { timeout: 10_000 }).toBe(3);
    const [first, second, third] = windows.open();

    // A window that closes under its read: closed as the read asks for its DOM, so the read fails as a closed window's does.
    const devtools = new DevTools();
    const read = devtools.read.bind(devtools);
    let closing: PageTarget | undefined;
    devtools.read = async (page, ...rest) => {
      if (page === closing) {
        closing = undefined;
        await app.closeWindow(page);
      }
      return await read(page, ...rest);
    };
    const surface = new ElectronSurface(resolveOptions({}), { projectRoot: directory, app: { appPath: '.' }, executable: electronBinary(), env: {} });
    disposables.push(() => surface.dispose({ signal }));
    Object.assign(surface, { app, windowList: windows, dialogs, devtools });

    closing = second!.page;
    await expect(surface.locate(role('heading'), callOf(screenId(second!)))).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/has closed/) });
    // The read ends as its window goes, which can be before the close event arrives.
    await expect.poll(() => second!.page.isClosed()).toBe(true);

    // The shown window that closes under a read with no window named: the one shown in its place is read, as before.
    windows.activate(third!);
    closing = third!.page;
    const [heading] = await surface.locate(role('heading'), callOf());
    await expect.poll(() => third!.page.isClosed()).toBe(true);
    expect(heading?.name).toBe('First');
    expect(windows.current()).toBe(first);

    // The first window, named, with nothing left to read in its place.
    closing = first!.page;
    await expect(surface.observe({}, callOf(screenId(first!)))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('adds the window\'s URL and code in its page to each screen, for a background window too, and finds a CSS selector there', async () => {
    const { handle, call, screens, members } = await launchApp();
    const [first, second] = await screens(3);
    const inSecond = members(second!.id);
    expect(await inSecond.url()).toBe(second!.location);
    expect(await members(FIRST_SCREEN).url()).toBe(first!.location);
    expect(await inSecond.evaluate((suffix: string) => document.title + suffix, '!')).toBe('Second!');
    // A window's page, not the main process.
    expect(await inSecond.evaluate(() => typeof document)).toBe('object');
    // What `screen.locator('.note')` hands the engine.
    const [note] = await handle.locate!(selectorExpression('.note'), call(second!.id));
    await handle.perform!(note!.ref, { kind: 'fill', value: 'kept', sensitive: false }, call(second!.id));
    expect(await inSecond.evaluate(() => document.querySelector('input')!.value)).toBe('kept');
    expect(() => inSecond.locator(' ')).toThrow(/screen\.locator\(\) takes a CSS selector string/);
    await expect(inSecond.evaluate(() => { throw new Error('boom'); })).rejects.toMatchObject({ code: 'EVALUATE_FAILED', message: expect.stringMatching(/^screen\.evaluate: /) });

    await handle.screens!.close({ id: second!.id }, call());
    await screens(2);
    await expect(inSecond.url()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(inSecond.evaluate(() => 1)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect((await screens(2)).map(({ focused }) => focused)).toEqual([true, false]);
  });

  it('hands over a screenshot and a video as blobs, and removes the video file with the handle', async () => {
    const { handle, call, screens, members } = await launchApp();
    await screens(3);
    const shot = await handle.artifacts!.screenshot({}, call());
    expect(shot.type).toBe('image/png');
    // Match the window's content width (Windows subtracts frame chrome from BrowserWindow width).
    const contentWidth = await members(FIRST_SCREEN).evaluate(() => window.innerWidth);
    expect(decodeSync(Buffer.from(await shot.arrayBuffer())).width).toBe(contentWidth);

    await handle.artifacts!.startVideo!(call());
    await new Promise((resolve) => setTimeout(resolve, 500));
    const segments = await handle.artifacts!.stopVideo!(call());
    expect(segments).toEqual([{ data: expect.any(Blob), startedAt: expect.any(String) }]);
    const [segment] = segments;
    const video = segment !== undefined && 'data' in segment ? segment.data : undefined;
    expect(video?.type).toBe('video/webm');
    expect(video?.size).toBeGreaterThan(0);

    // The recording is the handle's file: gone once it is disposed, so the blob reads nothing.
    await handle.dispose({ signal });
    await expect(video!.arrayBuffer()).rejects.toThrow();
  });
});
