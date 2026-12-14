import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { contextMembers } from '../../src/browser.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, fakeBrowser, listening, operation } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-network-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('network routing, waits, offline mode, and app-log locations', () => {
  it('runs routes newest-first, supports fallback/fulfill/continue/abort, and releases global intercept', async () => {
    const fixture = path.join(root, 'sample.vtt');
    writeFileSync(fixture, 'WEBVTT\n');
    const fake = fakeBrowser('chromium');
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'int-1' } }));
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(resolveOptions({ executablePath: '/opt/browser' }), {
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    const surface = await worker.openSurface(listening());
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = contextMembers(surface, steps, (url) => (url.startsWith('http') ? url : `http://localhost:3000${url}`));

    const order: string[] = [];
    await members.route('**/api/**', async (route) => {
      order.push('older');
      await route.fulfill({ path: 'sample.vtt', status: 201 });
    });
    await members.route({ method: 'GET', url: '**/api/**' }, async (route) => {
      order.push('newer');
      await route.fallback();
    });

    expect(fake.calls('network.addIntercept')).toHaveLength(1);
    expect(fake.calls('network.setCacheBehavior')).toContainEqual({ method: 'network.setCacheBehavior', params: { cacheBehavior: 'bypass' } });

    fake.emit('network.beforeRequestSent', {
      context: 'tab2',
      isBlocked: true,
      navigation: null,
      redirectCount: 0,
      request: {
        request: 'req-1',
        url: 'http://localhost:3000/api/items',
        method: 'GET',
        headers: [{ name: 'accept', value: { type: 'string', value: '*/*' } }],
        cookies: [],
        headersSize: 0,
        bodySize: 0,
        timings: { timeOrigin: 0, requestTime: 0, redirectStart: 0, redirectEnd: 0, fetchStart: 0, dnsStart: 0, dnsEnd: 0, connectStart: 0, connectEnd: 0, tlsStart: 0, requestStart: 0, responseStart: 0, responseEnd: 0 },
      },
      timestamp: 1,
    });

    await surface.flush(operation());
    expect(order).toEqual(['newer', 'older']);
    const provided = fake.calls('network.provideResponse').at(-1);
    expect(provided?.params['statusCode']).toBe(201);
    expect(provided?.params['headers']).toContainEqual({ name: 'content-type', value: { type: 'string', value: 'text/vtt; charset=utf-8' } });

    await members.unrouteAll();
    expect(fake.calls('network.removeIntercept')).toEqual([{ method: 'network.removeIntercept', params: { intercept: 'int-1' } }]);

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('answers CORS preflight OPTIONS for routed URLs and toggles offline network conditions', async () => {
    const fake = fakeBrowser('chromium');
    fake.answers.set('network.addIntercept', () => ({ result: { intercept: 'int-2' } }));
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(resolveOptions({ executablePath: '/opt/browser' }), {
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    const surface = await worker.openSurface(listening());
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = contextMembers(surface, steps, (url) => (url.startsWith('http') ? url : `http://localhost:3000${url}`));

    await members.route({ method: 'POST', url: 'https://api.example.test/submit' }, (route) => route.fulfill({ json: { ok: true } }));
    fake.emit('network.beforeRequestSent', {
      context: 'tab2',
      isBlocked: true,
      navigation: null,
      redirectCount: 0,
      request: {
        request: 'req-pre',
        url: 'https://api.example.test/submit',
        method: 'OPTIONS',
        headers: [
          { name: 'origin', value: { type: 'string', value: 'http://localhost:3000' } },
          { name: 'access-control-request-method', value: { type: 'string', value: 'POST' } },
          { name: 'access-control-request-headers', value: { type: 'string', value: 'x-token' } },
        ],
        cookies: [],
        headersSize: 0,
        bodySize: 0,
        timings: { timeOrigin: 0, requestTime: 0, redirectStart: 0, redirectEnd: 0, fetchStart: 0, dnsStart: 0, dnsEnd: 0, connectStart: 0, connectEnd: 0, tlsStart: 0, requestStart: 0, responseStart: 0, responseEnd: 0 },
      },
      timestamp: 1,
    });

    await surface.flush(operation());
    expect(fake.calls('network.provideResponse').at(-1)?.params['statusCode']).toBe(204);

    await members.setNetwork('offline');
    expect(fake.calls('emulation.setNetworkConditions').at(-1)).toEqual({
      method: 'emulation.setNetworkConditions',
      params: { networkConditions: { type: 'offline' }, userContexts: ['uc1'] },
    });

    await members.setNetwork('online');
    expect(fake.calls('emulation.setNetworkConditions').at(-1)).toEqual({
      method: 'emulation.setNetworkConditions',
      params: { networkConditions: null, userContexts: ['uc1'] },
    });

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('includes source locations in Firefox log.entryAdded app-log events', async () => {
    const fake = fakeBrowser('firefox');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(resolveOptions({ browser: 'firefox', executablePath: '/opt/firefox' }), {
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    const events: unknown[] = [];
    const surface = await worker.openSurface({ ...listening(), onEvent: (e) => events.push(e) });
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    fake.emit('log.entryAdded', {
      type: 'console',
      level: 'info',
      source: { realm: 'r1', context: 'tab2' },
      text: 'hello',
      timestamp: 1,
      method: 'log',
      args: [],
      stackTrace: { callFrames: [{ url: 'http://localhost:3000/app.js', functionName: 'run', lineNumber: 11, columnNumber: 4 }] },
    });
    fake.emit('log.entryAdded', {
      type: 'javascript',
      level: 'error',
      source: { realm: 'r1', context: 'tab2' },
      text: 'ReferenceError: boom',
      timestamp: 2,
      stackTrace: { callFrames: [{ url: 'http://localhost:3000/app.js', functionName: 'crash', lineNumber: 20, columnNumber: 2 }] },
    });

    expect(events).toContainEqual({ type: 'console', level: 'info', text: 'hello (at http://localhost:3000/app.js:12)' });
    expect(events).toContainEqual({ type: 'pageError', text: 'ReferenceError: boom at crash (http://localhost:3000/app.js:21:3)' });

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});
