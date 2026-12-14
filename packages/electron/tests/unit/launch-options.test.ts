import type { Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { AppProcess, LaunchExtra, LaunchSetup } from '../../src/app-process.ts';
import { electronExtension } from '../../src/electron.ts';
import { createKeyboard } from '../../src/input-members.ts';
import { createScreenMembers } from '../../src/screen-members.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSurface } from './helpers/surface.ts';
import { testSteps } from './helpers/steps.ts';

/** A surface whose app launches nothing, recording what each launch was given on top of the target's, and running from a launch until a quit. */
function launching(): { readonly surface: ElectronSurface; readonly extras: (LaunchExtra | undefined)[] } {
  const surface = testSurface();
  const app = Reflect.get(surface, 'app') as AppProcess;
  const extras: (LaunchExtra | undefined)[] = [];
  let running = false;
  vi.spyOn(app, 'running', 'get').mockImplementation(() => running);
  vi.spyOn(app, 'quit').mockImplementation(async () => void (running = false));
  vi.spyOn(app, 'launch').mockImplementation(async (setup: LaunchSetup) => {
    extras.push(setup.extra);
    running = true;
  });
  return { surface, extras };
}

describe('launch options', () => {
  const call = { signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' } as const;
  it('opens once, keeps a running app as it is, refuses new options until close() or restart, and relaunches on restart', async () => {
    const { surface, extras } = launching();
    const extension = electronExtension(surface, testSteps(5_000));
    const context = extension.context as unknown as { close?: unknown; launch?: unknown };
    expect(context.close).toBeUndefined();
    expect(context.launch).toBeUndefined();
    await surface.openApp({ env: { FOO: 'bar' } }, call);
    await surface.openApp(undefined, call);
    expect(extras).toHaveLength(1);
    await expect(surface.openApp({ env: { FOO: 'baz' } }, call)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('the app is already running; pass { restart: true } or call app.close() first'),
    });
    await surface.openApp({ restart: true, env: { FOO: 'baz' } }, call);
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'baz' }]);
    await surface.closeApp({ signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' });
    await surface.openApp(undefined, call);
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'baz' }, {}]);
    await surface.closeApp({ signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' });
    await surface.openApp({ env: {} }, call);
    expect(extras.at(-1)?.env).toEqual({});
  });

  it('restarts with the target defaults after a one-shot override', async () => {
    const { surface, extras } = launching();
    await surface.openApp({ env: { FOO: 'bar' } }, call);
    await surface.openApp({ restart: true }, call);
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, {}]);
  });

  it('names the call in what it refuses', async () => {
    const { surface } = launching();
    await expect(surface.openApp({ bogus: true }, call)).rejects.toThrow(/app\.open\(\) options/);
  });

  it('rejects invalid download triggers, URLs and key names before input', async () => {
    const surface = testSurface();
    const step = testSteps(5_000);
    const extension = electronExtension(surface, step);
    await expect(extension.context!.waitForDownload(42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const screen = createScreenMembers(surface, {} as Screen, step);
    const typo = { timeoutMs: 5 } as never;
    await expect(extension.context!.waitForDownload(async () => {}, typo)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(extension.app!.menu.click(['File'], typo)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.reload(typo)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.waitForURL('relative/path')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(createKeyboard(surface, step).press('Shift+Nope')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});
