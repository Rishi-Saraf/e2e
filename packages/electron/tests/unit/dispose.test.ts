import { existsSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISCARD_CLOSE_MS, type AppProcess } from '../../src/app-process.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSurface } from './helpers/surface.ts';

const removal = vi.hoisted(() => ({ stuck: false, locked: false, failed: 0 }));

/** A removal of locked files: it fails once its retries, which take this long, run out. */
const LOCKED_RETRIES_MS = 300;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rm = async (...args: Parameters<typeof actual.rm>): Promise<void> => {
    if (removal.stuck) return new Promise<never>(() => undefined);
    if (removal.locked) {
      await new Promise((resolve) => setTimeout(resolve, LOCKED_RETRIES_MS));
      removal.failed += 1;
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return actual.rm(...args);
  };
  return { ...actual, rm };
});

afterEach(() => {
  removal.stuck = false;
  removal.locked = false;
  removal.failed = 0;
});

const never = new Promise<never>(() => undefined);

/** An app that answers no quit and never exits: only a kill ends it. */
function stuckApp(): { readonly killNow: ReturnType<typeof vi.fn>; readonly evaluate: ReturnType<typeof vi.fn> } {
  const killNow = vi.fn();
  const evaluate = vi.fn(() => never);
  return { killNow, evaluate };
}

/** A surface running `app`, as a launch would have left it, whose process exits when `exited` settles. */
function runningSurface(
  app: ReturnType<typeof stuckApp>,
  released?: () => void,
  exited: Promise<unknown> = never,
): { readonly surface: ElectronSurface; readonly process: AppProcess } {
  const surface = testSurface(released === undefined ? {} : { released });
  const process = Reflect.get(surface, 'app') as AppProcess;
  Object.assign(process, {
    app: {
      main: Promise.resolve({ evaluate: app.evaluate }),
      process: { ended: undefined, exited, gone: exited, killNow: app.killNow, browser: { root: { send: () => never } } },
    },
  });
  return { surface, process };
}

/** How long `work` took to settle, in ms. */
async function timed(work: Promise<unknown>): Promise<number> {
  const startedMs = Date.now();
  await work;
  return Date.now() - startedMs;
}

describe('dispose within its time', () => {
  it('kills an app that ignores the quit once timeoutMs runs out, short of the quit\'s own grace', async () => {
    const app = stuckApp();
    const { surface } = runningSurface(app);
    const directory = surface.dataDirectory();
    const tookMs = await timed(surface.dispose({ signal: new AbortController().signal, timeoutMs: 200 }));
    expect(tookMs).toBeLessThan(800);
    expect(app.evaluate).toHaveBeenCalled();
    expect(app.killNow).toHaveBeenCalled();
    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  });

  it('kills the app at once, asking no quit, for an aborted signal', async () => {
    const app = stuckApp();
    const { surface } = runningSurface(app);
    const aborted = new AbortController();
    aborted.abort();
    const tookMs = await timed(surface.dispose({ signal: aborted.signal, timeoutMs: 30_000 }));
    expect(tookMs).toBeLessThan(500);
    expect(app.evaluate).not.toHaveBeenCalled();
    expect(app.killNow).toHaveBeenCalled();
  });

  it('kills the app when another operation holds the lifecycle queue past timeoutMs', async () => {
    const app = stuckApp();
    const { surface, process } = runningSurface(app);
    void process.lifecycle.run(() => never);
    const directory = surface.dataDirectory();
    const tookMs = await timed(surface.dispose({ signal: new AbortController().signal, timeoutMs: 200 }));
    expect(tookMs).toBeLessThan(800);
    expect(app.killNow).toHaveBeenCalled();
    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  });

  it('stops waiting for a recording that never finishes discarding once the signal aborts', async () => {
    const app = stuckApp();
    const { surface } = runningSurface(app);
    Reflect.set(surface, 'recorder', { abandon: () => never });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const tookMs = await timed(surface.dispose({ signal: controller.signal }));
    expect(tookMs).toBeLessThan(800);
    expect(app.killNow).toHaveBeenCalled();
  });

  it.each([200.5, Number.POSITIVE_INFINITY, Number.NaN, 2 ** 31])('cleans up and releases the handle for a timeoutMs of %d', async (timeoutMs) => {
    const app = stuckApp();
    const released = vi.fn();
    const { surface } = runningSurface(app, released);
    const directory = surface.dataDirectory();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    await expect(surface.dispose({ signal: controller.signal, timeoutMs })).resolves.toBeUndefined();
    expect(app.killNow).toHaveBeenCalled();
    expect(released).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  });

  it('waits for the handle\'s files no longer than timeoutMs leaves', async () => {
    removal.stuck = true;
    const released = vi.fn();
    const surface = testSurface({ released });
    const directory = surface.dataDirectory();
    const tookMs = await timed(surface.dispose({ signal: new AbortController().signal, timeoutMs: 200 }));
    rmSync(directory, { recursive: true, force: true });
    expect(tookMs).toBeGreaterThanOrEqual(150);
    expect(tookMs).toBeLessThan(800);
    expect(released).toHaveBeenCalledOnce();
  });

  it('removes the files a killed app held locked past the removal\'s retries once it exits, after dispose returned', async () => {
    removal.locked = true;
    const app = stuckApp();
    let exit = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    // The kill takes longer than the removal's retries, and the files stay locked until the app exits.
    app.killNow.mockImplementation(() => {
      setTimeout(() => {
        removal.locked = false;
        exit();
      }, LOCKED_RETRIES_MS * 2);
    });
    const { surface } = runningSurface(app, undefined, exited);
    const directory = surface.dataDirectory();
    const tookMs = await timed(surface.dispose({ signal: new AbortController().signal, timeoutMs: 100 }));
    expect(tookMs).toBeLessThan(LOCKED_RETRIES_MS);
    expect(app.killNow).toHaveBeenCalled();
    await vi.waitFor(() => expect(removal.failed).toBe(1));
    expect(existsSync(directory)).toBe(true);
    await vi.waitFor(() => expect(existsSync(directory)).toBe(false), { timeout: LOCKED_RETRIES_MS * 4 });
    expect(removal.failed).toBe(1);
  });

  it('waits for a killed app to exit before it removes the files it held, though the quit\'s grace is the whole timeoutMs', async () => {
    removal.locked = true;
    const app = stuckApp();
    let exit = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    // Windows: the files stay locked until taskkill has ended every process of the app, which takes a while.
    app.killNow.mockImplementation(() => {
      setTimeout(() => {
        removal.locked = false;
        exit();
      }, LOCKED_RETRIES_MS);
    });
    const { surface } = runningSurface(app, undefined, exited);
    const directory = surface.dataDirectory();
    await surface.dispose({ signal: new AbortController().signal, timeoutMs: DISCARD_CLOSE_MS });
    expect(app.killNow).toHaveBeenCalled();
    expect(removal.failed).toBe(0);
    expect(existsSync(directory)).toBe(false);
  });

  it('waits for an app that quit on its own to be gone before it removes the files its helpers held', async () => {
    removal.locked = true;
    let exit = (): void => undefined;
    const exited = new Promise<{ code: number; signal: null }>((resolve) => {
      exit = () => resolve({ code: 0, signal: null });
    });
    let leave = (): void => undefined;
    const gone = new Promise<void>((resolve) => {
      leave = resolve;
    });
    const surface = testSurface();
    const process = Reflect.get(surface, 'app') as AppProcess;
    const app = {
      main: Promise.resolve(undefined),
      pages: new Map(),
      process: { exited, gone, killNow: vi.fn(), browser: { root: { on: () => undefined, send: () => never } } },
    };
    Object.assign(process, { app });
    const watch = Reflect.get(process, 'watch') as (app: unknown, events: unknown) => unknown;
    watch.call(process, app, { log: () => undefined, navigated: () => undefined, versions: () => undefined });
    // Windows: the main process exited, and its helpers hold the files a while longer.
    exit();
    await vi.waitFor(() => expect(process.running).toBe(false));
    setTimeout(() => {
      removal.locked = false;
      leave();
    }, LOCKED_RETRIES_MS / 2);
    const directory = surface.dataDirectory();
    await surface.dispose({ signal: new AbortController().signal, timeoutMs: DISCARD_CLOSE_MS });
    expect(removal.failed).toBe(0);
    expect(existsSync(directory)).toBe(false);
  });

  it('waits for the handle\'s files to be removed while time is left', async () => {
    const surface = testSurface();
    const directory = surface.dataDirectory();
    await surface.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    expect(existsSync(directory)).toBe(false);
  });
});

describe('quit within its time', () => {
  it('leaves part of a budget its grace would take whole for the kill, and returns once the app is gone', async () => {
    const app = stuckApp();
    let exitedAtMs: number | undefined;
    let exit = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = () => {
        exitedAtMs = Date.now();
        resolve();
      };
    });
    app.killNow.mockImplementation(() => void setTimeout(() => exit(), 200));
    const { process } = runningSurface(app, undefined, exited);
    const startedMs = Date.now();
    await process.quit({ timeoutMs: 1_000 }, 1_000);
    expect(app.killNow).toHaveBeenCalled();
    expect(exitedAtMs).toBeDefined();
    expect(exitedAtMs! - startedMs).toBeLessThan(1_000);
    expect(Date.now()).toBeGreaterThanOrEqual(exitedAtMs!);
  });

  it('returns when its budget runs out, and leaves the app it killed for the next quit to wait for', async () => {
    const app = stuckApp();
    const { process } = runningSurface(app);
    const tookMs = await timed(process.quit({ timeoutMs: 300 }, 1_000));
    expect(app.killNow).toHaveBeenCalled();
    expect(tookMs).toBeLessThan(800);
    expect(Reflect.get(process, 'exiting')).toBeDefined();
  });

  it('leaves the app it waits for to be gone to a kill meanwhile', async () => {
    const surface = testSurface();
    const process = Reflect.get(surface, 'app') as AppProcess;
    let leave = (): void => undefined;
    Reflect.set(process, 'exiting', new Promise<void>((resolve) => {
      leave = resolve;
    }));
    const quit = process.quit({ timeoutMs: 5_000 }, 1_000);
    let killed = false;
    const kill = process.kill().then(() => {
      killed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(killed).toBe(false);
    leave();
    await Promise.all([quit, kill]);
    expect(killed).toBe(true);
  });
});
