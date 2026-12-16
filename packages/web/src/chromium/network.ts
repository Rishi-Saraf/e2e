/**
 * Context-scoped network interception, configured headers, HTTP basic auth,
 * `waitForRequest`, and `waitForResponse` for the CDP chromiumEngine.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import {
  EngineError,
  raceAbort,
  TestError,
  waitDeadline,
  withTimeout,
  type EngineCall,
  type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { PageResponse, RouteContinueOverrides, RouteFulfillResponse, RouteMatcher, WebRequest, WebRoute } from '../browser.ts';
import { configuredHeadersFor, lowercaseNames } from '../protected-app.ts';
import { parseContinue, parseFulfill, requireNoArguments } from '../route-options.ts';
import { routeMethodMatches, routePatternsEqual, toRoutePattern, toWaitPattern, type NormalizedRoutePattern } from '../route-pattern.ts';
import { BackgroundHandlers, message as causeMessage } from '../support.ts';
import type { CdpSession } from './cdp/connection.ts';
import type { CdpPage } from './page-target.ts';

/** Basic auth credentials configured for the attempt. */
export interface BasicAuthConfig {
  readonly username: string;
  readonly password: string;
}

interface RegisteredRoute {
  readonly pattern: NormalizedRoutePattern;
  readonly matchesUrl: (url: string) => boolean;
  readonly handler: (route: WebRoute) => void | Promise<void>;
  readonly fetchTimeoutMs: number;
}

interface TrackedRequest {
  readonly session: CdpSession;
  readonly page: CdpPage;
  readonly requestId: string;
  readonly webRequest: WebRequest;
  readonly isNavigation: boolean;
  readonly frameId: string | undefined;
  readonly finished: Promise<void>;
  readonly resolveFinished: () => void;
  failureText?: string;
}

interface RequestWaiter {
  readonly check: (request: WebRequest) => Promise<boolean> | boolean;
  readonly resolve: (request: WebRequest) => void;
  readonly reject: (cause: unknown) => void;
}

interface ResponseWaiter {
  readonly check: (response: PageResponse) => Promise<boolean> | boolean;
  readonly resolve: (response: PageResponse) => void;
  readonly reject: (cause: unknown) => void;
}

/** Simple extension -> MIME type table for `route.fulfill({ path })`. */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** Wrapper distinguishing a test predicate's thrown value (including non-Error values) from engine faults. */
export class PredicateFailure extends Error {
  constructor(readonly thrown: unknown) {
    super('wait predicate failed');
  }
}

/** Context-wide network manager attached to every page and OOPIF session. */
export class CdpNetworkManager {
  private readonly routes: RegisteredRoute[] = [];
  private readonly attachedSessions = new Map<CdpSession, { readonly page: CdpPage; readonly unsubs: (() => void)[] }>();
  private readonly requests = new Map<string, TrackedRequest>();
  private readonly requestWaiters = new Set<RequestWaiter>();
  private readonly responseWaiters = new Set<ResponseWaiter>();
  private readonly authAttempted = new Set<string>();
  private fetchEnabled = false;

  constructor(
    private readonly credentialScope: ReadonlySet<string>,
    private readonly headers: Readonly<Record<string, string>> | undefined,
    private readonly basicAuth: BasicAuthConfig | undefined,
    private readonly handlers: BackgroundHandlers,
    private readonly resolveUrl: (url: string) => string,
    private readonly projectPath: (file: string) => string,
    private readonly onRouteAbort: (page: CdpPage, frameId: string | undefined, url: string) => void,
  ) {}

  private needsFetch(): boolean {
    return (
      this.routes.length > 0 ||
      this.basicAuth !== undefined ||
      (this.headers !== undefined && this.credentialScope.size > 0)
    );
  }

  /** Attaches network & fetch listeners to one CDP session (page or OOPIF). */
  async attachSession(page: CdpPage, session: CdpSession): Promise<void> {
    if (this.attachedSessions.has(session)) return;
    const unsubs: (() => void)[] = [];

    unsubs.push(
      session.on('Network.requestWillBeSent', (event) => {
        const key = `${session.id}:${event.requestId}`;
        const req: WebRequest = {
          url: event.request.url,
          method: event.request.method,
          headers: lowercaseNames(event.request.headers as Record<string, string>),
          ...(event.request.postData === undefined ? {} : { postData: event.request.postData }),
        };
        let resolveFinished!: () => void;
        const finished = new Promise<void>((resolve) => {
          resolveFinished = resolve;
        });
        const tracked: TrackedRequest = {
          session,
          page,
          requestId: event.requestId,
          webRequest: req,
          isNavigation: event.type === 'Document',
          frameId: event.frameId,
          finished,
          resolveFinished,
        };
        this.requests.set(key, tracked);
        this.notifyRequestWaiters(req);
      }),
    );

    unsubs.push(
      session.on('Network.loadingFinished', (event) => {
        const key = `${session.id}:${event.requestId}`;
        this.requests.get(key)?.resolveFinished();
      }),
    );

    unsubs.push(
      session.on('Network.loadingFailed', (event) => {
        const key = `${session.id}:${event.requestId}`;
        const tracked = this.requests.get(key);
        if (tracked !== undefined) {
          tracked.failureText = event.errorText;
          tracked.resolveFinished();
        }
      }),
    );

    unsubs.push(
      session.on('Network.responseReceived', (event) => {
        const key = `${session.id}:${event.requestId}`;
        const tracked = this.requests.get(key);
        const req: WebRequest = tracked?.webRequest ?? {
          url: event.response.url,
          method: 'GET',
          headers: {},
        };
        const pageResponse = this.buildPageResponse(
          session,
          event.requestId,
          event.response,
          req,
          tracked?.finished ?? Promise.resolve(),
          () => tracked?.failureText,
        );
        this.notifyResponseWaiters(pageResponse);
      }),
    );

    unsubs.push(
      session.on('Fetch.requestPaused', (event) => {
        void this.handlePausedRequest(page, session, event);
      }),
    );

    unsubs.push(
      session.on('Fetch.authRequired', (event) => {
        void this.handleAuthRequired(session, event);
      }),
    );

    this.attachedSessions.set(session, { page, unsubs });
    if (this.needsFetch()) {
      await this.enableFetchOn(session);
    }
  }

  /** Detaches all sessions belonging to a closed page. */
  detachPage(page: CdpPage): void {
    for (const [session, entry] of this.attachedSessions) {
      if (entry.page !== page) continue;
      for (const off of entry.unsubs) off();
      this.attachedSessions.delete(session);
    }
  }

  /** Registers one context-scoped route (LIFO order). */
  async addRoute(
    pattern: string | RegExp | RouteMatcher,
    handler: (route: WebRoute) => void | Promise<void>,
    call: EngineCall,
  ): Promise<void> {
    const wire = toRoutePattern('context.route', pattern);
    const { matches } = urlPattern(wire.url, () => this.resolveUrl(''));
    this.routes.push({
      pattern: wire,
      matchesUrl: matches,
      handler,
      fetchTimeoutMs: call.timeoutMs,
    });
    await this.syncFetchState();
  }

  /** Removes routes matching `pattern` structurally. */
  async removeRoute(pattern: string | RegExp | RouteMatcher): Promise<void> {
    const wire = toRoutePattern('context.unroute', pattern);
    for (let i = this.routes.length - 1; i >= 0; i -= 1) {
      if (routePatternsEqual(this.routes[i]!.pattern, wire)) {
        this.routes.splice(i, 1);
      }
    }
    await this.syncFetchState();
  }

  /** Removes all user-registered routes (keeping configured headers and basicAuth). */
  async removeAllRoutes(): Promise<void> {
    this.routes.length = 0;
    await this.syncFetchState();
  }

  /** Waits for a matching request across all tabs of this context. */
  async waitForRequest(
    pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>),
    call: EngineCall,
  ): Promise<WebRequest> {
    const wanted = toWaitPattern('context.waitForRequest', pattern);
    const check = this.compileRequestMatcher(wanted);
    const deadline = waitDeadline(call.timeoutMs);
    let waiter!: RequestWaiter;
    const promise = new Promise<WebRequest>((resolve, reject) => {
      waiter = { check, resolve, reject };
      this.requestWaiters.add(waiter);
    });
    try {
      return await raceAbort(
        withTimeout(
          promise,
          deadline.remaining(),
          () => new EngineError('OPERATION_TIMEOUT', `context.waitForRequest timed out after ${Math.round(call.timeoutMs)}ms`, { retryable: false }),
        ),
        call.signal,
        'waitForRequest',
      );
    } finally {
      this.requestWaiters.delete(waiter);
    }
  }

  /** Waits for a matching response across all tabs of this context. */
  async waitForResponse(
    pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>),
    call: EngineCall,
  ): Promise<PageResponse> {
    const wanted = toWaitPattern('context.waitForResponse', pattern);
    const check = this.compileResponseMatcher(wanted);
    const deadline = waitDeadline(call.timeoutMs);
    let waiter!: ResponseWaiter;
    const promise = new Promise<PageResponse>((resolve, reject) => {
      waiter = { check, resolve, reject };
      this.responseWaiters.add(waiter);
    });
    try {
      const response = await raceAbort(
        withTimeout(
          promise,
          deadline.remaining(),
          () => new EngineError('OPERATION_TIMEOUT', `context.waitForResponse timed out after ${Math.round(call.timeoutMs)}ms`, { retryable: false }),
        ),
        call.signal,
        'waitForResponse',
      );
      // Eagerly kick off body read while CDP still retains the response buffer.
      void response.body().catch(() => undefined);
      return response;
    } finally {
      this.responseWaiters.delete(waiter);
    }
  }

  /** Returns configured headers for `url` if its origin is in `credentialScope`. */
  configuredHeaders(url: string): Readonly<Record<string, string>> | undefined {
    return configuredHeadersFor(url, this.credentialScope, this.headers);
  }

  private async syncFetchState(): Promise<void> {
    const shouldEnable = this.needsFetch();
    if (shouldEnable === this.fetchEnabled) return;
    this.fetchEnabled = shouldEnable;
    await Promise.all(
      [...this.attachedSessions.keys()].map((session) =>
        shouldEnable ? this.enableFetchOn(session) : session.send('Fetch.disable').catch(() => undefined),
      ),
    );
  }

  private async enableFetchOn(session: CdpSession): Promise<void> {
    this.fetchEnabled = true;
    await session
      .send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        handleAuthRequests: this.basicAuth !== undefined,
      })
      .catch(() => undefined);
  }

  private async handleAuthRequired(session: CdpSession, event: Protocol.Fetch.AuthRequiredEvent): Promise<void> {
    const { requestId, authChallenge } = event;
    if (this.basicAuth === undefined) {
      await session.send('Fetch.continueWithAuth', { requestId, authChallengeResponse: { response: 'Default' } }).catch(() => undefined);
      return;
    }
    const origin = normalizeOrigin(authChallenge.origin);
    const attemptKey = `${session.id}:${requestId}:${origin ?? ''}`;
    if (origin !== undefined && this.credentialScope.has(origin) && !this.authAttempted.has(attemptKey)) {
      this.authAttempted.add(attemptKey);
      await session
        .send('Fetch.continueWithAuth', {
          requestId,
          authChallengeResponse: {
            response: 'ProvideCredentials',
            username: this.basicAuth.username,
            password: this.basicAuth.password,
          },
        })
        .catch(() => undefined);
      return;
    }
    await session.send('Fetch.continueWithAuth', { requestId, authChallengeResponse: { response: 'CancelAuth' } }).catch(() => undefined);
  }

  private async handlePausedRequest(page: CdpPage, session: CdpSession, event: Protocol.Fetch.RequestPausedEvent): Promise<void> {
    const { requestId, request, frameId, resourceType, redirectedRequestId } = event;
    // Redirect hops skip user route handlers (matching Playwright's route contract).
    if (redirectedRequestId !== undefined) {
      await session.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }
    const baseHeaders = lowercaseNames(request.headers as Record<string, string>);
    const webReq: WebRequest = {
      url: request.url,
      method: request.method,
      headers: baseHeaders,
      ...(request.postData === undefined ? {} : { postData: request.postData }),
    };

    const matchingRoutes: RegisteredRoute[] = [];
    for (let i = this.routes.length - 1; i >= 0; i -= 1) {
      const route = this.routes[i]!;
      if (route.matchesUrl(request.url) && routeMethodMatches(route.pattern, request.method)) {
        matchingRoutes.push(route);
      }
    }

    const work = this.dispatchRoutes(page, session, requestId, frameId, resourceType === 'Document', webReq, matchingRoutes, 0);
    if (matchingRoutes.length > 0) this.handlers.track('route', work);
    await work;
  }

  private async dispatchRoutes(
    page: CdpPage,
    session: CdpSession,
    requestId: string,
    frameId: string,
    isDocument: boolean,
    webReq: WebRequest,
    matchingRoutes: readonly RegisteredRoute[],
    index: number,
  ): Promise<void> {
    const entry = matchingRoutes[index];
    if (entry === undefined) {
      // No more user routes: apply configured headers (if origin matches) and continue to network.
      const extra = this.configuredHeaders(webReq.url);
      await session
        .send('Fetch.continueRequest', {
          requestId,
          ...(extra === undefined ? {} : { headers: toHeaderEntries({ ...webReq.headers, ...extra }) }),
        })
        .catch(() => undefined);
      return;
    }

    let decided = false;
    const abort = async (): Promise<void> => {
      if (isDocument) this.onRouteAbort(page, frameId, webReq.url);
      await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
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
        // The page cancelled or closed the request before the route handler settled.
        if (isInvalidInterceptionId(cause)) return;
        await abort().catch(() => undefined);
        throw cause;
      }
    };

    const publicRoute: WebRoute = {
      request: webReq,
      fetch: async (...args: unknown[]): Promise<WebResponse> => {
        requireNoArguments('route.fetch', args);
        const extra = this.configuredHeaders(webReq.url);
        const reqHeaders: Record<string, string> = { ...webReq.headers, ...extra };
        const response = await fetch(webReq.url, {
          method: webReq.method,
          headers: reqHeaders,
          ...(webReq.postData === undefined || webReq.method === 'GET' || webReq.method === 'HEAD' ? {} : { body: webReq.postData }),
          redirect: 'manual',
          signal: AbortSignal.timeout(entry.fetchTimeoutMs),
        });
        const bytes = Buffer.from(await response.arrayBuffer());
        const respHeaders = collectFetchHeaders(response.headers);
        const body = () => Promise.resolve(Buffer.from(bytes));
        const text = async () => new TextDecoder().decode(await body());
        return {
          url: response.url || webReq.url,
          status: response.status,
          headers: respHeaders,
          body,
          // oxlint-disable-next-line e2e/no-unchecked-json -- public API: caller specifies T
          json: async <T = unknown>() => JSON.parse(await text()) as T,
          text,
        };
      },
      fulfill: async (response: RouteFulfillResponse): Promise<void> => {
        const decision = parseFulfill(response, this.projectPath);
        await decideWith('fulfill', async () => {
          let bodyBuf: Buffer;
          let inferredContentType: string | undefined;
          if (decision.json !== undefined) {
            bodyBuf = Buffer.from(JSON.stringify(decision.json), 'utf8');
            inferredContentType = 'application/json';
          } else if (decision.path !== undefined) {
            bodyBuf = await readFile(decision.path);
            inferredContentType = MIME_BY_EXT[path.extname(decision.path).toLowerCase()] ?? 'application/octet-stream';
          } else if (decision.body !== undefined) {
            bodyBuf = typeof decision.body === 'string' ? Buffer.from(decision.body, 'utf8') : decision.body;
          } else {
            bodyBuf = Buffer.alloc(0);
          }

          const responseHeaders = buildResponseHeaders(decision.headers, decision.contentType ?? inferredContentType, bodyBuf.length);
          await session.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: decision.status,
            responseHeaders,
            body: bodyBuf.toString('base64'),
          });
        });
      },
      continue: async (overrides?: RouteContinueOverrides): Promise<void> => {
        const { headers: overrideHeaders, ...decision } = parseContinue(overrides, webReq.url, this.resolveUrl);
        const targetUrl = decision.url ?? webReq.url;
        const extra = this.configuredHeaders(targetUrl);
        await decideWith('continue', async () => {
          const mergedHeaders =
            overrideHeaders === undefined && extra === undefined
              ? undefined
              : toHeaderEntries({ ...lowercaseNames(overrideHeaders ?? webReq.headers), ...extra });
          await session.send('Fetch.continueRequest', {
            requestId,
            ...(decision.url === undefined ? {} : { url: decision.url }),
            ...(decision.method === undefined ? {} : { method: decision.method }),
            ...(decision.postData === undefined ? {} : { postData: Buffer.from(decision.postData, 'utf8').toString('base64') }),
            ...(mergedHeaders === undefined ? {} : { headers: mergedHeaders }),
          });
        });
      },
      fallback: async (...args: unknown[]): Promise<void> => {
        requireNoArguments('route.fallback', args);
        await decideWith('fallback', () =>
          this.dispatchRoutes(page, session, requestId, frameId, isDocument, webReq, matchingRoutes, index + 1),
        );
      },
      abort: async (...args: unknown[]): Promise<void> => {
        requireNoArguments('route.abort', args);
        await decideWith('abort', abort);
      },
    };

    try {
      await entry.handler(publicRoute);
      if (!decided) {
        throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
      }
    } catch (cause) {
      this.handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${causeMessage(cause)}`));
      if (!decided) await abort().catch(() => undefined);
    }
  }

  private buildPageResponse(
    session: CdpSession,
    requestId: string,
    response: Protocol.Network.Response,
    request: WebRequest,
    finished: Promise<void>,
    failure: () => string | undefined,
  ): PageResponse {
    const headers = lowercaseNames(response.headers as Record<string, string>);
    let cached: Promise<() => Promise<Buffer>> | undefined;
    const loadBody = (): Promise<() => Promise<Buffer>> => {
      cached ??= finished
        .then(() => session.send('Network.getResponseBody', { requestId }))
        .then(({ body, base64Encoded }) => {
          const buf = base64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
          return () => Promise.resolve(Buffer.from(buf));
        })
        .catch((cause: unknown) => {
          const error = new TestError(
            'ACTION_FAILED',
            `waitForResponse: response body could not be read: ${failure() ?? causeMessage(cause)}`,
          );
          return () => Promise.reject(error);
        });
      return cached;
    };
    const body = async (): Promise<Buffer> => (await loadBody())();
    const text = async (): Promise<string> => new TextDecoder().decode(await body());
    return {
      url: response.url,
      status: response.status,
      headers,
      request,
      body,
      // oxlint-disable-next-line e2e/no-unchecked-json -- public API: caller specifies T
      json: async <T = unknown>() => JSON.parse(await text()) as T,
      text,
    };
  }

  private compileRequestMatcher(
    wanted: NormalizedRoutePattern | ((candidate: WebRequest) => unknown),
  ): (request: WebRequest) => boolean | Promise<boolean> {
    if (typeof wanted === 'function') {
      return async (req) => {
        try {
          return Boolean(await wanted(req));
        } catch (cause) {
          throw new PredicateFailure(cause);
        }
      };
    }
    const { matches } = urlPattern(wanted.url, () => this.resolveUrl(''));
    return (req) => matches(req.url) && routeMethodMatches(wanted, req.method);
  }

  private compileResponseMatcher(
    wanted: NormalizedRoutePattern | ((candidate: PageResponse) => unknown),
  ): (response: PageResponse) => boolean | Promise<boolean> {
    if (typeof wanted === 'function') {
      return async (res) => {
        try {
          return Boolean(await wanted(res));
        } catch (cause) {
          throw new PredicateFailure(cause);
        }
      };
    }
    const { matches } = urlPattern(wanted.url, () => this.resolveUrl(''));
    return (res) => matches(res.url) && routeMethodMatches(wanted, res.request.method);
  }

  private notifyRequestWaiters(request: WebRequest): void {
    for (const waiter of Array.from(this.requestWaiters)) {
      void Promise.resolve()
        .then(() => waiter.check(request))
        .then(
          (matched) => {
            if (matched && this.requestWaiters.has(waiter)) {
              this.requestWaiters.delete(waiter);
              waiter.resolve(request);
            }
          },
          (cause: unknown) => {
            if (this.requestWaiters.has(waiter)) {
              this.requestWaiters.delete(waiter);
              waiter.reject(cause);
            }
          },
        );
    }
  }

  private notifyResponseWaiters(response: PageResponse): void {
    for (const waiter of Array.from(this.responseWaiters)) {
      void Promise.resolve()
        .then(() => waiter.check(response))
        .then(
          (matched) => {
            if (matched && this.responseWaiters.has(waiter)) {
              this.responseWaiters.delete(waiter);
              waiter.resolve(response);
            }
          },
          (cause: unknown) => {
            if (this.responseWaiters.has(waiter)) {
              this.responseWaiters.delete(waiter);
              waiter.reject(cause);
            }
          },
        );
    }
  }
}

function isInvalidInterceptionId(cause: unknown): boolean {
  return cause instanceof Error && /Invalid InterceptionId|Fetch domain is not enabled|session detached|connection closed/i.test(cause.message);
}

function normalizeOrigin(raw: string): string | undefined {
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function toHeaderEntries(headers: Readonly<Record<string, string>>): Protocol.Fetch.HeaderEntry[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function buildResponseHeaders(
  headers: Readonly<Record<string, string>>,
  contentType: string | undefined,
  contentLength: number,
): Protocol.Fetch.HeaderEntry[] {
  const result: Protocol.Fetch.HeaderEntry[] = [];
  let hasContentType = false;
  let hasContentLength = false;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type') hasContentType = true;
    if (lower === 'content-length') hasContentLength = true;
    if (lower === 'set-cookie' && value.includes('\n')) {
      for (const line of value.split('\n')) result.push({ name, value: line });
    } else {
      result.push({ name, value });
    }
  }
  if (!hasContentType && contentType !== undefined) {
    result.push({ name: 'content-type', value: contentType });
  }
  if (!hasContentLength) {
    result.push({ name: 'content-length', value: String(contentLength) });
  }
  return result;
}

function collectFetchHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  if (setCookies.length > 0) out['set-cookie'] = setCookies.join('\n');
  return out;
}
