/**
 * Attempt-scoped passive request tracking (`context.trackRequests`): records
 * matching page requests across every tab and replacement context so tests can
 * wait after the action, inspect call history, and assert counts without
 * intercepting traffic through `context.route`.
 */

import { types } from 'node:util';
import type { BrowserContext, Request, Response } from 'playwright-core';
import {
  expectable,
  obj,
  pollCondition,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  withTimeout,
  type EngineStepFactory,
  type Expectable,
  type WebResponse,
} from '@e2e-dev/core/engine';
import type { RouteMatcher, WebRequest } from './browser.ts';
import {
  declaredContentLength,
  isHttpUrl,
  isTextLikeMediaType,
  mediaTypeOf,
  NO_BODY_STATUSES,
  raceTimeout,
  timingOf,
  webRequest,
} from './network.ts';
import { callTimedOut, timeoutOption, waitDeadline } from './page-members.ts';
import { patternLabel, routeMethodMatches, toWaitPattern } from './route-pattern.ts';
import { ErrorLatch, isClassified, message as causeMessage } from './support.ts';
import { urlPattern } from './url-glob.ts';

/** Max requests one tracker retains so a runaway polling page cannot exhaust memory. */
const MAX_TRACKED_REQUESTS = 2_000;
/** Max raw bytes eagerly buffered for one response body; larger bodies fall back to live reads. */
const MAX_CAPTURE_BODY_BYTES = 512 * 1024;
/** Max total eagerly buffered response body bytes across one tracker. */
const MAX_TRACKER_BODY_BYTES = 16 * 1024 * 1024;
/** Max milliseconds background eager body capture waits before leaving the body to an on-demand read. */
const EAGER_BODY_TIMEOUT_MS = 2_000;
/** Max observed requests listed in an assertion or timeout diagnostic message. */
const MAX_DIAGNOSTIC_REQUESTS = 8;

/** Options for `context.trackRequests`. */
export interface TrackRequestsOptions {
  /**
   * Eagerly buffer bounded `http(s)` response bodies as responses arrive so
   * `response.body()`, `response.text()`, and `response.json()` keep working
   * after the page navigates or evicts its network buffer. Defaults to `true`.
   */
  readonly captureBodies?: boolean;
}

/** Options for `tracker.waitFor`. */
export interface TrackedRequestWaitOptions {
  /** Maximum milliseconds to wait. Defaults to `config.actionTimeout`, capped by the test deadline. */
  readonly timeout?: number;
  /**
   * When `waitFor` resolves:
   * - `'settled'` (default): once a response arrives or the request fails.
   * - `'request'`: as soon as the page sends the request, before any response arrives.
   */
  readonly stage?: 'request' | 'settled';
}

/**
 * One page request recorded by `context.trackRequests`, together with its
 * outcome. Extends `WebRequest` so `url`, `method`, `headers`, and `postData`
 * sit directly on the entry.
 */
export interface TrackedRequest extends WebRequest {
  /** Browser resource classification (`'fetch'`, `'xhr'`, `'document'`, ...). */
  readonly resourceType: string;
  /** ISO-8601 timestamp when the request started. */
  readonly startedAt: string;
  /** Elapsed milliseconds once a response or failure settled; `undefined` while pending. */
  readonly durationMs?: number;
  /** Lifecycle state of this request at the moment the snapshot was read. */
  readonly state: 'pending' | 'responded' | 'failed';
  /** The response once headers arrived; `undefined` while pending or when the request failed first, so narrow it before `expect(entry.response).toBeOK()`. */
  readonly response?: WebResponse;
  /** Browser failure text (e.g. `'net::ERR_CONNECTION_REFUSED'`, `'net::ERR_ABORTED'`) when `state === 'failed'`. */
  readonly error?: string;
}

/** Auto-retrying matchers attached to a `RequestTracker` via `expect(tracker)`. */
export interface RequestTrackerExpectation {
  /** Inverts the matcher. */
  readonly not: RequestTrackerExpectation;
  /** Waits until the tracker has recorded `expected` matching requests. */
  toHaveCount(expected: number, options?: { timeout?: number }): Promise<void>;
  /** Waits until at least one matching request has been recorded (with `.not`, asserts zero). */
  toHaveBeenCalled(options?: { timeout?: number }): Promise<void>;
}

/** A live request log returned by `context.trackRequests`. */
export interface RequestTracker extends Expectable<RequestTrackerExpectation> {
  /** Immutable snapshot of all recorded matching requests, in request-start order. */
  requests(): readonly TrackedRequest[];
  /** Number of matching requests seen so far; keeps counting past the 2,000 entries `requests()` retains. */
  readonly count: number;
  /** First recorded matching request, or `undefined` if none yet. */
  first(): TrackedRequest | undefined;
  /** Most recent recorded matching request, or `undefined` if none yet. */
  last(): TrackedRequest | undefined;
  /** Matching request at 0-based `index` (negative indices count from the end), or `undefined`. */
  at(index: number): TrackedRequest | undefined;
  /**
   * Waits for the next unconsumed matching request (cursor-based; sees
   * requests already recorded before `waitFor()` was called).
   */
  waitFor(options?: TrackedRequestWaitOptions): Promise<TrackedRequest>;
  waitFor(
    predicate: (entry: TrackedRequest) => boolean | Promise<boolean>,
    options?: TrackedRequestWaitOptions,
  ): Promise<TrackedRequest>;
  /** Clears recorded requests and resets the wait cursor without stopping tracking. */
  clear(): void;
  /** Stops recording new requests. Previously recorded requests remain readable. Idempotent. */
  stop(): Promise<void>;
  /** Stops tracking on `await using`. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Pattern shapes accepted by `context.trackRequests`. */
export type TrackRequestsPattern =
  | string
  | RegExp
  | RouteMatcher
  | ((request: WebRequest) => boolean);

/** One active tracker registered on `RequestTrackerHub`. */
interface TrackerSink {
  onRequest(request: Request, view: WebRequest): void;
  onResponse(response: Response): void;
  onRequestFailed(request: Request): void;
  onDispose(): void;
}

/**
 * Per-handle hub that binds Playwright `BrowserContext` network listeners
 * lazily once a tracker is active (including replacement contexts after
 * `app.clearState()` or `storage.set()`) and fans events out to active
 * `RequestTracker`s. Untracked tests bind no listeners at all.
 */
export class RequestTrackerHub {
  private readonly sinks = new Set<TrackerSink>();
  private readonly disposers = new Set<() => void>();
  private context: BrowserContext | undefined;
  private boundContext: BrowserContext | undefined;
  private disposed = false;

  constructor(private readonly latch: ErrorLatch) {}

  /** Whether the owning browser handle has been disposed. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Subscribes `listener` to handle disposal independently of network tracking; returns an unsubscribe function. */
  onDispose(listener: () => void): () => void {
    if (this.disposed) {
      listener();
      return () => undefined;
    }
    this.disposers.add(listener);
    return () => {
      this.disposers.delete(listener);
    };
  }

  /** Records the active `BrowserContext` and binds listeners immediately only if a tracker is already active. */
  attach(context: BrowserContext): void {
    this.context = context;
    if (this.sinks.size > 0) this.ensureBound();
  }

  /** Binds passive listeners to the current `BrowserContext` at most once. */
  private ensureBound(): void {
    const context = this.context;
    if (context === undefined || this.boundContext === context) return;
    this.boundContext = context;
    context.on('request', (request) => {
      if (this.sinks.size === 0 || request.serviceWorker() !== null) return;
      const view = webRequest(request);
      for (const sink of Array.from(this.sinks)) sink.onRequest(request, view);
    });
    context.on('response', (response) => {
      if (this.sinks.size === 0 || response.request().serviceWorker() !== null) return;
      for (const sink of Array.from(this.sinks)) sink.onResponse(response);
    });
    context.on('requestfailed', (request) => {
      if (this.sinks.size === 0 || request.serviceWorker() !== null) return;
      for (const sink of Array.from(this.sinks)) sink.onRequestFailed(request);
    });
  }

  /** Registers a tracker sink and returns an idempotent detach function. */
  register(sink: TrackerSink): () => void {
    if (this.disposed) {
      sink.onDispose();
      return () => undefined;
    }
    this.sinks.add(sink);
    this.ensureBound();
    return () => {
      this.sinks.delete(sink);
    };
  }

  /** Latches an error thrown by a tracker's synchronous filter predicate so it surfaces on the next step. */
  latchPredicateError(cause: unknown): void {
    this.latch.latch(
      isClassified(cause)
        ? cause
        : new TestError('ACTION_FAILED', `trackRequests predicate failed: ${causeMessage(cause)}`, { cause }),
    );
  }

  /** Detaches all trackers and aborts pending waits when the handle closes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.context = undefined;
    this.boundContext = undefined;
    const activeSinks = [...this.sinks];
    this.sinks.clear();
    const activeDisposers = [...this.disposers];
    this.disposers.clear();
    for (const sink of activeSinks) sink.onDispose();
    for (const notify of activeDisposers) notify();
  }
}

/** Whether a `Content-Disposition` header declares the `attachment` disposition type (ignoring filename parameters). */
function isAttachmentDisposition(contentDisposition: string | undefined): boolean {
  if (contentDisposition === undefined) return false;
  return contentDisposition.split(';', 1)[0]?.trim().toLowerCase() === 'attachment';
}

/** Awaits `response.finished()` or an early `requestfailed` signal within `deadlineMs`. */
function waitTransfer(
  response: Response,
  failed: Promise<string>,
  deadlineMs: number,
): Promise<string | null | undefined> {
  return raceTimeout(
    Promise.race<string | null | undefined>([
      response.finished().then(
        (err) => (err instanceof Error ? response.request().failure()?.errorText : null),
        // `finished()` rejects when a page/tab closes before transfer ends; only treat as a
        // network failure when Playwright itself recorded `request.failure()`, else unknown.
        () => response.request().failure()?.errorText,
      ),
      failed,
    ]),
    deadlineMs,
  );
}

/** Whether `value` is a Promise/thenable (used to catch async filter predicates passed to `trackRequests`). */
function isThenable(value: unknown): boolean {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** Validates `options` passed to `context.trackRequests`. */
export function parseTrackRequestsOptions(options: unknown): { readonly captureBodies: boolean } {
  if (options === undefined) return { captureBodies: true };
  rejectUnknownOptions('context.trackRequests', options as object, ['captureBodies']);
  const captureBodies = (options as TrackRequestsOptions).captureBodies;
  if (captureBodies !== undefined && typeof captureBodies !== 'boolean') {
    throw new TestError('INVALID_ARGUMENT', 'context.trackRequests option captureBodies must be a boolean');
  }
  return { captureBodies: captureBodies ?? true };
}

/** Masks query and fragment values on a string pattern so signed query tokens never enter step labels or diagnostics. */
function maskPatternString(raw: string): string {
  const queryIdx = raw.indexOf('?');
  const hashIdx = raw.indexOf('#');
  if (queryIdx === -1 && hashIdx === -1) return raw;
  if (queryIdx !== -1 && (hashIdx === -1 || queryIdx < hashIdx)) {
    return `${raw.slice(0, queryIdx)}?…${hashIdx !== -1 ? '#…' : ''}`;
  }
  return `${raw.slice(0, hashIdx)}#…`;
}

/** Diagnostic-safe step/error label for a `context.trackRequests` pattern. */
export function trackPatternLabel(pattern: unknown): string {
  if (pattern === undefined) return '"**/*"';
  if (typeof pattern === 'string') return JSON.stringify(maskPatternString(pattern));
  if (types.isRegExp(pattern)) return 'RegExp';
  if (typeof pattern === 'object' && pattern !== null && 'method' in pattern && 'url' in pattern) {
    const { method, url } = pattern as { method?: unknown; url?: unknown };
    if (typeof method === 'string') {
      if (typeof url === 'string') {
        return `${method.toUpperCase()} ${JSON.stringify(maskPatternString(url))}`;
      }
      if (types.isRegExp(url)) {
        return `${method.toUpperCase()} RegExp`;
      }
    }
  }
  return patternLabel(pattern);
}

/** Compiles a `context.trackRequests` pattern into a synchronous predicate and a safe step label. */
export function compileTrackPattern(
  pattern: TrackRequestsPattern | undefined,
  baseHref: () => string,
): { readonly matches: (request: WebRequest) => boolean; readonly label: string } {
  if (pattern === undefined) {
    return { matches: () => true, label: '"**/*"' };
  }
  const normalized = toWaitPattern('context.trackRequests', pattern);
  const label = trackPatternLabel(pattern);
  if (typeof normalized === 'function') {
    return {
      matches: (request) => {
        const result: unknown = normalized(request);
        if (isThenable(result)) {
          // Swallow any eventual rejection so it never surfaces as unhandled.
          void Promise.resolve(result).catch(() => undefined);
          throw new TestError(
            'INVALID_ARGUMENT',
            'context.trackRequests filter predicate must be synchronous; use tracker.waitFor(predicate) for async matching',
          );
        }
        return Boolean(result);
      },
      label,
    };
  }
  const compiled = urlPattern(normalized.url, baseHref);
  return {
    matches: (request) => compiled.matches(request.url) && routeMethodMatches(normalized, request.method),
    label,
  };
}

/** Validates `tracker.waitFor` arguments (optional predicate + optional `{ timeout, stage }`). */
function parseWaitArgs(
  first: unknown,
  second: unknown,
): {
  readonly predicate: ((entry: TrackedRequest) => boolean | Promise<boolean>) | undefined;
  readonly stage: 'request' | 'settled';
  readonly options: TrackedRequestWaitOptions | undefined;
} {
  let predicate: ((entry: TrackedRequest) => boolean | Promise<boolean>) | undefined;
  let options: TrackedRequestWaitOptions | undefined;
  if (typeof first === 'function') {
    predicate = first as (entry: TrackedRequest) => boolean | Promise<boolean>;
    options = second as TrackedRequestWaitOptions | undefined;
  } else {
    if (second !== undefined) {
      throw new TestError('INVALID_ARGUMENT', 'tracker.waitFor takes (options?) or (predicate, options?)');
    }
    options = first as TrackedRequestWaitOptions | undefined;
  }
  rejectUnknownOptions('tracker.waitFor', options, ['timeout', 'stage']);
  timeoutOption(options);
  const stage = options?.stage ?? 'settled';
  if (stage !== 'request' && stage !== 'settled') {
    throw new TestError('INVALID_ARGUMENT', `tracker.waitFor stage must be "request" or "settled", got ${JSON.stringify(stage)}`);
  }
  return { predicate, stage, options };
}

/** Masks query and fragment values in diagnostic URLs so unregistered signed tokens never enter failure logs. */
function diagnosticUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const base = `${parsed.origin}${parsed.pathname}`;
    const query = parsed.search === '' ? '' : '?…';
    const hash = parsed.hash === '' ? '' : '#…';
    return `${base}${query}${hash}`;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

/**
 * Formats recorded requests for assertion and timeout failure messages.
 * Includes only method, redacted URL (origin + path, query/fragment values
 * masked), and status/state/error — never headers, `postData`, or response
 * bodies — and caps the list length.
 */
function formatObserved(entries: readonly InternalEntry[], totalMatched: number): string {
  const retained = entries.length;
  const dropped = totalMatched - retained;
  const heading =
    dropped > 0
      ? `${totalMatched} requests (${retained} retained; ${dropped} dropped after the ${MAX_TRACKED_REQUESTS}-request retention cap)`
      : `${retained} ${retained === 1 ? 'request' : 'requests'}`;
  if (retained === 0) return heading;
  const shown = entries.slice(-MAX_DIAGNOSTIC_REQUESTS);
  const offset = retained - shown.length;
  const lines = shown.map((entry, idx) => {
    const outcome =
      entry.state === 'responded'
        ? String(entry.responseStatus ?? '')
        : entry.state === 'failed'
          ? `failed: ${entry.error ?? 'failed'}`
          : 'pending';
    return `  ${offset + idx + 1}. ${entry.request.method} ${diagnosticUrl(entry.request.url)} (${outcome})`;
  });
  const omitted = offset > 0 ? [`  ... ${offset} earlier ${offset === 1 ? 'request' : 'requests'} omitted`] : [];
  return [heading, ...omitted, ...lines].join('\n');
}

/** Mutable internal record for one tracked request; exposed only via immutable `TrackedRequest` snapshots. */
interface InternalEntry {
  readonly request: WebRequest;
  readonly resourceType: string;
  readonly startedAt: string;
  durationMs: number | undefined;
  state: 'pending' | 'responded' | 'failed';
  responseStatus: number | undefined;
  response: WebResponse | undefined;
  loadBody: (() => Promise<Buffer>) | undefined;
  error: string | undefined;
  consumed: boolean;
  wakeFailure: ((errorText: string) => void) | undefined;
}

/** Wraps `base`'s metadata with a caller-provided body reader (used to scope predicate reads to `waitFor`). */
function wrapResponse(base: WebResponse, body: () => Promise<Buffer>): WebResponse {
  const text = async (): Promise<string> => new TextDecoder().decode(await body());
  return {
    url: base.url,
    status: base.status,
    headers: base.headers,
    body,
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
    text,
  };
}

/**
 * Builds one `RequestTracker` attached to `hub`, recording steps through `step`
 * and checking `throwPending` (the handle's error latch) on async calls.
 */
export function createRequestTracker(
  hub: RequestTrackerHub,
  step: EngineStepFactory,
  throwPending: () => void,
  pattern: { readonly matches: (request: WebRequest) => boolean; readonly label: string },
  trackerOptions: { readonly captureBodies: boolean },
): RequestTracker {
  const entries: InternalEntry[] = [];
  let byRequest = new WeakMap<Request, InternalEntry>();
  const listeners = new Set<() => void>();
  let totalMatched = 0;
  let cursor = 0;
  let generation = 0;
  let pendingCount = 0;
  let stopped = false;
  let bodyBudget = { remaining: MAX_TRACKER_BODY_BYTES };

  const notify = (): void => {
    for (const wake of Array.from(listeners)) wake();
  };

  const advanceCursor = (): void => {
    while (cursor < entries.length && entries[cursor]!.consumed) cursor += 1;
  };

  const readTrackedBody = step({ name: 'context.trackRequests.body' }, (call, load: () => Promise<Buffer>) => {
    const waitMs = Math.round(waitDeadline(call.timeoutMs).remaining());
    return raceAbort(
      withTimeout(load(), waitMs, () => new TestError('ACTION_FAILED', `trackRequests: response body did not finish within ${waitMs}ms`)),
      call.signal,
      'trackRequests body',
    );
  });

  /** Builds a `WebResponse` backed by an optional eager bounded capture and a lazy fallback reader. */
  const buildResponse = (
    response: Response,
    request: Request,
    eager: {
      readonly promise: Promise<{ readonly bytes: Buffer | undefined; readonly failure: string | undefined }> | undefined;
      readonly immediateEmpty: boolean;
    },
  ): { readonly response: WebResponse; readonly load: () => Promise<Buffer> } => {
    let cached: Promise<() => Promise<Buffer>> | undefined;
    const loadLive = (): Promise<() => Promise<Buffer>> =>
      (cached ??= (async () => {
        try {
          const bytes = await response.body();
          return () => Promise.resolve(Buffer.from(bytes));
        } catch (cause) {
          const failure = request.failure()?.errorText ?? causeMessage(cause);
          const error = new TestError('ACTION_FAILED', `trackRequests: response body could not be read: ${failure}`);
          return () => Promise.reject(error);
        }
      })());

    const load = async (): Promise<Buffer> => {
      if (eager.immediateEmpty) return Buffer.alloc(0);
      if (eager.promise !== undefined) {
        const result = await eager.promise;
        if (result.bytes !== undefined) return Buffer.from(result.bytes);
        if (result.failure !== undefined) {
          throw new TestError('ACTION_FAILED', `trackRequests: response body could not be read: ${result.failure}`);
        }
      }
      return (await loadLive())();
    };

    const body = (): Promise<Buffer> => readTrackedBody(load);
    const text = async (): Promise<string> => new TextDecoder().decode(await body());
    return {
      load,
      response: {
        url: response.url(),
        status: response.status(),
        headers: response.headers(),
        body,
        // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
        json: async <T = unknown>() => JSON.parse(await text()) as T,
        text,
      },
    };
  };

  /** Creates an immutable snapshot of `entry` (re-reads current state/response/error). */
  const snapshot = (entry: InternalEntry): TrackedRequest =>
    obj({
      url: entry.request.url,
      method: entry.request.method,
      headers: entry.request.headers,
      postData: entry.request.postData,
      resourceType: entry.resourceType,
      startedAt: entry.startedAt,
      durationMs: entry.durationMs,
      state: entry.state,
      response: entry.response,
      error: entry.error,
    });

  const sink: TrackerSink = {
    onRequest(request, view) {
      if (stopped) return;
      let matched: boolean;
      try {
        matched = pattern.matches(view);
      } catch (cause) {
        hub.latchPredicateError(cause);
        notify();
        return;
      }
      if (!matched) return;
      totalMatched += 1;
      if (entries.length >= MAX_TRACKED_REQUESTS) {
        notify();
        return;
      }
      const timing = timingOf(request);
      const entry: InternalEntry = {
        request: view,
        resourceType: request.resourceType(),
        startedAt: timing.startedAt,
        durationMs: undefined,
        state: 'pending',
        responseStatus: undefined,
        response: undefined,
        loadBody: undefined,
        error: undefined,
        consumed: false,
        wakeFailure: undefined,
      };
      entries.push(entry);
      byRequest.set(request, entry);
      pendingCount += 1;
      notify();
    },

    onResponse(response) {
      const request = response.request();
      const entry = byRequest.get(request);
      if (entry === undefined || entry.state !== 'pending') return;
      const status = response.status();
      const url = response.url();
      const headers = response.headers();
      const contentType = mediaTypeOf(headers['content-type']);
      const declaredBytes = declaredContentLength(headers['content-length']);
      const isAttachment = isAttachmentDisposition(headers['content-disposition']);
      const isStream = contentType === 'text/event-stream' || entry.resourceType === 'eventsource';
      const isRedirect = status >= 300 && status < 400 && status !== 304;
      const isEmptyStatus = NO_BODY_STATUSES.has(status) || entry.request.method === 'HEAD';
      const immediateEmpty = isEmptyStatus || (!isRedirect && declaredBytes === 0);

      let eagerPromise: Promise<{ readonly bytes: Buffer | undefined; readonly failure: string | undefined }> | undefined;
      if (trackerOptions.captureBodies && !immediateEmpty && !isRedirect && !isAttachment && !isStream && isHttpUrl(url)) {
        // Capture this generation's budget object so an in-flight read completing after
        // `clear()` never spends the post-clear tracker's budget.
        const activeBudget = bodyBudget;
        if (activeBudget.remaining > 0 && (declaredBytes === undefined || declaredBytes <= MAX_CAPTURE_BODY_BYTES)) {
          const failed = new Promise<string>((resolve) => {
            entry.wakeFailure = resolve;
          });
          const deadlineMs = Date.now() + EAGER_BODY_TIMEOUT_MS;
          const capture = async (): Promise<{ readonly bytes: Buffer | undefined; readonly failure: string | undefined }> => {
            // For chunked non-text/non-JSON payloads (e.g. inline binary/media downloads) with no
            // Content-Length, check `request.sizes()` before calling `response.body()` so oversized
            // binary streams are never materialized over Playwright IPC.
            if (declaredBytes === undefined && !isTextLikeMediaType(contentType)) {
              const transfer = await waitTransfer(response, failed, deadlineMs);
              if (typeof transfer === 'string') return { bytes: undefined, failure: transfer };
              if (transfer !== null) return { bytes: undefined, failure: undefined };
              const sizes = await raceTimeout(request.sizes(), deadlineMs);
              if (sizes === undefined || sizes.responseBodySize < 0 || sizes.responseBodySize > MAX_CAPTURE_BODY_BYTES) {
                return { bytes: undefined, failure: undefined };
              }
            }
            const read = response.body().then(
              (bytes) => ({ ok: true as const, bytes }),
              (cause: unknown) => ({ ok: false as const, failure: request.failure()?.errorText ?? causeMessage(cause) }),
            );
            const outcome = await raceTimeout(
              Promise.race([read, failed.then((failure) => ({ ok: false as const, failure }))]),
              deadlineMs,
            );
            if (outcome === undefined) return { bytes: undefined, failure: undefined };
            if (!outcome.ok) {
              const failure = request.failure()?.errorText;
              return { bytes: undefined, failure: failure ?? outcome.failure };
            }
            if (outcome.bytes.byteLength > MAX_CAPTURE_BODY_BYTES || outcome.bytes.byteLength > activeBudget.remaining) {
              return { bytes: undefined, failure: undefined };
            }
            activeBudget.remaining -= outcome.bytes.byteLength;
            return { bytes: outcome.bytes, failure: undefined };
          };
          eagerPromise = capture()
            .catch(() => ({ bytes: undefined, failure: undefined }))
            .finally(() => {
              entry.wakeFailure = undefined;
            });
          // Never leave an eager read unhandled if the caller never reads the body.
          void eagerPromise;
        }
      }

      entry.state = 'responded';
      entry.responseStatus = status;
      entry.durationMs = timingOf(request).durationMs;
      const built = buildResponse(response, request, { promise: eagerPromise, immediateEmpty });
      entry.response = built.response;
      entry.loadBody = built.load;
      pendingCount = Math.max(0, pendingCount - 1);
      if (stopped && pendingCount === 0) detach();
      notify();
    },

    onRequestFailed(request) {
      const entry = byRequest.get(request);
      if (entry === undefined) return;
      const failure = request.failure()?.errorText ?? 'failed';
      if (entry.wakeFailure !== undefined) {
        const wake = entry.wakeFailure;
        entry.wakeFailure = undefined;
        wake(failure);
      }
      if (entry.state !== 'pending') return;
      entry.state = 'failed';
      entry.error = failure;
      entry.durationMs = timingOf(request).durationMs;
      pendingCount = Math.max(0, pendingCount - 1);
      if (stopped && pendingCount === 0) detach();
      notify();
    },

    onDispose() {
      stopped = true;
      pendingCount = 0;
      notify();
    },
  };

  const detach = hub.register(sink);

  const stopTracking = (): void => {
    if (stopped) return;
    stopped = true;
    // Keep listening only while already-recorded requests are still in flight so
    // they can settle instead of staying permanently pending; no new requests are added.
    if (pendingCount === 0) detach();
    notify();
  };

  /** Whether any future entry (or pending entry settling) can still satisfy a wait for `stage`. */
  const canStillArrive = (stage: 'request' | 'settled'): boolean => {
    if (hub.isDisposed) return false;
    if (!stopped) return true;
    if (stage === 'request') return false;
    return entries.some((entry, idx) => idx >= cursor && !entry.consumed && entry.state === 'pending');
  };

  const waitForStep = step<
    [first?: unknown, second?: unknown],
    TrackedRequest
  >(
    {
      name: 'context.trackRequests.waitFor',
      label: (first) => (typeof first === 'function' ? 'predicate' : pattern.label),
      timeout: (first, second) => {
        const opts = typeof first === 'function' ? second : first;
        return typeof opts === 'object' && opts !== null ? timeoutOption(opts as { timeout?: number }) : undefined;
      },
    },
    async (call, first, second) => {
      const { predicate, stage } = parseWaitArgs(first, second);
      throwPending();
      const deadline = waitDeadline(call.timeoutMs);
      const waitMs = Math.round(deadline.remaining());
      const timedOut = (): TestError =>
        new TestError(
          'ACTION_FAILED',
          `tracker.waitFor exceeded its timeout of ${waitMs}ms waiting for ${stage === 'request' ? 'a request' : 'a settled request'} matching ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
        );

      const evaluated = new WeakSet<InternalEntry>();
      const evaluating = new Map<InternalEntry, number>();
      let cancelWait = (): void => {};

      const hasCurrentEvaluation = (): boolean => {
        for (const gen of evaluating.values()) {
          if (gen === generation) return true;
        }
        return false;
      };

      const hasPendingCandidate = (): boolean =>
        stage === 'settled' && entries.some((entry, idx) => idx >= cursor && !entry.consumed && entry.state === 'pending');

      const hasUncheckedCandidate = (): boolean => {
        for (let i = cursor; i < entries.length; i += 1) {
          const entry = entries[i]!;
          if (entry.consumed || evaluated.has(entry) || evaluating.has(entry)) continue;
          if (stage === 'settled' && entry.state === 'pending') continue;
          return true;
        }
        return false;
      };

      try {
        return await withTimeout(
          new Promise<TrackedRequest>((resolve, reject) => {
            let settled = false;
            let offDispose = (): void => {};
            const predicateAbort = new AbortController();
            const cleanup = (): void => {
              if (settled) return;
              settled = true;
              predicateAbort.abort();
              offDispose();
              listeners.delete(scan);
              call.signal.removeEventListener('abort', onAbort);
            };
            cancelWait = cleanup;

            const finish = (outcome: { readonly value: TrackedRequest } | { readonly error: unknown }): void => {
              if (settled) return;
              cleanup();
              if ('value' in outcome) resolve(outcome.value);
              else reject(outcome.error);
            };

            const onAbort = (): void => {
              finish({ error: callTimedOut(call) ? timedOut() : call.signal.reason ?? timedOut() });
            };

            const claim = (entry: InternalEntry, view: TrackedRequest = snapshot(entry)): void => {
              if (call.signal.aborted) {
                onAbort();
                return;
              }
              if (deadline.remaining() <= 0) {
                finish({ error: timedOut() });
                return;
              }
              entry.consumed = true;
              advanceCursor();
              finish({ value: view });
            };

            const checkStopped = (): void => {
              if (settled) return;
              if (hub.isDisposed) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: browser context was closed before a matching ${stage === 'request' ? 'request' : 'settled request'} arrived for ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
                return;
              }
              if (!canStillArrive(stage) && !hasCurrentEvaluation()) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: tracker was stopped before a matching ${stage === 'request' ? 'request' : 'settled request'} arrived for ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
                return;
              }
              if (totalMatched > entries.length && !hasCurrentEvaluation() && !hasPendingCandidate() && !hasUncheckedCandidate()) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: retained history reached its ${MAX_TRACKED_REQUESTS}-request limit (${totalMatched} matched); call tracker.clear() before waiting for later requests\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
              }
            };

            const scan = (): void => {
              if (settled) return;
              if (hub.isDisposed) {
                checkStopped();
                return;
              }
              try {
                throwPending();
              } catch (cause) {
                finish({ error: cause });
                return;
              }
              const scanGeneration = generation;
              for (let i = cursor; i < entries.length; i += 1) {
                const entry = entries[i]!;
                if (entry.consumed || evaluated.has(entry) || evaluating.has(entry)) continue;
                if (stage === 'settled' && entry.state === 'pending') continue;
                if (predicate === undefined) {
                  claim(entry);
                  return;
                }
                evaluating.set(entry, scanGeneration);
                const returnedView = snapshot(entry);
                // Keep predicate body reads inside this `waitFor()` lifecycle (no independent recorded step)
                // and pass the lazy thunk so an already-aborted losing predicate never starts a Playwright read.
                const predicateView: TrackedRequest =
                  returnedView.response !== undefined && entry.loadBody !== undefined
                    ? {
                        ...returnedView,
                        response: wrapResponse(returnedView.response, () =>
                          raceAbort(entry.loadBody!, predicateAbort.signal, 'trackRequests body'),
                        ),
                      }
                    : returnedView;
                void Promise.resolve()
                  .then(() => predicate(predicateView))
                  .then(
                    (matched) => {
                      evaluating.delete(entry);
                      evaluated.add(entry);
                      if (settled || hub.isDisposed) return;
                      if (scanGeneration !== generation) {
                        scan();
                        return;
                      }
                      if (Boolean(matched) && !entry.consumed) {
                        claim(entry, returnedView);
                        return;
                      }
                      checkStopped();
                    },
                    (cause: unknown) => {
                      evaluating.delete(entry);
                      evaluated.add(entry);
                      if (settled || hub.isDisposed) return;
                      if (scanGeneration !== generation) {
                        scan();
                        return;
                      }
                      finish({ error: cause });
                    },
                  );
              }
              checkStopped();
            };

            if (call.signal.aborted) {
              onAbort();
              return;
            }
            call.signal.addEventListener('abort', onAbort, { once: true });
            listeners.add(scan);
            offDispose = hub.onDispose(() => {
              scan();
            });
            if (!settled) scan();
          }),
          deadline.remaining(),
          timedOut,
        );
      } finally {
        // Ensure a timeout marks `settled = true` immediately so a late async
        // predicate can never consume an entry after `waitFor` has already rejected.
        cancelWait();
      }
    },
  );

  const expectation = (negated: boolean): RequestTrackerExpectation => {
    const prefix = `expect.${negated ? 'not.' : ''}`;
    const fail = (api: string, expectedText: string): TestError =>
      new TestError(
        'ASSERTION_FAILED',
        `${prefix}${api} failed\nexpected: ${negated ? 'not ' : ''}${expectedText}\nobserved: ${formatObserved(entries, totalMatched)}`,
      );

    return {
      get not() {
        return expectation(!negated);
      },
      toHaveCount: step<[expected: number, options?: { timeout?: number }], void>(
        {
          name: `${prefix}toHaveCount`,
          kind: 'assertion',
          label: (expected) => `${String(expected)} (${pattern.label})`,
          timeout: (_expected, options) => timeoutOption(options) ?? 'assertion',
        },
        async (call, expected, options) => {
          rejectUnknownOptions(`${prefix}toHaveCount`, options, ['timeout']);
          if (!Number.isSafeInteger(expected) || expected < 0) {
            throw new TestError('INVALID_ARGUMENT', `${prefix}toHaveCount expected count must be a non-negative integer`);
          }
          throwPending();
          const expectedText = `${expected} ${expected === 1 ? 'request' : 'requests'} matching ${pattern.label}`;
          const deadline = waitDeadline(call.timeoutMs);
          await pollCondition({
            deadline,
            signal: call.signal,
            negated,
            evaluate: () => {
              throwPending();
              const count = totalMatched;
              // Count is monotonic until `clear()`: fail fast when the target is unreachable.
              if (!negated && (count > expected || (stopped && count < expected))) {
                throw fail('toHaveCount', expectedText);
              }
              if (negated && stopped && count === expected) {
                throw fail('toHaveCount', expectedText);
              }
              return Promise.resolve(count === expected);
            },
            onTimeout: () => fail('toHaveCount', expectedText),
          });
        },
      ),
      toHaveBeenCalled: step<[options?: { timeout?: number }], void>(
        {
          name: `${prefix}toHaveBeenCalled`,
          kind: 'assertion',
          label: () => pattern.label,
          timeout: (options) => timeoutOption(options) ?? 'assertion',
        },
        async (call, options) => {
          rejectUnknownOptions(`${prefix}toHaveBeenCalled`, options, ['timeout']);
          throwPending();
          const expectedText = `at least 1 request matching ${pattern.label}`;
          const deadline = waitDeadline(call.timeoutMs);
          await pollCondition({
            deadline,
            signal: call.signal,
            negated,
            evaluate: () => {
              throwPending();
              const count = totalMatched;
              // Monotonic count: once > 0, `.not.toHaveBeenCalled()` can never become true.
              if (negated && count > 0) throw fail('toHaveBeenCalled', expectedText);
              if (!negated && stopped && count === 0) throw fail('toHaveBeenCalled', expectedText);
              return Promise.resolve(count > 0);
            },
            onTimeout: () => fail('toHaveBeenCalled', expectedText),
          });
        },
      ),
    };
  };

  const stop = step({ name: 'context.trackRequests.stop', label: () => pattern.label }, async () => {
    stopTracking();
  });

  const tracker: Omit<RequestTracker, keyof Expectable<RequestTrackerExpectation>> = {
    requests: () => entries.map(snapshot),
    get count() {
      return totalMatched;
    },
    first: () => (entries.length === 0 ? undefined : snapshot(entries[0]!)),
    last: () => (entries.length === 0 ? undefined : snapshot(entries.at(-1)!)),
    at: (index) => {
      if (!Number.isInteger(index)) return undefined;
      const entry = entries.at(index);
      return entry === undefined ? undefined : snapshot(entry);
    },
    waitFor: waitForStep as RequestTracker['waitFor'],
    clear: () => {
      entries.length = 0;
      byRequest = new WeakMap<Request, InternalEntry>();
      totalMatched = 0;
      cursor = 0;
      generation += 1;
      pendingCount = 0;
      bodyBudget = { remaining: MAX_TRACKER_BODY_BYTES };
      if (stopped) detach();
      notify();
    },
    stop,
    [Symbol.asyncDispose]: () => stop(),
  };

  return expectable(tracker, () => expectation(false));
}
