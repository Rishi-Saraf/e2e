/**
 * The seam a hosted browser service plugs into: a `BrowserProvider` leases a
 * browser and hands back the CDP endpoint to attach to. In `worker` scope the
 * engine leases one browser per worker slot in `prepare`, attaches each from
 * its worker, and releases them all when the run's preparation is disposed;
 * in `attempt` scope it leases a fresh browser for every handle a worker
 * opens and releases it when the handle is disposed.
 * Nothing here knows any vendor: a cloud browser service, a browser farm, or
 * a Chrome on a machine down the hall are each one small provider in user code.
 */

import path from 'node:path';
import { ConfigurationError, isE2EError } from '../internal/errors.ts';
import { EngineError } from './contract.ts';
import type { EngineDisposeOptions, EnginePrepareOptions, EnginePrepareResult } from './index.ts';
import { isProviderRecording, type ProviderRecordContext, type ProviderRecording } from './provider-recording.ts';
import { callAborted, raceAbort } from './timing.ts';

/** A CDP connection endpoint and its handshake headers, resolved together. */
export interface CdpTarget {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * How long a lease lives. `worker` (the default) is one browser per worker
 * slot, acquired in `prepare` and released after the last worker ends;
 * `attempt` is a fresh browser per handle (a test's context, and each
 * `context.create()`), acquired when the handle opens and released when it
 * is disposed, reconnected through the lease's `reconnectEndpoint` after a
 * transport drop.
 */
export type BrowserProviderScope = 'worker' | 'attempt';

/** What the engine asks a provider for: one browser for one worker slot, or for one attempt, of a run. */
export interface BrowserRequest {
  /** The run id, for naming the session at the provider. */
  readonly runId: string;
  /** The target the browser serves. */
  readonly targetName: string;
  /** Worker slot the browser serves, `0` to `slots - 1`; in `worker` scope `slots` leases are acquired at once. */
  readonly slot: number;
  /** Worker slots the run uses for this target, in all. */
  readonly slots: number;
  /** Present only for a per-attempt lease: the handle the browser serves. */
  readonly attemptId?: string | undefined;
  /** The environment of the process that asks: where a provider reads its token from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts on interrupt, and when the worker or handle that needs the browser is cancelled or exceeds its budget. */
  readonly signal: AbortSignal;
  /** Reports one line of progress to the run's reporter (a session URL to watch), from the runner and from a worker alike. */
  readonly log: (line: string) => void;
}

/**
 * One leased browser, as `acquire` returns it and `release` gets it back.
 * JSON data only: a lease travels from the runner process to the worker that
 * attaches to it.
 */
export interface BrowserLease {
  /**
   * The provider's handle on the lease (a session id); named in progress
   * lines and handed back to `release`. A provider may keep further fields on
   * the object it returns: `release` gets that same object, while only the
   * fields declared here travel to the worker.
   */
  readonly id: string;
  /** `ws://`, `wss://`, or `http://` DevTools endpoint to attach to over CDP. */
  readonly cdpEndpoint: string;
  /**
   * Endpoint to reattach to the same browser after a transport drop, when it
   * differs from `cdpEndpoint`; only meaningful for a per-attempt lease.
   */
  readonly reconnectEndpoint?: string | undefined;
}

/** Handed to `release`, once per lease. */
export interface BrowserReleaseContext {
  readonly runId: string;
  readonly targetName: string;
  /** The environment of the process that releases. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the cleanup budget is spent. */
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** Handed to `downloads.read`, once per file. */
export interface BrowserDownloadContext {
  readonly runId: string;
  readonly targetName: string;
  /** The environment of the process that reads. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the `context.waitForDownload` call is cancelled or exceeds its timeout. */
  readonly signal: AbortSignal;
  /**
   * The file name the site suggested, as the download event reports it: for
   * a service that stores downloads by name rather than under `file`.
   */
  readonly suggestedFilename: string;
}

/**
 * How a download reaches the runner from a browser on another machine. The
 * browser saves every file to its own disk, where the runner cannot open
 * it, so the engine points the browser's downloads at `dir` there and reads
 * each finished file back through `read`.
 */
export interface BrowserProviderDownloads {
  /** Absolute directory on the browser's machine the browser saves downloads to; created by the browser if missing. */
  readonly dir: string;
  /** The bytes of one finished download, `file` an absolute path under `dir`, read off the leased browser's disk. */
  read(lease: BrowserLease, file: string, context: BrowserDownloadContext): Promise<Uint8Array>;
}

/** The downloads of the browser an attempt rides, read through its provider. */
export interface LeaseDownloads {
  /** The provider as error messages name it: `browser provider "kernel"`. */
  readonly provider: string;
  readonly dir: string;
  read(file: string, signal: AbortSignal, suggestedFilename: string): Promise<Uint8Array>;
}

/** A provider recording the attempt started, with who made it and which lease it covers, for `stopProviderRecording`. */
export interface LeaseRecording {
  readonly recording: ProviderRecording;
  /** The provider as error messages name it: `browser provider "kernel"`. */
  readonly provider: string;
  readonly leaseId: string;
}

/**
 * A source of hosted browsers. In `worker` scope `acquire` is called once per
 * worker slot, for every slot at once, in the runner process; a worker whose
 * browser drops calls it again, from its own process, for a replacement. In
 * `attempt` scope every handle a worker opens calls it from the worker. `release`
 * is called exactly once per lease, by the process that acquired it, also
 * after an `acquire` of another slot failed; a worker that dies first never
 * calls it, and `sweep`, when the provider has one, releases what it left.
 * A provider must not rely on runner-process state to serve a request from
 * a worker.
 */
export interface BrowserProvider {
  /** Label in progress lines and error messages. */
  readonly name: string;
  /** How long a lease lives; `worker` when absent. */
  readonly scope?: BrowserProviderScope | undefined;
  acquire(request: BrowserRequest): Promise<BrowserLease>;
  release(lease: BrowserLease, context: BrowserReleaseContext): Promise<void>;
  /** Resolves CDP handshake headers in the worker from its own environment; never serialized with the lease. */
  cdpHeaders?(lease: BrowserLease, context: BrowserRequest): Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  /**
   * Records the leased browser for an attempt that records video, in place
   * of the engine's screencast of the page: the service's own recording of
   * the browser, called from the worker when the attempt starts its video.
   * A provider that cannot record its browsers (a headless session the
   * service cannot replay) leaves it out, and the engine records the
   * screencast.
   */
  record?(lease: BrowserLease, context: ProviderRecordContext): Promise<ProviderRecording>;
  /**
   * Serves `context.waitForDownload` for a browser that runs on another machine.
   * Without it a download on such a browser fails, since the file lands on
   * the browser's disk; a provider whose browsers run on the runner's own
   * machine leaves it out.
   */
  readonly downloads?: BrowserProviderDownloads | undefined;
  /**
   * Releases every lease of the run and target the provider still holds
   * open, and resolves to their ids. Called once per target when the run's
   * preparation is disposed, in the runner, after every worker exited and the leases `prepare` made
   * were released: whatever it finds is a lease a worker acquired (a
   * per-attempt browser, a replacement) and never gave back, because the
   * worker died before it could. Find them by service tags or a shared
   * journal scoped to the run id and target.
   */
  sweep?(context: BrowserReleaseContext): Promise<readonly string[]>;
}

const SCOPES: ReadonlySet<string> = new Set<BrowserProviderScope>(['worker', 'attempt']);

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

/** Narrows an intended provider, or names what it is missing. */
export function asBrowserProvider(browser: object, engineName = 'web'): BrowserProvider {
  const candidate = browser as Partial<Record<keyof BrowserProvider, unknown>>;
  if (typeof candidate.name !== 'string' || candidate.name.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `${engineName}: a \`browser\` provider needs a non-empty \`name\``);
  }
  for (const member of ['acquire', 'release'] as const) {
    if (typeof candidate[member] !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `${engineName}: browser provider "${candidate.name}" must implement ${member}()`);
    }
  }
  for (const member of ['record', 'sweep', 'cdpHeaders'] as const) {
    if (candidate[member] !== undefined && typeof candidate[member] !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `${engineName}: browser provider "${candidate.name}" has a ${member} that is not a function`);
    }
  }
  const downloads = candidate.downloads as Partial<Record<keyof BrowserProviderDownloads, unknown>> | null | undefined;
  if (
    downloads !== undefined &&
    (typeof downloads !== 'object' || downloads === null || !isNonEmptyString(downloads.dir) || typeof downloads.read !== 'function')
  ) {
    throw new ConfigurationError('INVALID_CONFIG', `${engineName}: browser provider "${candidate.name}" has downloads that are not { dir, read() }`);
  }
  // The browser's own machine may be POSIX or Windows, whatever the runner's is.
  if (downloads !== undefined && !path.posix.isAbsolute(downloads.dir as string) && !path.win32.isAbsolute(downloads.dir as string)) {
    throw new ConfigurationError('INVALID_CONFIG', `${engineName}: browser provider "${candidate.name}" has downloads.dir ${JSON.stringify(downloads.dir)}; name an absolute path on the browser's machine`);
  }
  if (candidate.scope !== undefined && (typeof candidate.scope !== 'string' || !SCOPES.has(candidate.scope))) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${engineName}: browser provider "${candidate.name}" has scope ${JSON.stringify(candidate.scope)}; use "worker" or "attempt"`,
    );
  }
  return browser as BrowserProvider;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** A lease as a provider returned it or as JSON parsed it back, checked field by field: the engine trusts nothing it did not write. */
function isBrowserLease(value: unknown): value is BrowserLease {
  if (typeof value !== 'object' || value === null) return false;
  const { id, cdpEndpoint, reconnectEndpoint } = value as Record<keyof BrowserLease, unknown>;
  return isNonEmptyString(id) && isNonEmptyString(cdpEndpoint) && (reconnectEndpoint === undefined || isNonEmptyString(reconnectEndpoint));
}

/**
 * What `prepare` hands one worker of a provider's target: the run it serves,
 * its slot, and in `worker` scope the lease it attaches to. JSON, since it
 * crosses to the worker's process.
 */
export interface BrowserWorkerData {
  readonly runId: string;
  readonly targetName: string;
  /** The worker's slot, `0` to `slots - 1`. */
  readonly slot: number;
  /** Worker slots the run uses for the target, in all. */
  readonly slots: number;
  /** The browser the worker attaches to, in `worker` scope: the lease's declared fields only. */
  readonly lease?: BrowserLease;
}

/** A lease as JSON carries it: the declared fields only, whatever else the provider kept on its own object. */
function declaredLease(lease: BrowserLease): BrowserLease {
  return {
    id: lease.id,
    cdpEndpoint: lease.cdpEndpoint,
    ...(lease.reconnectEndpoint === undefined ? {} : { reconnectEndpoint: lease.reconnectEndpoint }),
  };
}

/** Worker data as it arrived from another process, checked field by field: the engine trusts nothing it did not write. */
function isWorkerData(value: unknown): value is BrowserWorkerData {
  if (typeof value !== 'object' || value === null) return false;
  const { runId, targetName, slot, slots, lease } = value as Partial<Record<keyof BrowserWorkerData, unknown>>;
  return (
    isNonEmptyString(runId) &&
    typeof targetName === 'string' &&
    Number.isInteger(slot) &&
    Number.isInteger(slots) &&
    (slot as number) >= 0 &&
    (slot as number) < (slots as number) &&
    (lease === undefined || isBrowserLease(lease))
  );
}

const discard = (): void => undefined;

/** One `acquire`, its result checked field by field; a failure is named after the provider. */
async function acquireLease(provider: BrowserProvider, request: BrowserRequest): Promise<BrowserLease> {
  let lease: unknown;
  try {
    lease = await provider.acquire(request);
  } catch (cause) {
    if (request.signal.aborted) {
      throw new EngineError('CANCELLED', `browser lease from "${provider.name}" cancelled`, { retryable: false, cause });
    }
    throw new EngineError('ENGINE_FAILURE', `browser provider "${provider.name}" could not lease a browser: ${messageOf(cause)}`, { retryable: false, cause });
  }
  if (!isBrowserLease(lease)) {
    throw new EngineError('ENGINE_FAILURE', `browser provider "${provider.name}" returned a lease without an id and a cdpEndpoint`, { retryable: false });
  }
  return lease;
}

/**
 * Releases every lease at once. Rejects once every release settled or
 * `context.signal` aborted, naming each lease that rejected and each still
 * pending; a provider's configuration error keeps its class when every
 * release failed with one.
 */
async function releaseAll(provider: BrowserProvider, leases: readonly BrowserLease[], context: BrowserReleaseContext, timeoutMs: number | undefined): Promise<void> {
  if (leases.length === 0) return;
  // By position, so a provider that returns one lease object twice has each tracked on its own.
  const pending = new Map(leases.map((lease, index) => [index, lease]));
  // Kept as each release settles, so one that stalls past the signal never hides a sibling's failure.
  const rejected: { readonly lease: BrowserLease; readonly cause: unknown }[] = [];
  const releases = Promise.all(
    leases.map(async (lease, index) => {
      try {
        await provider.release(lease, context);
      } catch (cause) {
        rejected.push({ lease, cause });
      } finally {
        pending.delete(index);
      }
    }),
  );
  await raceAbort(releases, context.signal, `releasing browsers of "${provider.name}"`).catch(discard);
  if (pending.size === 0 && rejected.length === 0) {
    context.log(`released ${leases.length} browser(s)`);
    return;
  }
  const within = timeoutMs === undefined ? 'before cleanup was cancelled' : `within ${String(timeoutMs)}ms`;
  const details = [
    ...rejected.map(({ lease, cause }) => `could not release browser ${lease.id}: ${messageOf(cause)}`),
    ...(pending.size === 0 ? [] : [`did not release ${[...pending.values()].map((lease) => `browser ${lease.id}`).join(', ')} ${within}`]),
  ];
  const text = `browser provider "${provider.name}" ${details.join('; ')}`;
  const first = rejected[0]?.cause;
  if (pending.size === 0 && isE2EError(first) && rejected.every(({ cause }) => isE2EError(cause) && cause.category === 'configuration')) throw new ConfigurationError(first.code, text, { cause: first });
  throw new EngineError('ENGINE_FAILURE', text, { retryable: false, ...(first === undefined ? {} : { cause: first }) });
}

/** How long a `prepare` that failed part-way gets to give back the leases it was granted: no dispose follows to give it a budget. */
const PARTIAL_RELEASE_MS = 30_000;

/**
 * Releases the leases a `prepare` that failed part-way was granted, within
 * 30 seconds, and resolves to the error to throw: `cause` itself when every
 * lease went back, else a new error of its kind naming what did not. A
 * timer, not `AbortSignal.timeout`, so the process stays alive to report.
 */
async function rollback(cause: unknown, release: (signal: AbortSignal) => Promise<void>, notice: (line: string) => void): Promise<unknown> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), PARTIAL_RELEASE_MS);
  try {
    await release(deadline.signal);
    return cause;
  } catch (failure) {
    const detail = messageOf(failure);
    notice(`cleanup after failed prepare: ${detail}`);
    if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, `${cause.message}\n${detail}`, { cause });
    if (cause instanceof EngineError) return new EngineError(cause.code, `${cause.message}\n${detail}`, { retryable: cause.retryable, cause });
    return new EngineError('ENGINE_FAILURE', `${messageOf(cause)}\n${detail}`, { retryable: false, cause });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The provider's sweep of the leases workers left open, bounded by the
 * cleanup budget. A backstop, so a sweep that fails is reported as a line,
 * never as the run's failure: the service still ends an idle browser.
 */
async function sweepLeases(provider: BrowserProvider, context: BrowserReleaseContext): Promise<void> {
  const sweep = provider.sweep?.bind(provider);
  if (sweep === undefined) return;
  let released: unknown;
  try {
    released = await raceAbort(sweep(context), context.signal, `sweeping browsers of "${provider.name}"`);
  } catch (cause) {
    context.log(`could not release the browsers a worker left open: ${messageOf(cause)}`);
    return;
  }
  const ids = Array.isArray(released) ? released.filter(isNonEmptyString) : [];
  if (ids.length > 0) context.log(`released ${ids.length} browser(s) a worker left open: ${ids.join(', ')}`);
}

/**
 * The runner's half of a provider's browsers: in `worker` scope one lease
 * per worker slot, all at once (hosted browsers start in parallel and are
 * billed from the moment they do), each handed to its worker as
 * `BrowserWorkerData`; in `attempt` scope the slots alone, since every handle
 * leases its own. A slot that fails to lease fails the run, and the leases
 * already granted are released, within 30 seconds, before the failure is
 * thrown. `dispose` releases what was leased here, then, unless its
 * deadline passed, has the provider sweep up the leases a worker that died
 * left open, whatever the releases did.
 */
export async function prepareLeases(provider: BrowserProvider, options: EnginePrepareOptions): Promise<EnginePrepareResult<BrowserWorkerData>> {
  const { runId, targetName, maxWorkers: slots } = options;
  if (slots === 0) return {};
  const env = process.env;
  const notice = (line: string): void => options.onEvent({ type: 'notice', message: line });
  const log = (line: string): void => notice(`${provider.name}: ${line}`);
  const releaseContext = (signal: AbortSignal): BrowserReleaseContext => ({ runId, targetName, env, signal, log });
  const worker = (slot: number, lease?: BrowserLease): BrowserWorkerData => ({
    runId,
    targetName,
    slot,
    slots,
    ...(lease === undefined ? {} : { lease: declaredLease(lease) }),
  });
  if ((provider.scope ?? 'worker') === 'attempt') {
    const sweep = async ({ signal }: EngineDisposeOptions): Promise<void> => sweepLeases(provider, releaseContext(signal));
    return { workers: Array.from({ length: slots }, (_, slot) => worker(slot)), dispose: sweep };
  }
  notice(`leasing ${slots} browser(s) from ${provider.name}`);
  const held: BrowserLease[] = [];
  const settled = await Promise.allSettled(
    // `async` so an acquire that throws before its first await is a rejection like any other.
    Array.from({ length: slots }, async (_, slot) => {
      const lease = await acquireLease(provider, {
        runId,
        targetName,
        slot,
        slots,
        env,
        signal: options.signal,
        log: (line) => notice(`${provider.name} (${slot + 1} of ${slots}): ${line}`),
      });
      held.push(lease);
      log(`leased ${lease.id}`);
      return lease;
    }),
  );
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed !== undefined) {
    throw await rollback(failed.reason, (signal) => releaseAll(provider, held.splice(0), releaseContext(signal), PARTIAL_RELEASE_MS), notice);
  }
  const dispose = async ({ signal, timeoutMs }: EngineDisposeOptions): Promise<void> => {
    try {
      await releaseAll(provider, held.splice(0), releaseContext(signal), timeoutMs);
    } finally {
      if (!signal.aborted) await sweepLeases(provider, releaseContext(signal));
    }
  };
  const leases = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  return { workers: leases.map((lease, slot) => worker(slot, lease)), dispose };
}

/** A lease a worker attaches to, and whether the worker (not the runner's `prepare`) acquired it. */
interface WorkerLease {
  readonly lease: BrowserLease;
  readonly owned: boolean;
}

/**
 * The worker's half of a provider's browsers, for one worker scope. In
 * `worker` scope the shared browser attaches to the slot's lease, and one
 * that drops is replaced by a lease the worker acquires itself; in `attempt`
 * scope each handle leases a browser of its own. Each lease is released
 * exactly once, by the side that acquired it.
 */
export class WorkerLeases {
  readonly scope: BrowserProviderScope;
  /** The provider's name, for messages. */
  readonly name: string;
  private readonly run: BrowserWorkerData;
  private readonly env: Readonly<Record<string, string | undefined>> = process.env;
  /** The lease the worker's shared browser attaches to, and whether `endpoint` has handed it out yet. */
  private current: WorkerLease | undefined;
  private attached = false;
  /** Set by `dispose`: a replacement or handle lease that arrives after it is given back, never committed. */
  private disposed = false;

  /**
   * `worker` is what `prepare` handed this worker. A missing or malformed one
   * is a broken invariant: the runner prepares every target before it starts
   * a worker, and caps the workers at the ones `prepare` returned.
   */
  constructor(
    private readonly provider: BrowserProvider,
    worker: unknown,
    private readonly log: (line: string) => void,
  ) {
    this.scope = provider.scope ?? 'worker';
    this.name = provider.name;
    if (!isWorkerData(worker)) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `browser provider "${provider.name}" prepared nothing for this worker; the runner must prepare the target before a worker starts`,
        { retryable: false },
      );
    }
    this.run = worker;
    if (this.scope === 'attempt') return;
    if (worker.lease === undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `worker slot ${worker.slot} has no browser "${provider.name}" leased; the runner must hand each worker the lease prepare made for it`,
        { retryable: false },
      );
    }
    this.current = { lease: worker.lease, owned: false };
  }

  /**
   * The endpoint the worker's shared browser attaches to, in `worker` scope:
   * the slot's lease the first time, and a replacement the worker leases
   * itself every time after, since the connection only asks again once the
   * browser it had dropped. A dead lease is released by the side that
   * acquired it: the worker here, best effort, or the runner. A replacement
   * that arrives once the caller gave up or the worker was disposed is given
   * straight back and never committed.
   */
  async endpoint(signal: AbortSignal): Promise<CdpTarget> {
    const previous = this.current;
    if (previous !== undefined && !this.attached) {
      this.attached = true;
      return this.cdpTarget(previous.lease, signal);
    }
    const lease = await this.acquire(signal);
    if (signal.aborted || this.disposed) {
      await this.provider.release(lease, this.releaseContext(signal)).catch(discard);
      throw new EngineError('CANCELLED', `browser lease from "${this.provider.name}" arrived after the worker gave up; released`, { retryable: false });
    }
    this.current = { lease, owned: true };
    this.attached = true;
    if (previous?.owned === true) await this.provider.release(previous.lease, this.releaseContext(signal)).catch(discard);
    return this.cdpTarget(lease, signal);
  }

  /** Resolves connection credentials inside the worker, separately from the lease handoff. */
  async cdpTarget(lease: BrowserLease, signal: AbortSignal, endpoint = lease.cdpEndpoint): Promise<CdpTarget> {
    const headers = await this.provider.cdpHeaders?.(lease, this.request(signal));
    return { endpoint, ...(headers === undefined ? {} : { headers }) };
  }

  /**
   * Leases a fresh browser for one handle, in `attempt` scope; the handle
   * releases it through `releaseLease` on every path. A lease that arrives
   * once the handle gave up (a provider that ignored the abort) or the worker
   * was disposed is given straight back and never committed.
   */
  async leaseFor(attemptId: string, signal: AbortSignal): Promise<BrowserLease> {
    // A handle that gave up before asking must not start a billed browser only to release it.
    if (signal.aborted) throw new EngineError('CANCELLED', `browser lease from "${this.provider.name}" cancelled`, { retryable: false });
    const lease = await this.acquire(signal, attemptId);
    if (signal.aborted || this.disposed) {
      await this.provider.release(lease, this.releaseContext(signal)).catch(discard);
      throw new EngineError('CANCELLED', `browser lease from "${this.provider.name}" arrived after the attempt ended; released`, { retryable: false });
    }
    return lease;
  }

  /** Releases one lease the worker acquired, bounded by the cleanup budget; a failure is a cleanup error named after the provider. */
  async releaseLease(lease: BrowserLease, signal: AbortSignal): Promise<void> {
    try {
      await raceAbort(this.provider.release(lease, this.releaseContext(signal)), signal, `releasing browser ${lease.id}`);
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError('ENGINE_FAILURE', `browser provider "${this.provider.name}" could not release browser ${lease.id}: ${messageOf(cause)}`, { retryable: false, cause });
    }
  }

  /**
   * Releases the replacement lease the worker acquired for itself; what
   * `prepare` leased is the runner's to release. A worker recycled for a
   * replacement (`reuseSignal`) releases its own replacement too: the
   * replacement worker starts again from the lease `prepare` handed over.
   */
  async dispose({ signal }: EngineDisposeOptions): Promise<void> {
    const current = this.current;
    this.current = undefined;
    this.attached = false;
    this.disposed = true;
    if (current === undefined || !current.owned) return;
    await this.releaseLease(current.lease, signal);
  }

  /** The lease the worker's shared browser rides, in `worker` scope. */
  sharedLease(): BrowserLease | undefined {
    return this.scope === 'worker' ? this.current?.lease : undefined;
  }

  /**
   * How a handle records its browser when the provider records: starts the
   * provider's recording of the browser `lease` names. Undefined when the
   * provider does not record. A start that fails is named after the
   * provider, or is the cancellation when the handle gave up first;
   * `stopProviderRecording` checks the stop.
   */
  recorder(attemptId: string, lease: () => BrowserLease | undefined): ((signal: AbortSignal) => Promise<LeaseRecording>) | undefined {
    const { provider } = this;
    const record = provider.record?.bind(provider);
    if (record === undefined) return undefined;
    const label = `browser provider "${provider.name}"`;
    return async (signal) => {
      const leased = lease();
      if (leased === undefined) throw invalidState(`${label} was asked to record before the attempt had a browser`);
      let recording: unknown;
      try {
        recording = await record(leased, { runId: this.run.runId, targetName: this.run.targetName, attemptId, env: this.env, signal });
      } catch (cause) {
        if (signal.aborted) throw callAborted(signal, `recording from "${provider.name}"`);
        throw new EngineError('ENGINE_FAILURE', `${label} could not start recording browser ${leased.id}: ${messageOf(cause)}`, { retryable: false, cause });
      }
      if (!isProviderRecording(recording)) {
        throw new EngineError('ENGINE_FAILURE', `${label} returned a recording of browser ${leased.id} without a start time and a stop()`, { retryable: false });
      }
      return { recording, provider: label, leaseId: leased.id };
    };
  }

  /**
   * The downloads of the browser `lease` names, when the provider serves
   * them. A read that fails is named after the provider, or is the
   * cancellation when the caller gave up first.
   */
  downloads(lease: () => BrowserLease | undefined): LeaseDownloads | undefined {
    const { provider } = this;
    const served = provider.downloads;
    if (served === undefined) return undefined;
    const label = `browser provider "${provider.name}"`;
    return {
      provider: label,
      dir: served.dir,
      read: async (file, signal, suggestedFilename) => {
        const leased = lease();
        if (leased === undefined) throw invalidState(`${label} was asked for a download before the attempt had a browser`);
        try {
          return await served.read(leased, file, { runId: this.run.runId, targetName: this.run.targetName, env: this.env, signal, suggestedFilename });
        } catch (cause) {
          if (signal.aborted) throw callAborted(signal, `download from "${provider.name}"`);
          throw new EngineError('ENGINE_FAILURE', `${label} could not read download ${file} from browser ${leased.id}: ${messageOf(cause)}`, { retryable: false, cause });
        }
      },
    };
  }

  private request(signal: AbortSignal, attemptId?: string): BrowserRequest {
    const { runId, targetName, slot, slots } = this.run;
    return { runId, targetName, slot, slots, ...(attemptId === undefined ? {} : { attemptId }), env: this.env, signal, log: (line) => this.log(`${this.provider.name}: ${line}`) };
  }

  private acquire(signal: AbortSignal, attemptId?: string): Promise<BrowserLease> {
    return acquireLease(this.provider, this.request(signal, attemptId));
  }

  private releaseContext(signal: AbortSignal): BrowserReleaseContext {
    const { runId, targetName } = this.run;
    return { runId, targetName, env: this.env, signal, log: (line) => this.log(`${this.provider.name}: ${line}`) };
  }
}
