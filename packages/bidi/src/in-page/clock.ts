/**
 * Page-side fake clock installed into every document when `context.clock` is
 * used. Self-contained so `clock.ts` serializes it via `toString()` and the
 * package build compacts it under `dist/in-page`.
 */

/** Initial clock mode installed in a document. */
export interface PageClockInit {
  readonly mode: 'running' | 'paused' | 'fixed';
  /** Wall time in epoch ms when `mode` is `'paused'` or `'fixed'`, or offset from real `Date.now()` when `'running'`. */
  readonly value: number;
}

/** One command dispatched to the page clock controller. */
export type PageClockCommand =
  | { readonly method: 'install'; readonly ms: number }
  | { readonly method: 'fastForward'; readonly ms: number }
  | { readonly method: 'runFor'; readonly ms: number }
  | { readonly method: 'pauseAt'; readonly ms: number }
  | { readonly method: 'resume' }
  | { readonly method: 'setFixedTime'; readonly ms: number }
  | { readonly method: 'setSystemTime'; readonly ms: number };

/** What the page clock stores at `Symbol.for('e2e.bidi.clock')`. */
export interface BidiClockHost {
  readonly builtins: {
    readonly Date: DateConstructor;
    readonly setTimeout: typeof globalThis.setTimeout;
    readonly clearTimeout: typeof globalThis.clearTimeout;
    readonly requestAnimationFrame: typeof globalThis.requestAnimationFrame;
    readonly cancelAnimationFrame: typeof globalThis.cancelAnimationFrame;
  };
  readonly controller: {
    now(): number;
    apply(command: PageClockCommand): void;
  };
}

/**
 * Installs the fake clock in the current realm (idempotent: returns the
 * existing host when already installed). Self-contained: serialized via `toString()`.
 */
export function installPageClock(init: PageClockInit): BidiClockHost {
  const KEY = Symbol.for('e2e.bidi.clock');
  const existing = Reflect.get(globalThis, KEY) as BidiClockHost | undefined;
  if (existing !== undefined) return existing;

  const NativeDate = globalThis.Date;
  const nativeDateNow = NativeDate.now.bind(NativeDate);
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
  const nativeRaf = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : undefined;
  const nativeCancelRaf = typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : undefined;
  const globalRecord = globalThis as Record<string, unknown>;
  const nativeRic = typeof globalRecord['requestIdleCallback'] === 'function'
    ? (globalRecord['requestIdleCallback'] as (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number).bind(globalThis)
    : undefined;
  const nativeCancelRic = typeof globalRecord['cancelIdleCallback'] === 'function'
    ? (globalRecord['cancelIdleCallback'] as (id: number) => void).bind(globalThis)
    : undefined;
  const nativePerf = globalThis.performance;
  const nativePerfNow = nativePerf !== undefined ? nativePerf.now.bind(nativePerf) : () => nativeDateNow();

  interface ScheduledTimer {
    readonly id: number;
    readonly kind: 'timeout' | 'interval' | 'raf' | 'idle';
    readonly callback: unknown;
    readonly args: readonly unknown[];
    readonly interval: number;
    due: number;
    nativeHandle?: ReturnType<typeof setTimeout> | number | undefined;
    cancelled: boolean;
  }

  let mode: 'running' | 'paused' | 'fixed' = init.mode;
  let realAnchor = nativeDateNow();
  let perfAnchor = nativePerfNow();
  // `wallBase` is the fake wall time at `realAnchor` (for running), the paused time (for paused), or the fixed Date time (for fixed).
  let wallBase = init.mode === 'running' ? realAnchor + init.value : init.value;
  // `monoBase` tracks monotonic time for timers and performance.now.
  let monoBase = init.mode === 'paused' ? init.value : realAnchor;
  let nextTimerId = 1;
  const timers = new Map<number, ScheduledTimer>();

  const currentMono = (): number => {
    if (mode === 'paused') return monoBase;
    return monoBase + (nativeDateNow() - realAnchor);
  };

  const currentWall = (): number => {
    if (mode === 'paused' || mode === 'fixed') return wallBase;
    return wallBase + (nativeDateNow() - realAnchor);
  };

  const invokeTimer = (timer: ScheduledTimer, nowMono: number): void => {
    if (typeof timer.callback === 'function') {
      if (timer.kind === 'raf') {
        (timer.callback as FrameRequestCallback)(Math.max(0, nowMono - perfAnchor));
      } else if (timer.kind === 'idle') {
        (timer.callback as IdleRequestCallback)({ didTimeout: false, timeRemaining: () => 50 });
      } else {
        (timer.callback as (...a: unknown[]) => unknown).apply(globalThis, timer.args as unknown[]);
      }
    } else if (typeof timer.callback === 'string') {
      // oxlint-disable-next-line no-new-func -- HTML spec allows string callbacks in setTimeout/setInterval
      (new Function(timer.callback) as () => void)();
    }
  };

  const clearNative = (timer: ScheduledTimer): void => {
    if (timer.nativeHandle === undefined) return;
    const handle = timer.nativeHandle;
    timer.nativeHandle = undefined;
    if (timer.kind === 'raf' && nativeCancelRaf !== undefined && typeof handle === 'number') nativeCancelRaf(handle);
    else if (timer.kind === 'idle' && nativeCancelRic !== undefined && typeof handle === 'number') nativeCancelRic(handle);
    else if (timer.kind === 'interval') nativeClearInterval(handle);
    else nativeClearTimeout(handle);
  };

  const armNative = (timer: ScheduledTimer): void => {
    if (mode === 'paused' || timer.cancelled) return;
    clearNative(timer);
    const delay = Math.max(0, timer.due - currentMono());
    if (timer.kind === 'raf' && nativeRaf !== undefined) {
      timer.nativeHandle = nativeRaf(() => {
        if (timer.cancelled || !timers.has(timer.id)) return;
        timers.delete(timer.id);
        timer.nativeHandle = undefined;
        invokeTimer(timer, currentMono());
      });
    } else if (timer.kind === 'idle' && nativeRic !== undefined) {
      timer.nativeHandle = nativeRic(() => {
        if (timer.cancelled || !timers.has(timer.id)) return;
        timers.delete(timer.id);
        timer.nativeHandle = undefined;
        invokeTimer(timer, currentMono());
      });
    } else {
      timer.nativeHandle = nativeSetTimeout(() => {
        if (timer.cancelled || !timers.has(timer.id)) return;
        timer.nativeHandle = undefined;
        if (timer.kind === 'interval') {
          timer.due = currentMono() + timer.interval;
          armNative(timer);
        } else {
          timers.delete(timer.id);
        }
        invokeTimer(timer, currentMono());
      }, delay);
    }
  };

  const disarmAllNative = (): void => {
    for (const timer of timers.values()) clearNative(timer);
  };

  const armAllNative = (): void => {
    for (const timer of timers.values()) armNative(timer);
  };

  const addTimer = (kind: ScheduledTimer['kind'], callback: unknown, delay: number, args: readonly unknown[]): number => {
    const id = nextTimerId++;
    const ms = Number.isFinite(delay) && delay > 0 ? delay : 0;
    const step = kind === 'raf' ? 16 : kind === 'idle' ? 0 : ms;
    const timer: ScheduledTimer = {
      id,
      kind,
      callback,
      args,
      interval: kind === 'interval' ? Math.max(1, ms) : 0,
      due: currentMono() + step,
      cancelled: false,
    };
    timers.set(id, timer);
    if (mode !== 'paused') armNative(timer);
    return id;
  };

  const removeTimer = (id: unknown): void => {
    const numeric = Number(id);
    const timer = timers.get(numeric);
    if (timer === undefined) return;
    timer.cancelled = true;
    clearNative(timer);
    timers.delete(numeric);
  };

  const advance = (ticks: number, oneShot: boolean): void => {
    const startMono = currentMono();
    const startWall = currentWall();
    const targetMono = startMono + ticks;
    const prevMode = mode;
    if (prevMode !== 'paused') disarmAllNative();
    mode = 'paused';
    monoBase = startMono;
    wallBase = startWall;
    const firedOnce = new Set<number>();

    const nextDue = (): ScheduledTimer | undefined => {
      let best: ScheduledTimer | undefined;
      for (const timer of timers.values()) {
        if (timer.cancelled || timer.due > targetMono) continue;
        if (oneShot && firedOnce.has(timer.id)) continue;
        if (best === undefined || timer.due < best.due || (timer.due === best.due && timer.id < best.id)) best = timer;
      }
      return best;
    };

    try {
      for (;;) {
        const timer = nextDue();
        if (timer === undefined) break;
        const delta = Math.max(0, timer.due - monoBase);
        monoBase = timer.due;
        if (prevMode !== 'fixed') wallBase += delta;
        if (timer.kind === 'interval') {
          if (oneShot) {
            firedOnce.add(timer.id);
            const steps = Math.floor((targetMono - timer.due) / timer.interval) + 1;
            timer.due += steps * timer.interval;
          } else {
            timer.due += timer.interval;
          }
        } else {
          timers.delete(timer.id);
        }
        invokeTimer(timer, monoBase);
      }
      const remaining = Math.max(0, targetMono - monoBase);
      monoBase = targetMono;
      if (prevMode !== 'fixed') wallBase += remaining;
    } finally {
      realAnchor = nativeDateNow();
      mode = prevMode;
      if (prevMode !== 'paused') armAllNative();
    }
  };

  // Fake Date constructor preserving `instanceof Date` and `Date()` string call.
  function FakeDate(this: unknown, ...args: unknown[]): unknown {
    if (!(this instanceof FakeDate)) {
      return new NativeDate(currentWall()).toString();
    }
    if (args.length === 0) return new NativeDate(currentWall());
    if (args.length === 1) return new NativeDate(args[0] as number | string | Date);
    return new NativeDate(
      args[0] as number,
      args[1] as number,
      (args[2] as number | undefined) ?? 1,
      (args[3] as number | undefined) ?? 0,
      (args[4] as number | undefined) ?? 0,
      (args[5] as number | undefined) ?? 0,
      (args[6] as number | undefined) ?? 0,
    );
  }
  FakeDate.prototype = NativeDate.prototype;
  Object.setPrototypeOf(FakeDate, NativeDate);
  Reflect.set(FakeDate, 'now', () => Math.floor(currentWall()));
  Reflect.set(FakeDate, 'parse', NativeDate.parse.bind(NativeDate));
  Reflect.set(FakeDate, 'UTC', NativeDate.UTC.bind(NativeDate));
  Reflect.set(globalThis, 'Date', FakeDate);

  if (nativePerf !== undefined) {
    try {
      Object.defineProperty(nativePerf, 'now', {
        configurable: true,
        writable: true,
        value: () => Math.max(0, currentMono() - perfAnchor),
      });
    } catch {
      // Non-configurable performance.now on some realms.
    }
  }

  Reflect.set(globalThis, 'setTimeout', (callback: unknown, delay = 0, ...args: unknown[]) => addTimer('timeout', callback, Number(delay), args));
  Reflect.set(globalThis, 'clearTimeout', removeTimer);
  Reflect.set(globalThis, 'setInterval', (callback: unknown, delay = 0, ...args: unknown[]) => addTimer('interval', callback, Number(delay), args));
  Reflect.set(globalThis, 'clearInterval', removeTimer);
  if (nativeRaf !== undefined) {
    Reflect.set(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => addTimer('raf', callback, 16, []));
    Reflect.set(globalThis, 'cancelAnimationFrame', removeTimer);
  }
  if (nativeRic !== undefined) {
    globalRecord['requestIdleCallback'] = (callback: IdleRequestCallback) => addTimer('idle', callback, 0, []);
    globalRecord['cancelIdleCallback'] = removeTimer;
  }

  const fallbackRaf: typeof globalThis.requestAnimationFrame = (cb) => Number(nativeSetTimeout(() => cb(nativePerfNow()), 16));
  const host: BidiClockHost = {
    builtins: {
      Date: NativeDate,
      setTimeout: nativeSetTimeout,
      clearTimeout: nativeClearTimeout,
      requestAnimationFrame: nativeRaf ?? fallbackRaf,
      cancelAnimationFrame: nativeCancelRaf ?? ((id: number) => nativeClearTimeout(id)),
    },
    controller: {
      now: () => currentWall(),
      apply(command: PageClockCommand): void {
        switch (command.method) {
          case 'install': {
            disarmAllNative();
            mode = 'running';
            realAnchor = nativeDateNow();
            perfAnchor = nativePerfNow();
            wallBase = command.ms;
            monoBase = realAnchor;
            armAllNative();
            break;
          }
          case 'runFor':
            advance(command.ms, false);
            break;
          case 'fastForward':
            advance(command.ms, true);
            break;
          case 'pauseAt': {
            const now = currentWall();
            if (command.ms < now) throw new Error('Cannot fast-forward to the past');
            const delta = command.ms - now;
            if (delta > 0) advance(delta, true);
            disarmAllNative();
            monoBase = currentMono();
            wallBase = command.ms;
            realAnchor = nativeDateNow();
            mode = 'paused';
            break;
          }
          case 'resume': {
            if (mode === 'paused') {
              realAnchor = nativeDateNow();
              mode = 'running';
              armAllNative();
            }
            break;
          }
          case 'setFixedTime': {
            const mono = currentMono();
            monoBase = mono;
            wallBase = command.ms;
            realAnchor = nativeDateNow();
            const wasPaused = mode === 'paused';
            mode = 'fixed';
            if (wasPaused) armAllNative();
            break;
          }
          case 'setSystemTime': {
            const mono = currentMono();
            monoBase = mono;
            wallBase = command.ms;
            realAnchor = nativeDateNow();
            break;
          }
        }
      },
    },
  };

  Object.defineProperty(globalThis, KEY, { value: host, configurable: true, writable: false });
  return host;
}
