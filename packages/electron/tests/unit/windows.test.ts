import { EventEmitter } from 'node:events';
import { FIRST_SCREEN, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { createKeyboard } from '../../src/input-members.ts';
import type { PageTarget } from '../../src/page.ts';
import { inDocument } from '../../src/locate.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { closedScreen, nodeId, screenId, Windows, type AppWindow } from '../../src/windows.ts';
import { testSteps } from './helpers/steps.ts';
import { call as surfaceCall, testSurface } from './helpers/surface.ts';

/** The part of a page target the registry reads: its URL, whether it closed, and its close event. */
class FakePage extends EventEmitter {
  private closed = false;
  readonly address: string;
  generation = 0;
  constructor(address = 'file:///app/index.html') {
    super();
    this.address = address;
  }

  url(): string {
    return this.address;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

function open(windows: Windows, address?: string): { readonly page: FakePage; readonly serial: number } {
  const page = new FakePage(address);
  const window = windows.add(page as unknown as PageTarget);
  if (window === undefined) throw new Error('the page was not registered');
  return { page, serial: window.serial };
}

describe('Windows', () => {
  it('lists no window that closed while the titles were read, and says which is first after the wait', async () => {
    const windows = new Windows();
    const main = open(windows);
    const popup = open(windows);
    const listing = windows.screens(async (window) => {
      // The popup closes while the main window's renderer is still answering.
      if (window.serial === main.serial) popup.page.close();
      return `window ${window.serial}`;
    });
    expect(await listing).toEqual({ screens: [{ id: String(main.serial), title: `window ${main.serial}`, location: 'file:///app/index.html' }], primaryId: String(main.serial), activeId: String(main.serial) });

    const next = open(windows);
    const closing = windows.screens(async (window) => {
      if (window.serial === next.serial) main.page.close();
      return '';
    });
    expect(await closing).toMatchObject({ screens: [{ id: String(next.serial) }], activeId: String(next.serial), primaryId: undefined });
  });

  it('shows the first window the app opened, and one a later window does not take over', () => {
    const windows = new Windows();
    const first = open(windows);
    open(windows);
    expect(windows.current()?.serial).toBe(first.serial);
    expect(windows.open()).toHaveLength(2);
  });

  it('registers a page once, and never a closed one', () => {
    const windows = new Windows();
    const { page } = open(windows);
    expect(windows.add(page as unknown as PageTarget)).toBeUndefined();
    const closed = new FakePage();
    closed.close();
    expect(windows.add(closed as unknown as PageTarget)).toBeUndefined();
  });

  it('goes back to the window shown before when the shown one closes, else to the newest', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const third = open(windows);
    windows.show(2);
    windows.show(1);
    second.page.close();
    expect(windows.current()?.serial).toBe(third.serial);
    third.page.close();
    expect(windows.current()?.serial).toBe(first.serial);
    first.page.close();
    expect(windows.current()).toBeUndefined();
    expect(() => windows.require()).toThrow(/no open window/);
  });

  it('leaves an inspector the app opened out of its windows', () => {
    const windows = new Windows();
    open(windows);
    open(windows, 'devtools://devtools/bundled/devtools_app.html');
    expect(windows.open()).toHaveLength(1);
  });

  it('binds a ref to the shown window only when the call names none, so a node of another window is stale', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const shown = windows.current()!;
    expect(windows.bind({ id: nodeId(shown, 0, 'n42'), revision: '' })).toEqual({ window: shown, node: 'n42' });
    expect(() => windows.bind({ id: `${second.serial}.0.n42`, revision: '' })).toThrow(/not shown now/);
    expect(() => windows.bind({ id: 'window', revision: '' })).toThrow(/not a node of this app/);
    expect(first.serial).not.toBe(second.serial);
  });

  it('binds a ref to the window the call names, shown or not, and refuses a ref of another window', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const [shown, background] = windows.open();
    const inBackground = { id: nodeId(background!, 0, 'n42'), revision: '' };
    expect(windows.bind(inBackground, screenId(background!))).toEqual({ window: background, node: 'n42' });
    expect(windows.current()).toBe(shown);
    expect(() => windows.bind(inBackground, screenId(shown!))).toThrow(expect.objectContaining({ code: 'NODE_STALE', message: expect.stringMatching(/another window than the one the call names/) }));
    expect(() => windows.bind(inBackground, FIRST_SCREEN)).toThrow(/another window than the one the call names/);
    expect(() => windows.bind({ id: nodeId(shown!, 0, 'n7'), revision: '' }, screenId(background!))).toThrow(/another window than the one the call names/);
    // The first window stays the one FIRST_SCREEN binds in once another is shown.
    windows.show(1);
    expect(windows.bind({ id: nodeId(shown!, 0, 'n7'), revision: '' }, FIRST_SCREEN)).toEqual({ window: shown, node: 'n7' });
    second.page.close();
    expect(() => windows.bind(inBackground, String(second.serial))).toThrow(expect.objectContaining({ code: 'ACTION_FAILED' }));
    expect(first.serial).not.toBe(second.serial);
  });

  it('resolves a call to the window its screen names for as long as it is open, and never another in its place', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const id = String(second.serial);
    expect(windows.resolve(id)).toMatchObject({ kind: 'window', window: { serial: second.serial } });
    // Naming a window never shows it.
    expect(windows.current()?.serial).toBe(first.serial);
    second.page.close();
    expect(windows.resolve(id)).toEqual({ kind: 'closed', screen: id });
    expect(windows.resolve('99')).toEqual({ kind: 'closed', screen: '99' });
    // A window opened later gets an id of its own, never the closed one's.
    expect(open(windows).serial).not.toBe(second.serial);
    expect(windows.resolve(undefined)).toMatchObject({ kind: 'window', window: { serial: first.serial } });
  });

  it('keeps the first window first whichever is shown, closed once it closes, until a window opens with none open', () => {
    const windows = new Windows();
    expect(windows.resolve(FIRST_SCREEN)).toEqual({ kind: 'none' });
    expect(windows.resolve(undefined)).toEqual({ kind: 'none' });
    // A window named by id was open once: with none open it has closed.
    expect(windows.resolve('1')).toEqual({ kind: 'closed', screen: '1' });
    const first = open(windows);
    const second = open(windows);
    windows.show(1);
    expect(windows.current()?.serial).toBe(second.serial);
    expect(windows.first()?.serial).toBe(first.serial);
    expect(windows.resolve(FIRST_SCREEN)).toMatchObject({ kind: 'window', window: { serial: first.serial } });
    first.page.close();
    expect(windows.first()).toBeUndefined();
    expect(windows.resolve(FIRST_SCREEN)).toEqual({ kind: 'closed', screen: FIRST_SCREEN });
    expect(closedScreen(FIRST_SCREEN)).toMatchObject({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' });
    // A window that opens beside another does not become first.
    const third = open(windows);
    expect(windows.resolve(FIRST_SCREEN)).toEqual({ kind: 'closed', screen: FIRST_SCREEN });
    second.page.close();
    third.page.close();
    // No window is open: none has closed under the name, and the next to open takes it.
    expect(windows.resolve(FIRST_SCREEN)).toEqual({ kind: 'none' });
    const fourth = open(windows);
    expect(windows.resolve(FIRST_SCREEN)).toMatchObject({ kind: 'window', window: { serial: fourth.serial } });
  });

  it('takes the window a launch ended on as the first, and forgets it when the app quits', () => {
    const windows = new Windows();
    open(windows);
    const loaded = open(windows);
    windows.startOn(windows.show(1));
    expect(windows.first()?.serial).toBe(loaded.serial);
    windows.clear();
    expect(windows.first()).toBeUndefined();
    expect(windows.resolve(FIRST_SCREEN)).toEqual({ kind: 'none' });
    const next = open(windows);
    expect(windows.first()?.serial).toBe(next.serial);
  });

  it('still names the first window first after the app quits, until a window of the next launch takes its place', () => {
    const windows = new Windows();
    const page = new FakePage();
    const first = windows.add(page as unknown as PageTarget);
    if (first === undefined) throw new Error('the page was not registered');

    windows.clear();
    page.close();

    expect(windows.isFirst(first)).toBe(true);

    const next = windows.add(new FakePage() as unknown as PageTarget);
    if (next === undefined) throw new Error('the page was not registered');

    expect(windows.isFirst(next)).toBe(true);
    expect(windows.isFirst(first)).toBe(false);
  });

  it('refuses a ref from a document the window has left, whose node numbers the next document reuses', () => {
    const windows = new Windows();
    const { page } = open(windows);
    const shown = windows.current()!;
    const before = nodeId(shown, page.generation, 'n7');
    page.generation += 1;
    expect(() => windows.bind({ id: before, revision: '' })).toThrow(/a document the window no longer shows/);
    expect(windows.bind({ id: nodeId(shown, page.generation, 'n7'), revision: '' })).toEqual({ window: shown, node: 'n7' });
  });

  it('keeps a crashed window marked until it loads again, and forgets everything when the app quits', () => {
    const windows = new Windows();
    const { page } = open(windows);
    const shown = windows.current()!;
    windows.markCrashed(page as unknown as PageTarget);
    expect(windows.isCrashed(shown)).toBe(true);
    windows.markLoaded(page as unknown as PageTarget);
    expect(windows.isCrashed(shown)).toBe(false);
    windows.clear();
    expect(windows.open()).toEqual([]);
    expect(windows.current()).toBeUndefined();
  });
});

describe('inDocument', () => {
  const windowAt = (page: { generation: number }): AppWindow => ({ page, serial: 1 }) as unknown as AppWindow;

  it('answers a read the document stayed under, and passes on its own failure', async () => {
    const page = { generation: 3 };
    expect(await inDocument(windowAt(page), 3, () => Promise.resolve('read'))).toBe('read');
    await expect(inDocument(windowAt(page), 3, () => Promise.reject(new Error('its own')))).rejects.toThrow('its own');
  });

  it('makes a read stale when the document changed under it, whether it answered or failed', async () => {
    const page = { generation: 3 };
    const navigate = <T>(outcome: () => Promise<T>) => (): Promise<T> => {
      page.generation += 1;
      return outcome();
    };
    await expect(inDocument(windowAt(page), 3, navigate(() => Promise.resolve('mixed')))).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(inDocument(windowAt(page), 4, navigate(() => Promise.reject(new Error('Cannot find context with specified id'))))).rejects.toMatchObject({ code: 'NODE_STALE' });
  });
});

describe('screen.keyboard.type', () => {
  it('takes the test timeout when it is paced, else the action timeout', async () => {
    const budgets: number[] = [];
    const surface = {
      input: (_api: string, _act: unknown, call: EngineCall) => {
        budgets.push(call.timeoutMs);
        return Promise.resolve();
      },
    } as unknown as ElectronSurface;
    const keyboard = createKeyboard(surface, testSteps(5_000, { testMs: 60_000, screenId: FIRST_SCREEN }));
    await keyboard.type('héllo', { delay: 100 });
    await keyboard.type('héllo');
    await keyboard.type('héllo', { delay: 0 });
    expect(budgets).toEqual([60_000, 5_000, 5_000]);
  });
});

describe('ElectronSurface.activateWindow', () => {
  it('calls app.focusApp only when foreground is requested, propagates foreground failures, and honors cancellation', async () => {
    const surface = testSurface();
    const focusApp = vi.fn(async (_page: PageTarget, _budget: unknown) => undefined);
    const bringToFront = vi.fn(async () => undefined);
    const page = Object.assign(new FakePage(), { bringToFront, targetId: 't-1' }) as unknown as PageTarget;
    const window = (surface as unknown as { windowList: Windows }).windowList.add(page)!;
    const app = (surface as unknown as { app: { focusApp: typeof focusApp; app: { main: Promise<unknown> } | undefined } }).app;
    const realFocusApp = app.focusApp.bind(app);
    app.focusApp = focusApp;

    await surface.activateWindow(window, surfaceCall());
    expect(focusApp).not.toHaveBeenCalled();
    expect(bringToFront).toHaveBeenCalledTimes(1);

    await surface.activateWindow(window, surfaceCall(), { foreground: true });
    expect(focusApp).toHaveBeenCalledTimes(1);
    expect(focusApp.mock.calls[0]![0]).toBe(page);
    expect(bringToFront).toHaveBeenCalledTimes(2);

    // Foreground focus failures are not swallowed.
    bringToFront.mockRejectedValueOnce(new Error('cdp bringToFront failed'));
    await expect(surface.activateWindow(window, surfaceCall(), { foreground: true })).rejects.toThrow(/cdp bringToFront failed/);

    // Without a main-process inspector, foreground focus fails with UNSUPPORTED_CAPABILITY.
    app.focusApp = realFocusApp;
    try {
      app.app = { main: Promise.resolve(undefined) };
      await expect(surface.activateWindow(window, surfaceCall(), { foreground: true })).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
      });

      // Cancellation while awaiting the inspector never dispatches main.evaluate.
      let resolveMain!: (value: unknown) => void;
      const evaluate = vi.fn(async () => undefined);
      app.app = { main: new Promise((resolve) => { resolveMain = resolve; }) };
      const cancel = new AbortController();
      const pending = surface.activateWindow(window, surfaceCall(1_000, cancel.signal), { foreground: true });
      cancel.abort();
      resolveMain({ evaluate });
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      await Promise.resolve();
      expect(evaluate).not.toHaveBeenCalled();
    } finally {
      app.app = undefined;
    }
  });
});

