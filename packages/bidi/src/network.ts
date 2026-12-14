/**
 * Network routing, request/response waits, offline mode, and `networkidle`
 * tracking for one `BidiSurface`, built directly on WebDriver BiDi's
 * `network.*` and `emulation.setNetworkConditions` commands.
 */

import { readFile } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import type { JsonValue } from '@e2e-dev/core';
import {
  raceAbort,
  TestError,
  waitDeadline,
  withTimeout,
  type EngineCall,
  type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { Network } from 'webdriver-bidi-protocol';
import type { Budget } from './budget.ts';
import type { BidiConnection, BidiEventParams } from './protocol/connection.ts';
import { lowercaseHeaders, mimeTypeFor, parseContinue, parseFulfill, requireNoArguments } from './route-options.ts';
import { routeMethodMatches, routePatternsEqual, type NormalizedRoutePattern } from './route-pattern.ts';

/** The event a navigation can wait for. */
export type NavigationEvent = 'load' | 'domcontentloaded' | 'networkidle';

/** One of `json`, `body`, or `path`, or none for an empty body. */
export type RouteFulfillResponse = {
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
} & (
  | { json: JsonValue; body?: never; path?: never }
  | { body: string | Uint8Array; json?: never; path?: never }
  | { path: string; json?: never; body?: never }
  | { body?: never; json?: never; path?: never }
);

/** What `route.continue` changes about the request before it goes to the network. */
export interface RouteContinueOverrides {
  url?: string;
  method?: string;
  headers?: Record<string, string | undefined>;
  postData?: string;
}

/** A request the page made: what a route handler reads as `route.request` and `waitForRequest` returns. */
export interface WebRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly postData?: string;
}

/** What `waitForResponse` returns and its predicate reads. */
export interface PageResponse extends WebResponse {
  readonly request: WebRequest;
}

/** One intercepted request handed to a `context.route` handler. */
export interface WebRoute {
  readonly request: WebRequest;
  fetch(): Promise<WebResponse>;
  fulfill(response: RouteFulfillResponse): Promise<void>;
  continue(overrides?: RouteContinueOverrides): Promise<void>;
  fallback(): Promise<void>;
  abort(): Promise<void>;
}

/** A URL pattern narrowed to one HTTP method. */
export interface RouteMatcher {
  readonly method: string;
  readonly url: string | RegExp;
}

/** Headers Chromium's `network.continueRequest` refuses or the browser must compute fresh (like `cookie` and `host`). */
const UNSAFE_CONTINUE_HEADERS = new Set([
  'connection',
  'cookie',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Strips any `#fragment` from an HTTP URL so request/response URLs match Playwright. */
function stripHash(url: string): string {
  const index = url.indexOf('#');
  return index < 0 ? url : url.slice(0, index);
}

/** Whether a BiDi error means the page already cancelled or finished the intercepted request. */
function isCancelledInterceptError(cause: unknown): boolean {
  const text = cause instanceof Error ? cause.message : String(cause);
  return /Invalid InterceptionId|no such request|invalid state|request is not blocked/i.test(text);
}

/** Filters headers sent to `network.continueRequest`, removing unsafe/forbidden headers and preserving `origin` when present on the original request. */
function sanitizeContinueHeaders(
  headers: Readonly<Record<string, string>>,
  originalHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (UNSAFE_CONTINUE_HEADERS.has(lower)) continue;
    out[lower] = value;
  }
  if (out['origin'] === undefined && originalHeaders['origin'] !== undefined) {
    out['origin'] = originalHeaders['origin'];
  }
  return out;
}

interface RedirectHeaderOverride {
  readonly added: Readonly<Record<string, string>>;
  readonly deleted: ReadonlySet<string>;
}
/** Maximum encoded body size collected per request/response via BiDi data collectors (20 MB). */
const MAX_COLLECTOR_BYTES = 20_000_000;
/** Timeout for reading a blocked request's body so held Chromium navigation POSTs (puppeteer#15607) never hang. */
const REQUEST_BODY_READ_MS = 250;
/** How long the network must stay at 0 inflight requests for `networkidle`, matching Playwright. */
const NETWORK_IDLE_MS = 500;

interface StoredRoute {
  readonly pattern: NormalizedRoutePattern;
  readonly matchesUrl: (url: string) => boolean;
  readonly handler: (route: WebRoute) => void | Promise<void>;
  readonly resolveUrl: (url: string) => string;
  readonly fetchMs: number;
}

interface PendingRequestWaiter {
  readonly test: (request: WebRequest) => boolean | Promise<boolean>;
  readonly resolve: (request: WebRequest) => void;
  readonly reject: (cause: unknown) => void;
  settled: boolean;
}

interface PendingResponseWaiter {
  readonly makeView: (candidate: ResponseCandidate) => { readonly response: PageResponse; settle(): PageResponse };
  readonly test: (response: PageResponse) => boolean | Promise<boolean>;
  readonly resolve: (response: PageResponse) => void;
  readonly reject: (cause: unknown) => void;
  settled: boolean;
}

interface TrackedRequest {
  readonly requestId: string;
  readonly context: string | null;
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  postData: string | undefined;
  rawBody: Buffer | undefined;
  fulfilledBody: Buffer | undefined;
  completed: boolean;
  failedError: string | undefined;
  readonly doneWaiters: (() => void)[];
}

interface ResponseCandidate {
  readonly requestId: string;
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly request: WebRequest;
  readonly tracked: TrackedRequest;
}

/** Host callbacks `NetworkController` uses to talk to its `BidiSurface` and `BidiWorker`. */
export interface NetworkHost {
  readonly projectRoot: string;
  connection(): BidiConnection;
  userContext(): string | undefined;
  acquireIntercept(): Promise<void>;
  releaseIntercept(): Promise<void>;
  configuredHeaders?(url: string): Readonly<Record<string, string>> | undefined;
  basicAuthHeader?(url: string): string | undefined;
  emitError(error: unknown): void;
  isClosed(): boolean;
}

/** Decodes a BiDi `BytesValue` into a `Buffer`. */
export function bytesToBuffer(bytes: Network.BytesValue): Buffer {
  return bytes.type === 'base64' ? Buffer.from(bytes.value, 'base64') : Buffer.from(bytes.value, 'utf8');
}

/** Decodes BiDi `Network.Header[]` into a prototype-free lower-cased header map. */
export function decodeHeaders(headers: readonly Network.Header[] | undefined): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (headers === undefined) return out;
  for (const header of headers) {
    const key = header.name.toLowerCase();
    const value = header.value.type === 'base64' ? Buffer.from(header.value.value, 'base64').toString('utf8') : header.value.value;
    if (key in out) {
      out[key] = key === 'set-cookie' ? `${out[key]}\n${value}` : `${out[key]}, ${value}`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Encodes a header map into BiDi `Network.Header[]`, splitting `\n`-joined `set-cookie` entries for responses. */
export function encodeHeaders(headers: Readonly<Record<string, string>>, splitSetCookie = false): Network.Header[] {
  const out: Network.Header[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (splitSetCookie && name.toLowerCase() === 'set-cookie') {
      for (const line of value.split('\n')) {
        out.push({ name, value: { type: 'string', value: line } });
      }
    } else {
      out.push({ name, value: { type: 'string', value } });
    }
  }
  return out;
}

/**
 * Per-context network controller: owns routes, request/response waits,
 * offline state, data collectors, and `networkidle` inflight accounting.
 */
export class NetworkController {
  private readonly routes: StoredRoute[] = [];
  private holdingIntercept = false;
  private offline = false;
  private collectors: { readonly userContext: string; response?: string; request?: string } | undefined;
  private readonly tracked = new Map<string, TrackedRequest>();
  /** Per-request header overrides set by `route.continue({ headers })`, propagated across redirects with the same request id. */
  private readonly redirectOverrides = new Map<string, RedirectHeaderOverride>();
  /** Inflight request ids by browsing context id (for `networkidle`). */
  private readonly inflight = new Map<string, Set<string>>();
  private readonly idleListeners = new Set<() => void>();
  private readonly requestWaiters = new Set<PendingRequestWaiter>();
  private readonly responseWaiters = new Set<PendingResponseWaiter>();
  private readonly activeHandlers = new Set<Promise<void>>();
  /** Document navigation route errors captured so `app.open()` / `screen.navigate()` surfaces the handler's error. */
  private pendingNavigationError: { readonly url: string; readonly error: unknown } | undefined;

  constructor(private readonly host: NetworkHost) {}

  /** Whether any user routes are currently registered. */
  get hasRoutes(): boolean {
    return this.routes.length > 0;
  }

  /** Consumes a route error thrown while handling the navigation to `url`, if any. */
  takeNavigationError(url: string): unknown {
    if (this.pendingNavigationError?.url !== url) return undefined;
    const { error } = this.pendingNavigationError;
    this.pendingNavigationError = undefined;
    return error;
  }

  /** Installs offline network emulation on a newly created user context when offline mode is active. */
  async configureUserContext(connection: BidiConnection, userContext: string): Promise<void> {
    this.collectors = undefined;
    if (this.offline) {
      await connection.send('emulation.setNetworkConditions', {
        networkConditions: { type: 'offline' },
        userContexts: [userContext],
      });
    }
    if (this.routes.length > 0 || this.requestWaiters.size > 0 || this.responseWaiters.size > 0) {
      await this.ensureCollectors(connection, userContext);
    }
  }

  /** Ensures request and response body data collectors are active on `userContext`. */
  async ensureCollectors(connection: BidiConnection, userContext: string): Promise<void> {
    if (this.collectors?.userContext === userContext) return;
    const state: { readonly userContext: string; response?: string; request?: string } = { userContext };
    this.collectors = state;
    const [responseCol, requestCol] = await Promise.all([
      connection
        .send('network.addDataCollector', { dataTypes: ['response'], maxEncodedDataSize: MAX_COLLECTOR_BYTES, userContexts: [userContext] })
        .catch(() => undefined),
      connection
        .send('network.addDataCollector', { dataTypes: ['request'], maxEncodedDataSize: MAX_COLLECTOR_BYTES, userContexts: [userContext] })
        .catch(() => undefined),
    ]);
    if (responseCol !== undefined) state.response = responseCol.collector;
    if (requestCol !== undefined) state.request = requestCol.collector;
  }

  /** `context.setNetwork('online' | 'offline')`. */
  async setNetwork(state: 'online' | 'offline', connection: BidiConnection, userContext: string, budget: Budget): Promise<void> {
    const nextOffline = state === 'offline';
    await budget.send(() =>
      connection.send('emulation.setNetworkConditions', {
        networkConditions: nextOffline ? { type: 'offline' } : null,
        userContexts: [userContext],
      }),
    );
    this.offline = nextOffline;
  }

  /** Registers a route (newest-first matching) and acquires the worker's beforeRequestSent intercept. */
  async addRoute(
    pattern: NormalizedRoutePattern,
    handler: (route: WebRoute) => void | Promise<void>,
    resolveUrl: (url: string) => string,
    fetchMs: number,
  ): Promise<void> {
    const { matches } = urlPattern(pattern.url, () => resolveUrl(''));
    const entry: StoredRoute = { pattern, matchesUrl: matches, handler, resolveUrl, fetchMs };
    this.routes.push(entry);
    const userContext = this.host.userContext();
    if (userContext !== undefined) {
      await this.ensureCollectors(this.host.connection(), userContext).catch(() => undefined);
    }
    if (!this.holdingIntercept) {
      this.holdingIntercept = true;
      try {
        await this.host.acquireIntercept();
      } catch (cause) {
        this.holdingIntercept = false;
        const idx = this.routes.indexOf(entry);
        if (idx >= 0) this.routes.splice(idx, 1);
        throw cause;
      }
    }
  }

  /** Removes routes structurally matching `pattern`. */
  async removeRoutes(pattern: NormalizedRoutePattern): Promise<void> {
    for (let index = this.routes.length - 1; index >= 0; index -= 1) {
      if (routePatternsEqual(this.routes[index]!.pattern, pattern)) {
        this.routes.splice(index, 1);
      }
    }
    await this.maybeReleaseIntercept();
  }

  /** Removes all user routes. */
  async removeAllRoutes(): Promise<void> {
    this.routes.length = 0;
    await this.maybeReleaseIntercept();
  }

  private async maybeReleaseIntercept(): Promise<void> {
    if (this.routes.length === 0 && this.holdingIntercept) {
      this.holdingIntercept = false;
      await this.host.releaseIntercept().catch(() => undefined);
    }
  }

  /** Handles `network.beforeRequestSent` routed from `BidiWorker`. */
  onBeforeRequestSent(event: BidiEventParams<'network.beforeRequestSent'>): void {
    const req = event.request;
    const url = stripHash(req.url);
    const headers = decodeHeaders(req.headers);
    const tracked: TrackedRequest = {
      requestId: req.request,
      context: event.context,
      url,
      method: req.method,
      headers,
      postData: undefined,
      rawBody: undefined,
      fulfilledBody: undefined,
      completed: false,
      failedError: undefined,
      doneWaiters: [],
    };
    this.tracked.set(req.request, tracked);

    // Track inflight for networkidle (skip data: URLs and WebSocket upgrades).
    if (event.context !== null && /^https?:\/\//.test(url) && headers['upgrade']?.toLowerCase() !== 'websocket') {
      let set = this.inflight.get(event.context);
      if (set === undefined) {
        set = new Set();
        this.inflight.set(event.context, set);
      }
      set.add(req.request);
      this.notifyIdle();
    }

    const work = this.processBeforeRequestSent(event, tracked);
    this.trackHandler(work);
  }

  private async processBeforeRequestSent(event: BidiEventParams<'network.beforeRequestSent'>, tracked: TrackedRequest): Promise<void> {
    const req = event.request;
    // Try to read request body when present, bounded by a short timeout because Chromium does not answer `network.getData` for held navigation POSTs (puppeteer#15607).
    const mightHaveBody = (req.bodySize ?? 0) > 0 || (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS');
    const heldNavigationPost = event.isBlocked && event.navigation !== null && req.method !== 'GET' && req.method !== 'HEAD';
    if (mightHaveBody && !heldNavigationPost && this.collectors?.request !== undefined) {
      const data = await withTimeout(
        this.host.connection().send('network.getData', { dataType: 'request', collector: this.collectors.request, request: req.request }),
        REQUEST_BODY_READ_MS,
        () => new Error('request body read timed out'),
      ).catch(() => undefined);
      if (data !== undefined) {
        const buf = bytesToBuffer(data.bytes);
        if (buf.length > 0) {
          tracked.rawBody = buf;
          tracked.postData = buf.toString('utf8');
        }
      }
    }

    const publicRequest = this.toWebRequest(tracked);
    this.notifyRequestWaiters(publicRequest);

    if (!event.isBlocked) return;

    // Playwright does not re-run route handlers on redirect hops (`redirectCount > 0`);
    // instead, header overrides from the original `route.continue({ headers })` propagate across hops.
    if (event.redirectCount > 0) {
      const propagated = this.redirectOverrides.get(req.request);
      if (propagated !== undefined) {
        const next = lowercaseHeaders(tracked.headers);
        for (const key of propagated.deleted) delete next[key];
        for (const [key, value] of Object.entries(propagated.added)) {
          if (key === 'content-length') continue;
          if (key === 'content-type' && req.method.toUpperCase() === 'GET') continue;
          next[key] = value;
        }
        const configured = this.host.configuredHeaders?.(tracked.url);
        const merged = configured === undefined ? next : { ...next, ...lowercaseHeaders(configured) };
        const clean = sanitizeContinueHeaders(merged, tracked.headers);
        await this.host
          .connection()
          .send('network.continueRequest', { request: req.request, headers: encodeHeaders(clean) })
          .catch(() => undefined);
        return;
      }
      await this.continueWithConfiguredHeaders(req.request, tracked.url, tracked.headers);
      return;
    }

    // Answer CORS preflight OPTIONS automatically when a route covers the requested method (unless a route explicitly targets OPTIONS).
    const preflightMethod = req.method.toUpperCase() === 'OPTIONS' ? tracked.headers['access-control-request-method'] : undefined;
    if (preflightMethod !== undefined) {
      const explicitOptions = this.matchingRoutes(tracked.url, 'OPTIONS').some((r) => r.pattern.method === 'OPTIONS');
      if (!explicitOptions && this.matchingRoutes(tracked.url, preflightMethod).length > 0) {
        await this.provideCorsPreflight(req.request, tracked.headers, preflightMethod);
        return;
      }
    }

    const matching = this.matchingRoutes(tracked.url, req.method);
    if (matching.length === 0) {
      await this.continueWithConfiguredHeaders(req.request, tracked.url, tracked.headers);
      return;
    }

    await this.runRouteChain(event, tracked, matching, 0);
  }

  /** Answers a CORS preflight OPTIONS request for a URL covered by a route. */
  private async provideCorsPreflight(requestId: string, requestHeaders: Readonly<Record<string, string>>, requestedMethod: string): Promise<void> {
    const origin = requestHeaders['origin'] ?? '*';
    const allowHeaders = requestHeaders['access-control-request-headers'];
    const headers: Network.Header[] = [
      { name: 'access-control-allow-origin', value: { type: 'string', value: origin } },
      { name: 'access-control-allow-methods', value: { type: 'string', value: requestedMethod } },
      { name: 'access-control-allow-credentials', value: { type: 'string', value: 'true' } },
      ...(allowHeaders === undefined ? [] : [{ name: 'access-control-allow-headers', value: { type: 'string' as const, value: allowHeaders } }]),
    ];
    await this.host
      .connection()
      .send('network.provideResponse', { request: requestId, statusCode: 204, reasonPhrase: 'No Content', headers })
      .catch(() => undefined);
  }

  /** Continues an intercepted request, merging configured headers for allowed origins if any. */
  private async continueWithConfiguredHeaders(
    requestId: string,
    url: string,
    existingHeaders: Readonly<Record<string, string>>,
  ): Promise<void> {
    const configured = this.host.configuredHeaders?.(url);
    if (configured === undefined || Object.keys(configured).length === 0) {
      await this.host.connection().send('network.continueRequest', { request: requestId }).catch(() => undefined);
      return;
    }
    const merged = sanitizeContinueHeaders({ ...lowercaseHeaders(existingHeaders), ...lowercaseHeaders(configured) }, existingHeaders);
    await this.host
      .connection()
      .send('network.continueRequest', { request: requestId, headers: encodeHeaders(merged) })
      .catch(() => undefined);
  }

  private matchingRoutes(url: string, method: string): StoredRoute[] {
    const matched: StoredRoute[] = [];
    // Newest first, matching Playwright / `@e2e-dev/web`.
    for (let index = this.routes.length - 1; index >= 0; index -= 1) {
      const route = this.routes[index]!;
      if (route.matchesUrl(url) && routeMethodMatches(route.pattern, method)) {
        matched.push(route);
      }
    }
    return matched;
  }

  private async runRouteChain(
    event: BidiEventParams<'network.beforeRequestSent'>,
    tracked: TrackedRequest,
    chain: readonly StoredRoute[],
    index: number,
  ): Promise<void> {
    const current = chain[index];
    if (current === undefined) {
      await this.continueWithConfiguredHeaders(tracked.requestId, tracked.url, tracked.headers);
      return;
    }

    let decided = false;
    const abort = async (): Promise<void> => {
      await this.host
        .connection()
        .send('network.failRequest', { request: tracked.requestId })
        .catch((cause: unknown) => {
          if (!isCancelledInterceptError(cause)) throw cause;
        });
    };
    const decide = (name: string): void => {
      if (decided) throw new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`);
      decided = true;
    };
    const decideWith = async (name: string, act: () => Promise<void>): Promise<void> => {
      decide(name);
      try {
        await act();
      } catch (cause) {
        await abort().catch(() => undefined);
        throw cause;
      }
    };

    const publicRoute: WebRoute = {
      request: this.toWebRequest(tracked),
      fetch: async (...args: unknown[]) => {
        requireNoArguments('route.fetch', args);
        return await this.fetchUpstream(tracked, current.fetchMs);
      },
      fulfill: async (response) => {
        const decision = parseFulfill(response, (file) => path.resolve(this.host.projectRoot, file));
        await decideWith('fulfill', async () => {
          const headers = lowercaseHeaders(decision.headers);
          let bytes: Buffer;
          if (decision.json !== undefined) {
            bytes = Buffer.from(JSON.stringify(decision.json), 'utf8');
            headers['content-type'] = decision.contentType ?? 'application/json';
          } else if (decision.path !== undefined) {
            bytes = await readFile(decision.path);
            headers['content-type'] = decision.contentType ?? mimeTypeFor(decision.path);
          } else if (decision.body !== undefined) {
            bytes = typeof decision.body === 'string' ? Buffer.from(decision.body, 'utf8') : decision.body;
            if (decision.contentType !== undefined) headers['content-type'] = decision.contentType;
          } else {
            bytes = Buffer.alloc(0);
            if (decision.contentType !== undefined) headers['content-type'] = decision.contentType;
          }
          tracked.fulfilledBody = bytes;
          // Auto-add `access-control-allow-origin` for cross-origin fulfilled responses when the handler didn't specify one, matching Playwright.
          if (tracked.headers['origin'] !== undefined && headers['access-control-allow-origin'] === undefined) {
            headers['access-control-allow-origin'] = tracked.headers['origin'];
          }
          await this.host
            .connection()
            .send('network.provideResponse', {
              request: tracked.requestId,
              statusCode: decision.status,
              reasonPhrase: STATUS_CODES[decision.status] ?? 'Unknown',
              headers: encodeHeaders(headers, true),
              ...(bytes.length === 0 ? {} : { body: { type: 'base64', value: bytes.toString('base64') } }),
            })
            .catch((cause: unknown) => {
              if (!isCancelledInterceptError(cause)) throw cause;
            });
        });
      },
      continue: async (overrides) => {
        const { headers, ...decision } = parseContinue(overrides, tracked.url, current.resolveUrl);
        const targetUrl = decision.url ?? tracked.url;
        const configured = this.host.configuredHeaders?.(targetUrl);
        const nextHeaders =
          headers === undefined && configured === undefined
            ? undefined
            : sanitizeContinueHeaders(
                { ...lowercaseHeaders(headers ?? tracked.headers), ...(configured === undefined ? {} : lowercaseHeaders(configured)) },
                tracked.headers,
              );
        if (headers !== undefined) {
          const lowerNew = lowercaseHeaders(headers);
          const added = Object.create(null) as Record<string, string>;
          const deleted = new Set<string>();
          for (const key of Object.keys(tracked.headers)) {
            if (!UNSAFE_CONTINUE_HEADERS.has(key) && !(key in lowerNew)) deleted.add(key);
          }
          for (const [key, value] of Object.entries(lowerNew)) {
            if (!UNSAFE_CONTINUE_HEADERS.has(key) && tracked.headers[key] !== value) added[key] = value;
          }
          if (Object.keys(added).length > 0 || deleted.size > 0) {
            this.redirectOverrides.set(tracked.requestId, { added, deleted });
          }
        }
        await decideWith('continue', async () => {
          await this.host
            .connection()
            .send('network.continueRequest', {
              request: tracked.requestId,
              ...(decision.url === undefined ? {} : { url: decision.url }),
              ...(decision.method === undefined ? {} : { method: decision.method }),
              ...(nextHeaders === undefined ? {} : { headers: encodeHeaders(nextHeaders) }),
              ...(decision.postData === undefined ? {} : { body: { type: 'string', value: decision.postData } }),
            })
            .catch((cause: unknown) => {
              if (!isCancelledInterceptError(cause)) throw cause;
            });
        });
      },
      fallback: async (...args: unknown[]) => {
        requireNoArguments('route.fallback', args);
        await decideWith('fallback', () => this.runRouteChain(event, tracked, chain, index + 1));
      },
      abort: async (...args: unknown[]) => {
        requireNoArguments('route.abort', args);
        await decideWith('abort', abort);
      },
    };

    try {
      await current.handler(publicRoute);
      if (!decided) {
        throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
      }
    } catch (cause) {
      if (!this.host.isClosed()) {
        const error = cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${String(cause)}`);
        if (event.navigation !== null) this.pendingNavigationError = { url: tracked.url, error };
        this.host.emitError(error);
      }
      if (!decided) await abort().catch(() => undefined);
    }
  }

  /** Performs `route.fetch()` upstream without deciding the intercepted request or following redirects. */
  private async fetchUpstream(tracked: TrackedRequest, timeoutMs: number): Promise<WebResponse> {
    const configured = this.host.configuredHeaders?.(tracked.url);
    const merged = { ...lowercaseHeaders(tracked.headers), ...(configured === undefined ? {} : lowercaseHeaders(configured)) };
    const auth = this.host.basicAuthHeader?.(tracked.url);
    if (auth !== undefined && merged['authorization'] === undefined) merged['authorization'] = auth;
    // Remove hop-by-hop / auto-computed headers Node's fetch manages itself.
    delete merged['host'];
    delete merged['content-length'];
    delete merged['connection'];

    const method = tracked.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = hasBody ? (tracked.rawBody ?? (tracked.postData !== undefined ? Buffer.from(tracked.postData, 'utf8') : undefined)) : undefined;

    let response: Response;
    try {
      response = await fetch(tracked.url, {
        method,
        headers: merged,
        ...(body === undefined ? {} : { body: new Uint8Array(body) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new TestError('ACTION_FAILED', `route.fetch failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    const headers = Object.create(null) as Record<string, string>;
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === 'set-cookie') return;
      headers[lower] = value;
    });
    if (setCookies.length > 0) headers['set-cookie'] = setCookies.join('\n');
    // Node `fetch` transparently decodes compressed bodies, so drop stale encoding/length headers.
    if (headers['content-encoding'] !== undefined) {
      delete headers['content-encoding'];
      delete headers['content-length'];
    }
    const readBody = (): Promise<Buffer> => Promise.resolve(Buffer.from(bytes));
    const readText = async (): Promise<string> => new TextDecoder().decode(await readBody());
    return {
      url: response.url || tracked.url,
      status: response.status,
      headers,
      body: readBody,
      // oxlint-disable-next-line e2e/no-unchecked-json -- public API: caller names T, unknown by default
      json: async <T = unknown>() => JSON.parse(await readText()) as T,
      text: readText,
    };
  }

  /** Handles `network.responseStarted` routed from `BidiWorker`. */
  onResponseStarted(event: BidiEventParams<'network.responseStarted'>): void {
    const req = event.request;
    const res = event.response;
    const resHeaders = decodeHeaders(res.headers);
    const tracked = this.ensureTracked(event);

    // EventSource (SSE) connections stay open indefinitely and must not hold `networkidle`.
    if (resHeaders['content-type']?.toLowerCase().includes('text/event-stream')) {
      this.clearInflight(event.context, req.request);
    }

    const candidate: ResponseCandidate = {
      requestId: req.request,
      url: stripHash(res.url),
      status: res.status,
      headers: resHeaders,
      request: this.toWebRequest(tracked),
      tracked,
    };
    this.notifyResponseWaiters(candidate);
  }

  /** Handles `network.responseCompleted` routed from `BidiWorker`. */
  onResponseCompleted(event: BidiEventParams<'network.responseCompleted'>): void {
    const req = event.request;
    this.clearInflight(event.context, req.request);
    // Keep redirect header overrides alive across 3xx redirect hops until the final response finishes.
    if (event.response.status < 300 || event.response.status >= 400) {
      this.redirectOverrides.delete(req.request);
    }
    const tracked = this.tracked.get(req.request);
    if (tracked !== undefined) {
      tracked.completed = true;
      for (const wake of tracked.doneWaiters.splice(0)) wake();
    }
    // If no responseStarted arrived (e.g. cached or fulfilled response on some browsers), wake response waiters now.
    if (this.responseWaiters.size > 0 && tracked !== undefined) {
      const res = event.response;
      const candidate: ResponseCandidate = {
        requestId: req.request,
        url: stripHash(res.url),
        status: res.status,
        headers: decodeHeaders(res.headers),
        request: this.toWebRequest(tracked),
        tracked,
      };
      this.notifyResponseWaiters(candidate);
    }
  }

  /** Handles `network.fetchError` routed from `BidiWorker`. */
  onFetchError(event: BidiEventParams<'network.fetchError'>): void {
    const req = event.request;
    this.clearInflight(event.context, req.request);
    this.redirectOverrides.delete(req.request);
    const tracked = this.tracked.get(req.request);
    if (tracked !== undefined) {
      tracked.completed = true;
      tracked.failedError = event.errorText;
      for (const wake of tracked.doneWaiters.splice(0)) wake();
      this.tracked.delete(req.request);
    }
  }

  /** Clears inflight requests of a frame or tab that was destroyed so `networkidle` can settle. */
  onContextDestroyed(context: string): void {
    if (this.inflight.delete(context)) this.notifyIdle();
  }

  /** `context.waitForRequest`: waits for a matching request from any tab/frame of this context. */
  async waitForRequest(
    wanted: NormalizedRoutePattern | ((request: WebRequest) => boolean | Promise<boolean>),
    baseHref: () => string,
    label: string,
    call: EngineCall,
  ): Promise<WebRequest> {
    const userContext = this.host.userContext();
    if (userContext !== undefined) {
      await this.ensureCollectors(this.host.connection(), userContext).catch(() => undefined);
    }
    const test = this.buildRequestTester(wanted, baseHref);
    const deadline = waitDeadline(call.timeoutMs);
    const waitMs = Math.round(deadline.remaining());
    let waiter!: PendingRequestWaiter;
    const promise = new Promise<WebRequest>((resolve, reject) => {
      waiter = { test, resolve, reject, settled: false };
      this.requestWaiters.add(waiter);
    });
    try {
      return await raceAbort(
        withTimeout(promise, waitMs, () => new TestError('ACTION_FAILED', `context.waitForRequest(${label}) exceeded its timeout of ${waitMs}ms`)),
        call.signal,
        'context.waitForRequest',
      );
    } finally {
      waiter.settled = true;
      this.requestWaiters.delete(waiter);
    }
  }

  /** `context.waitForResponse`: waits for a matching response from any tab/frame of this context. */
  async waitForResponse(
    wanted: NormalizedRoutePattern | ((response: PageResponse) => boolean | Promise<boolean>),
    baseHref: () => string,
    label: string,
    call: EngineCall,
    readBodyStep: (start: () => Promise<() => Promise<Buffer>>) => Promise<() => Promise<Buffer>>,
  ): Promise<PageResponse> {
    const userContext = this.host.userContext();
    if (userContext !== undefined) {
      await this.ensureCollectors(this.host.connection(), userContext).catch(() => undefined);
    }
    const test = this.buildResponseTester(wanted, baseHref);
    const deadline = waitDeadline(call.timeoutMs);
    const waitMs = Math.round(deadline.remaining());
    const waited = new AbortController();
    const reads = AbortSignal.any([call.signal, waited.signal]);
    const views = new WeakMap<ResponseCandidate, { readonly response: PageResponse; settle(): PageResponse }>();
    const makeView = (candidate: ResponseCandidate) => {
      let existing = views.get(candidate);
      if (existing === undefined) {
        existing = this.createResponseView(candidate, reads, readBodyStep);
        views.set(candidate, existing);
      }
      return existing;
    };
    let waiter!: PendingResponseWaiter;
    const promise = new Promise<PageResponse>((resolve, reject) => {
      waiter = { makeView, test, resolve, reject, settled: false };
      this.responseWaiters.add(waiter);
    });
    try {
      return await raceAbort(
        withTimeout(promise, waitMs, () => new TestError('ACTION_FAILED', `context.waitForResponse(${label}) exceeded its timeout of ${waitMs}ms`)),
        call.signal,
        'context.waitForResponse',
      );
    } finally {
      waiter.settled = true;
      this.responseWaiters.delete(waiter);
      waited.abort();
    }
  }

  /**
   * Waits until `contexts()` (a tab and its frames) have had 0 inflight requests
   * for 500ms continuously, starting the 500ms timer at the moment the last request ends.
   */
  async waitForNetworkIdle(isInTab: (context: string) => boolean, budget: Budget): Promise<void> {
    const countInflight = (): number => {
      let total = 0;
      for (const [ctx, set] of this.inflight) {
        if (isInTab(ctx)) total += set.size;
      }
      return total;
    };

    await new Promise<void>((resolve, reject) => {
      let quietTimer: NodeJS.Timeout | undefined;
      let budgetTimer: NodeJS.Timeout | undefined;
      let done = false;

      const finish = (err?: unknown): void => {
        if (done) return;
        done = true;
        clearTimeout(quietTimer);
        clearTimeout(budgetTimer);
        this.idleListeners.delete(check);
        budget.call.signal.removeEventListener('abort', onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };

      const onAbort = (): void => finish(new TestError('ACTION_FAILED', 'navigation waiting for networkidle was aborted'));

      const check = (): void => {
        if (done) return;
        if (countInflight() === 0) {
          quietTimer ??= setTimeout(() => finish(), NETWORK_IDLE_MS);
        } else if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
      };

      const remaining = budget.deadline.remaining();
      if (remaining <= 0) {
        finish(new TestError('ACTION_FAILED', `timed out in navigation waiting for networkidle`));
        return;
      }
      budgetTimer = setTimeout(() => finish(new TestError('ACTION_FAILED', `timed out in navigation waiting for networkidle`)), remaining);
      budget.call.signal.addEventListener('abort', onAbort, { once: true });
      this.idleListeners.add(check);
      check();
    });
  }

  /** Resolves once every currently running route handler settles. */
  async settled(): Promise<void> {
    while (this.activeHandlers.size > 0) {
      await Promise.allSettled(this.activeHandlers);
    }
  }

  /** Cleans up routes, intercept, collectors, and pending waiters on surface dispose. */
  async dispose(): Promise<void> {
    this.routes.length = 0;
    for (const waiter of this.requestWaiters) {
      waiter.settled = true;
      waiter.reject(new TestError('ACTION_FAILED', 'the browser context closed while waiting for request'));
    }
    this.requestWaiters.clear();
    for (const waiter of this.responseWaiters) {
      waiter.settled = true;
      waiter.reject(new TestError('ACTION_FAILED', 'the browser context closed while waiting for response'));
    }
    this.responseWaiters.clear();
    this.inflight.clear();
    this.tracked.clear();
    this.redirectOverrides.clear();
    await this.maybeReleaseIntercept();
    const collectors = this.collectors;
    this.collectors = undefined;
    if (collectors !== undefined) {
      try {
        const connection = this.host.connection();
        if (collectors.response !== undefined) await connection.send('network.removeDataCollector', { collector: collectors.response }).catch(() => undefined);
        if (collectors.request !== undefined) await connection.send('network.removeDataCollector', { collector: collectors.request }).catch(() => undefined);
      } catch {
        // Connection already gone.
      }
    }
  }

  // --- internals ---

  private ensureTracked(event: BidiEventParams<'network.responseStarted'>): TrackedRequest {
    const existing = this.tracked.get(event.request.request);
    if (existing !== undefined) return existing;
    const created: TrackedRequest = {
      requestId: event.request.request,
      context: event.context,
      url: stripHash(event.request.url),
      method: event.request.method,
      headers: decodeHeaders(event.request.headers),
      postData: undefined,
      rawBody: undefined,
      fulfilledBody: undefined,
      completed: false,
      failedError: undefined,
      doneWaiters: [],
    };
    this.tracked.set(event.request.request, created);
    return created;
  }

  private toWebRequest(tracked: TrackedRequest): WebRequest {
    return {
      url: tracked.url,
      method: tracked.method,
      headers: tracked.headers,
      ...(tracked.postData === undefined ? {} : { postData: tracked.postData }),
    };
  }

  private clearInflight(context: string | null, requestId: string): void {
    if (context === null) return;
    const set = this.inflight.get(context);
    if (set === undefined) return;
    if (set.delete(requestId)) {
      if (set.size === 0) this.inflight.delete(context);
      this.notifyIdle();
    }
  }

  private notifyIdle(): void {
    for (const listener of this.idleListeners) listener();
  }

  private buildRequestTester(
    wanted: NormalizedRoutePattern | ((request: WebRequest) => boolean | Promise<boolean>),
    baseHref: () => string,
  ): (request: WebRequest) => boolean | Promise<boolean> {
    if (typeof wanted === 'function') return wanted;
    const { matches } = urlPattern(wanted.url, baseHref);
    return (request) => matches(request.url) && routeMethodMatches(wanted, request.method);
  }

  private buildResponseTester(
    wanted: NormalizedRoutePattern | ((response: PageResponse) => boolean | Promise<boolean>),
    baseHref: () => string,
  ): (response: PageResponse) => boolean | Promise<boolean> {
    if (typeof wanted === 'function') return wanted;
    const { matches } = urlPattern(wanted.url, baseHref);
    return (response) => matches(response.request.url) && routeMethodMatches(wanted, response.request.method);
  }

  private notifyRequestWaiters(request: WebRequest): void {
    for (const waiter of this.requestWaiters) {
      if (waiter.settled) continue;
      void Promise.resolve()
        .then(() => waiter.test(request))
        .then(
          (matched) => {
            if (!waiter.settled && matched) {
              waiter.settled = true;
              this.requestWaiters.delete(waiter);
              waiter.resolve(request);
            }
          },
          (cause: unknown) => {
            if (!waiter.settled) {
              waiter.settled = true;
              this.requestWaiters.delete(waiter);
              waiter.reject(cause);
            }
          },
        );
    }
  }

  private readonly notifiedResponses = new WeakSet<TrackedRequest>();

  private notifyResponseWaiters(candidate: ResponseCandidate): void {
    if (this.notifiedResponses.has(candidate.tracked)) return;
    this.notifiedResponses.add(candidate.tracked);
    for (const waiter of this.responseWaiters) {
      if (waiter.settled) continue;
      const view = waiter.makeView(candidate);
      void Promise.resolve()
        .then(() => waiter.test(view.response))
        .then(
          (matched) => {
            if (!waiter.settled && matched) {
              waiter.settled = true;
              this.responseWaiters.delete(waiter);
              waiter.resolve(view.settle());
            }
          },
          (cause: unknown) => {
            if (!waiter.settled) {
              waiter.settled = true;
              this.responseWaiters.delete(waiter);
              waiter.reject(cause);
            }
          },
        );
    }
  }

  private createResponseView(
    candidate: ResponseCandidate,
    waitSignal: AbortSignal,
    readBodyStep: (start: () => Promise<() => Promise<Buffer>>) => Promise<() => Promise<Buffer>>,
  ): { readonly response: PageResponse; settle(): PageResponse } {
    let started: Promise<() => Promise<Buffer>> | undefined;
    let settled = false;
    const start = (): Promise<() => Promise<Buffer>> => (started ??= this.readResponseBody(candidate));
    const read = async (): Promise<Buffer> => {
      if (!settled && !waitSignal.aborted) {
        const inWait = await raceAbort(start(), waitSignal, 'waitForResponse body').catch((cause: unknown) => {
          if (settled) return undefined;
          throw cause;
        });
        if (inWait !== undefined) return inWait();
      }
      return (await readBodyStep(start))();
    };
    const text = async (): Promise<string> => new TextDecoder().decode(await read());
    const view: PageResponse = {
      url: candidate.url,
      status: candidate.status,
      headers: candidate.headers,
      request: candidate.request,
      body: read,
      // oxlint-disable-next-line e2e/no-unchecked-json -- public API: caller names T, unknown by default
      json: async <T = unknown>() => JSON.parse(await text()) as T,
      text,
    };
    return {
      response: view,
      settle(): PageResponse {
        settled = true;
        void start();
        return view;
      },
    };
  }

  private async readResponseBody(candidate: ResponseCandidate): Promise<() => Promise<Buffer>> {
    const { tracked } = candidate;
    // Fulfilled responses already hold their exact bytes, even if the browser subsequently aborts the resource (e.g. a 404 stylesheet).
    if (tracked.fulfilledBody !== undefined) {
      const bytes = tracked.fulfilledBody;
      return () => Promise.resolve(Buffer.from(bytes));
    }
    if (!tracked.completed) {
      await new Promise<void>((resolve) => {
        tracked.doneWaiters.push(resolve);
      });
    }
    if (tracked.fulfilledBody !== undefined) {
      const bytes = tracked.fulfilledBody;
      return () => Promise.resolve(Buffer.from(bytes));
    }
    if (tracked.failedError !== undefined) {
      const error = new TestError('ACTION_FAILED', `waitForResponse: response body could not be read: ${tracked.failedError}`);
      return () => Promise.reject(error);
    }
    try {
      const collector = this.collectors?.response;
      const answer = await this.host.connection().send('network.getData', {
        dataType: 'response',
        request: candidate.requestId,
        ...(collector === undefined ? {} : { collector, disown: true }),
      });
      const bytes = bytesToBuffer(answer.bytes);
      return () => Promise.resolve(Buffer.from(bytes));
    } catch (cause) {
      const error = new TestError(
        'ACTION_FAILED',
        `waitForResponse: response body could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return () => Promise.reject(error);
    }
  }

  private trackHandler(work: Promise<void>): void {
    const tracked = work.finally(() => {
      this.activeHandlers.delete(tracked);
    });
    this.activeHandlers.add(tracked);
  }
}
