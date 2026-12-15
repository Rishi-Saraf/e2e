import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { AppProcess } from '../../src/app-process.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSurface } from './helpers/surface.ts';

const never = new Promise<never>(() => undefined);

/** An app that answers no quit and never exits: only a kill ends it. */
function stuckApp(): { readonly killNow: ReturnType<typeof vi.fn>; readonly evaluate: ReturnType<typeof vi.fn> } {
  const killNow = vi.fn();
  const evaluate = vi.fn(() => never);
  return { killNow, evaluate };
}

/** A surface running `app`, as a launch would have left it. */
function runningSurface(app: ReturnType<typeof stuckApp>): { readonly surface: ElectronSurface; readonly process: AppProcess } {
  const surface = testSurface();
  const process = Reflect.get(surface, 'app') as AppProcess;
  Object.assign(process, {
    app: {
      main: Promise.resolve({ evaluate: app.evaluate }),
      process: { ended: undefined, exited: never, killNow: app.killNow, browser: { root: { send: () => never } } },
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
    expect(existsSync(directory)).toBe(false);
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
    expect(existsSync(directory)).toBe(false);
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
});
