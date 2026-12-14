/**
 * Deterministic unit tests for `installNetworkTrace` over a fake Playwright
 * `BrowserContext`: covers single-terminal-outcome publication across late
 * transfer resets, tab-close body-read rejections, and bounded `flush()`.
 */

import { EventEmitter } from 'node:events';
import type { BrowserContext, Request, Response } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/engine';
import { installNetworkTrace } from '../../src/network.ts';

interface FakeRequestOptions {
  readonly method?: string;
  readonly url: string;
  readonly resourceType?: string;
  readonly failureText?: string | null;
  readonly startTime?: number;
  readonly responseStart?: number;
  readonly responseEnd?: number;
  readonly responseBodySize?: number;
}

function fakeRequest(options: FakeRequestOptions): Request & { setFailure(text: string | null): void; setResponseEnd(ms: number): void } {
  let failureText: string | null = options.failureText ?? null;
  let responseEnd = options.responseEnd ?? -1;
  const startTime = options.startTime ?? Date.now();
  const responseStart = options.responseStart ?? 5;
  const request = {
    method: () => options.method ?? 'GET',
    url: () => options.url,
    resourceType: () => options.resourceType ?? 'fetch',
    failure: () => (failureText === null ? null : { errorText: failureText }),
    timing: () => ({
      startTime,
      domainLookupStart: -1,
      domainLookupEnd: -1,
      connectStart: -1,
      secureConnectionStart: -1,
      connectEnd: -1,
      requestStart: 0,
      responseStart,
      responseEnd,
    }),
    sizes: async () => ({
      requestBodySize: 0,
      requestHeadersSize: 0,
      responseBodySize: options.responseBodySize ?? 0,
      responseHeadersSize: 0,
    }),
    setFailure(text: string | null) {
      failureText = text;
    },
    setResponseEnd(ms: number) {
      responseEnd = ms;
    },
  };
  return request as unknown as Request & { setFailure(text: string | null): void; setResponseEnd(ms: number): void };
}

function fakeResponse(
  request: Request,
  options: {
    readonly status: number;
    readonly statusText?: string;
    readonly headers?: Record<string, string>;
    readonly body?: () => Promise<Buffer>;
  },
): Response {
  const response = {
    status: () => options.status,
    statusText: () => options.statusText ?? '',
    url: () => request.url(),
    request: () => request,
    headers: () => options.headers ?? {},
    body: () => options.body?.() ?? Promise.resolve(Buffer.alloc(0)),
  };
  return response as unknown as Response;
}

describe('installNetworkTrace', () => {
  it('emits exactly one failed event when a traced 2xx transfer resets more than 250 ms after headers', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    const req = fakeRequest({ url: 'https://app.test/api/late-reset', responseStart: 12 });
    const res = fakeResponse(req, { status: 200, headers: { 'content-type': 'application/json', 'content-length': '500' } });
    emitter.emit('response', res);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events).toEqual([]);

    req.setFailure('net::ERR_CONNECTION_RESET');
    req.setResponseEnd(310);
    emitter.emit('requestfailed', req);
    await handle.flush(new AbortController().signal);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'network',
      method: 'GET',
      url: 'https://app.test/api/late-reset',
      status: 200,
      error: 'net::ERR_CONNECTION_RESET',
      durationMs: 310,
    });
  });

  it('emits the status event without fabricating an error when body reading rejects on target close and request.failure() is null', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    const req = fakeRequest({ url: 'https://app.test/api/closing-tab', responseStart: 8, responseEnd: 15 });
    const res = fakeResponse(req, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '20' },
      body: () => Promise.reject(new Error('Target page, context or browser has been closed')),
    });
    emitter.emit('response', res);
    emitter.emit('requestfinished', req);
    await handle.flush(new AbortController().signal);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'network',
      method: 'GET',
      url: 'https://app.test/api/closing-tab',
      status: 500,
      contentType: 'application/json',
      responseBytes: 20,
      durationMs: 15,
    });
    expect(events[0]!.error).toBeUndefined();
    expect(events[0]!.responseBody).toBeUndefined();
  });

  it('keeps flush bounded and stops admitting new body reads while draining', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    let bodyReadCalls = 0;
    const req1 = fakeRequest({ url: 'https://app.test/api/in-flight', responseEnd: 10 });
    const res1 = fakeResponse(req1, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => new Promise<Buffer>((resolve) => {
        bodyReadCalls += 1;
        setTimeout(() => resolve(Buffer.from('{"err":"busy"}')), 60);
      }),
    });
    emitter.emit('response', res1);
    emitter.emit('requestfinished', req1);

    const flushing = handle.flush(new AbortController().signal);
    const req2 = fakeRequest({ url: 'https://app.test/api/during-flush', responseEnd: 5 });
    const res2 = fakeResponse(req2, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '12' },
      body: () => {
        bodyReadCalls += 1;
        return Promise.resolve(Buffer.from('{"ok":false}'));
      },
    });
    emitter.emit('response', res2);
    emitter.emit('requestfinished', req2);

    const started = Date.now();
    await flushing;
    expect(Date.now() - started).toBeLessThan(500);
    expect(bodyReadCalls).toBe(1);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/in-flight', status: 500, responseBody: '{"err":"busy"}' });
  });

  it('allows a non-cancellation transport failure after an early SSE or attachment header row, while ignoring cancellation', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    const sseReq = fakeRequest({ url: 'https://app.test/api/events', resourceType: 'eventsource', responseStart: 4 });
    const sseRes = fakeResponse(sseReq, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    emitter.emit('response', sseRes);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/events', status: 200 });

    sseReq.setFailure('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
    sseReq.setResponseEnd(120);
    emitter.emit('requestfailed', sseReq);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ url: 'https://app.test/api/events', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 120 });

    const dlReq = fakeRequest({ url: 'https://app.test/api/export.csv', resourceType: 'fetch', responseStart: 5 });
    const dlRes = fakeResponse(dlReq, { status: 200, headers: { 'content-disposition': 'attachment; filename="export.csv"' } });
    emitter.emit('response', dlRes);
    dlReq.setFailure('net::ERR_ABORTED');
    emitter.emit('requestfailed', dlReq);
    expect(events.filter((event) => event.url.endsWith('/export.csv'))).toEqual([
      expect.objectContaining({ status: 200 }),
    ]);
  });

  it('drains open held responses during flush() without duplicating a later requestfinished', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    const req = fakeRequest({ url: 'https://app.test/api/stalled-503', responseStart: 25 });
    const res = fakeResponse(req, { status: 503, headers: { 'content-type': 'application/json', 'content-length': '64' } });
    emitter.emit('response', res);
    expect(events).toEqual([]);

    // No in-flight body reads exist yet; flush() must still emit the held 503 status row.
    await handle.flush(new AbortController().signal);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: 'https://app.test/api/stalled-503',
      status: 503,
      contentType: 'application/json',
      responseBytes: 64,
      durationMs: 25,
    });
    expect(events[0]!.responseBody).toBeUndefined();

    // A later requestfinished on the same request must not duplicate the status row.
    emitter.emit('requestfinished', req);
    expect(events).toHaveLength(1);
  });

  it('preserves a queued attachment or stream status row when ERR_ABORTED fires while another body read is in flight', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    // Start an in-flight 500 body read so subsequent events queue behind it (`inFlight.size > 0`).
    let resolveBody!: (buf: Buffer) => void;
    const slowReq = fakeRequest({ url: 'https://app.test/api/slow', responseEnd: 10 });
    const slowRes = fakeResponse(slowReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => new Promise<Buffer>((resolve) => {
        resolveBody = resolve;
      }),
    });
    emitter.emit('response', slowRes);
    emitter.emit('requestfinished', slowReq);

    // 503 attachment response arrives while `slowReq`'s body read is in flight, then synchronously aborts.
    const dlReq = fakeRequest({ url: 'https://app.test/api/failing-export.csv', resourceType: 'fetch', responseStart: 6 });
    const dlRes = fakeResponse(dlReq, {
      status: 503,
      headers: { 'content-disposition': 'attachment; filename="failing-export.csv"' },
    });
    emitter.emit('response', dlRes);
    dlReq.setFailure('net::ERR_ABORTED');
    emitter.emit('requestfailed', dlReq);

    // SSE stream response also arrives while in flight, then synchronously resets with a non-cancellation error.
    const sseReq = fakeRequest({ url: 'https://app.test/api/live', resourceType: 'eventsource', responseStart: 7 });
    const sseRes = fakeResponse(sseReq, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    emitter.emit('response', sseRes);
    sseReq.setFailure('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
    sseReq.setResponseEnd(40);
    emitter.emit('requestfailed', sseReq);

    resolveBody(Buffer.from('{"err":"slow"}'));
    await handle.flush(new AbortController().signal);

    expect(events).toEqual([
      expect.objectContaining({ url: 'https://app.test/api/slow', status: 500, responseBody: '{"err":"slow"}' }),
      expect.objectContaining({ url: 'https://app.test/api/failing-export.csv', status: 503 }),
      expect.objectContaining({ url: 'https://app.test/api/live', status: 200 }),
      expect.objectContaining({ url: 'https://app.test/api/live', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 40 }),
    ]);
    expect(events.some((event) => event.error === 'net::ERR_ABORTED')).toBe(false);
  });

  it('preserves HTTP status and statusText alongside a post-headers connection reset', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    const req = fakeRequest({ url: 'https://app.test/api/503-reset', responseStart: 10 });
    const res = fakeResponse(req, {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'content-type': 'application/json', 'content-length': '42' },
    });
    emitter.emit('request', req);
    emitter.emit('response', res);
    req.setFailure('net::ERR_CONNECTION_RESET');
    req.setResponseEnd(55);
    emitter.emit('requestfailed', req);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: 'https://app.test/api/503-reset',
      status: 503,
      statusText: 'Service Unavailable',
      error: 'net::ERR_CONNECTION_RESET',
      contentType: 'application/json',
      responseBytes: 42,
      durationMs: 55,
    });
  });

  it('never reads 2xx bodies, skips compressed 5xx bodies, and holds concurrency slots until timed-out IPC reads settle', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true });

    // 2xx JSON response must never invoke `response.body()`.
    let okBodyReads = 0;
    const okReq = fakeRequest({ url: 'https://app.test/api/session', responseEnd: 8 });
    const okRes = fakeResponse(okReq, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': '36' },
      body: () => {
        okBodyReads += 1;
        return Promise.resolve(Buffer.from('{"accessToken":"unregistered-jwt"}'));
      },
    });
    emitter.emit('response', okRes);
    emitter.emit('requestfinished', okReq);
    expect(okBodyReads).toBe(0);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/session', status: 200, responseBytes: 36 });
    expect(events[0]!.responseBody).toBeUndefined();

    // Compressed 500 response must never invoke `response.body()`.
    let gzipBodyReads = 0;
    const gzipReq = fakeRequest({ url: 'https://app.test/api/gzip', responseEnd: 12 });
    const gzipRes = fakeResponse(gzipReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '29' },
      body: () => {
        gzipBodyReads += 1;
        return Promise.resolve(Buffer.from('{"huge":true}'));
      },
    });
    emitter.emit('response', gzipRes);
    emitter.emit('requestfinished', gzipReq);
    expect(gzipBodyReads).toBe(0);
    expect(events[1]).toMatchObject({ url: 'https://app.test/api/gzip', status: 500, responseBytes: 29 });
    expect(events[1]!.responseBody).toBeUndefined();

    // 8 hanging 500 body reads: emit metadata at the 250 ms timeout, but keep all 8 slots held until their IPC promises settle.
    const resolvers: ((buf: Buffer) => void)[] = [];
    let bodyReadsStarted = 0;
    for (let index = 0; index < 8; index += 1) {
      const req = fakeRequest({ url: `https://app.test/api/concurrent/${index}`, responseEnd: 5 });
      const res = fakeResponse(req, {
        status: 500,
        headers: { 'content-type': 'application/json', 'content-length': '15' },
        body: () => new Promise<Buffer>((resolve) => {
          bodyReadsStarted += 1;
          resolvers.push(resolve);
        }),
      });
      emitter.emit('response', res);
      emitter.emit('requestfinished', req);
    }
    expect(bodyReadsStarted).toBe(8);
    // Wait past BODY_READ_TIMEOUT_MS (250 ms): all 8 emit metadata without bodies, yet IPC promises are still unsettled.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const timedOut = events.filter((event) => event.url.includes('/api/concurrent/'));
    expect(timedOut).toHaveLength(8);
    expect(timedOut.every((event) => event.responseBody === undefined)).toBe(true);

    // A 9th 500 response while those 8 IPC reads are still pending must NOT start a body read.
    const ninthReq = fakeRequest({ url: 'https://app.test/api/ninth', responseEnd: 5 });
    const ninthRes = fakeResponse(ninthReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => {
        bodyReadsStarted += 1;
        return Promise.resolve(Buffer.from('{"err":"ninth"}'));
      },
    });
    emitter.emit('response', ninthRes);
    emitter.emit('requestfinished', ninthReq);
    expect(bodyReadsStarted).toBe(8);
    expect(events.find((event) => event.url.endsWith('/api/ninth'))?.responseBody).toBeUndefined();

    // Once one hanging IPC read settles, a slot frees up and a 10th 500 response can read its body.
    resolvers[0]!(Buffer.from('{"late":true}'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const tenthReq = fakeRequest({ url: 'https://app.test/api/tenth', responseEnd: 5 });
    const tenthRes = fakeResponse(tenthReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => {
        bodyReadsStarted += 1;
        return Promise.resolve(Buffer.from('{"err":"tenth"}'));
      },
    });
    emitter.emit('response', tenthRes);
    emitter.emit('requestfinished', tenthReq);
    await handle.flush(new AbortController().signal);
    expect(bodyReadsStarted).toBe(9);
    expect(events.find((event) => event.url.endsWith('/api/tenth'))?.responseBody).toBe('{"err":"tenth"}');

    // Clean up remaining pending promises.
    for (const resolve of resolvers.slice(1)) resolve(Buffer.alloc(0));
  });
});
