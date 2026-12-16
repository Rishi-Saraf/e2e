/**
 * Context-scoped cookies, browser permissions, and storage state envelopes
 * (`playwright-storage-state` v1 compatible: cookies + localStorage + IndexedDB)
 * over CDP.
 */

import type { Protocol } from 'devtools-protocol';
import { ConfigurationError } from '@e2e-dev/core/engine';
import type { Cookie, CookieFilter } from '../browser.ts';
import { isExpiry } from '../cookies.ts';
import type { CdpConnection } from './cdp/connection.ts';
import type { CdpPage } from './page-target.ts';

const STATE_FORMAT = 'playwright-storage-state';

/** Playwright-compatible storage state shape. */
export interface CdpStorageState {
  readonly cookies: readonly StoredCookie[];
  readonly origins: readonly StoredOrigin[];
}

interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
}

interface StoredOrigin {
  readonly origin: string;
  readonly localStorage: readonly { readonly name: string; readonly value: string }[];
  readonly indexedDB?: readonly StoredDatabase[];
}

interface StoredDatabase {
  readonly name: string;
  readonly version: number;
  readonly stores: readonly StoredObjectStore[];
}

interface StoredObjectStore {
  readonly name: string;
  readonly autoIncrement: boolean;
  readonly keyPath?: string;
  readonly keyPathArray?: readonly string[];
  readonly records: readonly { readonly key?: unknown; readonly value?: unknown; readonly valueEncoded?: unknown }[];
  readonly indexes: readonly {
    readonly name: string;
    readonly keyPath?: string;
    readonly keyPathArray?: readonly string[];
    readonly multiEntry: boolean;
    readonly unique: boolean;
  }[];
}

/** Maps Playwright/web permission names to CDP `Browser.PermissionType` names. */
const CDP_PERMISSION_MAP: Readonly<Record<string, Protocol.Browser.PermissionType>> = {
  accelerometer: 'sensors',
  'ambient-light-sensor': 'sensors',
  'background-sync': 'backgroundSync',
  camera: 'videoCapture',
  'clipboard-read': 'clipboardReadWrite',
  'clipboard-write': 'clipboardSanitizedWrite',
  geolocation: 'geolocation',
  gyroscope: 'sensors',
  'local-fonts': 'localFonts',
  'local-network-access': 'localNetworkAccess',
  magnetometer: 'sensors',
  microphone: 'audioCapture',
  midi: 'midi',
  'midi-sysex': 'midiSysex',
  notifications: 'notifications',
  'payment-handler': 'paymentHandler',
  'screen-wake-lock': 'wakeLockScreen',
  'storage-access': 'storageAccess',
};

/** Grants web permissions on `browserContextId` via `Browser.grantPermissions`. */
export async function grantCdpPermissions(
  connection: CdpConnection,
  browserContextId: string,
  names: readonly string[],
  skipUnknown: boolean,
): Promise<void> {
  let cdpNames = [...new Set(names.map((name) => CDP_PERMISSION_MAP[name] ?? (name as Protocol.Browser.PermissionType)))];
  while (cdpNames.length > 0) {
    try {
      await connection.root.send('Browser.grantPermissions', {
        permissions: cdpNames,
        browserContextId,
      });
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const unknown = skipUnknown ? /Unknown permission type: ([A-Za-z]+)/.exec(msg)?.[1] : undefined;
      if (unknown === undefined) throw error;
      cdpNames = cdpNames.filter((name) => name !== unknown);
      await connection.root.send('Browser.resetPermissions', { browserContextId }).catch(() => undefined);
    }
  }
}

/** Reads cookies for `browserContextId`, optionally filtered to those matching `urls`. */
export async function getCdpCookies(
  connection: CdpConnection,
  browserContextId: string,
  urls?: readonly string[],
): Promise<Cookie[]> {
  if (urls !== undefined && urls.length === 0) return [];
  const { cookies } = await connection.root.send('Storage.getCookies', { browserContextId });
  const parsedUrls = urls?.map((u) => new URL(u));
  const filtered =
    parsedUrls === undefined
      ? cookies
      : cookies.filter((cookie) => parsedUrls.some((url) => cookieMatchesUrl(cookie, url)));
  return filtered.map((cookie): Cookie => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    ...(cookie.expires >= 0 ? { expires: Math.floor(cookie.expires) } : {}),
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(cookie.sameSite === 'Strict' || cookie.sameSite === 'Lax' || cookie.sameSite === 'None'
      ? { sameSite: cookie.sameSite }
      : {}),
  }));
}

/** Sets cookies in `browserContextId` via `Storage.setCookies`. */
export async function setCdpCookies(
  connection: CdpConnection,
  browserContextId: string,
  cookies: readonly Protocol.Network.CookieParam[],
): Promise<void> {
  if (cookies.length === 0) return;
  await connection.root.send('Storage.setCookies', { cookies: [...cookies], browserContextId });
}

/** Clears cookies in `browserContextId`, optionally matching `filter`. */
export async function clearCdpCookies(
  connection: CdpConnection,
  browserContextId: string,
  filter?: CookieFilter,
): Promise<void> {
  if (filter === undefined || (filter.name === undefined && filter.domain === undefined && filter.path === undefined)) {
    await connection.root.send('Storage.clearCookies', { browserContextId });
    return;
  }
  const { cookies } = await connection.root.send('Storage.getCookies', { browserContextId });
  const kept = cookies.filter((cookie) => !cookieMatchesFilter(cookie, filter));
  await connection.root.send('Storage.clearCookies', { browserContextId });
  if (kept.length > 0) {
    await connection.root.send('Storage.setCookies', {
      browserContextId,
      cookies: kept.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        ...(c.sameSite === undefined ? {} : { sameSite: c.sameSite }),
        ...(c.expires >= 0 ? { expires: c.expires } : {}),
      })),
    });
  }
}

/** Captures cookies and open-origin localStorage/IndexedDB into a versioned JSON Blob. */
export async function captureStorageEnvelope(
  connection: CdpConnection,
  browserContextId: string,
  pages: readonly CdpPage[],
): Promise<Blob> {
  const { cookies } = await connection.root.send('Storage.getCookies', { browserContextId });
  const storedCookies: StoredCookie[] = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expires,
    httpOnly: c.httpOnly,
    secure: c.secure,
    ...(c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None' ? { sameSite: c.sameSite } : {}),
  }));

  const originsByKey = new Map<string, StoredOrigin>();
  for (const page of pages) {
    if (page.isClosed()) continue;
    const url = page.url();
    if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
    const origin = new URL(url).origin;
    if (originsByKey.has(origin)) continue;
    const originData = await page
      .evaluateMainWorld<{ localStorage: { name: string; value: string }[]; indexedDB: StoredDatabase[] }>(
        `(async () => {
          const ls = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k !== null) ls.push({ name: k, value: localStorage.getItem(k) ?? '' });
          }
          const dbs = [];
          if (typeof indexedDB?.databases === 'function') {
            const list = await indexedDB.databases();
            for (const info of list) {
              if (!info.name) continue;
              const db = await new Promise((resolve, reject) => {
                const req = indexedDB.open(info.name);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
              });
              const stores = [];
              for (const storeName of [...db.objectStoreNames]) {
                const tx = db.transaction(storeName, 'readonly');
                const store = tx.objectStore(storeName);
                const records = await new Promise((resolve, reject) => {
                  const items = [];
                  const cur = store.openCursor();
                  cur.onsuccess = () => {
                    const c = cur.result;
                    if (!c) { resolve(items); return; }
                    items.push({ key: c.key, value: c.value });
                    c.continue();
                  };
                  cur.onerror = () => reject(cur.error);
                });
                const indexes = [...store.indexNames].map((idxName) => {
                  const idx = store.index(idxName);
                  return {
                    name: idx.name,
                    ...(Array.isArray(idx.keyPath) ? { keyPathArray: idx.keyPath } : typeof idx.keyPath === 'string' ? { keyPath: idx.keyPath } : {}),
                    multiEntry: idx.multiEntry,
                    unique: idx.unique,
                  };
                });
                stores.push({
                  name: store.name,
                  autoIncrement: store.autoIncrement,
                  ...(Array.isArray(store.keyPath) ? { keyPathArray: store.keyPath } : typeof store.keyPath === 'string' ? { keyPath: store.keyPath } : {}),
                  records,
                  indexes,
                });
              }
              dbs.push({ name: db.name, version: db.version, stores });
              db.close();
            }
          }
          return { localStorage: ls, indexedDB: dbs };
        })()`,
      )
      .catch(() => undefined);
    if (originData !== undefined && (originData.localStorage.length > 0 || originData.indexedDB.length > 0)) {
      originsByKey.set(origin, {
        origin,
        localStorage: originData.localStorage,
        ...(originData.indexedDB.length > 0 ? { indexedDB: originData.indexedDB } : {}),
      });
    }
  }

  const state: CdpStorageState = { cookies: storedCookies, origins: [...originsByKey.values()] };
  return new Blob([JSON.stringify({ format: STATE_FORMAT, version: 1, state })], { type: 'application/json' });
}

/** Parses and validates a `playwright-storage-state` v1 envelope. */
export function parseStorageEnvelope(data: string): CdpStorageState {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    throw new ConfigurationError('SESSION_INVALID', 'the stored browser storage is not JSON');
  }
  const { format, version, state } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as {
    format?: unknown;
    version?: unknown;
    state?: unknown;
  };
  if (format !== STATE_FORMAT || version !== 1) {
    throw new ConfigurationError('SESSION_INVALID', 'unsupported browser storage format or version');
  }
  if (!isValidStorageState(state)) {
    throw new ConfigurationError('SESSION_INVALID', 'the stored storage is not a storage-state object');
  }
  return state;
}

/** Restores cookies and per-origin localStorage/IndexedDB into a fresh browser context. */
export async function restoreStorageIntoContext(
  connection: CdpConnection,
  browserContextId: string,
  state: CdpStorageState,
): Promise<void> {
  if (state.cookies.length > 0) {
    try {
      await connection.root.send('Storage.setCookies', {
        browserContextId,
        cookies: state.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          ...(c.expires !== undefined && c.expires >= 0 ? { expires: c.expires } : {}),
          ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
          ...(c.secure !== undefined ? { secure: c.secure } : {}),
          ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
        })),
      });
    } catch {
      throw new ConfigurationError('SESSION_INVALID', 'the browser rejected the saved storage state');
    }
  }

  for (const originEntry of state.origins) {
    if (originEntry.localStorage.length === 0 && (originEntry.indexedDB?.length ?? 0) === 0) continue;
    // Open a temporary target in the context to populate origin storage via Fetch interception (no live network hit).
    const { targetId } = await connection.root.send('Target.createTarget', { url: 'about:blank', browserContextId });
    try {
      const { sessionId } = await connection.root.send('Target.attachToTarget', { targetId, flatten: true });
      const session = connection.session(sessionId);
      await Promise.all([session.send('Page.enable'), session.send('Runtime.enable'), session.send('Fetch.enable', { patterns: [{ urlPattern: `${originEntry.origin}/*` }] })]);
      const offFetch = session.on('Fetch.requestPaused', (ev) => {
        void session.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }],
          body: Buffer.from('<!doctype html><html><body></body></html>').toString('base64'),
        }).catch(() => undefined);
      });
      try {
        let loaded!: () => void;
        const waitLoad = new Promise<void>((resolve) => {
          loaded = resolve;
        });
        const offLoad = session.on('Page.loadEventFired', () => loaded());
        await session.send('Page.navigate', { url: `${originEntry.origin}/` });
        await Promise.race([waitLoad, new Promise<void>((r) => setTimeout(r, 3_000))]);
        offLoad();
        const evalResult = await session.send('Runtime.evaluate', {
          expression: `(async (entry) => {
            for (const item of entry.localStorage) localStorage.setItem(item.name, item.value);
            for (const dbDef of entry.indexedDB ?? []) {
              await new Promise((resolve, reject) => {
                const req = indexedDB.open(dbDef.name, dbDef.version);
                req.onupgradeneeded = () => {
                  const db = req.result;
                  for (const s of dbDef.stores) {
                    const keyPath = s.keyPathArray ?? s.keyPath;
                    const store = db.createObjectStore(s.name, { autoIncrement: s.autoIncrement, ...(keyPath !== undefined ? { keyPath } : {}) });
                    for (const idx of s.indexes) {
                      store.createIndex(idx.name, idx.keyPathArray ?? idx.keyPath ?? '', { multiEntry: idx.multiEntry, unique: idx.unique });
                    }
                  }
                };
                req.onsuccess = () => {
                  const db = req.result;
                  const names = dbDef.stores.map((s) => s.name);
                  if (names.length === 0) { db.close(); resolve(); return; }
                  const tx = db.transaction(names, 'readwrite');
                  for (const s of dbDef.stores) {
                    const store = tx.objectStore(s.name);
                    for (const rec of s.records) {
                      if (s.keyPath !== undefined || s.keyPathArray !== undefined) store.put(rec.value);
                      else store.put(rec.value, rec.key);
                    }
                  }
                  tx.oncomplete = () => { db.close(); resolve(); };
                  tx.onerror = () => { db.close(); reject(tx.error); };
                };
                req.onerror = () => reject(req.error);
              });
            }
          })(${JSON.stringify(originEntry)})`,
          awaitPromise: true,
        });
        if (evalResult.exceptionDetails !== undefined) {
          throw new ConfigurationError('SESSION_INVALID', 'the browser rejected the saved storage state');
        }
      } finally {
        offFetch();
      }
    } finally {
      await connection.root.send('Target.closeTarget', { targetId }).catch(() => undefined);
    }
  }
}

function cookieMatchesUrl(cookie: Protocol.Network.Cookie, url: URL): boolean {
  if (cookie.secure && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const domain = cookie.domain.toLowerCase();
  const domainMatch = domain.startsWith('.')
    ? host === domain.slice(1) || host.endsWith(domain)
    : host === domain;
  if (!domainMatch) return false;
  const cookiePath = cookie.path || '/';
  const reqPath = url.pathname || '/';
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) {
    return cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/';
  }
  return false;
}

function cookieMatchesFilter(cookie: Protocol.Network.Cookie, filter: CookieFilter): boolean {
  const matchField = (value: string, matcher: string | RegExp | undefined): boolean => {
    if (matcher === undefined) return true;
    return typeof matcher === 'string' ? value === matcher : matcher.test(value);
  };
  return (
    matchField(cookie.name, filter.name) &&
    matchField(cookie.domain, filter.domain) &&
    matchField(cookie.path, filter.path)
  );
}

const SAME_SITE: ReadonlySet<unknown> = new Set(['Strict', 'Lax', 'None']);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpOrigin(value: unknown): boolean {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const parsed = new URL(value);
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === value;
}

function isKeyPath(entry: Readonly<Record<string, unknown>>): boolean {
  const { keyPath, keyPathArray } = entry;
  return (
    (keyPath === undefined || typeof keyPath === 'string') &&
    (keyPathArray === undefined || (Array.isArray(keyPathArray) && keyPathArray.every((part) => typeof part === 'string')))
  );
}

function isStore(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    typeof entry['name'] === 'string' &&
    typeof entry['autoIncrement'] === 'boolean' &&
    isKeyPath(entry) &&
    Array.isArray(entry['records']) &&
    entry['records'].every(isRecord) &&
    Array.isArray(entry['indexes']) &&
    entry['indexes'].every(
      (idx) =>
        isRecord(idx) &&
        typeof idx['name'] === 'string' &&
        typeof idx['multiEntry'] === 'boolean' &&
        typeof idx['unique'] === 'boolean' &&
        isKeyPath(idx),
    )
  );
}

function isDatabase(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    typeof entry['name'] === 'string' &&
    typeof entry['version'] === 'number' &&
    Number.isInteger(entry['version']) &&
    entry['version'] > 0 &&
    Array.isArray(entry['stores']) &&
    entry['stores'].every(isStore)
  );
}

function isValidStorageState(data: unknown): data is CdpStorageState {
  if (!isRecord(data)) return false;
  const { cookies, origins } = data;
  return (
    Array.isArray(cookies) &&
    cookies.every(
      (c) =>
        isRecord(c) &&
        typeof c['name'] === 'string' &&
        typeof c['value'] === 'string' &&
        typeof c['domain'] === 'string' &&
        typeof c['path'] === 'string' &&
        (c['expires'] === undefined || isExpiry(c['expires'])) &&
        (c['httpOnly'] === undefined || typeof c['httpOnly'] === 'boolean') &&
        (c['secure'] === undefined || typeof c['secure'] === 'boolean') &&
        (c['sameSite'] === undefined || SAME_SITE.has(c['sameSite'])),
    ) &&
    Array.isArray(origins) &&
    origins.every(
      (o) =>
        isRecord(o) &&
        isHttpOrigin(o['origin']) &&
        Array.isArray(o['localStorage']) &&
        o['localStorage'].every((item) => isRecord(item) && typeof item['name'] === 'string' && typeof item['value'] === 'string') &&
        (o['indexedDB'] === undefined || (Array.isArray(o['indexedDB']) && o['indexedDB'].every(isDatabase))),
    )
  );
}
