/**
 * Self-contained fake clock injected into pages for `context.clock`.
 * Exposes `globalThis.__pwClock` (matching `ClockHost` in `../clock.ts`) with
 * native `builtins` and `controller` methods (`install`, `fastForward`,
 * `runFor`, `pauseAt`, `resume`, `setFixedTime`, `setSystemTime`, `now`,
 * `countTimers`).
 */

import type { ClockCall } from '../../clock.ts';

/**
 * Installs the fake-clock controller on `globalThis.__pwClock` if not already
 * installed. Self-contained so it can be serialized into `addScriptToEvaluateOnNewDocument`.
 */
function installFakeClockRuntime(): void {
  const host = globalThis as Record<string, unknown>;
  if (host['__pwClock'] !== undefined) return;

  const RealDate = globalThis.Date;
  const realPerformanceNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const realSetInterval = globalThis.setInterval.bind(globalThis);
  const realClearInterval = globalThis.clearInterval.bind(globalThis);
  const realRAF = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : undefined;
  const realCancelRAF = typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : undefined;
  const realRIC = typeof globalThis.requestIdleCallback === 'function' ? globalThis.requestIdleCallback.bind(globalThis) : undefined;
  const realCancelRIC = typeof globalThis.cancelIdleCallback === 'function' ? globalThis.cancelIdleCallback.bind(globalThis) : undefined;

  interface TimerEntry {
    id: number;
    kind: 'timeout' | 'interval' | 'raf' | 'ric';
    due: number;
    interval: number;
    callback: (...args: unknown[]) => void;
    args: unknown[];
    realHandle: number | undefined;
  }

  let installed = false;
  let paused = false;
  let replaying = false;
  let fixedTime: number | undefined;
  let baseWall = RealDate.now();
  let basePerf = realPerformanceNow();
  let virtualTime = baseWall;
  let nextTimerId = 1;
  const timers = new Map<number, TimerEntry>();

  const currentNow = (): number => {
    if (fixedTime !== undefined) return fixedTime;
    if (paused || replaying) return virtualTime;
    return baseWall + (realPerformanceNow() - basePerf);
  };

  const syncAnchor = (wall: number): void => {
    baseWall = wall;
    basePerf = realPerformanceNow();
    virtualTime = wall;
  };

  const cancelReal = (entry: TimerEntry): void => {
    if (entry.realHandle === undefined) return;
    realClearTimeout(entry.realHandle);
    entry.realHandle = undefined;
  };

  const fireEntry = (entry: TimerEntry): void => {
    if (!timers.has(entry.id)) return;
    if (entry.kind === 'interval') {
      entry.due = entry.due + Math.max(1, entry.interval);
      if (!paused) scheduleReal(entry);
    } else {
      timers.delete(entry.id);
    }
    if (entry.kind === 'raf') {
      entry.callback(currentNow() - baseWall);
    } else if (entry.kind === 'ric') {
      entry.callback({ didTimeout: false, timeRemaining: () => 50 });
    } else {
      entry.callback(...entry.args);
    }
  };

  const scheduleReal = (entry: TimerEntry): void => {
    cancelReal(entry);
    if (paused) return;
    const delay = Math.max(0, entry.due - currentNow());
    entry.realHandle = Number(
      realSetTimeout(() => {
        entry.realHandle = undefined;
        fireEntry(entry);
      }, delay),
    );
  };

  const rescheduleAll = (): void => {
    for (const entry of timers.values()) {
      if (paused) cancelReal(entry);
      else scheduleReal(entry);
    }
  };

  const nextDueTimer = (upTo: number): TimerEntry | undefined => {
    let best: TimerEntry | undefined;
    for (const entry of timers.values()) {
      if (entry.due <= upTo && (best === undefined || entry.due < best.due || (entry.due === best.due && entry.id < best.id))) {
        best = entry;
      }
    }
    return best;
  };

  const ensureInstalled = (initialMs = 0): void => {
    if (installed) return;
    installed = true;
    syncAnchor(initialMs);

    const FakeDate = function Date(this: unknown, ...args: unknown[]) {
      if (!(this instanceof FakeDate)) return new RealDate(currentNow()).toString();
      if (args.length === 0) return new RealDate(currentNow());
      if (args.length === 1) return new RealDate(args[0] as number | string | Date);
      return new RealDate(
        args[0] as number,
        args[1] as number,
        (args[2] as number | undefined) ?? 1,
        (args[3] as number | undefined) ?? 0,
        (args[4] as number | undefined) ?? 0,
        (args[5] as number | undefined) ?? 0,
        (args[6] as number | undefined) ?? 0,
      );
    };
    Object.defineProperty(FakeDate, 'prototype', { value: RealDate.prototype });
    Object.assign(FakeDate, {
      now: () => Math.floor(currentNow()),
      parse: RealDate.parse,
      UTC: RealDate.UTC,
    });
    Object.defineProperty(globalThis, 'Date', { value: FakeDate, configurable: true, writable: true });

    const perfBase = currentNow();
    Object.defineProperty(performance, 'now', {
      configurable: true,
      writable: true,
      value: () => Math.max(0, currentNow() - perfBase),
    });

    const addTimer = (kind: TimerEntry['kind'], fn: unknown, delayMs: number, args: unknown[]): number => {
      const id = nextTimerId++;
      const callback =
        typeof fn === 'function'
          ? (fn as (...a: unknown[]) => void)
          : () => {
              // oxlint-disable-next-line no-eval -- timer string handler
              (0, eval)(String(fn));
            };
      const delay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
      const entry: TimerEntry = {
        id,
        kind,
        due: currentNow() + delay,
        interval: kind === 'interval' ? Math.max(1, delay) : 0,
        callback,
        args,
        realHandle: undefined,
      };
      timers.set(id, entry);
      if (!paused) scheduleReal(entry);
      return id;
    };

    const removeTimer = (id: unknown): void => {
      const num = Number(id);
      const entry = timers.get(num);
      if (entry === undefined) return;
      cancelReal(entry);
      timers.delete(num);
    };

    globalThis.setTimeout = ((fn: unknown, delay = 0, ...args: unknown[]) => addTimer('timeout', fn, Number(delay), args)) as typeof setTimeout;
    globalThis.clearTimeout = removeTimer as typeof clearTimeout;
    globalThis.setInterval = ((fn: unknown, delay = 0, ...args: unknown[]) => addTimer('interval', fn, Number(delay), args)) as typeof setInterval;
    globalThis.clearInterval = removeTimer as typeof clearInterval;

    if (realRAF !== undefined) {
      globalThis.requestAnimationFrame = (cb) => addTimer('raf', cb, 16, []);
      globalThis.cancelAnimationFrame = removeTimer;
    }
    if (realRIC !== undefined) {
      globalThis.requestIdleCallback = (cb, opts) => addTimer('ric', cb, opts?.timeout ?? 1, []);
      globalThis.cancelIdleCallback = removeTimer;
    }
  };

  const controller = {
    now: () => currentNow(),
    countTimers: () => timers.size,
    replay(fn: () => void): void {
      replaying = true;
      try {
        fn();
      } finally {
        replaying = false;
        syncAnchor(virtualTime);
        if (!paused) rescheduleAll();
      }
    },
    install(time?: number): void {
      if (installed) return;
      ensureInstalled(time ?? RealDate.now());
    },
    runFor(ticks: number): void {
      ensureInstalled(0);
      const wasPaused = paused;
      paused = true;
      rescheduleAll();
      const target = currentNow() + ticks;
      try {
        for (;;) {
          const entry = nextDueTimer(target);
          if (entry === undefined) break;
          syncAnchor(entry.due);
          fireEntry(entry);
        }
        syncAnchor(target);
      } finally {
        paused = wasPaused;
        if (!paused) rescheduleAll();
      }
    },
    fastForward(ticks: number): void {
      ensureInstalled(0);
      const wasPaused = paused;
      paused = true;
      rescheduleAll();
      const target = currentNow() + ticks;
      const fired = new Set<number>();
      try {
        for (;;) {
          const due = [...timers.values()]
            .filter((entry) => entry.due <= target && !fired.has(entry.id))
            .toSorted((a, b) => a.due - b.due || a.id - b.id);
          const entry = due[0];
          if (entry === undefined) break;
          fired.add(entry.id);
          syncAnchor(entry.due);
          if (entry.kind === 'interval') {
            while (entry.due <= target) entry.due += Math.max(1, entry.interval);
            entry.callback(...entry.args);
          } else {
            timers.delete(entry.id);
            if (entry.kind === 'raf') entry.callback(currentNow() - baseWall);
            else if (entry.kind === 'ric') entry.callback({ didTimeout: false, timeRemaining: () => 50 });
            else entry.callback(...entry.args);
          }
        }
        syncAnchor(target);
      } finally {
        paused = wasPaused;
        if (!paused) rescheduleAll();
      }
    },
    pauseAt(time: number): void {
      ensureInstalled(0);
      const now = currentNow();
      if (time < now) throw new Error('Cannot fast-forward to the past');
      paused = true;
      rescheduleAll();
      this.fastForward(time - now);
      paused = true;
      syncAnchor(time);
      rescheduleAll();
    },
    resume(): void {
      ensureInstalled(0);
      const now = currentNow();
      fixedTime = undefined;
      paused = false;
      syncAnchor(now);
      rescheduleAll();
    },
    setFixedTime(time: number): void {
      ensureInstalled(time);
      fixedTime = time;
      syncAnchor(time);
    },
    setSystemTime(time: number): void {
      ensureInstalled(time);
      const delta = time - currentNow();
      if (fixedTime !== undefined) fixedTime = time;
      syncAnchor(time);
      for (const entry of timers.values()) entry.due += delta;
      if (!paused) rescheduleAll();
    },
  };

  host['__pwClock'] = {
    builtins: {
      setTimeout: realSetTimeout,
      clearTimeout: realClearTimeout,
      setInterval: realSetInterval,
      clearInterval: realClearInterval,
      requestAnimationFrame: realRAF ?? ((cb: FrameRequestCallback) => realSetTimeout(() => cb(realPerformanceNow()), 16)),
      cancelAnimationFrame: realCancelRAF ?? realClearTimeout,
      requestIdleCallback: realRIC,
      cancelIdleCallback: realCancelRIC,
    },
    controller,
  };
}

/** Source string that installs the fake clock runtime and replays `calls` on a new document. */
export function clockInitScript(calls: readonly ClockCall[]): string {
  const replay = calls
    .map((call) => {
      if (call.method === 'resume') return 'c.resume();';
      return `c.${call.method}(${JSON.stringify(call.ms)});`;
    })
    .join('\n');
  return `(() => {
    (${installFakeClockRuntime.toString()})();
    const c = globalThis.__pwClock.controller;
    c.replay(() => {
      ${replay}
    });
  })();`;
}

/** Source expression that ensures the fake clock runtime is installed and applies one `ClockCall`. */
export function clockCallExpression(call: ClockCall): string {
  const invocation = call.method === 'resume' ? 'c.resume()' : `c.${call.method}(${JSON.stringify(call.ms)})`;
  return `(() => {
    (${installFakeClockRuntime.toString()})();
    const c = globalThis.__pwClock.controller;
    ${invocation};
  })()`;
}
