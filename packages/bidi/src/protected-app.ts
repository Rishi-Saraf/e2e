/**
 * Protected-preview access (`headers`, `app.basicAuth`, `credentialOrigins`),
 * scoped to exact origins: the app's own and any extras in `credentialOrigins`.
 */

import { lowercaseHeaders } from './route-options.ts';

function originOf(url: string | URL): string | undefined {
  try {
    return (typeof url === 'string' ? new URL(url) : url).origin;
  } catch {
    return undefined;
  }
}

/** The exact origins credentials go to: the app's own and each entry in `credentialOrigins`. */
export function credentialOrigins(appOrigin: string | undefined, extras: readonly string[] | undefined): ReadonlySet<string> {
  return new Set([...(appOrigin === undefined ? [] : [appOrigin]), ...(extras ?? []).map((origin) => new URL(origin).origin)]);
}

/** Configured headers for `url` when its origin is in `origins`, else undefined. */
export function configuredHeadersFor(
  url: string | URL,
  origins: ReadonlySet<string>,
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) return undefined;
  const origin = originOf(url);
  return origin !== undefined && origins.has(origin) ? headers : undefined;
}

/** HTTP Basic `Authorization` header value for `url` when its origin is in `origins`, else undefined. */
export function basicAuthHeaderFor(
  url: string | URL,
  origins: ReadonlySet<string>,
  basicAuth: { readonly username: string; readonly password: string } | undefined,
): string | undefined {
  if (basicAuth === undefined) return undefined;
  const origin = originOf(url);
  if (origin === undefined || !origins.has(origin)) return undefined;
  return `Basic ${Buffer.from(`${basicAuth.username}:${basicAuth.password}`, 'utf8').toString('base64')}`;
}

/** Lowercased copy of configured headers for conflict checks and merging. */
export function normalizeConfiguredHeaders(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return lowercaseHeaders(headers);
}

/**
 * Why `value` is not an exact `http:` or `https:` origin a credential can be
 * scoped to, or `undefined` when valid.
 */
export function originProblem(value: unknown): string | undefined {
  const expected = 'must be an origin such as "https://preview.example.com": an http or https URL with no path, query, or fragment';
  if (typeof value !== 'string') return `${expected}, got ${typeof value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${expected}, got "${value}"`;
  }
  if (url.hostname.includes('*')) return `must be an exact origin, got "${value}": a wildcard matches no request, so list each origin`;
  if (url.port === '0') return `must name the port requests use, got "${value}": port 0 matches no request`;
  const bare = url.username === '' && url.password === '' && url.pathname === '/' && url.search === '' && url.hash === '' && !value.endsWith('?') && !value.endsWith('#');
  return (url.protocol === 'http:' || url.protocol === 'https:') && bare ? undefined : `${expected}, got "${value}"`;
}

/**
 * Preload script installed when `bidi({ headers })` is set: blocks service
 * worker registration because a service worker can answer requests without
 * passing through the engine's header-injection route.
 */
export const BLOCK_SERVICE_WORKERS_SCRIPT = `(() => {
  try {
    const sw = navigator.serviceWorker;
    if (sw && typeof sw.register === 'function') {
      Object.defineProperty(sw, 'register', {
        configurable: true,
        writable: true,
        value: () => Promise.reject(new DOMException('Service workers are disabled while bidi({ headers }) is active.', 'SecurityError')),
      });
    }
  } catch {}
})();`;
