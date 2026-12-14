/**
 * Saved sessions: what a setup test's `session.save` keeps of a handle
 * and an ordinary test's restore puts back. The snapshot holds the user
 * context's cookies, `httpOnly` ones included, and the `localStorage` of
 * every origin an open tab shows, as a JSON `Blob`. Restoring replaces the
 * handle's whole user context, never merges into it. The harness owns the
 * bytes once `storage.get` returns; nothing here keeps, logs, or prints them.
 */

import { ConfigurationError, EngineError, type EngineStorageData } from '@e2e-dev/core/engine';
import type { Network, Storage } from 'webdriver-bidi-protocol';
import { BidiError, type BidiConnection } from './protocol/connection.ts';

const STATE_FORMAT = 'e2e-bidi-storage';
const STATE_VERSION = 1;

/** The snapshot as JSON: its format and version, and its data. */
interface StoredEnvelope {
  readonly format: typeof STATE_FORMAT;
  readonly version: typeof STATE_VERSION;
  readonly data: StoredState;
}

/** The snapshot's data. */
interface StoredState {
  readonly cookies: readonly Storage.PartialCookie[];
  readonly origins: readonly { readonly origin: string; readonly localStorage: readonly (readonly [string, string])[] }[];
}

/** Captures the user context's cookies and the `localStorage` of each origin the `contexts` show. */
export async function captureState(connection: BidiConnection, userContext: string, contexts: readonly string[]): Promise<EngineStorageData> {
  const { cookies } = await connection.send('storage.getCookies', { partition: { type: 'storageKey', userContext } });
  const origins = new Map<string, (readonly [string, string])[]>();
  for (const context of contexts) {
    // A read that fails throws, since a snapshot missing a tab's storage would restore a session the setup test never saved; a tab that closed meanwhile shows nothing to save.
    const read = await readLocalStorage(connection, context).catch((cause: unknown) => {
      if (cause instanceof BidiError && cause.error === 'no such frame') return undefined;
      throw cause;
    });
    if (read === undefined) continue;
    // An opaque origin (about:blank, data:) keeps no storage a restore could put back.
    if (!/^https?:\/\//.test(read.origin) || origins.has(read.origin)) continue;
    origins.set(read.origin, read.entries);
  }
  const data: StoredState = {
    cookies: cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
      ...(cookie.expiry === undefined ? {} : { expiry: cookie.expiry }),
    })),
    origins: [...origins].map(([origin, localStorage]) => ({ origin, localStorage })),
  };
  const envelope: StoredEnvelope = { format: STATE_FORMAT, version: STATE_VERSION, data };
  return { data: new Blob([JSON.stringify(envelope)], { type: 'application/json' }) };
}

/** The data of the snapshot bytes this engine wrote, or `SESSION_INVALID` for any other, without echoing its contents. */
export function readState(bytes: Uint8Array): StoredState {
  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ConfigurationError('SESSION_INVALID', 'the saved session is not a bidi storage snapshot');
  }
  const { format, version, data } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as Partial<Record<'format' | 'version' | 'data', unknown>>;
  if (format !== STATE_FORMAT || version !== STATE_VERSION) {
    throw new ConfigurationError('SESSION_INVALID', `unsupported state format ${typeof format === 'string' ? format : 'unknown'}@${typeof version === 'number' ? String(version) : 'unknown'}`);
  }
  if (!isStoredState(data)) throw new ConfigurationError('SESSION_INVALID', 'the saved session is not a bidi storage snapshot');
  return data;
}

/** What the browser needs to seed one origin's storage: a tab of the user context to load it in, and a way to close that tab. */
export interface SeedTabs {
  open(): Promise<string>;
  close(context: string): Promise<void>;
}

/**
 * Puts a snapshot into a fresh user context: its cookies, then each origin's
 * `localStorage`, written from a page of that origin in a tab opened for it.
 * The engine answers that page's request itself with an empty document, so
 * the app's server never sees it; a browser that cannot intercept loads the
 * origin's root from the app instead.
 */
export async function restoreState(connection: BidiConnection, userContext: string, data: StoredState, tabs: SeedTabs): Promise<void> {
  const partition = { type: 'storageKey', userContext } as const;
  for (const cookie of data.cookies) await connection.send('storage.setCookie', { partition, cookie });
  for (const { origin, localStorage } of data.origins) {
    if (localStorage.length === 0) continue;
    const context = await tabs.open();
    try {
      await loadBlank(connection, context, `${origin}/`);
      // Writes only into the saved origin: loaded from the app's server, the page can have redirected elsewhere.
      const answer = await connection.send('script.callFunction', {
        functionDeclaration: '(origin, entries) => { if (location.origin !== origin) return false; localStorage.clear(); for (const [key, value] of entries) localStorage.setItem(key, value); return true; }',
        target: { context },
        arguments: [{ type: 'string', value: origin }, { type: 'array', value: localStorage.map(([key, value]) => ({ type: 'array', value: [{ type: 'string', value: key }, { type: 'string', value }] })) }],
        awaitPromise: false,
        resultOwnership: 'none',
      });
      if (answer.type === 'exception') throw new EngineError('INVALID_STATE', `the saved session's storage could not be written for ${origin}`, { retryable: false });
      if (answer.result.type !== 'boolean' || !answer.result.value) {
        throw new EngineError('INVALID_STATE', `the saved session's storage was not written for ${origin}: loading ${origin}/ ended on another origin`, { retryable: false });
      }
    } finally {
      await tabs.close(context);
    }
  }
}

/** Loads `url` in `context` as an empty document the engine serves, or from the network when interception is not available. */
async function loadBlank(connection: BidiConnection, context: string, url: string): Promise<void> {
  let intercept: string | undefined;
  let subscription: string | undefined;
  const stop = connection.on('network.beforeRequestSent', (event) => {
    if (event.context !== context || !event.isBlocked) return;
    void connection
      .send('network.provideResponse', {
        request: event.request.request,
        statusCode: 200,
        reasonPhrase: 'OK',
        headers: [{ name: 'content-type', value: { type: 'string', value: 'text/html; charset=utf-8' } }],
        body: { type: 'string', value: '<!doctype html><title></title>' },
      })
      // A request left blocked would keep the navigation below waiting for good; failed, it ends the navigation with an error.
      .catch(() => connection.send('network.failRequest', { request: event.request.request }))
      .catch(() => undefined);
  });
  try {
    try {
      const subscribed = await connection.send('session.subscribe', { events: ['network.beforeRequestSent'], contexts: [context] });
      subscription = (subscribed as { subscription?: string }).subscription;
      ({ intercept } = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'], contexts: [context], urlPatterns: [{ type: 'string', pattern: url }] }));
    } catch {
      // No interception here: the page comes from the app's server.
    }
    await connection.send('browsingContext.navigate', { context, url, wait: 'complete' });
  } finally {
    stop();
    if (intercept !== undefined) await connection.send('network.removeIntercept', { intercept }).catch(() => undefined);
    if (subscription !== undefined) await connection.send('session.unsubscribe', { subscriptions: [subscription] }).catch(() => undefined);
  }
}

/** The origin a context shows and its `localStorage` entries, none for a page outside http(s), whose storage the page cannot read. */
async function readLocalStorage(connection: BidiConnection, context: string): Promise<{ readonly origin: string; readonly entries: (readonly [string, string])[] }> {
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: '() => { if (!/^https?:\\/\\//.test(location.origin)) return [location.origin, []]; const entries = []; for (let index = 0; index < localStorage.length; index += 1) { const key = localStorage.key(index); entries.push([key, localStorage.getItem(key) ?? ""]); } return [location.origin, entries]; }',
    target: { context },
    awaitPromise: false,
    resultOwnership: 'none',
  });
  const unreadable = new EngineError('ENGINE_FAILURE', "a tab's localStorage could not be read for the saved session", { retryable: false });
  if (answer.type !== 'success' || answer.result.type !== 'array') throw unreadable;
  const [origin, entries] = answer.result.value ?? [];
  if (origin?.type !== 'string' || entries?.type !== 'array') throw unreadable;
  const pairs: (readonly [string, string])[] = [];
  for (const entry of entries.value ?? []) {
    if (entry.type !== 'array') continue;
    const [key, value] = entry.value ?? [];
    if (key?.type === 'string' && value?.type === 'string') pairs.push([key.value, value.value]);
  }
  return { origin: origin.value, entries: pairs };
}

function isStoredState(value: unknown): value is StoredState {
  if (typeof value !== 'object' || value === null) return false;
  const { cookies, origins } = value as { cookies?: unknown; origins?: unknown };
  if (!Array.isArray(cookies) || !Array.isArray(origins)) return false;
  const isBytes = (bytes: unknown): bytes is Network.BytesValue =>
    typeof bytes === 'object' && bytes !== null && ((bytes as { type?: unknown }).type === 'string' || (bytes as { type?: unknown }).type === 'base64') && typeof (bytes as { value?: unknown }).value === 'string';
  const optional = (field: unknown, type: 'string' | 'boolean'): boolean => field === undefined || typeof field === type;
  const cookieOk = (cookie: unknown): boolean => {
    if (typeof cookie !== 'object' || cookie === null) return false;
    const { name, domain, value: bytes, path, httpOnly, secure, sameSite, expiry } = cookie as Record<string, unknown>;
    return (
      typeof name === 'string' &&
      typeof domain === 'string' &&
      isBytes(bytes) &&
      optional(path, 'string') &&
      optional(httpOnly, 'boolean') &&
      optional(secure, 'boolean') &&
      (sameSite === undefined || sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none' || sameSite === 'default') &&
      (expiry === undefined || (typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry >= 0))
    );
  };
  const originOk = (entry: unknown): boolean =>
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { origin?: unknown }).origin === 'string' &&
    isOrigin((entry as { origin: string }).origin) &&
    Array.isArray((entry as { localStorage?: unknown }).localStorage) &&
    (entry as { localStorage: unknown[] }).localStorage.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string');
  return cookies.every(cookieOk) && origins.every(originOk);
}

/** True for an http(s) origin as the browser writes one (`http://localhost:3000`), which a restore can load. */
function isOrigin(origin: string): boolean {
  if (!/^https?:\/\//.test(origin)) return false;
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}
