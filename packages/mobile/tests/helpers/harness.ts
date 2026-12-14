/**
 * The agent-device engine over a scripted client, for unit tests: a harness
 * records the sessions and connections each client was minted for, carries
 * the target app the runner hands `prepare` and `start`, and drives one
 * worker through `start` and `open` the way the runner does.
 */

import type {
  EngineApp,
  EngineCall,
  EngineNoticeEvent,
  EngineEvent,
  EngineOpenOptions,
  EnginePrepareOptions,
  EnginePrepareResult,
  EngineStepFactory,
  EngineStepOptions,
  EngineWorker,
  Screen,
} from '@e2e-dev/core/engine';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { afterEach } from 'vitest';
import { buildEngine, mobileRuntime, type MobileExtension, type MobileEngine } from '../../src/engine.ts';
import type { LaunchPermissions, MobileOptions, MobilePlatform } from '../../src/options.ts';
import type { DeviceConnection, MobileWorkerData, SlotBinding } from '../../src/bindings.ts';
import type { Device } from '../../src/device.ts';
import type { AgentDeviceSurface } from '../../src/surface.ts';
import type { ResolvedLaunchArguments } from '../../src/launch-arguments.ts';
import { obj } from '../../src/objects.ts';
import type { MobileNavigateOptions, MobileScreenMembers } from '../../src/fixtures.ts';
import { surfaceOf, type MobileHandle } from '../../src/handle.ts';
import { MobileWorkerScope, type MobileRuntime } from '../../src/worker.ts';

/** The target segment of a session `DevicePool.sessionFor` names on the harness's `ios` target. */
export const IOS_TARGET = `t${createHash('sha256').update('ios').digest('hex').slice(0, 8)}`;
/** This machine's tag in the session names the pool gives (`DevicePool.sessionFor`). */
export const HOST_TAG = createHash('sha256').update(hostname()).digest('hex').slice(0, 6);
/** `h<host>-p<pid>`: the owner part of a session this process names. */
export const OWNER = `h${HOST_TAG}-p${process.pid}`;
import { createFakeClient, SETTINGS_SNAPSHOT, type FakeClient } from './fake-client.ts';

/** Deliberately not `process.cwd()`: relative build paths must resolve here, not there. */
export const PROJECT_ROOT = '/project';

/** An agent's call: the agent reads the screen right after acting, so its actions settle. */
export function operation(signal = new AbortController().signal, timeoutMs = 30_000): EngineCall {
  return { signal, timeoutMs, origin: 'agent' };
}

/** A test's call, for the members whose behavior differs by origin. */
export function testCall(signal = new AbortController().signal, timeoutMs = 30_000): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

/** The options a `dispose` takes, under a signal nothing aborts. */
export function cleanup(reuse?: boolean | AbortSignal): { readonly signal: AbortSignal; readonly reuseSignal?: AbortSignal } {
  if (reuse === undefined) return { signal: new AbortController().signal };
  // `true` is a live permission, `false` one already revoked.
  const reuseSignal = typeof reuse === 'boolean' ? (reuse ? new AbortController().signal : AbortSignal.abort()) : reuse;
  return { signal: new AbortController().signal, reuseSignal };
}

export interface StartOptions {
  readonly reservedResources?: readonly string[];
  /** The worker data `prepare` handed this worker; the default binds what the `device` option names first, as `prepare` would. */
  readonly worker?: MobileWorkerData | null;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: EngineNoticeEvent) => void;
}

export interface Harness {
  readonly engine: MobileEngine<MobilePlatform>;
  readonly runtime: MobileRuntime;
  readonly fake: FakeClient;
  readonly sessions: string[];
  /** The connection each client was minted with; `undefined` is the local daemon with defaults. */
  readonly connections: (DeviceConnection | undefined)[];
  /** The target's app, as the runner hands it to `prepare` and `start`. */
  readonly app: EngineApp;
  /** Every event the open handles reported. */
  readonly events: EngineEvent[];
  /** The worker `start` returned last. */
  readonly worker: EngineWorker<MobileExtension>;
  /** The handle `open` returned last. */
  readonly handle: MobileHandle;
  /** The surface the open handle drives, else the one the worker started with. */
  readonly surface: AgentDeviceSurface;
  /** Runs the engine's `prepare` with the target's app. */
  prepare(options?: Partial<EnginePrepareOptions>): Promise<EnginePrepareResult<MobileWorkerData>>;
  /** Runs the engine's `start` for one worker. */
  start(options?: StartOptions): Promise<EngineWorker<MobileExtension>>;
  /** Opens a handle on the worker `start` returned, recording its events. */
  open(options?: Partial<EngineOpenOptions>): Promise<MobileHandle>;
}

/** The engine's options and its target's app, in one literal: what a test varies. */
export type HarnessOptions = Partial<MobileOptions> & {
  readonly bundleId?: string | undefined;
  readonly appPath?: string | undefined;
  readonly launchArguments?: ResolvedLaunchArguments | undefined;
  readonly permissions?: LaunchPermissions | undefined;
  readonly linkBase?: string | undefined;
};

/** What `prepare` would bind for the first worker slot, without its inventory: the first device the `device` option names. */
function firstBinding(device: MobileOptions['device']): SlotBinding {
  if (typeof device === 'string') return { device };
  if (Array.isArray(device) && typeof device[0] === 'string') return { device: device[0] };
  return {};
}

/** What harnesses prepared and started and have not disposed yet: `disposeHarnesses` gives each back. */
const live = new Set<{ dispose(options: { readonly signal: AbortSignal }): Promise<void> }>();

/** Disposes every prepared run and worker a harness left, closing the sessions they hold. */
export async function disposeHarnesses(): Promise<void> {
  const left = [...live];
  live.clear();
  await Promise.all(left.map((resource) => resource.dispose({ signal: AbortSignal.timeout(5_000) }).catch(() => undefined)));
}

// Registered by every test file that imports a harness: a session one test left must never outlive it.
afterEach(disposeHarnesses);

/** Tracks a resource until its own `dispose` runs. */
function track<T extends { dispose(options: { readonly signal: AbortSignal }): Promise<void> }>(resource: T): T {
  live.add(resource);
  const dispose = resource.dispose.bind(resource);
  resource.dispose = (options) => {
    live.delete(resource);
    return dispose(options);
  };
  return resource;
}

/** An engine over the scripted client; `pinned` false leaves the target's `bundleId` out. */
export function harness(options: HarnessOptions = {}, pinned = true): Harness {
  const fake = createFakeClient({
    'capture.snapshot': () => SETTINGS_SNAPSHOT,
    'apps.open': () => ({ session: 's', appName: 'Settings', appBundleId: 'com.apple.Preferences', identifiers: {} }),
    // The viewport probe's answer for a tree without geometry; tests that read pixels script a real file instead.
    'capture.screenshot': () => ({ logicalWidth: 390, logicalHeight: 844 }),
  });
  const sessions: string[] = [];
  const connections: (DeviceConnection | undefined)[] = [];
  const events: EngineEvent[] = [];
  const { bundleId, appPath, launchArguments, permissions, linkBase, ...engineOptions } = options;
  const runtime = mobileRuntime({ platform: 'ios', ...engineOptions }, (session, connection) => {
    sessions.push(session);
    connections.push(connection);
    return fake.client;
  });
  const engine = buildEngine(runtime);
  const app: EngineApp = { declared: obj({ bundleId: bundleId ?? (pinned ? 'Settings' : undefined), appPath, launchArguments, permissions, linkBase }) };
  let worker: EngineWorker<MobileExtension> | undefined;
  let handle: MobileHandle | undefined;
  const h: Harness = {
    engine,
    runtime,
    fake,
    sessions,
    connections,
    app,
    events,
    get worker() {
      if (worker === undefined) throw new Error('no worker: call start() first');
      return worker;
    },
    get handle() {
      if (handle === undefined) throw new Error('no handle: call open() first');
      return handle;
    },
    get surface() {
      const open = handle === undefined ? undefined : surfaceOf(handle);
      if (open !== undefined && runtime.open.has(open)) return open;
      if (!(worker instanceof MobileWorkerScope)) throw new Error('no surface: call start() first');
      return worker.primary;
    },
    prepare: async (overrides = {}) => {
      const prepared = await engine.prepare!({
        runId: 'run-1',
        targetName: 'ios',
        app,
        projectRoot: PROJECT_ROOT,
        headed: false,
        maxWorkers: 1,
        signal: new AbortController().signal,
        onEvent: () => undefined,
        ...overrides,
      });
      if (prepared.dispose !== undefined) track(prepared as Required<Pick<typeof prepared, 'dispose'>>);
      return prepared;
    },
    start: async ({ worker: data, reservedResources = [], signal = new AbortController().signal, onEvent = () => undefined } = {}) => {
      const binding = firstBinding(engineOptions.device);
      const own = data === null ? undefined : (data ?? { binding, session: runtime.pool.sessionFor('run-1', 0, 'ios'), runId: 'run-1', targetName: 'ios' });
      worker = track(await engine.start({ app, reservedResources, projectRoot: PROJECT_ROOT, headed: false, signal, onEvent, ...(own === undefined ? {} : { worker: own }) }));
      return worker;
    },
    open: async (overrides = {}) => {
      handle = await h.worker.open({ signal: new AbortController().signal, onEvent: (event) => events.push(event), ...overrides });
      return handle;
    },
  };
  return h;
}

/** The step factory core hands `extend`: each step runs under one call of its own, with the signal and budget given. */
export function stepFactory(signal = new AbortController().signal, timeoutMs = 30_000): EngineStepFactory {
  return (_options, run) => (...args) => run({ signal, timeoutMs, origin: 'test' }, ...args);
}

/** The deprecated `device` alias a handle adds, as a test reads it: the context's members with the screen's keyboard and locator. */
export function deviceOn(handle: MobileHandle, step: EngineStepFactory = stepFactory(), screen: Screen = UNREAD_SCREEN): Device {
  return handle.extend!(step, screen).aliases!.device;
}

/** The screen `extend` gets in a test that builds no locator: never read, so no core screen is needed. */
export const UNREAD_SCREEN = {} as Screen;

/** What the harness's open handle adds to `context`. */
function deviceOf(h: Pick<Harness, 'handle'>, step?: EngineStepFactory): Device {
  return deviceOn(h.handle, step);
}

/** `context.device` whose steps are kept by name, so a test reads the options and label each one declared. */
export interface RecordedDevices {
  /** The options of every step a device built here declared, by name. */
  readonly steps: ReadonlyMap<string, EngineStepOptions<never[]>>;
  /** The label the step `name` would record for these arguments. */
  labelOf(name: string, ...args: unknown[]): string | undefined;
  /** `context.device` on the harness's open handle, each step run under `callFor()`. */
  deviceFor(h: Pick<Harness, 'handle'>, callFor?: () => EngineCall): Device;
}

/** Builds devices that record the steps they declare, for tests of step names and labels. */
export function recordedDevices(): RecordedDevices {
  const steps = new Map<string, EngineStepOptions<never[]>>();
  return {
    steps,
    labelOf: (name, ...args) => (steps.get(name)?.label as ((...values: unknown[]) => string) | undefined)?.(...args),
    deviceFor: (h, callFor = () => testCall(undefined, 5_000)) =>
      deviceOf(h, (options, run) => {
        steps.set(options.name, options as unknown as EngineStepOptions<never[]>);
        return (...args) => run(callFor(), ...args);
      }),
  };
}

/** `screen.navigate` on the first screen of `h`'s open handle, as a test holds it. */
export function navigatorFor(h: Harness): (url: string, options?: MobileNavigateOptions) => Promise<void> {
  const members = h.handle.extend!(stepFactory(), UNREAD_SCREEN).screen!(UNREAD_SCREEN, { id: 'first', title: '', first: true, focused: true }, stepFactory()) as Pick<MobileScreenMembers, 'navigate'>;
  return (url, options) => members.navigate(url, options);
}

/** Starts a worker and opens a handle, and launches the pinned app the way a test's `app.open()` does. */
export async function openHandle(h: Harness, options: StartOptions = {}): Promise<MobileHandle> {
  await h.start(options);
  const handle = await h.open();
  const { declared } = h.app;
  if (declared['bundleId'] !== undefined || declared['appPath'] !== undefined) await handle.openApp!(undefined, operation());
  return handle;
}
