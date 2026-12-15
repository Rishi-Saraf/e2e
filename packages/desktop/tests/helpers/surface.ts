/**
 * A `DesktopSurface` on the scripted driver, shared by the surface's test
 * files: each file calls `afterEach(cleanUp)`, which disposes the surfaces
 * a test made, kills the processes standing in for apps, and removes the
 * scratch directories it was given.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineApp, EngineCall } from '@e2e-dev/core/engine';
import { vi } from 'vitest';
import type { ResolvedLaunchArguments } from '../../src/launch-arguments.ts';
import { resolveOptions, type DesktopPlatform } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { fakeDriver, killSpawned, type FakeDriver, type Scenario } from './fake-driver.ts';

export const signal = new AbortController().signal;
const surfaces: DesktopSurface[] = [];

/** The scratch directories tests were given, removed after each test. */
const scratchDirs: string[] = [];

/** Disposes every surface a test made, which removes its private state directory, and what the test left. */
export async function cleanUp(): Promise<void> {
  for (const surface of surfaces.splice(0)) await surface.dispose(signal, 2_000).catch(() => undefined);
  killSpawned();
  for (const directory of scratchDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
}

/** A new temporary directory, removed after the test. */
export function scratchDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'scratch-'));
  scratchDirs.push(directory);
  return directory;
}

/** An operation on a 10 s budget. */
export function operation(origin: 'test' | 'agent' = 'test'): EngineCall {
  return { signal, timeoutMs: 10_000, origin };
}

export interface Launch {
  /** The run's own `--headed`, as `start` receives it. */
  readonly runHeaded?: boolean;
  readonly openTimeoutMs?: number;
  readonly observe?: boolean;
  readonly options?: Parameters<typeof resolveOptions>[0];
  readonly launchArguments?: ResolvedLaunchArguments;
  /** The target's `app` as declared. */
  readonly app?: EngineApp['declared'];
  readonly projectRoot?: string;
  /** The OS the surface drives; macOS unless a test says otherwise. */
  readonly platform?: DesktopPlatform;
  /** The run's environment; a Mac's, with a secret in it, unless a test says otherwise. */
  readonly env?: Readonly<Record<string, string>>;
}

/** A surface on the scripted driver, started but with nothing launched. */
export async function startedSurface(scenario: Scenario | FakeDriver = {}, { options = {}, runHeaded = false, launchArguments, app, projectRoot = process.cwd(), platform = 'macos', env }: Launch = {}) {
  const fake = 'calls' in scenario ? scenario : fakeDriver(scenario);
  const surface = new DesktopSurface(resolveOptions({ settle: false, ...options }), platform, () => fake);
  surfaces.push(surface);
  const logs: string[] = [];
  await surface.start({
    projectRoot,
    app: { declared: app ?? { bundleId: 'dev.e2e.spike.form', ...(launchArguments === undefined ? {} : { launchArguments }) } },
    // A secret in the run's environment, which the app the engine launches may not see.
    env: env ?? { HOME: '/Users/ada', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C', E2E_PROBE_SECRET: 'hunter2' },
    headed: runHeaded,
    signal,
    onEvent: (event) => logs.push(event.message),
  });
  return { surface, fake, logs };
}

/** A surface on the scripted driver, with the form launched (a real child process as the app) and observed once. */
export async function launched(scenario: Scenario | FakeDriver = {}, launch: Launch = {}) {
  const { openTimeoutMs = 10_000, observe = true } = launch;
  const { surface, fake, logs } = await startedSurface(scenario, launch);
  await surface.openApp({ ...operation(), timeoutMs: openTimeoutMs }, true);
  const nodes = observe ? await surface.observe(operation(), undefined).then((observed) => [observed.root, ...(observed.root.children ?? [])]) : [];
  const byTestId = (value: string) => {
    const node = nodes.find((candidate) => candidate.testId === value);
    if (node === undefined) throw new Error(`no node ${value}`);
    return node.ref;
  };
  return { surface, fake, byTestId, logs };
}

/** Puts the test on a fake clock; `afterEach(() => vi.useRealTimers())` puts it back. `setImmediate` stays real, as `onFakeClock` yields on it. */
export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
}

/**
 * Runs `run` on the fake clock `useFakeClock` installed, so a launch wait of
 * seconds takes milliseconds. The clock jumps to the next timer only after a
 * turn of the real event loop, and the launch holds no timer while it
 * writes its state files, so no budget runs down during real I/O.
 */
export async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  const result = run();
  const settled = result.then(
    () => true,
    () => true,
  );
  const turn = () => new Promise<false>((resolve) => setImmediate(() => resolve(false)));
  while (!(await Promise.race([settled, turn()]))) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  return result;
}

/** The arguments of the newest call of a method. */
export function last<T = Record<string, unknown>>(fake: FakeDriver, method: string): T | undefined {
  return fake.of(method).at(-1)?.args[0] as T | undefined;
}
