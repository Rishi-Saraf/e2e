/**
 * Network observation on one Playwright `BrowserContext`: reports failed
 * requests and error responses unconditionally (for the app log), and when
 * the handle is traced also reports completed API/document requests with
 * timing and bounded response bodies on 4xx/5xx error responses.
 *
 * Rides Playwright's `request`, `response`, `requestfinished`, and `requestfailed`
 * subscriptions directly (no extra CDP `Network.enable` session). Designed as a shared
 * module so future request trackers can reuse the same cancellation/favicon rules.
 */

import type { BrowserContext, Request, Response } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';

/** Resource types included for 2xx/3xx responses when tracing; static subresources are skipped unless they fail. */
const TRACED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'document', 'eventsource', 'ping']);
/** HTTP statuses that never carry a response body. */
export const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
/** Max milliseconds to wait for an async response body read before emitting metadata alone. */
const BODY_READ_TIMEOUT_MS = 250;
/** Max milliseconds `flush()` waits to drain already in-flight reads before giving up. */
const FLUSH_TIMEOUT_MS = 500;
/** Raw byte read cap for failed (4xx/5xx) response bodies before core redacts and clips. */
const MAX_ERROR_RAW_BODY_BYTES = 64 * 1024;
/** Max concurrent async `response.body()` IPC reads allowed at once; excess responses emit metadata only. */
const MAX_CONCURRENT_BODY_READS = 8;

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, and
 * WebKit's text, read the way Playwright reads each browser's cancellation.
 */
function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

/** Whether `url` uses `http:` or `https:` (response bodies are never read from `file:` or other local schemes). */
export function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  if (response.status() !== 404) return false;
  try {
    return new URL(response.url()).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

/** Extracts the lowercased media type without parameters (e.g. `application/json`). */
export function mediaTypeOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return media === undefined || media === '' ? undefined : media;
}

/** Whether a `Content-Disposition` header declares the `attachment` disposition type (ignoring filename parameters). */
export function isAttachmentDisposition(contentDisposition: string | undefined): boolean {
  if (contentDisposition === undefined) return false;
  return contentDisposition.split(';', 1)[0]?.trim().toLowerCase() === 'attachment';
}

export function isTextLikeMediaType(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/json' ||
    mediaType?.endsWith('+json') === true ||
    mediaType?.startsWith('text/') === true ||
    mediaType === 'application/xml' ||
    mediaType?.endsWith('+xml') === true ||
    mediaType === 'application/x-www-form-urlencoded'
  );
}

/** Parses a non-negative integer `Content-Length` header value, if present. */
export function declaredContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Computes request start timestamp (preferring runner clock `observedStartMs` for step attribution) and elapsed duration. */
export function timingOf(request: Request, observedStartMs?: number): { readonly startedAt: string; readonly durationMs: number } {
  const timing = request.timing();
  const hasTimingStart = Number.isFinite(timing.startTime) && timing.startTime > 0;
  const startMs = observedStartMs ?? (hasTimingStart ? timing.startTime : undefined);
  if (startMs !== undefined) {
    // Prefer browser-relative offsets (`responseEnd`, then `responseStart`) so remote browser
    // clock skew never distorts durations; fall back to wall-clock diff only when neither is set.
    const elapsed =
      hasTimingStart && timing.responseEnd >= 0
        ? timing.responseEnd
        : hasTimingStart && timing.responseStart >= 0
          ? timing.responseStart
          : Date.now() - startMs;
    return {
      startedAt: new Date(startMs).toISOString(),
      durationMs: Math.max(0, Math.round(elapsed)),
    };
  }
  return { startedAt: new Date().toISOString(), durationMs: 0 };
}

/** Races `promise` against a deadline; swallows rejections and returns `undefined` on failure or timeout. */
export async function raceTimeout<T>(promise: Promise<T>, deadlineMs: number): Promise<T | undefined> {
  // Attach `.catch` before any early return or race so a late rejection never surfaces as unhandled.
  const safe = promise.catch(() => undefined);
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | undefined>([
      safe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Awaits `response.finished()` or an early `requestfailed` signal within `deadlineMs`. */
export function waitTransfer(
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
/**
 * Starts reading `response.body()` within `BODY_READ_TIMEOUT_MS` and `maxBytes` after the transfer has finished;
 * swallows rejections (such as a tab closing during IPC) and timeouts.
 * Returns both `result` (which resolves at the deadline so metadata emits promptly) and `settled`
 * (which waits until every underlying Playwright IPC promise finishes before releasing a concurrency slot).
 * When `Content-Length` is absent (e.g. chunked transfer encoding), checks `request.sizes().responseBodySize`
 * against `maxBytes` first so oversized payloads are never pulled over IPC into Node.
 */
function startBoundedBodyRead(
  response: Response,
  maxBytes: number,
  declaredBytes: number | undefined,
): {
  readonly result: Promise<{ readonly bytes: Buffer | undefined; readonly wireBytes: number | undefined }>;
  readonly settled: Promise<void>;
} {
  const pendingIpc: Promise<unknown>[] = [];
  const track = <T>(promise: Promise<T>): Promise<T | undefined> => {
    const safe = promise.catch(() => undefined);
    pendingIpc.push(safe);
    return safe;
  };
  const result = (async () => {
    const deadlineMs = Date.now() + BODY_READ_TIMEOUT_MS;
    let wireBytes = declaredBytes;
    if (declaredBytes === undefined) {
      const sizes = await raceTimeout(track(response.request().sizes()), deadlineMs);
      if (sizes === undefined || sizes.responseBodySize < 0) return { bytes: undefined, wireBytes: undefined };
      wireBytes = sizes.responseBodySize > 0 ? sizes.responseBodySize : undefined;
      if (sizes.responseBodySize === 0 || sizes.responseBodySize > maxBytes) {
        return { bytes: undefined, wireBytes };
      }
    }
    const bytes = await raceTimeout(track(response.body()), deadlineMs);
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      return { bytes: undefined, wireBytes };
    }
    return { bytes, wireBytes: bytes.byteLength };
  })();
  const settled = result.then(() => Promise.allSettled(pendingIpc)).then(() => undefined);
  return { result, settled };
}

/** Response metadata held from `response` until `requestfinished` or `requestfailed` fixes the terminal outcome. */
interface PendingResponse {
  readonly response: Response;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string | undefined;
  readonly isError: boolean;
  readonly resourceType: string;
  readonly contentType: string | undefined;
  readonly declaredBytes: number | undefined;
  readonly maxBytes: number;
  readonly bodyEligible: boolean;
  readonly timing: { readonly startedAt: string; readonly durationMs: number };
}

/** Handle returned by `installNetworkTrace` so `flush` can drain in-flight body reads before teardown. */
export interface NetworkTraceHandle {
  flush(signal: AbortSignal): Promise<void>;
}

/**
 * Installs network listeners on `context` and emits `type: 'network'` events.
 * Always reports failed requests and 4xx/5xx responses; when `traced` is true,
 * also reports completed 2xx/3xx API/document requests with timing and bounded bodies.
 */
export function installNetworkTrace(
  context: BrowserContext,
  report: (event: EngineEvent) => void,
  options: { readonly traced: boolean },
): NetworkTraceHandle {
  const inFlight = new Set<Promise<void>>();
  /**
   * Tracks what has been emitted per Playwright `Request`:
   * - `'headers'`: early status-only row (stream, attachment, untraced error, or flushed while still open).
   *   A later non-cancellation `requestfailed` (e.g. `ERR_INCOMPLETE_CHUNKED_ENCODING`) still emits;
   *   a later `requestfinished` does not duplicate the status row.
   * - `'terminal'`: completed `requestfinished` response or `requestfailed` outcome.
   */
  const reported = new WeakMap<Request, 'headers' | 'terminal'>();
  /** Runner-clock start timestamp per Playwright `Request` so delayed body reads stay on their originating step. */
  const requestStartMs = new WeakMap<Request, number>();
  /** Traced responses waiting on `requestfinished` or `requestfailed`; drained on `flush()` if still open. */
  const pendingResponses = new Map<Request, PendingResponse>();
  /** True while `flush()` is draining so overlapping background requests cannot extend teardown. */
  let flushing = false;
  /** Number of concurrent `readBoundedBody` IPC calls currently active. */
  let activeBodyReads = 0;
  // Preserves completion order when concurrent bounded body reads finish out of order.
  let order: Promise<void> = Promise.resolve();

  context.on('request', (request) => {
    requestStartMs.set(request, Date.now());
  });

  const emitOnce = (request: Request, event: EngineEvent, kind: 'headers' | 'terminal'): void => {
    const prior = reported.get(request);
    if (prior === 'terminal') return;
    if (kind === 'headers' && prior !== undefined) return;
    reported.set(request, kind);
    report(event);
  };

  const enqueue = (run: () => void | Promise<void>): void => {
    const task = order.then(run, run);
    order = task;
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  /** Runs `run` immediately when no body reads are in flight, or queues it in arrival order behind them. */
  const runInOrder = (run: () => void): void => {
    if (inFlight.size === 0) run();
    else enqueue(run);
  };

  const emitResponse = (
    request: Request,
    entry: Pick<PendingResponse, 'method' | 'url' | 'status' | 'statusText' | 'resourceType' | 'contentType' | 'timing'>,
    responseBytes: number | undefined,
    responseBody: string | undefined,
    finalDurationMs: number,
    kind: 'headers' | 'terminal',
  ): void => {
    emitOnce(
      request,
      {
        type: 'network',
        method: entry.method,
        url: entry.url,
        status: entry.status,
        ...(entry.statusText === undefined ? {} : { statusText: entry.statusText }),
        resourceType: entry.resourceType,
        startedAt: entry.timing.startedAt,
        durationMs: finalDurationMs,
        ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...(responseBytes === undefined ? {} : { responseBytes }),
        ...(responseBody === undefined ? {} : { responseBody }),
      },
      kind,
    );
  };

  context.on('requestfailed', (request) => {
    const entry = pendingResponses.get(request);
    pendingResponses.delete(request);
    if (reported.get(request) === 'terminal') return;
    const failure = request.failure()?.errorText ?? 'failed';
    if (isCancelled(failure)) {
      // Resource loaders (e.g. <script>) cancel body reads on 4xx/5xx; keep the HTTP error status.
      if (entry?.isError === true) {
        const settled = timingOf(request, requestStartMs.get(request));
        const durationMs = Math.max(entry.timing.durationMs, settled.durationMs);
        runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
      } else {
        // Queue behind any pending `'headers'` row for this request so an attachment or stream status is not dropped.
        runInOrder(() => {
          reported.set(request, 'terminal');
        });
      }
      return;
    }
    const url = entry?.url ?? request.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    const settled = timingOf(request, requestStartMs.get(request));
    const event: EngineEvent = {
      type: 'network',
      method: entry?.method ?? request.method(),
      url,
      ...(entry === undefined ? {} : { status: entry.status }),
      ...(entry?.statusText === undefined ? {} : { statusText: entry.statusText }),
      error: failure,
      resourceType: entry?.resourceType ?? request.resourceType(),
      startedAt: entry?.timing.startedAt ?? settled.startedAt,
      durationMs: Math.max(entry?.timing.durationMs ?? 0, settled.durationMs),
      ...(entry?.contentType === undefined ? {} : { contentType: entry.contentType }),
      ...(entry?.declaredBytes === undefined ? {} : { responseBytes: entry.declaredBytes }),
    };
    runInOrder(() => emitOnce(request, event, 'terminal'));
  });

  context.on('requestfinished', (request) => {
    const entry = pendingResponses.get(request);
    if (entry === undefined) return;
    pendingResponses.delete(request);
    const settled = timingOf(request, requestStartMs.get(request));
    const durationMs = Math.max(entry.timing.durationMs, settled.durationMs);

    if (!entry.bodyEligible || flushing || activeBodyReads >= MAX_CONCURRENT_BODY_READS) {
      runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
      return;
    }

    // Transfer is already complete: read the bounded 4xx/5xx body over IPC while preserving order.
    // Hold the concurrency slot until the underlying IPC promises settle, even if the 250 ms deadline fires first.
    activeBodyReads += 1;
    const { result: reading, settled: ipcSettled } = startBoundedBodyRead(entry.response, entry.maxBytes, entry.declaredBytes);
    void ipcSettled.finally(() => {
      activeBodyReads -= 1;
    });
    enqueue(async () => {
      const { bytes, wireBytes } = await reading;
      let body: string | undefined;
      if (bytes !== undefined) {
        // When content-type was omitted on an error response, skip binary payloads containing NUL bytes.
        const looksBinary = entry.contentType === undefined && bytes.includes(0);
        if (!looksBinary) body = new TextDecoder().decode(bytes);
      }
      emitResponse(request, entry, wireBytes ?? entry.declaredBytes, body, durationMs, 'terminal');
    });
  });

  context.on('response', (response) => {
    const status = response.status();
    const request = response.request();
    const url = response.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    const resourceType = request.resourceType();
    const isError = status >= 400;
    if (isError) {
      if (isMissingFavicon(response)) return;
    } else {
      if (!options.traced || !TRACED_RESOURCE_TYPES.has(resourceType)) return;
    }

    const headers = response.headers();
    const contentType = mediaTypeOf(headers['content-type']);
    const declaredBytes = declaredContentLength(headers['content-length']);
    const encoding = headers['content-encoding']?.trim().toLowerCase();
    const isCompressed = encoding !== undefined && encoding !== '' && encoding !== 'identity';
    const isAttachment = isAttachmentDisposition(headers['content-disposition']);
    const isStream = contentType === 'text/event-stream' || resourceType === 'eventsource';
    const method = request.method();
    const timing = timingOf(request, requestStartMs.get(request));

    const maxBytes = MAX_ERROR_RAW_BODY_BYTES;
    // Capture response bodies on 4xx/5xx error responses only (never 2xx/3xx) so unregistered
    // app-issued tokens or PII in passing API responses never land in trace artifacts.
    const bodyEligible =
      options.traced &&
      !flushing &&
      isError &&
      !isCompressed &&
      isHttpUrl(url) &&
      method !== 'HEAD' &&
      !NO_BODY_STATUSES.has(status) &&
      !isAttachment &&
      !isStream &&
      (declaredBytes === undefined || declaredBytes <= maxBytes) &&
      (contentType === undefined || isTextLikeMediaType(contentType));

    const statusText = response.statusText();
    const entry: PendingResponse = {
      response,
      method,
      url,
      status,
      statusText: statusText === '' ? undefined : statusText,
      isError,
      resourceType,
      contentType,
      declaredBytes,
      maxBytes,
      bodyEligible,
      timing,
    };

    if (!options.traced || isAttachment || isStream) {
      runInOrder(() => emitResponse(request, entry, declaredBytes, undefined, timing.durationMs, 'headers'));
      return;
    }

    // Hold until `requestfinished`, `requestfailed`, or `flush()` so every request produces one terminal outcome.
    pendingResponses.set(request, entry);
  });

  return {
    async flush(signal: AbortSignal): Promise<void> {
      flushing = true;
      try {
        if (inFlight.size > 0 && !signal.aborted) {
          const pending = [...inFlight];
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(FLUSH_TIMEOUT_MS)]);
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<void>((resolve) => {
            if (deadline.aborted) {
              resolve();
              return;
            }
            onAbort = () => resolve();
            deadline.addEventListener('abort', onAbort, { once: true });
          });
          try {
            await Promise.race([Promise.allSettled(pending).then(() => undefined), aborted]);
          } finally {
            if (onAbort !== undefined) deadline.removeEventListener('abort', onAbort);
          }
        }
        // Emit status-only rows for responses whose transfer is still open at flush time,
        // so stalled 5xx responses or open streaming fetches never vanish from trace/appLog.
        for (const [request, entry] of pendingResponses) {
          pendingResponses.delete(request);
          const settled = timingOf(request, requestStartMs.get(request));
          const durationMs = Math.max(entry.timing.durationMs, settled.durationMs);
          emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'headers');
        }
      } finally {
        flushing = false;
      }
    },
  };
}
