/** The `request` fixture: HTTP calls from a test, each one a step bounded by the test's budget. */

import { validateHeaderName, validateHeaderValue } from 'node:http';
import { ConfigurationError, errorMessage, messageWithCauses, TestError } from '../internal/errors.ts';
import { isOkStatus } from '../internal/http-status.ts';
import { validateJsonValue } from '../internal/json-value.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { MAX_TIMER_MS, stepTimeout, withAbort, withScopedBudget } from '../internal/time.ts';
import type { NormalizedBaseUrl } from '../internal/urls.ts';
import { isSecret } from '../secrets.ts';
import type { APIRequest, APIRequestFetchOptions, APIRequestOptions, WebResponse } from '../types.ts';
import type { AttemptEnvironment } from './fixtures.ts';

/** What one call runs under, read when the call starts. */
export interface RequestWiring {
  /** The steps a call records in, the target whose app URL a path resolves against, and the budget that bounds it. */
  readonly environment: Pick<AttemptEnvironment, 'steps' | 'target' | 'budget'>;
  /** The action timeout in milliseconds, read when each call starts. */
  readonly actionTimeout: () => number;
}

/** Builds the `request` fixture over one attempt. */
export function createRequest(wiring: RequestWiring): APIRequest {
  const call = (method: string) => (url: string, options?: APIRequestOptions) =>
    send(wiring, `request.${method.toLowerCase()}`, () => method, url, options);
  return {
    fetch: (url, options) => send(wiring, 'request.fetch', () => methodOf(options), url, options),
    get: call('GET'),
    post: call('POST'),
    put: call('PUT'),
    patch: call('PATCH'),
    delete: call('DELETE'),
    head: call('HEAD'),
  };
}

/** One call, checked before it is sent: its step label, and what goes out or why it cannot. */
type Prepared = { readonly label: string } & (
  | { readonly url: URL; readonly init: RequestInit; readonly timeoutMs: number | undefined; readonly signal: AbortSignal | undefined; readonly failOnStatus: boolean }
  | { readonly refused: unknown }
);

/**
 * Sends one request inside a `resource` step and returns its buffered
 * response. A refused call still opens the step and rejects inside it; its
 * label is `METHOD /path` once the method and URL passed, else empty, so
 * nothing a refused URL holds is shown.
 */
function send(
  wiring: RequestWiring,
  api: string,
  readMethod: () => string,
  input: unknown,
  options: APIRequestOptions | undefined,
): Promise<WebResponse> {
  const { environment } = wiring;
  const prepared = prepare(api, readMethod, input, options, environment.target.app.base);
  return environment.steps.run('resource', api, prepared.label, () => {
    if ('refused' in prepared) return Promise.reject(prepared.refused);
    const { url, init, label, signal: caller, failOnStatus } = prepared;
    const timeoutMs = prepared.timeoutMs ?? wiring.actionTimeout();
    const { signal } = environment.budget;
    return withAbort(
      () => withScopedBudget(
        timeoutMs,
        signal,
        () => new TestError('ACTION_FAILED', `${label} exceeded its timeout of ${timeoutMs}ms`),
        (scoped) => exchange(url, init, label, scoped, caller, failOnStatus),
      ),
      signal,
      () => new TestError('CANCELLED', `${label} cancelled`),
    );
  });
}

/** Checks the method and URL of one call, then its options. The label is the URL as written: `params` never reach it. */
function prepare(
  api: string,
  readMethod: () => string,
  input: unknown,
  options: APIRequestOptions | undefined,
  base: NormalizedBaseUrl | undefined,
): Prepared {
  let method: string;
  let url: URL;
  try {
    method = readMethod();
    url = requestUrl(input, base);
  } catch (refused) {
    return { label: '', refused };
  }
  const label = `${method} ${shownUrl(url, base)}`;
  try {
    const init = requestInit(api, method, options);
    return {
      label,
      url: withParams(url, options?.params),
      init,
      timeoutMs: requestTimeout(options?.timeout, api),
      signal: requestSignal(options?.signal),
      failOnStatus: requestFailOnStatus(options?.failOnStatusCode),
    };
  } catch (refused) {
    return { label, refused };
  }
}

/** A call's own `timeout`: `stepTimeout`'s rules, at most what a timer can hold. */
function requestTimeout(timeout: unknown, api: string): number | undefined {
  const own = stepTimeout(timeout, api);
  if (own !== undefined && own !== Number.POSITIVE_INFINITY && own > MAX_TIMER_MS) {
    throw new TestError('INVALID_ARGUMENT', `${api} timeout must be at most ${MAX_TIMER_MS} milliseconds, got ${own}`);
  }
  return own;
}

/** A call's own `signal`, which must be an `AbortSignal`: `AbortSignal.any` throws on anything else. */
function requestSignal(signal: unknown): AbortSignal | undefined {
  if (signal === undefined) return undefined;
  if (!(signal instanceof AbortSignal)) throw new TestError('INVALID_ARGUMENT', 'request: signal must be an AbortSignal');
  return signal;
}

/** A call's own `failOnStatusCode`: off unless the call turns it on. */
function requestFailOnStatus(failOnStatusCode: unknown): boolean {
  if (failOnStatusCode === undefined) return false;
  if (typeof failOnStatusCode !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'request: failOnStatusCode must be a boolean');
  return failOnStatusCode;
}

/**
 * The fetch and the body read, both under `scoped`, the timeout's and the
 * budget's signal, and under the caller's own when the call has one. A
 * network failure is `ACTION_FAILED` naming the call, and so is the caller's
 * abort, whose reason is the caller's own and is carried nowhere. With
 * `failOnStatus`, so is a 4xx or 5xx answer, whose body is left unread and
 * unquoted: a 3xx one that `redirect: 'manual'` returned is no failure.
 */
async function exchange(url: URL, init: RequestInit, label: string, scoped: AbortSignal, caller: AbortSignal | undefined, failOnStatus: boolean): Promise<WebResponse> {
  let refused: number | undefined;
  try {
    const response = await fetch(url, { ...init, signal: caller === undefined ? scoped : AbortSignal.any([scoped, caller]) });
    if (!failOnStatus || response.status < 400) {
      const body = new Uint8Array(await response.arrayBuffer());
      return webResponse(response, body, label);
    }
    // The body is not read: the scope is aborted as this call fails, which drops the connection with it.
    refused = response.status;
  } catch (cause) {
    // An abort of the scope is the budget's or the timeout's: the wrappers above report it, also when the caller aborted too.
    if (scoped.aborted) throw cause;
    if (caller?.aborted === true) throw new TestError('ACTION_FAILED', `${label} was aborted by its signal`);
    throw new TestError('ACTION_FAILED', `${label} failed: ${networkReason(cause)}`, { cause });
  }
  throw new TestError('ACTION_FAILED', `${label} answered ${refused}, and failOnStatusCode is on`);
}

/** Why fetch failed: undici's `fetch failed` and its causes, an `AggregateError`'s per-address failures included. */
function networkReason(cause: unknown): string {
  return cause instanceof Error ? messageWithCauses(cause) : errorMessage(cause);
}

/** The method `request.fetch` sends: `options.method` upper-cased, GET when absent. */
function methodOf(options: APIRequestFetchOptions | undefined): string {
  const method = options?.method;
  if (method === undefined) return 'GET';
  if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) {
    throw new TestError('INVALID_ARGUMENT', 'request.fetch: method must be an HTTP method name, such as "GET"');
  }
  const upper = method.toUpperCase();
  if (UNSENDABLE_METHODS.has(upper)) {
    throw new TestError('INVALID_ARGUMENT', `request.fetch: ${upper} is not supported; CONNECT, TRACE, and TRACK cannot be sent`);
  }
  return upper;
}

/** The methods Node's fetch refuses to send. */
const UNSENDABLE_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

/** The headers Node's fetch sets, overwrites, or drops, so the test would not send what it names. */
const OVERWRITTEN_HEADERS = new Set(['content-length', 'host', 'sec-fetch-mode']);

/**
 * The headers Node's fetch refuses to send. They are refused here by name, so
 * a runtime whose fetch would send them (Bun) refuses them the same way.
 */
const UNSENDABLE_HEADERS = new Set(['expect', 'keep-alive', 'transfer-encoding', 'upgrade']);

/** The `connection` values sent as written: Node's fetch sends `close` for any value listing it, else `keep-alive`. */
const CONNECTION_VALUES = new Set(['close', 'keep-alive']);

/** Valid `redirect` modes for `fetch`. */
const REDIRECT_MODES = new Set<RequestRedirect>(['follow', 'manual', 'error']);

/**
 * The URL a call goes to: a path resolved against the app URL as `app.open`
 * resolves one, or an absolute one. Only http(s) passes, so unlike a
 * navigation, `about:blank` is refused too. No refusal quotes the input.
 */
function requestUrl(input: unknown, base: NormalizedBaseUrl | undefined): URL {
  if (typeof input !== 'string' || input === '') {
    throw new TestError('INVALID_ARGUMENT', 'request: url must be a non-empty string, a path or an absolute http(s) URL');
  }
  // Only an input with no scheme is a path; `http://[bad` stays malformed.
  if (base === undefined && !/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    throw new ConfigurationError(
      'APP_URL_REQUIRED',
      'request: a path needs an app URL to resolve against; the target declares no app.url, so pass an absolute URL',
    );
  }
  let url: URL;
  try {
    url = new URL(input, base?.href);
  } catch {
    throw new ConfigurationError('POLICY_DENIED', 'request: malformed URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TestError('INVALID_ARGUMENT', 'request: a URL must not contain credentials; send them in headers');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('POLICY_DENIED', 'request: a URL must be a path or an absolute http(s) URL');
  }
  return url;
}

/** The URL as a step label shows it: the path on the app's origin, the origin too elsewhere; never the query. */
function shownUrl(url: URL, base: NormalizedBaseUrl | undefined): string {
  return url.origin === base?.origin ? url.pathname : `${url.origin}${url.pathname}`;
}

/**
 * `url` with `params` after the query it already has. The query is joined as
 * text: `URL.searchParams` would write the existing one again, `%20` as `+`
 * and a bare `flag` as `flag=`. A query string is joined as text too, as
 * Playwright joins one, after one leading `?` is dropped: `%20` and `+` stay,
 * while `URL` still percent-encodes a space, a `#`, a quote, an angle bracket,
 * or a non-ASCII character and drops a tab or a newline. No refusal quotes a value.
 */
function withParams(url: URL, params: unknown): URL {
  if (params === undefined) return url;
  const query = typeof params === 'string' ? params.replace(/^\?/, '') : encodedParams(params);
  if (query === '') return url;
  const sent = new URL(url);
  // The `?` is written out: the `search` setter drops one leading `?`, which would otherwise eat one the params begin with only when the URL had no query.
  sent.search = url.search === '' ? `?${query}` : `${url.search}&${query}`;
  return sent;
}

/** The query an object or a `URLSearchParams` of params spells. A `Secret` handle is a plain object, so it is refused before its own keys are read as params. */
function encodedParams(params: unknown): string {
  if (isSecret(params)) throw new ConfigurationError('POLICY_DENIED', 'request: params must not be a Secret');
  if (!(params instanceof URLSearchParams) && !isPlainObject(params)) {
    throw new TestError('INVALID_ARGUMENT', 'request: params must be an object of names to string, number, or boolean values, a URLSearchParams, or a query string');
  }
  const added = new URLSearchParams();
  for (const [name, value] of params instanceof URLSearchParams ? params : Object.entries(params)) {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', 'request: params must not contain a Secret');
    if (typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
      throw new TestError('INVALID_ARGUMENT', `request: param "${name}" must be a string, a finite number, or a boolean`);
    }
    added.append(name, String(value));
  }
  return added.toString();
}

/** The options every method takes; `request.fetch` takes `method` too. */
const OPTION_KEYS = ['headers', 'params', 'json', 'body', 'timeout', 'redirect', 'signal', 'failOnStatusCode'] as const;

/** What `headers` takes, for the refusal of anything else. */
const HEADERS_SHAPE = 'request: headers must be an object of header names to string values, a Headers, or an array of [name, value] entries';

/**
 * The entries of `headers` in any of its three shapes. An object names each
 * header once: two keys that differ only in case are one header, and sending
 * the last would drop the other unseen. A `Headers` and an array of entries
 * may repeat a name.
 */
function headerEntries(given: unknown): readonly (readonly [string, unknown])[] {
  if (given === undefined) return [];
  // A handle is a plain object: its own keys would go out as headers.
  if (isSecret(given)) throw new ConfigurationError('POLICY_DENIED', 'request: headers must not be a Secret');
  if (given instanceof Headers) return [...given];
  if (Array.isArray(given)) {
    // `Array.from` visits a hole, which `map` would leave in place for the caller to trip on.
    return Array.from(given, (entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
      return [entry[0], entry[1]] as const;
    });
  }
  if (!isPlainObject(given)) throw new TestError('INVALID_ARGUMENT', HEADERS_SHAPE);
  const entries = Object.entries(given);
  const named = new Map<string, string>();
  for (const [name] of entries) {
    const lower = name.toLowerCase();
    const first = named.get(lower);
    if (first !== undefined) {
      throw new TestError('INVALID_ARGUMENT', `request: headers "${first}" and "${name}" name the same header; name it once, or pass [name, value] entries to repeat it`);
    }
    named.set(lower, name);
  }
  return entries;
}

/** The fetch init for one call: its method, headers, body, and redirect mode. An option it does not know is refused, never dropped. */
function requestInit(api: string, method: string, options: APIRequestOptions | undefined): RequestInit {
  rejectUnknownOptions(api, options, api === 'request.fetch' ? [...OPTION_KEYS, 'method'] : OPTION_KEYS);
  const headers = new Headers();
  let acceptEncodingName: string | undefined;
  let connectionName: string | undefined;
  for (const [name, value] of headerEntries(options?.headers)) {
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `request: header "${name}" must be a string`);
    const lower = name.toLowerCase();
    if (OVERWRITTEN_HEADERS.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `request: header "${name}" is set by fetch itself; leave it out`);
    }
    if (UNSENDABLE_HEADERS.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `request: header "${name}" cannot be sent with fetch; leave it out`);
    }
    if (lower === 'connection') connectionName = name;
    if (lower === 'accept-encoding') acceptEncodingName = name;
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      headers.append(name, value);
    } catch {
      // The value is not quoted: it may be a credential.
      throw new TestError('INVALID_ARGUMENT', `request: header "${name}" has an invalid name or value`);
    }
  }
  // Read as fetch sends it: a repeated `connection` is one value, which lists more than one.
  if (connectionName !== undefined && !CONNECTION_VALUES.has((headers.get('connection') ?? '').trim().toLowerCase())) {
    throw new TestError('INVALID_ARGUMENT', `request: header "${connectionName}" must be close or keep-alive; fetch manages the connection`);
  }
  if (acceptEncodingName !== undefined && headers.has('range')) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `request: header "${acceptEncodingName}" cannot be combined with "range"; fetch appends identity to accept-encoding on range requests`,
    );
  }
  const body = requestBody(options, headers);
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new TestError('INVALID_ARGUMENT', `request: a ${method} request takes no body`);
  }
  const redirect = requestRedirect(options?.redirect);
  return {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(redirect === undefined ? {} : { redirect }),
  };
}

/** How redirects are handled: `'follow'` by default, or `'manual'` / `'error'`. */
function requestRedirect(redirect: unknown): RequestRedirect | undefined {
  if (redirect === undefined) return undefined;
  if (typeof redirect !== 'string' || !REDIRECT_MODES.has(redirect as RequestRedirect)) {
    throw new TestError('INVALID_ARGUMENT', 'request: redirect must be "follow", "manual", or "error"');
  }
  return redirect as RequestRedirect;
}

/** What one call sends as its body: text, a multipart form, or bytes. */
type SentBody = string | FormData | Blob | Uint8Array<ArrayBuffer>;

/** The body of one call: `json` serialized, else `body` as given; content-type defaults to JSON for `json`. */
function requestBody(options: APIRequestOptions | undefined, headers: Headers): SentBody | undefined {
  const json: unknown = options?.json;
  const raw: unknown = options?.body;
  if (json !== undefined && raw !== undefined) throw new TestError('INVALID_ARGUMENT', 'request: pass json or body, not both');
  if (raw !== undefined) return rawBody(raw, headers);
  if (json === undefined) return undefined;
  validateJsonValue(json, 'request: json');
  const text = JSON.stringify(json);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return text;
}

/**
 * `body` as fetch takes it, held as it is when the call is made: the fetch
 * starts a turn later, so a form or bytes the test changes meanwhile would go
 * out changed. A `Blob` cannot change. Fetch names the content type of a
 * form, a multipart form, and a `Blob` with a type; text is `text/plain` and
 * bytes have none.
 */
function rawBody(raw: unknown, headers: Headers): SentBody {
  if (typeof raw === 'string') return raw;
  if (isSecret(raw)) throw new ConfigurationError('POLICY_DENIED', 'request: body must not be a Secret');
  if (raw instanceof URLSearchParams) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    return raw.toString();
  }
  if (raw instanceof FormData) {
    // Fetch keeps a content type the call names and leaves the boundary it generated out of it, so no server could read the parts.
    if (headers.has('content-type')) {
      throw new TestError('INVALID_ARGUMENT', 'request: header "content-type" cannot be set with a FormData body; fetch writes it with the multipart boundary');
    }
    const form = new FormData();
    for (const [name, value] of raw) form.append(name, value);
    return form;
  }
  if (raw instanceof Blob) return raw;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    try {
      return raw instanceof ArrayBuffer ? new Uint8Array(raw.slice(0)) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
    } catch {
      throw new TestError('INVALID_ARGUMENT', 'request: body bytes cannot be read; their buffer was detached');
    }
  }
  throw new TestError('INVALID_ARGUMENT', 'request: body must be a string, a URLSearchParams, a FormData, a Blob, an ArrayBuffer, or a typed array');
}

/**
 * The body parsed as JSON. V8's own error quotes the start of the text, which
 * can be part of a secret the ledger only redacts whole, so the error names
 * the call and quotes nothing.
 */
function parseBody<T>(text: string, label: string): T {
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    return JSON.parse(text) as T;
  } catch {
    throw new SyntaxError(`the response body of ${label} is not valid JSON`);
  }
}

/** A `WebResponse` whose body was read inside the call's step. */
function webResponse(response: Response, body: Uint8Array, label: string): WebResponse {
  // fromEntries defines each name as its own property, `__proto__` included.
  const headers: Record<string, string> = Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie'));
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies.join('\n');
  const text = (): string => new TextDecoder().decode(body);
  return {
    url: response.url,
    status: response.status,
    ok: isOkStatus(response.status),
    statusText: response.statusText,
    headers,
    body: async () => Buffer.from(body),
    text: async () => text(),
    json: async <T = unknown>() => parseBody<T>(text(), label),
  };
}
