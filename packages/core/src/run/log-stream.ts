/**
 * `app.logs` and `app.errors`, and a window screen's: the app's console
 * entries and the errors it did not catch, as the engine reported them
 * during one attempt. Redacted when they arrive and again each time they
 * are read or delivered: the first catches a secret of a session beside
 * this one, which that session takes back when it closes, and the second a
 * secret the attempt learns after an entry arrived. A field is cut past
 * 65,536 characters once it is redacted on arrival, so an app that logs
 * megabytes in a loop holds no more than the cap times the entries kept.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry, TargetSession } from '../engine/surface.ts';
import { cutField, redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** Every view `streams` made, so a caller can tell a log read from a call that looks like one. */
const logStreams = new WeakSet<object>();

/** One entry as the store keeps it, with its place in the one sequence both kinds share and the screen it came from, as the engine said. */
interface Kept<T> {
  readonly index: number;
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
}

/** One kind the store keeps: its buffers, each capped on its own, and the subscriptions that take each new entry. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  readonly listeners: Set<(kept: Kept<T>) => void>;
  /** Redacts an entry with what the attempt knows by now. */
  readonly redact: (value: T) => T;
}

/** What the views of one owner read: `app`'s, or one window screen's. */
export interface LogViewParts {
  /** Names the views in errors and steps: `app.logs`, `screen.errors`. */
  readonly owner: 'app' | 'screen';
  /** The screen whose entries the views hold: an engine id, or `FIRST_SCREEN`; undefined for every screen. */
  readonly screen?: string | undefined;
  /** Records `snapshot` as a step. */
  readonly steps: Pick<StepRecorder, 'run'>;
  readonly session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>;
  /**
   * Optional resolver for interactive `run_code` sessions: returns the active
   * open screen's id when `FIRST_SCREEN` has closed while another screen remains
   * open, or `undefined` to keep filtering on `FIRST_SCREEN`.
   */
  readonly resolveFallbackScreen?: (() => Promise<string | undefined>) | undefined;
}

/**
 * What one attempt keeps of the app's console and errors: a test's, a
 * retry's, a serial group member's, a context's. Each entry takes the next
 * index of one sequence shared by both kinds, from 1.
 */
export class AppLogStore {
  private readonly errorsAndWarnings: Kept<LogEntry>[] = [];
  private readonly infoAndDebug: Kept<LogEntry>[] = [];
  private readonly uncaught: Kept<AppError>[] = [];
  private readonly logs: Kind<LogEntry> = {
    name: 'logs',
    buffers: [this.errorsAndWarnings, this.infoAndDebug],
    listeners: new Set(),
    redact: (entry) => redactLogEntry(entry, this.redact),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    listeners: new Set(),
    redact: (error) => redactErrorParts(error, this.redact),
  };
  /** Aborts once the attempt's entries end, which ends every subscription. */
  private readonly ended = new AbortController();
  private last = 0;
  /** Calls to listeners not made yet, in the order the entries came, and whether they are being made now. */
  private readonly deliveries: (() => void)[] = [];
  private delivering = false;

  /** `redact` replaces the secrets the attempt knows: when an entry arrives, and again each time it is read or delivered. */
  constructor(private readonly redact: (text: string) => string) {}

  /**
   * Keeps a `console` entry as a log and an `error` entry as an error. A
   * `traceOnly` entry, any other source, and anything after `close` are
   * the trace's alone.
   */
  push(entry: AppLogEntry, at: string): void {
    if (this.ended.signal.aborted || entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    const origin = { screenId: entry.screenId, firstScreen: entry.firstScreen === true };
    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const redacted = this.logs.redact({ at, level, text: entry.text, ...(location === undefined ? {} : { location }) });
      this.keep(this.logs, buffer, { index: this.last, ...origin, value: { ...redacted, text: cutField(redacted.text), ...(redacted.location === undefined ? {} : { location: { ...redacted.location, url: cutField(redacted.location.url) } }) } });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text, stack: '' };
    const redacted = this.errors.redact({ at, name, message, stack });
    this.keep(this.errors, this.uncaught, { index: this.last, ...origin, value: { ...redacted, name: cutField(redacted.name), message: cutField(redacted.message), stack: cutField(redacted.stack) } });
  }

  /** Ends the attempt's entries: nothing more is kept, and every subscription ends. What is kept stays readable. */
  close(): void {
    this.ended.abort();
  }

  /** `logs` and `errors` of `app`, or of one window screen. */
  streams({ owner, screen, steps, session, resolveFallbackScreen }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>, fallbackId: string | undefined): boolean =>
      fallbackId === undefined
        ? screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen)
        : kept.screenId === fallbackId;
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
      const inView = (kept: Kept<T>, fallbackId: string | undefined): boolean => kept.index > after && matches(kept, fallbackId);
      const held = (fallbackId: string | undefined): Kept<T>[] =>
        kind.buffers.flat().filter((kept) => inView(kept, fallbackId)).toSorted((a, b) => a.index - b.index);
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      const view: LogStream<T> = {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            const fallbackId = await resolveFallbackScreen?.();
            return held(fallbackId).map((kept) => kind.redact(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
        subscribe: (listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): (() => void) => {
          require();
          if (typeof listener !== 'function') {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() takes the function to call with each entry`);
          }

          rejectUnknownOptions(`${api}.subscribe`, options, ['signal']);
          const signal: unknown = options?.signal;
          if (signal !== undefined && !isAbortSignal(signal)) {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() options.signal must be an AbortSignal`);
          }

          let active = true;
          // Whether the replay has begun: an entry that arrives before it is in the replay, so not delivered live first.
          let replaying = false;
          // The last entry this listener had: a replay call and a live call may both carry one.
          let had = after;
          let resolvedTarget: string | undefined;
          // What the view held when `subscribe` was called, and what came before the replay: a full buffer drops its
          // oldest as an entry arrives, so a replay that read the buffer later could miss one. Emptied once the replay
          // has them, as `call` keeps both alive for as long as the subscription lasts.
          const initial =
            resolveFallbackScreen === undefined
              ? held(undefined)
              : kind.buffers.flat().filter((kept) => kept.index > after).toSorted((a, b) => a.index - b.index);
          const early: Kept<T>[] = [];
          const unsubscribe = (): void => {
            active = false;
            initial.length = 0;
            early.length = 0;
            kind.listeners.delete(call);
            signal?.removeEventListener('abort', unsubscribe);
            this.ended.signal.removeEventListener('abort', unsubscribe);
          };
          const call = (kept: Kept<T>): void => {
            if (!replaying) {
              early.push(kept);
              return;
            }

            if (!active || signal?.aborted === true || kept.index <= had || !inView(kept, resolvedTarget)) {
              return;
            }

            had = kept.index;
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            try {
              const result: unknown = listener(kind.redact(kept.value));
              if (typeof result === 'object' && result !== null && 'then' in result) {
                // Not awaited: a listener's promise that rejects must not reach the process as unhandled.
                Promise.resolve(result).catch(() => undefined);
              }
            } catch {
              // A listener runs inside the engine's notification: what it throws must not stop the entries after it, or the attempt.
            }
          };

          // Not through `AbortSignal.any`, which takes only signals of this realm.
          if (signal?.aborted !== true && !this.ended.signal.aborted) {
            signal?.addEventListener('abort', unsubscribe, { once: true });
            this.ended.signal.addEventListener('abort', unsubscribe, { once: true });
            kind.listeners.add(call);
          }

          // Replayed once `subscribe` has returned, so a listener may call what it returned from the start:
          // `const stop = app.logs.subscribe(() => stop())` would otherwise reach `stop` before it is set.
          const startReplay = (): void => {
            replaying = true;
            const replay = [...initial, ...early];
            initial.length = 0;
            early.length = 0;
            this.deliver(replay.map((kept) => () => call(kept)));
          };
          if (resolveFallbackScreen === undefined) {
            queueMicrotask(startReplay);
          } else {
            void resolveFallbackScreen()
              .then((target) => {
                resolvedTarget = target;
              })
              .catch(() => undefined)
              .finally(startReplay);
          }
          return unsubscribe;
        },
      };
      logStreams.add(view);
      return view;
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }

  /** Keeps `kept` in `buffer`, dropping its oldest past the limit, and hands it to each subscription of `kind`. */
  private keep<T>(kind: Kind<T>, buffer: Kept<T>[], kept: Kept<T>): void {
    buffer.push(kept);
    if (buffer.length > LOG_STREAM_LIMIT) {
      buffer.shift();
    }

    // A copy: a listener that subscribes again has had this entry from its replay already.
    this.deliver(Array.from(kind.listeners, (call) => () => call(kept)));
  }

  /**
   * Makes `calls` after the ones already waiting, one at a time. A listener
   * may log, or subscribe, while it runs: what that leads to waits its turn,
   * so every listener gets the entries in the order the store holds them.
   */
  private deliver(calls: readonly (() => void)[]): void {
    this.deliveries.push(...calls);
    if (this.delivering) {
      return;
    }

    this.delivering = true;
    try {
      for (let next = this.deliveries.shift(); next !== undefined; next = this.deliveries.shift()) {
        next();
      }
    } finally {
      this.delivering = false;
    }
  }
}

/** Whether `value` is one of the views `app.logs`, `app.errors`, a screen's, or a watch of them. */
export function isLogStream(value: unknown): boolean {
  return typeof value === 'object' && value !== null && logStreams.has(value);
}

/** Whether `value` works as an `AbortSignal`, whichever realm made it: `instanceof` holds only for this one's. */
function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof value.aborted === 'boolean' &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}

/** `entry` with its text and its location's URL redacted. */
function redactLogEntry(entry: LogEntry, redact: (text: string) => string): LogEntry {
  const { location } = entry;
  return {
    ...entry,
    text: redact(entry.text),
    ...(location === undefined ? {} : { location: { ...location, url: redact(location.url) } }),
  };
}
