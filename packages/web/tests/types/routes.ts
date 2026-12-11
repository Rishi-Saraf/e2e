/** Compile-time assertions for route decisions: the options each one takes, and the ones it refuses at runtime too. */
import type { WebResponse as CoreWebResponse } from '@e2e-dev/core/engine';
import type {
  Browser,
  Dialog,
  PageResponse,
  RequestTracker,
  RequestTrackerExpectation,
  RouteContinueOverrides,
  RouteFulfillResponse,
  RouteMatcher,
  RouteOptions,
  TrackedRequest,
  WebRequest,
  WebResponse,
  WebRoute,
} from '../../src/index.ts';
import type { expect as E2EExpect } from 'e2e';

({ json: { ok: true }, contentType: 'application/vnd.quote+json' }) satisfies RouteFulfillResponse;
({ path: 'fixtures/quote.json', status: 201 }) satisfies RouteFulfillResponse;
({}) satisfies RouteFulfillResponse;
({ url: '/api/other', method: 'PUT', headers: { 'x-a': 'b' }, postData: '{}' }) satisfies RouteContinueOverrides;
({ headers: { 'x-a': undefined } }) satisfies RouteContinueOverrides;
({ body: new Uint8Array([0, 255]) }) satisfies RouteFulfillResponse;
({ body: Buffer.from('%PDF') }) satisfies RouteFulfillResponse;

// @ts-expect-error a response has one source: `path` and `body` together are not one.
({ path: 'quote.json', body: 'x' }) satisfies RouteFulfillResponse;
// @ts-expect-error a response has one source: `path` and `json` together are not one.
({ path: 'quote.json', json: 1 }) satisfies RouteFulfillResponse;
// @ts-expect-error `fulfill({ response })` from Playwright is not implemented.
({ response: {} }) satisfies RouteFulfillResponse;
// @ts-expect-error header values are strings.
({ headers: { 'x-n': 1 } }) satisfies RouteContinueOverrides;
// @ts-expect-error only a request header can be dropped; a response header is a string.
({ headers: { 'x-a': undefined } }) satisfies RouteFulfillResponse;

({ method: 'POST', url: '**/api/orders' }) satisfies RouteMatcher;
({ method: 'post', url: /\/api\/orders$/ }) satisfies RouteMatcher;
// @ts-expect-error a method-narrowed pattern needs its url
({ method: 'POST' }) satisfies RouteMatcher;
// @ts-expect-error one HTTP method, not a list
({ method: ['GET', 'POST'], url: '**/api/orders' }) satisfies RouteMatcher;
// @ts-expect-error a route pattern takes no extra matchers
({ method: 'POST', url: '**/api/orders', times: 1 }) satisfies RouteMatcher;

declare const browser: Browser;
void (browser.waitForDownload(async () => {}).then(file => file.path) satisfies Promise<string>);
void (browser.unrouteAll() satisfies Promise<void>);
void (browser.route({ method: 'POST', url: '**/api/orders' }, () => {}) satisfies Promise<void>);
void (browser.route({ method: 'POST', url: '**/api/orders' }, () => {}, { times: 2 }) satisfies Promise<void>);
({ times: 1 }) satisfies RouteOptions;
// @ts-expect-error route options only accepts `times`
void browser.route('**/api/orders', () => {}, { timeout: 100 });
void (browser.trackRequests() satisfies Promise<RequestTracker>);
void (browser.trackRequests('**/api/orders', { captureBodies: false }) satisfies Promise<RequestTracker>);
void (browser.trackRequests({ method: 'POST', url: '**/api/orders' }) satisfies Promise<RequestTracker>);
void (browser.trackRequests((request) => request.method === 'POST') satisfies Promise<RequestTracker>);
// @ts-expect-error trackRequests filter predicate must be synchronous
void browser.trackRequests(async (request) => request.method === 'POST');
// @ts-expect-error trackRequests options only accepts `captureBodies`
void browser.trackRequests('**/api/orders', { timeout: 100 });

declare const tracker: RequestTracker;
declare const e2eExpect: typeof E2EExpect;
void (tracker.requests() satisfies readonly TrackedRequest[]);
void (tracker.count satisfies number);
void (tracker.first() satisfies TrackedRequest | undefined);
void (tracker.last() satisfies TrackedRequest | undefined);
void (tracker.at(0) satisfies TrackedRequest | undefined);
void (tracker.waitFor() satisfies Promise<TrackedRequest>);
void (tracker.waitFor({ stage: 'request', timeout: 500 }) satisfies Promise<TrackedRequest>);
void (tracker.waitFor(async (entry) => entry.response?.status === 201, { stage: 'settled' }) satisfies Promise<TrackedRequest>);
void (tracker.stop() satisfies Promise<void>);
void (e2eExpect(tracker) satisfies RequestTrackerExpectation);
void (e2eExpect(tracker).toHaveCount(2) satisfies Promise<void>);
void (e2eExpect(tracker).not.toHaveBeenCalled({ timeout: 500 }) satisfies Promise<void>);
declare const trackedEntry: TrackedRequest;
// @ts-expect-error TrackedRequest.response is optional and must be narrowed before toBeOK()
e2eExpect(trackedEntry.response).toBeOK();
if (trackedEntry.response) e2eExpect(trackedEntry.response).toBeOK();
// @ts-expect-error `stage` only accepts 'request' or 'settled'
void tracker.waitFor({ stage: 'response' });
// @ts-expect-error TrackedRequest fields are read-only
(tracker.first()!).state = 'failed';
void (browser.unroute({ method: 'POST', url: '**/api/orders' }) satisfies Promise<void>);
void (browser.waitForResponse({ method: 'POST', url: '**/api/orders' }) satisfies Promise<WebResponse>);
// The web engine's response type is core's, the one the request fixture returns.
declare const fromWeb: WebResponse;
declare const fromCore: CoreWebResponse;
void (fromWeb satisfies CoreWebResponse);
void (fromCore satisfies WebResponse);
// A wait takes a predicate over what it returns, sync or async, Playwright's `(response) => boolean | Promise<boolean>`.
void (browser.waitForResponse((response) => response.request.method === 'POST' && response.status === 201) satisfies Promise<PageResponse>);
void (browser.waitForResponse(async (response) => (await response.json<{ ready: boolean }>()).ready, { timeout: 0 }) satisfies Promise<PageResponse>);
void (browser.waitForRequest('**/api/orders') satisfies Promise<WebRequest>);
void (browser.waitForRequest({ method: 'POST', url: '**/api/orders' }) satisfies Promise<WebRequest>);
void (browser.waitForRequest((request) => request.postData?.includes('sku') === true) satisfies Promise<WebRequest>);
// What `waitForResponse` returns is still a `WebResponse`, so `toBeOK` and helpers typed with it take it.
declare const pageResponse: PageResponse;
void (pageResponse satisfies CoreWebResponse);
// A route handler reads the same request type `waitForRequest` returns.
void (({} as WebRoute['request']) satisfies WebRequest);
// @ts-expect-error a predicate returns a boolean, not the response
void browser.waitForResponse((response) => response);
// @ts-expect-error the response's request is a property, not Playwright's `request()`
void browser.waitForResponse((response) => response.request().method() === 'POST');
// @ts-expect-error `route` takes no predicate
void browser.route((url: URL) => url.pathname === '/api', () => {});
// @ts-expect-error a wait takes `timeout` only, not Playwright's `signal`
void browser.waitForRequest('**/api', { signal: AbortSignal.timeout(1) });
// @ts-expect-error a method-narrowed pattern needs its url
void browser.route({ method: 'POST' }, () => {});
// @ts-expect-error clearing routes takes no options
void browser.unrouteAll({ behavior: 'ignoreErrors' });

declare const route: WebRoute;
void (route.fetch().then(response => response.text()) satisfies Promise<string>);
void (route.fetch().then(response => response.body()) satisfies Promise<Buffer>);
// @ts-expect-error upstream fetch currently takes no overrides
void route.fetch({ timeout: 100 });
void route.continue();
void route.fallback();
// @ts-expect-error `abort` takes no Playwright error code.
void route.abort('failed');
// @ts-expect-error `fallback` takes no overrides.
void route.fallback({ url: '/api/other' });

/** Dialog handlers expose only native browser kinds. */
declare const dialog: Dialog;
void (dialog.type satisfies 'alert' | 'confirm' | 'prompt' | 'beforeunload');
// @ts-expect-error the kind is read-only
dialog.type = 'alert';
// @ts-expect-error unsupported native kinds are outside the contract
const futureKind: Dialog['type'] = 'future';
void futureKind;
