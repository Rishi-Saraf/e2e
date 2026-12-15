/**
 * `app.logs` and `app.errors`: the app's console entries and the errors it
 * did not catch, as the engine reported them during one attempt. Redacted
 * when they arrive and again each time they are read: the first catches a
 * secret of a session beside this one, which that session takes back when
 * it closes, and the second a secret the attempt learns after an entry
 * arrived. A field is cut past 65,536 characters once it is redacted on
 * arrival, so an app that logs megabytes in a loop holds no
 * more than the cap times the entries kept.
 */

import type { AppLogEntry, TargetSession } from '../engine/surface.ts';
import { cutField, redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** An entry the store keeps, with its place in the one sequence both kinds share. */
interface Kept<T> {
  readonly index: number;
  readonly value: T;
}

/** One kind the store keeps: its buffers, each capped on its own. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  /** Redacts an entry with what the attempt knows by now. */
  readonly redact: (value: T) => T;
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
    redact: (entry) => redactLogEntry(entry, this.redact),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    redact: (error) => redactErrorParts(error, this.redact),
  };
  private last = 0;

  /** `redact` replaces the secrets the attempt knows: when an entry arrives, and again each time it is read. */
  constructor(private readonly redact: (text: string) => string) {}

  /** Keeps a `console` entry as a log and an `error` entry as an error. A `traceOnly` entry, and any other source, are the trace's alone. */
  push(entry: AppLogEntry, at: string): void {
    if (entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const redacted = this.logs.redact({ at, level, text: entry.text, ...(location === undefined ? {} : { location }) });
      keep(buffer, { index: this.last, value: { ...redacted, text: cutField(redacted.text), ...(redacted.location === undefined ? {} : { location: { ...redacted.location, url: cutField(redacted.location.url) } }) } });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text, stack: '' };
    const redacted = this.errors.redact({ at, name, message, stack });
    keep(this.uncaught, { index: this.last, value: { ...redacted, name: cutField(redacted.name), message: cutField(redacted.message), stack: cutField(redacted.stack) } });
  }

  /** `app.logs` and `app.errors`. */
  streams(steps: Pick<StepRecorder, 'run'>, session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `app.${kind.name}`;
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      return {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            return kind.buffers
              .flat()
              .filter((kept) => kept.index > after)
              .toSorted((a, b) => a.index - b.index)
              .map((kept) => kind.redact(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
      };
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }
}

/** Keeps `value` in `buffer`, dropping its oldest past the limit. */
function keep<T>(buffer: T[], value: T): void {
  buffer.push(value);
  if (buffer.length > LOG_STREAM_LIMIT) {
    buffer.shift();
  }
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
