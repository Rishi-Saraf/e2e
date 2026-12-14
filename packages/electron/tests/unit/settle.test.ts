import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { Budget } from '../../src/budget.ts';
import type { DialogRouter } from '../../src/dialogs.ts';
import { electronHandle } from '../../src/engine.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { call, testSurface } from './helpers/surface.ts';

/** A dialog the app opens, as the engine's dialog handler hands it to the router. */
function openDialog(surface: ElectronSurface, message: string): void {
  (Reflect.get(surface, 'dialogs') as DialogRouter).dispatch({ type: 'confirm', message, answer: () => Promise.resolve() });
}

describe('a dialog nothing answered', () => {
  it('goes to onEvent as an error event at once, and fails no later call: core throws it from the next step', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onEvent: (event) => { if (event.type === 'error') errors.push(event.error); } });
    openDialog(surface, 'Sure?');
    await (Reflect.get(surface, 'dialogs') as DialogRouter).settled();
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) })]);
    // Registering a handler answers the next dialog.
    expect(() => surface.onDialog('accept')).not.toThrow();
    // The app is not running: a later call fails for that, not for the dialog.
    await expect(surface.pressKey('Enter', call())).rejects.toMatchObject({ message: expect.stringMatching(/the app is not running/) });
    await surface.flush(call());
    expect(errors).toHaveLength(1);
  });

  it('is waited for by flush, which never throws, even when its handler outlasts the call', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onEvent: (event) => { if (event.type === 'error') errors.push(event.error); } });
    surface.onDialog(() => new Promise<void>(() => undefined));
    openDialog(surface, 'Stuck?');
    await expect(surface.flush(call(50))).resolves.toBeUndefined();
    expect(errors).toEqual([]);
  });

  it("goes to the handle's own onEvent, which core holds for the handle's next step", async () => {
    const errors: unknown[] = [];
    const other: unknown[] = [];
    const surface = testSurface({ onEvent: (event) => { if (event.type === 'error') errors.push(event.error); } });
    testSurface({ onEvent: (event) => { if (event.type === 'error') other.push(event.error); } });
    openDialog(surface, 'Sure?');
    await electronHandle(surface).flush!(call());
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) })]);
    expect(other).toEqual([]);
  });
});

describe('app.open({ restart: true }) and context.storage.clear() in their time', () => {
  /** A surface whose app quits in `quitMs` and launches at once, recording the budget each launch got. */
  function surfaceWith(quitMs: number): { readonly surface: ElectronSurface; readonly quit: ReturnType<typeof vi.fn>; readonly budgets: Budget[]; readonly file: string } {
    const surface = testSurface();
    const file = path.join(surface.dataDirectory(), 'kept');
    writeFileSync(file, 'app data');
    const app = Reflect.get(surface, 'app') as { quit: unknown; launch: unknown };
    const quit = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, quitMs)));
    const budgets: Budget[] = [];
    app.quit = quit;
    app.launch = vi.fn((_setup: unknown, _operation: unknown, budget: Budget) => {
      budgets.push(budget);
      return Promise.resolve();
    });
    return { surface, quit, budgets, file };
  }

  const operation = (timeoutMs: number, signal = new AbortController().signal): EngineCall => call(timeoutMs, signal);

  it('quits nothing and deletes no app data for a call already cancelled', async () => {
    const { surface, quit, file } = surfaceWith(0);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(surface.reset(operation(1000, cancelled.signal))).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringMatching(/^context\.storage\.clear/) });
    await expect(surface.openApp({ restart: true }, operation(1000, cancelled.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(quit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it('deletes no app data when the quit took the rest of storage.clear\'s time', async () => {
    const { surface, file } = surfaceWith(400);
    await expect(surface.reset(operation(300))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/^context\.storage\.clear/) });
    expect(existsSync(file)).toBe(true);
  });

  it('quits nothing for a call whose budget already ran out, and says so as a timeout', async () => {
    const { surface, quit, file } = surfaceWith(0);
    const spent = new AbortController();
    spent.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false }));
    await expect(surface.reset(operation(1000, spent.signal))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(quit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it('launches with no quit first, and quits on close() so the next launch starts fresh', async () => {
    const { surface, quit, budgets } = surfaceWith(0);
    await surface.openApp(undefined, operation(1000));
    expect(budgets).toHaveLength(1);
    expect(quit).not.toHaveBeenCalled();
    await surface.closeApp(operation(1000));
    expect(quit).toHaveBeenCalledTimes(1);
    await surface.openApp(undefined, operation(1000));
    expect(budgets).toHaveLength(2);
  });

  it('gives the launch after a restart\'s quit what the quit left of the time, not all of it', async () => {
    const { surface, budgets } = surfaceWith(200);
    await surface.openApp({ restart: true }, operation(1000));
    expect(budgets).toHaveLength(1);
    expect(budgets[0]!.deadline.remaining()).toBeLessThan(850);
  });

  it('leaves the app data of a disposed handle deleted', async () => {
    const { surface } = surfaceWith(0);
    const directory = surface.dataDirectory();
    await surface.dispose({ signal: new AbortController().signal });
    await expect(surface.reset(operation(1000))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(existsSync(directory)).toBe(false);
  });

  it('leaves the app data deleted when storage.clear waited behind the dispose\'s quit', async () => {
    const { surface, quit } = surfaceWith(0);
    const directory = surface.dataDirectory();
    let releaseQuit!: () => void;
    const quitHeld = new Promise<void>((resolve) => { releaseQuit = resolve; });
    let quitStarted!: () => void;
    const started = new Promise<void>((resolve) => { quitStarted = resolve; });
    quit.mockImplementationOnce(() => {
      quitStarted();
      return quitHeld;
    });
    const disposing = surface.dispose({ signal: new AbortController().signal });
    await started;
    let settled = false;
    const resetting = surface.reset(operation(1000)).finally(() => { settled = true; });
    resetting.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
    releaseQuit();
    await expect(resetting).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
    expect(existsSync(directory)).toBe(false);
  });
});
