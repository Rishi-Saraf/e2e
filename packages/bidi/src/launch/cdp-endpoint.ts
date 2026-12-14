/**
 * Resolves a CDP target (`ws://`, `wss://`, `http://`, or `https://`) to a
 * WebSocket DevTools URL. HTTP(S) endpoints query `/json/version` without
 * following redirects and keep the caller's original host and port so proxied
 * or tunneled browsers work without leaking credentials across redirects.
 */

import { InfrastructureError, type CdpTarget } from '@e2e-dev/core/engine';

/** Normalizes what a `CdpEndpointResolver` returned into a validated `CdpTarget`. */
export function normalizeCdpTarget(raw: unknown): CdpTarget {
  if (typeof raw === 'string') {
    if (raw.trim() === '') {
      throw new InfrastructureError('BROWSER_LAUNCH_FAILED', 'CDP endpoint resolver returned an empty URL');
    }
    return { endpoint: raw.trim() };
  }
  if (typeof raw === 'object' && raw !== null) {
    const { endpoint, headers } = raw as { endpoint?: unknown; headers?: unknown };
    if (typeof endpoint !== 'string' || endpoint.trim() === '') {
      throw new InfrastructureError('BROWSER_LAUNCH_FAILED', 'CDP endpoint resolver returned an object without a non-empty endpoint');
    }
    if (headers !== undefined) {
      if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
        throw new InfrastructureError('BROWSER_LAUNCH_FAILED', 'CDP endpoint resolver returned headers that are not a plain object');
      }
      const checked: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (typeof v !== 'string') {
          throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `CDP header ${JSON.stringify(k)} must be a string`);
        }
        checked[k] = v;
      }
      return { endpoint: endpoint.trim(), headers: checked };
    }
    return { endpoint: endpoint.trim() };
  }
  throw new InfrastructureError('BROWSER_LAUNCH_FAILED', 'CDP endpoint resolver must return a URL string or { endpoint, headers }');
}

/**
 * Resolves `endpoint` to a `ws://` or `wss://` WebSocket URL.
 * - `ws://` / `wss://` URLs are returned as-is.
 * - `http://` / `https://` URLs fetch `/json/version` with `redirect: 'manual'`
 *   (refusing any 3xx redirect) and rewrite `webSocketDebuggerUrl` to keep the
 *   original endpoint's host, port, and scheme security (`https:` -> `wss:`).
 */
export async function resolveCdpWsEndpoint(
  endpoint: string,
  headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch (cause) {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `invalid CDP endpoint URL ${JSON.stringify(endpoint)}`, { cause });
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return parsed.href;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `unsupported CDP endpoint protocol ${JSON.stringify(parsed.protocol)}; use ws:, wss:, http:, or https:`);
  }

  const versionUrl = new URL(parsed.href);
  if (!versionUrl.pathname.endsWith('/json/version')) {
    versionUrl.pathname = `${versionUrl.pathname.replace(/\/+$/, '')}/json/version`;
  }
  versionUrl.search = '';
  versionUrl.hash = '';

  let response: Response;
  try {
    response = await fetch(versionUrl.href, {
      method: 'GET',
      redirect: 'manual',
      ...(headers === undefined ? {} : { headers }),
      signal,
    });
  } catch (cause) {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `could not fetch CDP /json/version at ${versionUrl.origin}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new InfrastructureError(
      'BROWSER_LAUNCH_FAILED',
      `CDP /json/version at ${versionUrl.origin} returned redirect status ${String(response.status)}; redirects are refused`,
    );
  }
  if (!response.ok) {
    throw new InfrastructureError(
      'BROWSER_LAUNCH_FAILED',
      `CDP /json/version at ${versionUrl.origin} returned HTTP ${String(response.status)}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `CDP /json/version at ${versionUrl.origin} did not return JSON`, { cause });
  }
  const rawWs = typeof body === 'object' && body !== null ? (body as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl : undefined;
  if (typeof rawWs !== 'string' || rawWs.trim() === '') {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `CDP /json/version at ${versionUrl.origin} omitted webSocketDebuggerUrl`);
  }

  let wsUrl: URL;
  try {
    wsUrl = new URL(rawWs);
  } catch (cause) {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `CDP /json/version returned invalid webSocketDebuggerUrl ${JSON.stringify(rawWs)}`, { cause });
  }
  if (wsUrl.protocol !== 'ws:' && wsUrl.protocol !== 'wss:') {
    throw new InfrastructureError('BROWSER_LAUNCH_FAILED', `CDP /json/version returned non-WebSocket URL ${JSON.stringify(rawWs)}`);
  }

  // Keep the caller's original host, port, and TLS upgrade so tunneled/proxied endpoints work.
  wsUrl.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.host = parsed.host;
  return wsUrl.href;
}
