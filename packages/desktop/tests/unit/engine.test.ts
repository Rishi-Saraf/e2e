import { decodeSync } from '@swc/anyfiles-image';
import { EngineError, type EngineCall, type EngineEvent, type EngineStepFactory, type EngineStepOptions, type EngineWorker, type Screen } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineDesktop, desktop } from '../../src/engine.ts';
import type { DesktopExtension } from '../../src/fixtures.ts';
import { resolveOptions } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { fakeDriver, killSpawned, snapshotAnswer, type Answer, type FakeDriver } from '../helpers/fake-driver.ts';

const signal = new AbortController().signal;
const workers: EngineWorker<DesktopExtension>[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose({ signal }).catch(() => undefined);
  killSpawned();
});

const call = (extra: Partial<EngineCall> = {}): EngineCall => ({ signal, timeoutMs: 10_000, origin: 'test', ...extra });

/** A step builder that records nothing and runs each call on the test's own budget. */
const steps: EngineStepFactory = <Args extends unknown[], Result>(_options: EngineStepOptions<Args>, run: (step: EngineCall, ...args: Args) => Promise<Result>) =>
  (...args: Args): Promise<Result> => run(call(), ...args);

/** A desktop engine on the scripted driver, its one worker started for the sign-in form. */
async function started(fake: FakeDriver = fakeDriver({ snapshot: [snapshotAnswer('macos/sign-in-form')] }), options: Parameters<typeof resolveOptions>[0] = {}) {
  const engine = defineDesktop(resolveOptions({ settle: false, ...options }), 'macos', () => fake);
  const notices: string[] = [];
  const worker = await engine.start({ app: { declared: { bundleId: 'dev.e2e.spike.form' } }, projectRoot: process.cwd(), headed: false, signal, onEvent: (event) => notices.push(event.message) });
  workers.push(worker);
  return { engine, worker, fake, notices };
}

describe('desktop()', () => {
  it('offers keys without physicalInput, and the pointer-only actions with physicalInput alone', async () => {
    const plainWorker = (await started()).worker;
    const plain = await plainWorker.open({ signal });
    expect(plain.actions?.kinds).not.toContain('doubleTap');
    expect(plain.actions?.kinds).not.toContain('hover');
    // A key goes into the app's own event queue, which reaches its key window while it stays in the background.
    expect(plain.actions?.kinds).toContain('press');
    expect(plain.keyboard).toBeDefined();
    expect(plain.pointerActions).toBeUndefined();
    expect(plain.performAt).toBeUndefined();
    await plain.dispose({ signal });
    const physicalWorker = (await started(undefined, { physicalInput: true })).worker;
    const physical = await physicalWorker.open({ signal });
    expect(physical.actions?.kinds).toEqual(expect.arrayContaining(['doubleTap', 'hover', 'press']));
    expect(physical.pointerActions?.kinds).toEqual(expect.arrayContaining(['tap', 'doubleTap', 'secondaryTap', 'hover']));
    expect(physical.keyboard).toBeDefined();
    await physical.dispose({ signal });
  });

  it('refuses options it does not take', () => {
    expect(() => resolveOptions({ settle: 1.5 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // The agent-desktop executable is gone: a config that still names one fails to load, rather than run on something else.
    expect(() => resolveOptions({ binary: '/usr/local/bin/agent-desktop' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ snapshot: 'all' as never })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ bogus: 1 } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ attach: 'yes' as unknown as boolean })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(resolveOptions({ settle: false })).toMatchObject({ settleMs: 0, physicalInput: false, interactiveOnly: false, attach: false });
    expect(resolveOptions({ attach: true })).toMatchObject({ attach: true });
    expect(resolveOptions({})).toMatchObject({ maxDepth: 24 });
    expect(resolveOptions({ maxDepth: 50 })).toMatchObject({ maxDepth: 50 });
    for (const maxDepth of [0, 51, 2.5]) expect(() => resolveOptions({ maxDepth })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions(null as unknown as undefined)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('refuses an app it cannot launch, and names the app it binds saved sessions to', () => {
    const engine = desktop();
    const check = (app: Record<string, unknown>, fileApp = false) => () => engine.validate?.(app, fileApp ? { fileApp } : {});
    expect(check({ url: 'http://localhost:3000' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ url: 'file:///tmp/index.html' }, true)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/names a file/) }));
    expect(check({})).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 42 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', permissions: { camera: 'grant' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: { '-e2e': true } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: { e2e: true } })()).toEqual({ appIdentity: 'com.example.app' });
    expect(check({ appPath: 'build/App.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ appPath: 'build/App.app' })()).toEqual({ appIdentity: 'build/App.app' });
    // A config loads on any OS, so a Windows build passes here too; start refuses the other OS's.
    expect(check({ appPath: 'build\\App.exe' })).not.toThrow();
    expect(check({ appPath: 'build/APP.EXE' })).not.toThrow();
    expect(check({ appPath: 'build/App.exe.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // The engine owns every field core does not read: a misspelling fails, naming the field it meant.
    expect(check({ bundleId: 'com.example.app', bundleID: 'com.example.app' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/unknown key "bundleID"/) }));
    expect(check({ bundleId: 'com.example.app', linkBase: 'example://' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/opens no links/) }));
    expect(check({ bundleId: 'com.example.app', launchArguments: 'yes' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: ['--profile', 'test'], identity: 'mac-app', environment: 'test' })()).toEqual({ appIdentity: 'com.example.app' });
  });

  it('labels its platform with the OS the config loads on', async () => {
    await onPlatform('darwin', async () => expect(desktop().platform).toBe('macos'));
    await onPlatform('win32', async () => expect(desktop().platform).toBe('windows'));
  });

  it("gives the app's quit the budget core gave the worker's dispose", async () => {
    const { worker } = await started();
    const dispose = vi.spyOn(DesktopSurface.prototype, 'dispose');
    try {
      await worker.dispose({ signal, timeoutMs: 1_234 });
      expect(dispose).toHaveBeenCalledWith(signal, 1_234);
    } finally {
      dispose.mockRestore();
    }
  });

  it('refuses an open once its dispose began, so no context drives the app it quits', async () => {
    const { worker } = await started();
    const disposing = worker.dispose({ signal });
    await expect(worker.open({ signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
  });

  it('prepares one worker, and loads the driver before any starts', async () => {
    let loads = 0;
    const engine = defineDesktop(resolveOptions({}), 'macos', () => {
      loads += 1;
      return fakeDriver();
    });
    await expect(engine.prepare?.({ runId: 'run', targetName: 'mac', app: { declared: { bundleId: 'com.example.app' } }, projectRoot: process.cwd(), headed: false, maxWorkers: 4, signal, onEvent: () => undefined })).resolves.toEqual({ workers: [{}] });
    expect(loads).toBe(1);
  });

  it.each(['linux', 'freebsd'] as const)('loads on %s, and reports a target there as unsupported before it starts', async (platform) => {
    await onPlatform(platform, async () => {
      const engine = desktop();
      const unsupported = { code: 'UNSUPPORTED_CAPABILITY', message: `desktop() is not supported on ${platform}: it drives macOS and Windows apps only` };
      await expect(Promise.resolve().then(() => engine.prepare?.({} as never))).rejects.toMatchObject(unsupported);
      await expect(Promise.resolve().then(() => engine.start({} as never))).rejects.toMatchObject(unsupported);
      await expect(engine.doctor?.({} as never)).resolves.toEqual([{ id: 'platform', status: 'fail', message: unsupported.message }]);
    });
  });
});

describe('desktop(): worker and handles', () => {
  it('starts a worker, says which driver it runs, and opens one handle at a time', async () => {
    const { worker, notices } = await started();
    expect(notices).toEqual(['desktop driver 0.0.0-test on macOS']);
    const first = await worker.open({ signal });
    await expect(first.info?.(call())).resolves.toEqual({ platform: 'macos', 'desktop-driver': '0.0.0-test' });
    await expect(worker.open({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/one context at a time/) });
    await first.dispose({ signal });
    // A disposed handle is closed for good, and the worker serves the next one.
    await expect(first.info?.(call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(first.restart?.(call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const second = await worker.open({ signal });
    await second.dispose({ signal });
  });

  it('refuses an open whose signal already aborted, and leaves the worker free for the next one', async () => {
    const { worker } = await started();
    await expect(worker.open({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED', retryable: false });
    const handle = await worker.open({ signal });
    await handle.dispose({ signal });
  });

  it('attaches to a running copy on macOS in any session, and refuses attach on Windows', async () => {
    await expect(started(undefined, { attach: true })).resolves.toBeDefined();
    const windows = defineDesktop(resolveOptions({ attach: true }), 'windows', () => fakeDriver());
    await expect(windows.start({ app: { declared: { bundleId: 'notepad' } }, projectRoot: process.cwd(), headed: false, signal, onEvent: () => undefined })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/attaches on macOS only/),
    });
  });

  it('opens a handle whose own keys are contract members only', async () => {
    const { worker } = await started(undefined, { physicalInput: true });
    const handle = await worker.open({ signal });
    expect(Object.keys(handle).toSorted()).toEqual(['actions', 'artifacts', 'dispose', 'extend', 'info', 'keyboard', 'locate', 'observe', 'perform', 'performAt', 'pointerActions', 'restart', 'screens']);
    await handle.dispose({ signal });
  });

  it('hands a screenshot over as a PNG blob', async () => {
    // The window the fake lists by default, so the read after the capture finds the same one.
    const form = JSON.parse(JSON.stringify(snapshotAnswer('macos/sign-in-form')).replaceAll('w-8321', 'w-mine')) as Answer;
    const { width, height } = (form as Answer & { data: { tree: { bounds: { width: number; height: number } } } }).data.tree.bounds;
    const { worker } = await started(fakeDriver({ snapshot: [form], screenshot: [{ ok: true, writePng: { width, height }, data: { scale_factor: 1 } }] }));
    const handle = await worker.open({ signal });
    await handle.restart?.(call());
    const shot = await handle.artifacts?.screenshot({ clip: { x: 0, y: 0, width: 100, height: 50 } }, call());
    expect(shot).toBeInstanceOf(Blob);
    expect(shot?.type).toBe('image/png');
    expect(decodeSync(Buffer.from(await shot!.arrayBuffer()))).toMatchObject({ width: 100, height: 50 });
  });

  it('emits the screen a locate read as a snapshot event, and only when the handle is traced', async () => {
    const { worker } = await started();
    const events: EngineEvent[] = [];
    const traced = await worker.open({ signal, traced: true, onEvent: (event) => events.push(event) });
    await traced.restart?.(call());
    const button = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } } as const;
    await traced.locate?.(button, call());
    expect(events.map((event) => event.type)).toEqual(['snapshot']);
    await traced.dispose({ signal });
    const quiet = await worker.open({ signal, onEvent: (event) => events.push(event) });
    await quiet.restart?.(call());
    await quiet.locate?.(button, call());
    expect(events).toHaveLength(1);
  });

  it('presses a key with its modifiers held, and refuses a full-page screenshot and observation', async () => {
    const { worker, fake } = await started();
    const handle = await worker.open({ signal });
    await handle.restart?.(call());
    await handle.keyboard?.press({ key: 'a', modifiers: ['ControlOrMeta'] }, call());
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'cmd+a' });
    await expect(handle.artifacts?.screenshot({ fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    // An observation's pixels too, before anything is read.
    const reads = fake.calls.length;
    await expect(handle.observe!({ pixels: true, fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('full-page screenshot is not supported') });
    expect(fake.calls).toHaveLength(reads);
  });

  it('times out, rather than cancels, an open whose budget ran out', async () => {
    const { worker } = await started();
    const handle = await worker.open({ signal });
    const spent = AbortSignal.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false }));
    await expect(handle.restart?.(call({ signal: spent }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('adds the desktop members to context flat, whose calls run on the open handle, and keeps desktop as the deprecated alias', async () => {
    const { worker, fake } = await started();
    const handle = await worker.open({ signal });
    await handle.restart?.(call());
    // Desktop builds no locator over the focused screen, so it never reads the one `extend` gets.
    const extension = handle.extend?.(steps, {} as Screen);
    const context = extension?.context;
    expect(context).not.toHaveProperty('platform');
    // Deprecated on arrival: screens replace them on `context`, so only the alias keeps them.
    for (const deprecated of ['windows', 'window', 'waitForWindow']) expect(context).not.toHaveProperty(deprecated);
    expect(extension?.aliases?.desktop.windows).toBeTypeOf('function');
    expect({ ...extension?.metadata }).toEqual({ driverVersion: expect.any(String) });
    expect(extension?.aliases?.desktop.platform).toBe('macos');
    expect(extension?.aliases?.desktop.closeApp).toBe(context?.closeApp);
    await context?.keyboard.press('Enter');
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'return' });
    await handle.dispose({ signal });
    await expect(extension?.aliases?.desktop.windows()).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

/** Runs `body` while `process.platform` reads `platform`. */
async function onPlatform(platform: NodeJS.Platform, body: () => Promise<void>): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    await body();
  } finally {
    if (real !== undefined) Object.defineProperty(process, 'platform', real);
  }
}
