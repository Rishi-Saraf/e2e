/**
 * Samples how hard the runner machine worked while tests ran (CPU, event-loop
 * lag, memory, cgroup CPU throttling) and judges whether the load was high
 * enough to explain timeouts and flakes. Advisory only: a reading the OS does
 * not expose is left out, and a failing one never fails the run.
 */

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { AttemptRecord, ResultRecord, SerialAttemptRecord, SerialGroupRecord } from '@e2e-dev/core/lib/run/records';
import type { ReportSystemLoad } from '../report/build.ts';

/** The p99 event-loop delay since the last reset. */
interface EventLoopMonitor {
  enable(): void;
  disable(): void;
  reset(): void;
  p99Ms(): number;
}

/** CPU time in any consistent unit, tagged with its kernel CPU id when known. */
interface CpuTime {
  readonly id?: number;
  readonly idle: number;
  readonly total: number;
}

/** Cumulative cgroup CPU quota periods, and how many of them were throttled. */
interface ThrottleCounts {
  readonly periods: number;
  readonly throttled: number;
}

/** Where the monitor reads the machine from; every member is replaceable for tests. */
export interface SystemLoadProbe {
  platform(): NodeJS.Platform;
  /** Logical CPU count. */
  cpus(): number;
  /** CPU time per online core; on Linux, kernel CPU ids come from `/proc/stat`. */
  cpuCoreTimes(): readonly CpuTime[];
  /** Reads a text file; throws when it is missing. Backs the Linux cgroup and `/proc` readers. */
  readText(file: string): string;
  /** Free and total machine memory in bytes. */
  memoryBytes(): { free: number; total: number };
  /** Memory in use as a percentage, or undefined where the OS does not report it accurately. */
  memoryPercent(): number | undefined;
  /** Cumulative throttle counts for each quota-bearing cgroup ancestor, keyed by directory; undefined without any quota. */
  cgroupThrottleCounts(): ReadonlyMap<string, ThrottleCounts> | undefined;
  /** Monotonic milliseconds. */
  nowMs(): number;
  createEventLoopMonitor(): EventLoopMonitor;
}

/** A running monitor; `stop` ends it and returns the run's load. */
export interface SystemLoadMonitor {
  /** Updates the count of workers running a unit; sampling runs only while active > 0 and not held. */
  observeWorkers(active: number): void;
  /** Pauses sampling while a human holds the run (`--step`, `screen.pause()`). */
  setHeld(held: boolean): void;
  /** Stops sampling and returns the run's load; undefined when no unit ran or no sample was recorded. Safe to call again. */
  stop(): ReportSystemLoad | undefined;
}

const DEFAULT_INTERVAL_MS = 1000;
const EVENT_LOOP_RESOLUTION_MS = 20;
const CGROUP_ROOT = '/sys/fs/cgroup';
/** cgroup v1 reports "no limit" as a page-rounded INT64_MAX; anything this large is unlimited. */
const UNLIMITED_BYTES = 1e15;

const SATURATED = { cpu: 90, eventLoopMs: 250, memory: 90, throttled: 25 } as const;

/** Candidate cgroup directories, the process's own first, then each ancestor up to the mount. */
interface CgroupDirs {
  readonly v2: readonly string[];
  readonly memoryV1: readonly string[];
  readonly cpuV1: readonly string[];
}

interface Snapshot {
  readonly atMs: number;
  readonly cpu: CpuTime;
  readonly throttle: ReadonlyMap<string, ThrottleCounts> | undefined;
}

interface Sample {
  readonly cpuPercent: number;
  readonly eventLoopDelayMs: number;
  readonly memoryPercent: number | undefined;
  readonly cgroupThrottledPercent: number | undefined;
}

interface Totals {
  samples: number;
  saturated: number;
  peakCpuPercent: number;
  peakEventLoopDelayMs: number;
  peakMemoryPercent?: number | undefined;
  peakCgroupThrottledPercent?: number | undefined;
}

/** Active time accumulated across short unit stretches until a sample is due. */
interface PendingWindow {
  elapsedMs: number;
  cpuIdle: number;
  cpuTotal: number;
  eventLoopDelayMs: number;
  memoryPercent: number | undefined;
  throttle: Map<string, { periods: number; throttled: number }>;
  sawThrottle: boolean;
}

function emptyPending(): PendingWindow {
  return {
    elapsedMs: 0,
    cpuIdle: 0,
    cpuTotal: 0,
    eventLoopDelayMs: 0,
    memoryPercent: undefined,
    throttle: new Map(),
    sawThrottle: false,
  };
}

/** Rounds into an integer percentage between 0 and 100. */
function percent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0;
}

/** CPU time of each core in `os.cpus()`. */
function osCoreTimes(): CpuTime[] {
  return os.cpus().map(({ times }, id) => ({ id, idle: times.idle, total: times.user + times.nice + times.sys + times.idle + times.irq }));
}

/**
 * Per-core CPU counters from `/proc/stat` keyed by real kernel CPU id, so
 * sparse online CPU sets (e.g. `cpu0`, `cpu2`, `cpu3`) still match
 * `Cpus_allowed_list`. Undefined when `/proc/stat` is unreadable or empty.
 */
function procStatCoreTimes(readText: SystemLoadProbe['readText']): CpuTime[] | undefined {
  const text = readOptional(readText, '/proc/stat');
  if (text === undefined) return undefined;
  const cores: CpuTime[] = [];
  for (const line of text.split('\n')) {
    const match = /^cpu(\d+)\s+(.+)$/u.exec(line.trim());
    if (match === null) continue;
    const id = Number(match[1]);
    const fields = match[2]!.trim().split(/\s+/u).slice(0, 8).map(Number);
    if (fields.length < 4 || fields.some((value) => !Number.isFinite(value))) continue;
    const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
    const total = fields.reduce((sum, value) => sum + value, 0);
    cores.push({ id, idle, total });
  }
  return cores.length > 0 ? cores : undefined;
}

/** An event-loop delay histogram reporting p99 in milliseconds. */
function nodeEventLoopMonitor(): EventLoopMonitor {
  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS });
  return {
    enable: () => histogram.enable(),
    disable: () => histogram.disable(),
    reset: () => histogram.reset(),
    p99Ms: () => {
      const ms = histogram.percentile(99) / 1e6;
      // The histogram records whole timer intervals, so an idle loop reads as the resolution itself.
      return Number.isFinite(ms) ? Math.max(0, ms - EVENT_LOOP_RESOLUTION_MS) : 0;
    },
  };
}

const WHOLE_NUMBER = /^(\d+)\s*$/u;

/** A file's text, or undefined when it cannot be read. */
function readOptional(readText: SystemLoadProbe['readText'], file: string): string | undefined {
  try {
    return readText(file);
  } catch {
    return undefined;
  }
}

/** The finite integer `pattern` captures from `text`, or undefined. */
function matchInteger(text: string | undefined, pattern: RegExp): number | undefined {
  const digits = text === undefined ? undefined : pattern.exec(text)?.[1];
  const value = digits === undefined ? undefined : Number(digits);
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

/** The integer `pattern` captures from a file, or undefined when the file or the match is missing. */
function readInteger(readText: SystemLoadProbe['readText'], file: string, pattern: RegExp): number | undefined {
  return matchInteger(readOptional(readText, file), pattern);
}

/**
 * A cgroup path under a controller mount, then each ancestor up to the mount
 * itself, since a limit set on a parent binds its children. A path escaping
 * the mount is dropped.
 */
function cgroupAncestors(mount: string, cgroupPath: string | undefined): string[] {
  if (cgroupPath === undefined || cgroupPath.split('/').includes('..')) return [mount];
  const segments = cgroupPath.split('/').filter((segment) => segment !== '' && segment !== '.');
  return [...segments.map((_, index) => path.posix.join(mount, ...segments.slice(0, segments.length - index))), mount];
}

/** Resolves this process's cgroup directories from `/proc/self/cgroup`, falling back to the mount roots. */
function resolveCgroupDirs(readText: SystemLoadProbe['readText']): CgroupDirs {
  let v2Path: string | undefined;
  let memoryPath: string | undefined;
  let cpu: { controllers: string; path: string } | undefined;
  for (const line of (readOptional(readText, '/proc/self/cgroup') ?? '').split('\n')) {
    const match = /^(\d+):([^:]*):(.+)$/u.exec(line.trim());
    if (match === null) continue;
    const [, id, controllers = '', cgroupPath = ''] = match;
    const names = controllers.split(',');
    if (id === '0' && controllers === '') v2Path = cgroupPath;
    if (names.includes('memory')) memoryPath = cgroupPath;
    if (names.includes('cpu')) cpu = { controllers, path: cgroupPath };
  }
  const cpuMount = path.posix.join(CGROUP_ROOT, cpu?.controllers ?? 'cpu');
  return {
    v2: cgroupAncestors(CGROUP_ROOT, v2Path),
    memoryV1: cgroupAncestors(path.posix.join(CGROUP_ROOT, 'memory'), memoryPath),
    cpuV1: cgroupAncestors(cpuMount, cpu?.path),
  };
}

/** The larger of a running peak and a reading that may be absent. */
function peak(current: number | undefined, value: number | undefined): number | undefined {
  if (value === undefined) return current;
  return current === undefined ? value : Math.max(current, value);
}

/**
 * The fullest working set against any binding cgroup v2 limit, or undefined
 * when none applies. The working set leaves out inactive file cache, which
 * the kernel reclaims before it runs out of memory.
 */
function cgroupV2MemoryPercent(readText: SystemLoadProbe['readText'], dirs: readonly string[]): number | undefined {
  let fullest: number | undefined;
  for (const dir of dirs) {
    const max = readInteger(readText, path.posix.join(dir, 'memory.max'), WHOLE_NUMBER);
    const current = readInteger(readText, path.posix.join(dir, 'memory.current'), WHOLE_NUMBER);
    if (max === undefined || max <= 0 || current === undefined) continue;
    const inactiveFile = readInteger(readText, path.posix.join(dir, 'memory.stat'), /^inactive_file\s+(\d+)\s*$/mu);
    fullest = peak(fullest, (Math.max(0, current - (inactiveFile ?? 0)) / max) * 100);
  }
  return fullest;
}

/** As `cgroupV2MemoryPercent`, for cgroup v1, whose unset limit reads as a huge number. */
function cgroupV1MemoryPercent(readText: SystemLoadProbe['readText'], dirs: readonly string[], totalBytes: number): number | undefined {
  let fullest: number | undefined;
  for (const dir of dirs) {
    const limit = readInteger(readText, path.posix.join(dir, 'memory.limit_in_bytes'), WHOLE_NUMBER);
    const usage = readInteger(readText, path.posix.join(dir, 'memory.usage_in_bytes'), WHOLE_NUMBER);
    if (limit === undefined || usage === undefined || limit <= 0 || limit >= UNLIMITED_BYTES || limit >= totalBytes) continue;
    const inactiveFile = readInteger(readText, path.posix.join(dir, 'memory.stat'), /^total_inactive_file\s+(\d+)\s*$/mu);
    fullest = peak(fullest, (Math.max(0, usage - (inactiveFile ?? 0)) / limit) * 100);
  }
  return fullest;
}

/** Memory in use from `/proc/meminfo`, which counts reclaimable cache as available. */
function procMemoryPercent(readText: SystemLoadProbe['readText']): number | undefined {
  const meminfo = readOptional(readText, '/proc/meminfo');
  const total = matchInteger(meminfo, /^MemTotal:\s+(\d+)/mu);
  const available = matchInteger(meminfo, /^MemAvailable:\s+(\d+)/mu);
  return total !== undefined && available !== undefined && total > 0 ? (1 - available / total) * 100 : undefined;
}

/** The `nr_periods` and `nr_throttled` counters of a cgroup's `cpu.stat`. */
function throttleCountsIn(readText: SystemLoadProbe['readText'], dir: string): ThrottleCounts | undefined {
  const stat = readOptional(readText, path.posix.join(dir, 'cpu.stat'));
  const periods = matchInteger(stat, /^nr_periods\s+(\d+)\s*$/mu);
  const throttled = matchInteger(stat, /^nr_throttled\s+(\d+)\s*$/mu);
  return periods === undefined || throttled === undefined ? undefined : { periods, throttled };
}

/**
 * Throttle counts for every ancestor cgroup with a CPU quota: v2 `cpu.max`
 * other than `max`, or v1 `cpu.cfs_quota_us` other than -1. A parent quota
 * can throttle a container even when its own child quota is unused, so every
 * quota-bearing ancestor is tracked. Undefined when no quota applies.
 */
function cgroupThrottleCounts(readText: SystemLoadProbe['readText'], dirs: CgroupDirs): ReadonlyMap<string, ThrottleCounts> | undefined {
  const v2 = new Map<string, ThrottleCounts>();
  for (const dir of dirs.v2) {
    const quota = readInteger(readText, path.posix.join(dir, 'cpu.max'), /^(\d+)\s+\d+\s*$/u);
    const counts = quota === undefined || quota <= 0 ? undefined : throttleCountsIn(readText, dir);
    if (counts !== undefined) v2.set(dir, counts);
  }
  if (v2.size > 0) return v2;
  const v1 = new Map<string, ThrottleCounts>();
  for (const dir of dirs.cpuV1) {
    const quota = readInteger(readText, path.posix.join(dir, 'cpu.cfs_quota_us'), WHOLE_NUMBER);
    const counts = quota === undefined || quota <= 0 ? undefined : throttleCountsIn(readText, dir);
    if (counts !== undefined) v1.set(dir, counts);
  }
  return v1.size > 0 ? v1 : undefined;
}

/** The CPUs this process may run on, from `Cpus_allowed_list` (`0-1,4-5`); undefined when unreadable. */
function linuxAffinity(readText: SystemLoadProbe['readText']): Set<number> | undefined {
  const list = /^Cpus_allowed_list:\s*(\S+)\s*$/mu.exec(readOptional(readText, '/proc/self/status') ?? '')?.[1];
  if (list === undefined) return undefined;
  const allowed = new Set<number>();
  for (const part of list.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(part);
    if (match === null) return undefined;
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    for (let index = first; index <= last; index += 1) allowed.add(index);
  }
  return allowed;
}

/**
 * CPU time summed over the cores the process may use, matching each core's
 * kernel CPU id when present (else its array index). Every core counts when
 * the affinity is unknown or names none of them.
 */
function sumCoreTimes(cores: readonly CpuTime[], allowed: ReadonlySet<number> | undefined): CpuTime {
  const pinned = allowed === undefined ? [] : cores.filter((core, index) => allowed.has(core.id ?? index));
  let idle = 0;
  let total = 0;
  for (const core of pinned.length > 0 ? pinned : cores) {
    idle += core.idle;
    total += core.total;
  }
  return { idle, total };
}

/** The real machine, with any member replaced by `overrides`; the Linux readers go through the resolved `readText`. */
function resolveProbe(overrides: Partial<SystemLoadProbe>): SystemLoadProbe {
  let cgroupDirs: CgroupDirs | undefined;
  const linuxDirs = (): CgroupDirs | undefined => {
    if (probe.platform() !== 'linux') return undefined;
    cgroupDirs ??= resolveCgroupDirs(probe.readText);
    return cgroupDirs;
  };
  const probe: SystemLoadProbe = {
    platform: () => process.platform,
    cpus: () => Math.max(1, os.availableParallelism()),
    cpuCoreTimes: () => (probe.platform() === 'linux' ? (procStatCoreTimes(probe.readText) ?? osCoreTimes()) : osCoreTimes()),
    readText: (file) => readFileSync(file, 'utf8'),
    memoryBytes: () => ({ free: os.freemem(), total: os.totalmem() }),
    memoryPercent: () => {
      const dirs = linuxDirs();
      if (dirs !== undefined) {
        const cgroup =
          cgroupV2MemoryPercent(probe.readText, dirs.v2) ??
          cgroupV1MemoryPercent(probe.readText, dirs.memoryV1, probe.memoryBytes().total);
        // A generous cgroup limit on a tight host still feels host memory pressure.
        return peak(cgroup, procMemoryPercent(probe.readText));
      }
      // macOS free memory leaves out purgeable file cache, so it reads near full on an idle machine.
      if (probe.platform() !== 'win32') return undefined;
      const { free, total } = probe.memoryBytes();
      return total > 0 ? (1 - free / total) * 100 : undefined;
    },
    cgroupThrottleCounts: () => {
      const dirs = linuxDirs();
      return dirs === undefined ? undefined : cgroupThrottleCounts(probe.readText, dirs);
    },
    nowMs: () => performance.now(),
    createEventLoopMonitor: nodeEventLoopMonitor,
    ...overrides,
  };
  return probe;
}

/** Whether a sample crossed any saturation threshold. */
function isSaturated(sample: Sample): boolean {
  return (
    sample.cpuPercent >= SATURATED.cpu ||
    sample.eventLoopDelayMs >= SATURATED.eventLoopMs ||
    (sample.memoryPercent ?? 0) >= SATURATED.memory ||
    (sample.cgroupThrottledPercent ?? 0) >= SATURATED.throttled
  );
}

/** Highest share of quota periods throttled across accumulated per-ancestor deltas; 0 when no period passed. */
function pendingThrottledPercent(pending: PendingWindow): number | undefined {
  if (!pending.sawThrottle) return undefined;
  let highest: number | undefined;
  for (const { periods, throttled } of pending.throttle.values()) {
    highest = peak(highest, periods > 0 ? percent((throttled / periods) * 100) : 0);
  }
  return highest;
}

/**
 * Whether the load warrants a warning. A run that already failed, flaked, or
 * retried warns on shorter or sharper pressure, since load is a likely cause;
 * a green run warns only when pressure was sustained.
 */
function shouldWarn(load: ReportSystemLoad, unstable: boolean): boolean {
  const memory = load.peakMemoryPercent ?? 0;
  if (!unstable) return load.samples >= 3 && (load.saturatedPercent >= 60 || memory >= 95);
  return (
    (load.samples >= 2 && load.saturatedPercent >= 25) ||
    load.peakEventLoopDelayMs >= 500 ||
    memory >= 92 ||
    (load.samples >= 2 && (load.peakCgroupThrottledPercent ?? 0) >= 30)
  );
}

/** Names what saturated and how to relieve it. */
function warningText(load: ReportSystemLoad): string {
  const bottlenecks = [
    ...(load.peakCpuPercent >= SATURATED.cpu ? [`CPU ${load.peakCpuPercent}%`] : []),
    ...((load.peakMemoryPercent ?? 0) >= SATURATED.memory ? [`memory ${load.peakMemoryPercent}%`] : []),
    ...(load.peakEventLoopDelayMs >= SATURATED.eventLoopMs ? [`event-loop lag ${load.peakEventLoopDelayMs}ms`] : []),
    ...((load.peakCgroupThrottledPercent ?? 0) >= SATURATED.throttled
      ? [`cgroup CPU throttled ${load.peakCgroupThrottledPercent}%`]
      : []),
  ];
  const share = load.samples > 1 && load.saturatedPercent > 0 ? `; saturated ${load.saturatedPercent}% of run` : '';
  const advice = load.workers > 1 ? `try lowering workers (currently ${load.workers}) or sharding` : 'try sharding or a larger runner';
  return `runner ran near capacity (${bottlenecks.join(', ')}${share}), which can cause timeouts and flakes; ${advice}`;
}

/** The load with a `warning` when it was high enough to explain timeouts and flakes; `unstable` from `ranUnstable`. */
export function applyLoadWarning(load: ReportSystemLoad, unstable: boolean): ReportSystemLoad {
  return shouldWarn(load, unstable) ? { ...load, warning: warningText(load) } : load;
}

/** The report entry from the run's totals. */
function summarize(totals: Totals, workers: number, cpus: number): ReportSystemLoad {
  return {
    workers,
    cpus,
    samples: totals.samples,
    saturatedPercent: percent((totals.saturated / totals.samples) * 100),
    peakCpuPercent: totals.peakCpuPercent,
    peakEventLoopDelayMs: totals.peakEventLoopDelayMs,
    ...(totals.peakMemoryPercent === undefined ? {} : { peakMemoryPercent: totals.peakMemoryPercent }),
    ...(totals.peakCgroupThrottledPercent === undefined ? {} : { peakCgroupThrottledPercent: totals.peakCgroupThrottledPercent }),
  };
}

const IDLE_MONITOR: SystemLoadMonitor = { observeWorkers: () => undefined, setHeld: () => undefined, stop: () => undefined };

/**
 * Starts sampling the machine every `intervalMs` (default 1000) until `stop`.
 * Without `workers`, sampling waits for `observeWorkers(active)` to report an
 * executing unit and stops when `active` drops back to 0, so boot and shutdown
 * are excluded and a run that never dispatched a unit records no load. A
 * machine the monitor cannot read gets a monitor that reports nothing.
 */
export function startSystemLoadMonitor(options: {
  readonly workers?: number;
  readonly intervalMs?: number;
  readonly probe?: Partial<SystemLoadProbe>;
} = {}): SystemLoadMonitor {
  try {
    return createMonitor(options.workers, options.intervalMs ?? DEFAULT_INTERVAL_MS, resolveProbe(options.probe ?? {}));
  } catch {
    return IDLE_MONITOR;
  }
}

function createMonitor(initialWorkers: number | undefined, intervalMs: number, probe: SystemLoadProbe): SystemLoadMonitor {
  const allowed = probe.platform() === 'linux' ? linuxAffinity(probe.readText) : undefined;
  const cpus = probe.cpus();
  const snapshot = (): Snapshot => ({
    atMs: probe.nowMs(),
    cpu: sumCoreTimes(probe.cpuCoreTimes(), allowed),
    throttle: probe.cgroupThrottleCounts(),
  });
  const eventLoop = probe.createEventLoopMonitor();
  const totals: Totals = { samples: 0, saturated: 0, peakCpuPercent: 0, peakEventLoopDelayMs: 0 };
  let pending = emptyPending();
  let activeWorkers = initialWorkers === undefined ? 0 : Math.max(1, initialWorkers);
  let peakWorkers = activeWorkers;
  let held = false;
  let stopped = false;
  let sampling = false;
  let previous: Snapshot | undefined;
  let timer: NodeJS.Timeout | undefined;

  const commitPending = (): void => {
    const reading: Sample = {
      cpuPercent: pending.cpuTotal > 0 ? percent(((pending.cpuTotal - pending.cpuIdle) / pending.cpuTotal) * 100) : 0,
      eventLoopDelayMs: pending.eventLoopDelayMs,
      memoryPercent: pending.memoryPercent,
      cgroupThrottledPercent: pendingThrottledPercent(pending),
    };
    pending = emptyPending();
    totals.samples += 1;
    if (isSaturated(reading)) totals.saturated += 1;
    totals.peakCpuPercent = Math.max(totals.peakCpuPercent, reading.cpuPercent);
    totals.peakEventLoopDelayMs = Math.max(totals.peakEventLoopDelayMs, reading.eventLoopDelayMs);
    totals.peakMemoryPercent = peak(totals.peakMemoryPercent, reading.memoryPercent);
    totals.peakCgroupThrottledPercent = peak(totals.peakCgroupThrottledPercent, reading.cgroupThrottledPercent);
  };

  /**
   * Folds the active stretch since `previous` into `pending` and commits a
   * sample once enough active time has accumulated (always on a regular tick,
   * or at least 250ms/500ms on a boundary). Carrying short stretches across
   * unit boundaries preserves load across many brief units while idle gaps
   * stay excluded. A failing probe skips the reading.
   */
  const sample = (ifDue = false): void => {
    try {
      const current = snapshot();
      if (previous === undefined) {
        previous = current;
        eventLoop.reset();
        return;
      }
      const elapsedMs = Math.max(0, current.atMs - previous.atMs);
      if (ifDue && elapsedMs === 0) return;
      const totalDelta = Math.max(0, current.cpu.total - previous.cpu.total);
      const idleDelta = Math.max(0, current.cpu.idle - previous.cpu.idle);
      const memory = probe.memoryPercent();
      const lagMs = Math.round(eventLoop.p99Ms());
      pending.elapsedMs += elapsedMs;
      pending.cpuTotal += totalDelta;
      pending.cpuIdle += idleDelta;
      pending.eventLoopDelayMs = Math.max(pending.eventLoopDelayMs, Number.isFinite(lagMs) ? Math.max(0, lagMs) : 0);
      if (memory !== undefined) pending.memoryPercent = peak(pending.memoryPercent, percent(memory));
      if (previous.throttle !== undefined && current.throttle !== undefined) {
        for (const [dir, after] of current.throttle) {
          const before = previous.throttle.get(dir);
          if (before === undefined) continue;
          pending.sawThrottle = true;
          const acc = pending.throttle.get(dir) ?? { periods: 0, throttled: 0 };
          acc.periods += Math.max(0, after.periods - before.periods);
          acc.throttled += Math.max(0, after.throttled - before.throttled);
          pending.throttle.set(dir, acc);
        }
      }
      eventLoop.reset();
      previous = current;
      if (ifDue && pending.elapsedMs < (totals.samples === 0 ? 250 : 500)) return;
      commitPending();
    } catch {
      // Advisory only: the run goes on without this sample.
    }
  };
  const startTimer = (): void => {
    timer = setInterval(() => sample(), intervalMs);
    timer.unref();
  };
  const stopTimer = (): void => {
    clearInterval(timer);
    timer = undefined;
  };
  const syncSampling = (): void => {
    const shouldSample = !stopped && !held && activeWorkers > 0;
    if (shouldSample === sampling) return;
    sampling = shouldSample;
    if (sampling) {
      try {
        previous = snapshot();
        eventLoop.reset();
      } catch {
        // Leave `previous` undefined: the first active tick re-establishes it.
      }
      startTimer();
      return;
    }
    // Settle the active stretch that just ended, then drop the baseline so idle/held time is never charged.
    sample(true);
    stopTimer();
    previous = undefined;
  };

  eventLoop.enable();
  if (activeWorkers > 0) {
    // Establish the initial baseline eagerly so a broken probe fails at start and yields IDLE_MONITOR.
    previous = snapshot();
    sampling = true;
    startTimer();
  }

  return {
    observeWorkers(active) {
      if (stopped) return;
      activeWorkers = Math.max(0, active);
      if (activeWorkers > peakWorkers) peakWorkers = activeWorkers;
      syncSampling();
    },
    setHeld(next) {
      if (stopped || next === held) return;
      held = next;
      syncSampling();
    },
    stop() {
      if (!stopped) {
        stopped = true;
        syncSampling();
        try {
          eventLoop.disable();
        } catch {
          // Nothing left to stop.
        }
      }
      return peakWorkers === 0 || totals.samples === 0 ? undefined : summarize(totals, peakWorkers, cpus);
    },
  };
}

/** A result or serial group as far as `ranUnstable` reads it. */
interface Verdict {
  readonly status: ResultRecord['status'] | SerialGroupRecord['status'];
  readonly attempts: readonly { readonly index: number; readonly status: AttemptRecord['status'] | SerialAttemptRecord['status'] }[];
}

/**
 * Whether any test failed, flaked, timed out, or retried, or the run hit its
 * time limit: the runs where load is a suspect cause. A run a user stopped
 * reached no verdict, so it is not unstable.
 */
export function ranUnstable(verdicts: readonly Verdict[], runErrors: readonly { readonly code: string }[] = []): boolean {
  return (
    runErrors.some((error) => error.code === 'RUN_TIMEOUT') ||
    verdicts.some(
      ({ status, attempts }) =>
        status === 'failed' ||
        status === 'timed-out' ||
        status === 'flaky' ||
        attempts.some((attempt) => attempt.index > 0 || attempt.status === 'timed-out'),
    )
  );
}
