import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserLease, BrowserProvider } from '@e2e-dev/core/engine';
import { bidi } from '../../src/engine.ts';
import { normalizeCdpTarget, resolveCdpWsEndpoint } from '../../src/launch/cdp-endpoint.ts';
import { resolveOptions } from '../../src/options.ts';

function stubProvider(overrides: Partial<BrowserProvider> = {}): BrowserProvider {
  return {
    name: 'stub-cloud',
    acquire: async ({ slot }) => ({ id: `lease-${String(slot)}`, cdpEndpoint: `ws://127.0.0.1:9222/devtools/browser/${String(slot)}` }),
    release: async () => undefined,
    ...overrides,
  };
}

describe('CDP endpoint resolution', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function serve(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}`;
  }

  it('passes ws:// and wss:// URLs straight through', async () => {
    expect(await resolveCdpWsEndpoint('ws://127.0.0.1:9222/devtools/browser/abc', undefined, AbortSignal.timeout(2_000))).toBe('ws://127.0.0.1:9222/devtools/browser/abc');
    expect(await resolveCdpWsEndpoint('wss://cloud.example/cdp?token=1', undefined, AbortSignal.timeout(2_000))).toBe('wss://cloud.example/cdp?token=1');
  });

  it('fetches /json/version with headers and keeps the original host and port', async () => {
    let seenAuth: string | undefined;
    let seenPath: string | undefined;
    const base = await serve((req, res) => {
      seenAuth = req.headers.authorization;
      seenPath = req.url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://internal-container:9999/devtools/browser/xyz' }));
    });
    const resolved = await resolveCdpWsEndpoint(base, { Authorization: 'Bearer secret-token' }, AbortSignal.timeout(2_000));
    expect(seenPath).toBe('/json/version');
    expect(seenAuth).toBe('Bearer secret-token');
    expect(resolved).toBe(`${base.replace('http:', 'ws:')}/devtools/browser/xyz`);
  });

  it('refuses 3xx redirects on /json/version', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(302, { location: 'http://evil.example/json/version' });
      res.end();
    });
    await expect(resolveCdpWsEndpoint(base, undefined, AbortSignal.timeout(2_000))).rejects.toThrow(/redirects are refused/);
  });

  it('normalizes string and object CDP targets and rejects malformed values', () => {
    expect(normalizeCdpTarget('ws://127.0.0.1:9222')).toEqual({ endpoint: 'ws://127.0.0.1:9222' });
    expect(normalizeCdpTarget({ endpoint: 'https://host.example', headers: { 'X-Api-Key': 'k' } })).toEqual({
      endpoint: 'https://host.example',
      headers: { 'X-Api-Key': 'k' },
    });
    expect(() => normalizeCdpTarget('')).toThrow();
    expect(() => normalizeCdpTarget({ endpoint: 'ws://x', headers: { bad: 123 } })).toThrow();
  });
});

describe('bidi() provider and connect options', () => {
  it('accepts a BrowserProvider and defaults browser to chromium', () => {
    const provider = stubProvider();
    const resolved = resolveOptions({ browser: provider });
    expect(resolved.browser).toBe('chromium');
    expect(resolved.provider).toBe(provider);
    expect(resolved.remote).toBe(true);
  });

  it('accepts connect.cdpEndpoint and connect.reconnectEndpoint', () => {
    const cdpEndpoint = () => 'ws://127.0.0.1:9222';
    const reconnectEndpoint = () => 'ws://127.0.0.1:9222';
    const resolved = resolveOptions({ connect: { cdpEndpoint, reconnectEndpoint } });
    expect(resolved.browser).toBe('chromium');
    expect(resolved.connect?.cdpEndpoint).toBe(cdpEndpoint);
    expect(resolved.connect?.reconnectEndpoint).toBe(reconnectEndpoint);
    expect(resolved.remote).toBe(true);
  });

  it('refuses conflicting local launch options with a provider or connect', () => {
    const provider = stubProvider();
    const cdpEndpoint = () => 'ws://127.0.0.1:9222';
    expect(() => resolveOptions({ browser: provider, connect: { cdpEndpoint } })).toThrow(/cannot be combined/);
    expect(() => resolveOptions({ browser: 'firefox', connect: { cdpEndpoint } })).toThrow(/requires browser: 'chromium'/);
    expect(() => resolveOptions({ browser: provider, executablePath: '/bin/chrome' })).toThrow(/executablePath/);
    expect(() => resolveOptions({ browser: provider, args: ['--foo'] })).toThrow(/args/);
  });

  it('delegates prepare and doctor for a BrowserProvider without downloading a local browser', async () => {
    const released: string[] = [];
    const provider = stubProvider({
      release: async (lease: BrowserLease) => {
        released.push(lease.id);
      },
    });
    const engine = bidi({ browser: provider });
    const checks = await engine.doctor!({
      app: { declared: { url: 'http://localhost:3000' } },
      projectRoot: process.cwd(),
      headed: false,
      signal: AbortSignal.timeout(2_000),
      onEvent: () => undefined,
    });
    expect(checks[0]).toMatchObject({ id: 'browser', status: 'pass', message: expect.stringContaining('stub-cloud') });

    const onEvent = vi.fn();
    const prepared = await engine.prepare!({
      runId: 'run-1',
      targetName: 'web',
      app: { declared: { url: 'http://localhost:3000' } },
      projectRoot: process.cwd(),
      headed: false,
      maxWorkers: 2,
      signal: AbortSignal.timeout(2_000),
      onEvent,
    });
    expect(prepared.workers).toHaveLength(2);
    expect(prepared.workers?.[0]?.lease?.id).toBe('lease-0');
    expect(prepared.workers?.[1]?.lease?.id).toBe('lease-1');
    await prepared.dispose?.({ signal: AbortSignal.timeout(2_000) });
    expect(released.toSorted()).toEqual(['lease-0', 'lease-1']);
  });
});
