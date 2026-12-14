/**
 * One worker's scope on a mobile target (`start`): the device `prepare`
 * handed it, driven by one surface that stays warm across the worker's
 * handles, so `open()` costs no more than a launch-free handle switch. A
 * second handle open at once (`launch()`) takes another free device
 * from the pool under a session of its own, and closes it when it closes.
 */

import { randomUUID } from 'node:crypto';
import { EngineError, raceAbort, revocableHandle, type EngineDisposeOptions, type EngineOpenOptions, type EngineStartOptions, type EngineWorker } from '@e2e-dev/core/engine';
import { mobileApp, type MobileAppDeclaration } from './app.ts';
import { deviceKey, reservationId, type MobileWorkerData } from './bindings.ts';
import type { MobileExtension } from './engine.ts';
import { deviceHolder } from './errors.ts';
import { sessionHandle, type MobileHandle } from './handle.ts';
import type { ClientFactory, MobileOptions, MobilePlatform } from './options.ts';
import { isLocal, type DevicePool } from './pool.ts';
import { AgentDeviceSurface, type SurfaceSettings } from './surface.ts';

/** What every worker of one `mobile()` engine shares: its options, client factory, pool, and the surfaces with a handle open. */
export interface MobileRuntime<Platform extends MobilePlatform = MobilePlatform> {
  readonly options: MobileOptions<Platform>;
  readonly createClient: ClientFactory;
  readonly pool: DevicePool;
  readonly settings: SurfaceSettings;
  /** The surfaces with a handle open in this process, which `@e2e-dev/mobile/tools` acts on. */
  readonly open: Set<AgentDeviceSurface>;
  /** Starts this machine's agent-device daemon unless one is running: an agent-device client only attaches to a daemon. */
  readonly ensureDaemon: (signal: AbortSignal) => Promise<void>;
}

/** How long giving back what a start or an open took may take once it failed or its worker went. */
const CLEANUP_MS = 10_000;

/** What a surface on a device the pool acquires starts with: the session it runs under, and the run it belongs to. */
interface FreeDeviceStart {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly session: string;
  readonly runId: string;
  readonly targetName: string;
  /** Whether this is the worker's own device, which follows `E2E_DEVICE`; see `DevicePool.acquire`. */
  readonly primary: boolean;
}

/**
 * A surface started on the first free device the pool acquires, which
 * `reserve` claims as the pool picks it (see `DevicePool.acquire`). A device
 * another agent-device session claimed meanwhile refuses the boot; it is
 * skipped and the next one tried, so each refusal takes a device out of the
 * running and the loop ends. `undefined` when none is free.
 */
async function startOnFreeDevice(
  runtime: MobileRuntime,
  start: FreeDeviceStart,
  driven: ReadonlySet<string>,
  signal: AbortSignal,
  notice: (line: string) => void,
  reserve?: (device: string) => boolean,
): Promise<AgentDeviceSurface | undefined> {
  const skip = new Set(driven);
  for (;;) {
    const binding = await runtime.pool.acquire(start.session, skip, signal, notice, { primary: start.primary, ...(reserve === undefined ? {} : { reserve }) });
    if (binding === undefined) return undefined;
    const surface = new AgentDeviceSurface(runtime.options, runtime.createClient, runtime.pool, runtime.settings);
    try {
      await surface.start({ app: start.app, projectRoot: start.projectRoot, worker: { binding, session: start.session, runId: start.runId, targetName: start.targetName }, signal });
      return surface;
    } catch (cause) {
      await surface.dispose({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
      const holder = deviceHolder(cause);
      const refused = deviceKey(binding);
      if (holder === undefined || refused === undefined || skip.has(refused)) throw cause;
      notice(`${refused} is held by agent-device session "${holder}"; trying the next free device`);
      skip.add(refused);
    }
  }
}

/**
 * Starts one worker: its own device from `prepare`, or, without one, a free
 * device the pool acquires under a run id of its own. A start that fails
 * gives back what it took.
 */
export async function startWorker(runtime: MobileRuntime, options: EngineStartOptions<MobileWorkerData>): Promise<EngineWorker<MobileExtension>> {
  const app = mobileApp(options.app.declared);
  const { signal, projectRoot, worker } = options;
  const notice = (message: string): void => options.onEvent({ type: 'notice', message });
  // A worker without `prepare`'s data drives a local device when the pool does; a provider's lease brings its own daemon.
  if (worker === undefined ? runtime.pool.drivesLocalDevices : isLocal(worker.binding)) await runtime.ensureDaemon(signal);
  if (worker === undefined) return startUnprepared(runtime, app, projectRoot, signal, notice);
  const primary = new AgentDeviceSurface(runtime.options, runtime.createClient, runtime.pool, runtime.settings);
  try {
    await primary.start({ app, projectRoot, worker, signal });
  } catch (cause) {
    await primary.dispose({ signal: AbortSignal.timeout(CLEANUP_MS) }).catch(() => undefined);
    throw cause;
  }
  // Other targets may have prepared their devices after this worker's slot was assigned.
  const reservedDevices = new Set(worker.reservedDevices);
  for (const id of options.reservedResources ?? []) reservedDevices.add(reservationId(runtime.options.platform, id));
  return new MobileWorkerScope(runtime, primary, { ...worker, reservedDevices: [...reservedDevices] }, app, projectRoot, notice);
}

/**
 * A worker without `prepare`'s data: the first free device the pool may
 * drive, under the first slot's session of a run id of its own. A provider
 * leases only in `prepare`, so a leased pool without one has nothing to drive.
 */
async function startUnprepared(runtime: MobileRuntime, app: MobileAppDeclaration, projectRoot: string, signal: AbortSignal, notice: (line: string) => void): Promise<MobileWorkerScope> {
  const runId = randomUUID();
  const own = { session: runtime.pool.sessionFor(runId, 0, 'unprepared'), runId, targetName: 'unprepared' };
  const primary = await startOnFreeDevice(runtime, { ...own, app, projectRoot, primary: true }, new Set(), signal, notice);
  if (primary === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `no free ${runtime.options.platform} device for this worker: every device the target may drive is held by another session, or a device provider leases only when the run prepares the target`,
      { retryable: false },
    );
  }
  return new MobileWorkerScope(runtime, primary, { ...own, binding: {} }, app, projectRoot, notice);
}

export class MobileWorkerScope implements EngineWorker<MobileExtension> {
  /** Whether the worker's own surface carries a handle, set before its open settles so two opens never share it. */
  private primaryTaken = false;
  /** Surfaces on further devices, one per handle opened beside the first. */
  private readonly extra = new Set<AgentDeviceSurface>();
  /** Devices an open beside the first is acquiring, by configured name and by id, until its surface is in `extra`, so two such opens never boot the same one. */
  private readonly reserving = new Set<string>();
  /** Set by `dispose`: an open still in flight gives back what it took instead of returning a handle. */
  private disposed = false;
  /** Aborted by `dispose`, so an open still under way stops waiting on its boot. */
  private readonly closing = new AbortController();
  /** The opens under way, which `dispose` waits for: each gives back what it took before it settles. */
  private readonly pending = new Set<Promise<MobileHandle>>();

  constructor(
    private readonly runtime: MobileRuntime,
    /** The surface on the worker's own device, which its first handle drives. */
    readonly primary: AgentDeviceSurface,
    private readonly own: MobileWorkerData,
    private readonly app: MobileAppDeclaration,
    private readonly projectRoot: string,
    private readonly notice: (line: string) => void,
  ) {}

  async open(options: EngineOpenOptions): Promise<MobileHandle> {
    if (this.disposed) throw disposedWorker();
    // Before the primary is taken or another device acquired: a cancelled open leaves both free.
    if (options.signal.aborted) throw new EngineError('CANCELLED', 'opening the mobile handle was cancelled', { retryable: false });
    // A dispose stops every open under way: their signal is the caller's and the worker's.
    const opening = { ...options, signal: AbortSignal.any([options.signal, this.closing.signal]) };
    const handle = (this.primaryTaken ? this.openAnother(opening) : this.openPrimary(opening)).catch((cause: unknown) => {
      throw this.disposed ? disposedWorker() : cause;
    });
    this.pending.add(handle);
    const settled = (): void => {
      this.pending.delete(handle);
    };
    handle.then(settled, settled);
    return handle;
  }

  /** The handle on the worker's own device. */
  private async openPrimary(options: EngineOpenOptions): Promise<MobileHandle> {
    this.primaryTaken = true;
    try {
      await this.primary.open(options);
      // A dispose that ran while this opened ends the worker's device: nothing to hand out.
      if (this.disposed) {
        await this.primary.close(AbortSignal.timeout(CLEANUP_MS)).catch(() => undefined);
        throw disposedWorker();
      }
    } catch (cause) {
      this.primaryTaken = false;
      throw cause;
    }
    this.runtime.open.add(this.primary);
    return sessionHandle(
      revocableHandle(this.primary, async ({ signal }) => {
        this.runtime.open.delete(this.primary);
        try {
          await this.primary.close(signal);
        } finally {
          this.primaryTaken = false;
        }
      }, 'mobile handle'),
    );
  }

  /**
   * A handle on another device, for a context opened beside the first: a
   * free device the pool may drive, booted under a session of its own,
   * named after the worker's (`DevicePool.contextSessionFor`). `UNSUPPORTED_CAPABILITY`
   * when there is none: a leased pool, or every device held.
   */
  private async openAnother(options: EngineOpenOptions): Promise<MobileHandle> {
    const start = {
      app: this.app,
      projectRoot: this.projectRoot,
      session: this.runtime.pool.contextSessionFor(this.own.session),
      runId: this.own.runId,
      targetName: this.own.targetName,
      primary: false,
    };
    const claimed: string[] = [];
    // Checked against what the worker drives as the pool picks: a surface beside this one may have started since this open began.
    const reserve = (device: string): boolean => {
      if (this.driven().has(device)) return false;
      this.reserving.add(device);
      claimed.push(device);
      return true;
    };
    let surface: AgentDeviceSurface | undefined;
    try {
      surface = await startOnFreeDevice(this.runtime, start, this.driven(), options.signal, this.notice, reserve);
      if (surface === undefined) {
        throw new EngineError(
          'UNSUPPORTED_CAPABILITY',
          `another context needs another ${this.runtime.options.platform} device, and none the target may drive is free: boot another simulator or emulator, or list one more in the target's \`device\` option`,
          { retryable: false },
        );
      }
      try {
        await surface.open(options);
        if (this.disposed) throw disposedWorker();
      } catch (cause) {
        await surface.dispose({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
        throw cause;
      }
      this.extra.add(surface);
    } finally {
      // From here the surface's own devices in `extra` keep the next open off them.
      for (const device of claimed) this.reserving.delete(device);
    }
    this.runtime.open.add(surface);
    return sessionHandle(
      revocableHandle(surface, async ({ signal }) => {
        this.runtime.open.delete(surface);
        this.extra.delete(surface);
        try {
          await surface.close(signal);
        } finally {
          await surface.dispose({ signal });
        }
      }, 'mobile handle'),
    );
  }

  /**
   * Every device this worker drives: its own and each extra surface's, by
   * the binding it was handed and the id its boot reported, so `acquire`
   * never hands a second context a device the first one is on.
   */
  private driven(): Set<string> {
    const devices = new Set<string>();
    const own = deviceKey(this.own.binding);
    if (own !== undefined) devices.add(own);
    for (const id of this.own.reservedDevices ?? []) devices.add(id);
    for (const id of this.reserving) devices.add(id);
    for (const surface of [this.primary, ...this.extra]) {
      for (const device of surface.drives?.devices ?? []) devices.add(device);
    }
    return devices;
  }

  /**
   * Ends every device this worker drove; `reuseSignal` keeps a leased
   * session open for the replacement worker. An open under way is stopped
   * and waited for, within the dispose's budget, so no boot outlives the
   * worker.
   */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.closing.abort(disposedWorker());
    const extra = [...this.extra];
    this.extra.clear();
    for (const surface of [this.primary, ...extra]) this.runtime.open.delete(surface);
    const budget = options.timeoutMs === undefined ? options.signal : AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
    await Promise.all([
      raceAbort(Promise.allSettled(this.pending), budget, 'stopping an open under way').catch(() => undefined),
      ...extra.map((surface) => surface.dispose({ signal: options.signal, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) }).catch(() => undefined)),
      this.primary.dispose(options),
    ]);
  }
}

function disposedWorker(): EngineError {
  return new EngineError('INVALID_STATE', 'this mobile worker was disposed while a context opened on it', { retryable: false });
}
