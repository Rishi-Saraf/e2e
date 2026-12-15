/**
 * The routes a session hands what its handle reports on: the app log, the
 * downloads, and the facts the handle runs on. Each holds what arrives
 * before a sink takes it, within a bound.
 */

import { navigationLabel } from '../internal/urls.ts';
import { timestamp } from '../internal/ids.ts';
import { bound } from '../internal/text.ts';
import type { EngineEvent } from './index.ts';
import type { AppEvent, AppLogEntry, AppLogRoute, DownloadRoute, EnvironmentFacts } from './surface.ts';

/**
 * App log entries one attempt keeps: errors and warnings, and `info` apart
 * so chatter never crowds out an error. The step recorder enforces them; the
 * session holds no more than both while no recorder takes its entries.
 */
export const APP_LOG_LIMITS = { errorsAndWarnings: 200, info: 100 } as const;
/** Navigations held while no step recorder takes them, apart from the log lines so neither crowds out the other. */
const MAX_WAITING_NAVIGATIONS = 50;
/** Downloads held while no sink takes them. */
const MAX_WAITING_DOWNLOADS = 50;
const APP_LOG_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info']);

/** The session's app log route; see `AppLogRoute`. */
export function createAppLogRoute(): AppLogRoute {
  let sink: ((event: AppEvent, at: string) => void) | undefined;
  const waiting: { event: AppEvent; at: string }[] = [];
  // While no recorder takes them, each kind waits within its own quota, so
  // chatter before the first step never crowds out an error.
  const held = { errorsAndWarnings: 0, info: 0, navigation: 0 };
  const quota = { ...APP_LOG_LIMITS, navigation: MAX_WAITING_NAVIGATIONS };
  const pass = (event: AppEvent): void => {
    if (sink !== undefined) {
      sink(event, timestamp());
      return;
    }
    const kind = event.kind === 'navigation' ? 'navigation' : event.entry.level === 'info' ? 'info' : 'errorsAndWarnings';
    if (held[kind] >= quota[kind]) return;
    held[kind] += 1;
    waiting.push({ event, at: timestamp() });
  };
  return {
    push(entry) {
      if (APP_LOG_LEVELS.has(entry.level) && typeof entry.text === 'string' && entry.text.trim() !== '') {
        pass({ kind: 'log', entry: { source: entry.source, level: entry.level, text: entry.text } });
      }
    },
    navigated(line) {
      if (typeof line === 'string' && line.trim() !== '') pass({ kind: 'navigation', line });
    },
    route(next) {
      sink = next;
      if (sink === undefined) return;
      for (const { event, at } of waiting.splice(0)) sink(event, at);
      held.errorsAndWarnings = 0;
      held.info = 0;
      held.navigation = 0;
    },
  };
}

/**
 * The session's download route; see `DownloadRoute`. A sink's writes run
 * one at a time, so downloads keep their order on disk; `onFailure` takes
 * each one that failed.
 */
export function createDownloadRoute(onFailure: (cause: unknown) => void): DownloadRoute {
  type Download = Parameters<DownloadRoute['push']>[0];
  type Sink = Parameters<DownloadRoute['route']>[0] & {};
  let sink: Sink | undefined;
  const waiting: Download[] = [];
  let writes: Promise<void> = Promise.resolve();
  const hand = (to: Sink, download: Download): void => {
    let task: ReturnType<Sink>;
    try {
      task = to(download);
    } catch (cause) {
      writes = writes.then(() => {
        onFailure(cause);
      });
      return;
    }
    writes = writes.then(() => (typeof task === 'function' ? task() : task)).catch(onFailure);
  };
  return {
    push(download) {
      if (sink !== undefined) hand(sink, download);
      else if (waiting.length < MAX_WAITING_DOWNLOADS) waiting.push(download);
    },
    route(next) {
      sink = next;
      if (next !== undefined) for (const download of waiting.splice(0)) hand(next, download);
    },
    async settled() {
      for (let current = writes; ; current = writes) {
        await current;
        if (current === writes) return;
      }
    },
  };
}

/**
 * One engine event as an app log entry. A request is one line, method, URL,
 * and status or error; an error status is a warning from 400 and an error
 * from 500, and a request that failed is an error.
 */
export function appLogEntry(event: Extract<EngineEvent, { type: 'console' | 'pageError' | 'network' | 'system' }>): AppLogEntry | undefined {
  switch (event.type) {
    case 'console':
      return { source: 'console', level: event.level, text: event.text };
    case 'pageError':
      return { source: 'error', level: 'error', text: event.text };
    case 'system':
      return { source: 'system', level: event.level, text: event.text };
    case 'network': {
      if (typeof event.method !== 'string' || typeof event.url !== 'string') return undefined;
      const reason = typeof event.statusText === 'string' && event.statusText !== '' ? ` ${event.statusText}` : '';
      const outcome = typeof event.error === 'string' ? event.error : typeof event.status === 'number' ? `${event.status}${reason}` : '';
      const level = typeof event.error === 'string' || (event.status ?? 0) >= 500 ? 'error' : (event.status ?? 0) >= 400 ? 'warning' : 'info';
      return { source: 'network', level, text: `${event.method} ${navigationLabel(event.url)}${outcome === '' ? '' : ` ${outcome}`}` };
    }
  }
}

/** Facts `environment` keeps, and the characters of each key and value once redacted. */
const MAX_ENVIRONMENT_FACTS = 8;
const MAX_ENVIRONMENT_KEY_CHARS = 40;
const MAX_ENVIRONMENT_VALUE_CHARS = 200;

/** The session's environment facts; see `EnvironmentFacts`. */
export function createEnvironmentFacts(): EnvironmentFacts {
  const facts = new Map<string, string>();
  return {
    push(next) {
      if (typeof next !== 'object' || next === null) return;
      for (const [key, value] of Object.entries(next)) {
        if (typeof value !== 'string' || key.trim() === '' || value.trim() === '') continue;
        // Held whole, however long: a cut before redaction could leave a secret's head behind.
        const name = key.trim();
        if (!facts.has(name) && facts.size >= MAX_ENVIRONMENT_FACTS) continue;
        facts.set(name, value.replace(/\s+/g, ' ').trim());
      }
    },
    // Redacted before it is clipped, so no clip leaves the head of a secret behind.
    read: (redact) =>
      facts.size === 0
        ? undefined
        : Object.fromEntries([...facts].map(([name, value]) => [bound(redact(name), MAX_ENVIRONMENT_KEY_CHARS), bound(redact(value), MAX_ENVIRONMENT_VALUE_CHARS)])),
  };
}

/** The events a program's `onEvent` hears; see `SessionEvent`. */
type HeardEvent = Extract<EngineEvent, { readonly type: 'notice' | 'console' | 'pageError' | 'network' | 'system' | 'navigation' | 'error' }>;

/**
 * One event as a program hears it, every text in it redacted: the app can
 * print a password it was handed (`app.basicAuth`, a filled secret) to its
 * console, a URL, or an error.
 */
export function redactHeardEvent<T extends HeardEvent>(event: T, redact: (text: string) => string): T {
  const text = (value: unknown): unknown => (typeof value === 'string' ? redact(value) : value);
  switch (event.type) {
    case 'notice':
      return { ...event, message: redact(String(event.message)) };
    case 'console':
    case 'pageError':
    case 'system':
      return { ...event, text: text(event.text) };
    case 'network':
      return {
        ...event,
        url: text(event.url),
        ...(event.statusText === undefined ? {} : { statusText: text(event.statusText) }),
        ...(event.error === undefined ? {} : { error: text(event.error) }),
      };
    case 'navigation':
      return { ...event, line: text(event.line) };
    case 'error':
      return { ...event, error: redactedError(event.error, redact) };
  }
  return event;
}

/**
 * A failure as a program hears it: an error's own class and fields, its
 * message, stack, and every string its fields hold (`details` among them)
 * redacted, and its cause dropped; anything else as redacted text.
 */
function redactedError(error: unknown, redact: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (!(error instanceof Error)) return redact(typeof error === 'string' ? error : String(error));
  seen.add(error);
  const copy = Object.create(Object.getPrototypeOf(error) as object) as Error;
  for (const [key, value] of Object.entries(error)) {
    if (key === 'cause') continue;
    const field = redactedField(value, redact, seen);
    if (field !== undefined) Object.defineProperty(copy, key, { value: field, enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(copy, 'message', { value: redact(error.message), writable: true, configurable: true });
  if (error.stack !== undefined) Object.defineProperty(copy, 'stack', { value: redact(error.stack), writable: true, configurable: true });
  return copy;
}

/**
 * One field of a failure with every string in it redacted, through arrays
 * and plain objects. Any other object, and a cycle, is left out: what it
 * holds cannot be read to redact.
 */
function redactedField(value: unknown, redact: (text: string) => string, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value !== 'object' || value === null) return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (seen.has(value)) return undefined;
  if (value instanceof Error) return redactedError(value, redact, seen);
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactedField(item, redact, seen));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const fields = Object.entries(value).flatMap(([key, item]) => {
    const field = redactedField(item, redact, seen);
    return field === undefined ? [] : [[key, field] as const];
  });
  return Object.fromEntries(fields);
}

/**
 * Calls a program's listener, whose failure, thrown or as a rejected
 * promise, must never fail the engine call that reported to it nor surface
 * as an unhandled rejection.
 */
export function tell<T>(listener: ((value: T) => unknown) | undefined, value: T): void {
  try {
    const result = listener?.(value);
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') Promise.resolve(result).catch(() => undefined);
  } catch {
    // A listener's own failure is the program's, not the session's.
  }
}
