import { describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, fakeBrowser, listening, operation } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

describe('headers, app.basicAuth, and credentialOrigins', () => {
  it('injects configured headers only for app.origin and credentialOrigins and blocks service workers', async () => {
    const fake = fakeBrowser('chromium');
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'int-h' } }));
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(
      resolveOptions({
        executablePath: '/opt/browser',
        headers: { 'X-Preview-Bypass': 'secret-token' },
        credentialOrigins: ['https://api.example.test'],
      }),
      {
        app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
        projectRoot: '/tmp',
        headed: false,
        signal: new AbortController().signal,
        onEvent: () => undefined,
      },
    );
    const surface = await worker.openSurface(listening());
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    expect(fake.calls('script.addPreloadScript').some((c) => String(c.params['functionDeclaration']).includes('serviceWorker'))).toBe(true);

    const timings = { timeOrigin: 0, requestTime: 0, redirectStart: 0, redirectEnd: 0, fetchStart: 0, dnsStart: 0, dnsEnd: 0, connectStart: 0, connectEnd: 0, tlsStart: 0, requestStart: 0, responseStart: 0, responseEnd: 0 };
    // Allowed extra origin receives configured header.
    fake.emit('network.beforeRequestSent', {
      context: 'tab2',
      isBlocked: true,
      navigation: null,
      redirectCount: 0,
      request: { request: 'req-allowed', url: 'https://api.example.test/v1', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, timings },
      timestamp: 1,
    });
    // Third-party origin does NOT receive configured header.
    fake.emit('network.beforeRequestSent', {
      context: 'tab2',
      isBlocked: true,
      navigation: null,
      redirectCount: 0,
      request: { request: 'req-other', url: 'https://cdn.other.test/app.js', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, timings },
      timestamp: 2,
    });
    await surface.flush(operation());

    const allowedCall = fake.calls('network.continueRequest').find((c) => c.params['request'] === 'req-allowed');
    expect(allowedCall?.params['headers']).toContainEqual({ name: 'x-preview-bypass', value: { type: 'string', value: 'secret-token' } });
    const otherCall = fake.calls('network.continueRequest').find((c) => c.params['request'] === 'req-other');
    expect(otherCall?.params['headers']).toBeUndefined();

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('answers basicAuth challenges on allowed origins per redirect hop and cancels elsewhere or on retry', async () => {
    const fake = fakeBrowser('chromium');
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'int-a' } }));
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(
      resolveOptions({ executablePath: '/opt/browser', credentialOrigins: ['https://hop.example.test'] }),
      {
        app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
        projectRoot: '/tmp',
        headed: false,
        signal: new AbortController().signal,
        onEvent: () => undefined,
      },
    );
    const surface = await worker.openSurface({ ...listening(), basicAuth: { username: 'ada', password: 'pw' } });
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    const timings = { timeOrigin: 0, requestTime: 0, redirectStart: 0, redirectEnd: 0, fetchStart: 0, dnsStart: 0, dnsEnd: 0, connectStart: 0, connectEnd: 0, tlsStart: 0, requestStart: 0, responseStart: 0, responseEnd: 0 };
    const authEvent = (request: string, url: string, redirectCount: number) => ({
      context: 'tab2',
      isBlocked: true,
      navigation: null,
      redirectCount,
      request: { request, url, method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, timings },
      response: { url, protocol: 'http/1.1', status: 401, statusText: 'Unauthorized', fromCache: false, headers: [], mimeType: '', bytesReceived: 0, headersSize: 0, bodySize: 0, content: { size: 0 } },
      timestamp: 1,
    });

    // First challenge on app origin -> provideCredentials
    fake.emit('network.authRequired', authEvent('r1', 'http://localhost:3000/secret', 0));
    // Repeated challenge on same (r1, 0) -> cancel (avoid infinite loop on bad password)
    fake.emit('network.authRequired', authEvent('r1', 'http://localhost:3000/secret', 0));
    // Redirect hop (r1, 1) on credentialOrigin -> provideCredentials again
    fake.emit('network.authRequired', authEvent('r1', 'https://hop.example.test/next', 1));
    // Unlisted origin -> cancel
    fake.emit('network.authRequired', authEvent('r2', 'https://untrusted.example.test/x', 0));

    await new Promise((r) => setTimeout(r, 20));
    const authCalls = fake.calls('network.continueWithAuth').map((c) => c.params);
    expect(authCalls).toEqual([
      { request: 'r1', action: 'provideCredentials', credentials: { type: 'password', username: 'ada', password: 'pw' } },
      { request: 'r1', action: 'cancel' },
      { request: 'r1', action: 'provideCredentials', credentials: { type: 'password', username: 'ada', password: 'pw' } },
      { request: 'r2', action: 'cancel' },
    ]);

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});
