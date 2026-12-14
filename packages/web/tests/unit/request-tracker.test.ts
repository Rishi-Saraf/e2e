/**
 * Deterministic unit tests for `RequestTrackerHub` and `createRequestTracker`
 * over a fake Playwright `BrowserContext`: covers lazy listener registration,
 * the 2,000-entry retention cap (exact count and overflow diagnostics), and
 * immediate rejection when the handle disposes during an async `waitFor` predicate.
 */

import { EventEmitter } from 'node:events';
import type { BrowserContext, Request, Response } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { expect as e2eExpect } from 'e2e';
import { compileTrackPattern, createRequestTracker, RequestTrackerHub, trackPatternLabel } from '../../src/request-tracker.ts';
import { BackgroundHandlers } from '../../src/support.ts';
import { testStep, type RecordedStep } from '../helpers/harness.ts';

function fakeRequest(url: string, method = 'GET'): Request {
  const startTime = Date.now();
  return {
    url: () => url,
    method: () => method,
    headers: () => ({}),
    postData: () => null,
    resourceType: () => 'fetch',
    serviceWorker: () => null,
    failure: () => null,
    timing: () => ({
      startTime,
      domainLookupStart: -1,
      domainLookupEnd: -1,
      connectStart: -1,
      secureConnectionStart: -1,
      connectEnd: -1,
      requestStart: 0,
      responseStart: 2,
      responseEnd: 3,
    }),
  } as unknown as Request;
}

function fakeResponse(
  request: Request,
  status = 200,
  options: { readonly body?: () => Promise<Buffer>; readonly headers?: Record<string, string> } = {},
): Response {
  return {
    request: () => request,
    url: () => request.url(),
    status: () => status,
    headers: () => options.headers ?? { 'content-length': '0' },
    body: options.body ?? (async () => Buffer.alloc(0)),
    finished: async () => null,
  } as unknown as Response;
}

function makeFakeContext(): {
  readonly emitter: EventEmitter;
  readonly context: BrowserContext;
  listenerCount(): number;
} {
  const emitter = new EventEmitter();
  return {
    emitter,
    context: emitter as unknown as BrowserContext,
    listenerCount: () =>
      emitter.listenerCount('request') + emitter.listenerCount('response') + emitter.listenerCount('requestfailed'),
  };
}

describe('RequestTrackerHub & createRequestTracker', () => {
  it('binds BrowserContext listeners lazily only when a tracker is active', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();

    const first = makeFakeContext();
    hub.attach(first.context);
    expect(first.listenerCount()).toBe(0);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );
    expect(first.listenerCount()).toBe(3);

    // Registering a second tracker on the same context must not duplicate listeners.
    const secondTracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );
    expect(first.listenerCount()).toBe(3);

    // Replacement context binds immediately when at least one tracker is active.
    const replacement = makeFakeContext();
    hub.attach(replacement.context);
    expect(replacement.listenerCount()).toBe(3);

    // After all trackers stop, a subsequent replacement context stays unbound.
    await tracker.stop();
    await secondTracker.stop();
    const afterStop = makeFakeContext();
    hub.attach(afterStop.context);
    expect(afterStop.listenerCount()).toBe(0);
  });

  it('keeps exact counts past the 2,000-entry retention cap and fails waitFor explicitly on overflow', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: (req) => req.url.includes('/api/'), label: '"**/api/*"' },
      { captureBodies: false },
    );

    const emitSettled = (index: number): void => {
      const req = fakeRequest(`http://localhost/api/item/${index}`);
      fake.emitter.emit('request', req);
      fake.emitter.emit('response', fakeResponse(req, 200));
    };

    for (let i = 1; i <= 2_000; i += 1) emitSettled(i);
    expect(tracker.count).toBe(2_000);
    expect(tracker.requests()).toHaveLength(2_000);
    await e2eExpect(tracker).toHaveCount(2_000);

    // Start a wait that misses all 2,000 retained entries; as soon as #2,001 overflows, it fails fast.
    const waitStarted = Date.now();
    const overflowWait = tracker.waitFor((entry) => entry.url.endsWith('/2001'), { timeout: 2_000 });
    emitSettled(2_001);

    await expect(overflowWait).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('2000-request limit'),
    });
    expect(Date.now() - waitStarted).toBeLessThan(500);

    // Count reflects all 2,001 matched requests, so toHaveCount(2000) fails rather than passing silently.
    expect(tracker.count).toBe(2_001);
    expect(tracker.requests()).toHaveLength(2_000);
    await expect(e2eExpect(tracker).toHaveCount(2_000, { timeout: 100 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('2001 requests (2000 retained; 1 dropped'),
    });
    await e2eExpect(tracker).toHaveCount(2_001);

    // clear() resets both retained entries and the exact count so tracking resumes normally.
    tracker.clear();
    expect(tracker.count).toBe(0);
    expect(tracker.requests()).toHaveLength(0);
    emitSettled(2_002);
    expect(tracker.count).toBe(1);
    expect((await tracker.waitFor()).url).toBe('http://localhost/api/item/2002');
  });

  it('rejects waitFor immediately when hub.dispose() runs during an async predicate and ignores late truthy resolution', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );

    const req = fakeRequest('http://localhost/api/dispose');
    fake.emitter.emit('request', req);
    fake.emitter.emit('response', fakeResponse(req, 200));

    let entered!: () => void;
    let release!: () => void;
    const predicateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const predicateGate = new Promise<void>((resolve) => { release = resolve; });

    const waiting = tracker.waitFor(async () => {
      entered();
      await predicateGate;
      return true;
    }, { timeout: 2_000 });

    await predicateEntered;
    const rejection = expect(waiting).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('browser context was closed'),
    });
    const startedAt = Date.now();
    hub.dispose();
    await rejection;
    expect(Date.now() - startedAt).toBeLessThan(500);

    // Late truthy resolution after disposal must neither resolve nor reject unhandled.
    release();
    await Promise.resolve();
    await Promise.resolve();
  });

  it('scopes predicate body reads to waitFor without recording independent body steps', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const steps: RecordedStep[] = [];
    const step = testStep(steps);
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );

    const slowReq = fakeRequest('http://localhost/api/slow');
    const fastReq = fakeRequest('http://localhost/api/fast');
    fake.emitter.emit('request', slowReq);
    fake.emitter.emit('request', fastReq);
    // First response body stays open; second resolves immediately.
    fake.emitter.emit(
      'response',
      fakeResponse(slowReq, 200, {
        headers: { 'content-type': 'application/json' },
        body: () => new Promise<Buffer>(() => undefined),
      }),
    );
    fake.emitter.emit(
      'response',
      fakeResponse(fastReq, 200, {
        headers: { 'content-type': 'application/json' },
        body: async () => Buffer.from('{"ok":true}'),
      }),
    );

    const matched = await tracker.waitFor(async (entry) => {
      const data = await entry.response?.json<{ ok?: boolean }>();
      return data?.ok === true;
    }, { timeout: 1_000 });

    expect(matched.url).toBe('http://localhost/api/fast');
    // Predicate body reads must NOT spawn independent recorded steps that could outlive waitFor.
    expect(steps.map((s) => s.name)).toEqual(['context.trackRequests.waitFor']);

    // Reading the returned response body after waitFor still records a normal body step.
    expect(await matched.response!.json<{ ok: boolean }>()).toEqual({ ok: true });
    expect(steps.map((s) => s.name)).toEqual(['context.trackRequests.waitFor', 'context.trackRequests.body']);
  });

  it('does not consume a candidate when its predicate resolves after the waitFor deadline expired', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );

    const req = fakeRequest('http://localhost/api/slow-pred');
    fake.emitter.emit('request', req);
    fake.emitter.emit('response', fakeResponse(req, 200));

    await expect(
      tracker.waitFor(() => {
        // Synchronously overrun the 25ms timeout so the microtask runs before setTimeout fires.
        const end = Date.now() + 50;
        while (Date.now() < end) {
          // spin
        }
        return true;
      }, { timeout: 25 }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('exceeded its timeout') });

    // Entry must remain unconsumed for a subsequent waitFor.
    const next = await tracker.waitFor({ timeout: 500 });
    expect(next.url).toBe('http://localhost/api/slow-pred');
  });

  it('masks query and fragment values in tracker pattern labels while preserving exact matching', async () => {
    expect(trackPatternLabel('https://app.test/download?sig=super-secret#frag')).toBe('"https://app.test/download?…#…"');
    expect(trackPatternLabel({ method: 'post', url: '**/api/auth?token=abc123' })).toBe('POST "**/api/auth?…"');
    expect(trackPatternLabel(/\/api\/auth\?token=super-secret/)).toBe('RegExp');
    expect(trackPatternLabel({ method: 'post', url: /\/api\/auth\?token=super-secret/ })).toBe('POST RegExp');

    const compiled = compileTrackPattern('**/api/auth?token=signed-secret', () => 'http://localhost/');
    expect(compiled.label).toBe('"**/api/auth?…"');
    expect(compiled.label).not.toContain('signed-secret');
    expect(compiled.matches({ url: 'http://localhost/api/auth?token=signed-secret', method: 'GET', headers: {} })).toBe(true);
    expect(compiled.matches({ url: 'http://localhost/api/auth?token=other', method: 'GET', headers: {} })).toBe(false);

    const compiledRegex = compileTrackPattern({ method: 'POST', url: /token=regex-secret/ }, () => 'http://localhost/');
    expect(compiledRegex.label).toBe('POST RegExp');
    expect(compiledRegex.label).not.toContain('regex-secret');
    expect(compiledRegex.matches({ url: 'http://localhost/api?token=regex-secret', method: 'POST', headers: {} })).toBe(true);
    expect(compiledRegex.matches({ url: 'http://localhost/api?token=other', method: 'POST', headers: {} })).toBe(false);

    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);
    const tracker = createRequestTracker(hub, step, compiled, { captureBodies: false });

    await expect(e2eExpect(tracker).toHaveCount(1, { timeout: 40 })).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.not.stringContaining('signed-secret'),
    });
  });

  it('rejects a waitFor predicate on hub disposal even after tracker.stop() detached the sink', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );

    // Emit and settle one request so pendingCount === 0 before stop().
    const req = fakeRequest('http://localhost/api/stopped-then-disposed');
    fake.emitter.emit('request', req);
    fake.emitter.emit('response', fakeResponse(req, 200));

    let entered!: () => void;
    let release!: () => void;
    const predicateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const predicateGate = new Promise<void>((resolve) => { release = resolve; });

    const waiting = tracker.waitFor(async () => {
      entered();
      await predicateGate;
      return true;
    }, { timeout: 2_000 });

    await predicateEntered;
    // stop() detaches sink because pendingCount === 0, while the wait predicate is still running.
    await tracker.stop();

    const rejection = expect(waiting).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('browser context was closed'),
    });
    const startedAt = Date.now();
    hub.dispose();
    await rejection;
    expect(Date.now() - startedAt).toBeLessThan(500);

    release();
    await Promise.resolve();
    await Promise.resolve();
  });

  it('does not invoke response.body() when a losing predicate resumes after waitFor settled', async () => {
    const handlers = new BackgroundHandlers();
    const hub = new RequestTrackerHub(handlers);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );

    let loserBodyCalls = 0;
    const loserReq = fakeRequest('http://localhost/api/loser');
    const winnerReq = fakeRequest('http://localhost/api/winner');
    fake.emitter.emit('request', loserReq);
    fake.emitter.emit('request', winnerReq);
    fake.emitter.emit(
      'response',
      fakeResponse(loserReq, 200, {
        headers: { 'content-type': 'text/plain' },
        body: async () => {
          loserBodyCalls += 1;
          return Buffer.from('loser');
        },
      }),
    );
    fake.emitter.emit(
      'response',
      fakeResponse(winnerReq, 200, {
        headers: { 'content-type': 'text/plain' },
        body: async () => Buffer.from('winner'),
      }),
    );

    let releaseLoser!: () => void;
    const loserGate = new Promise<void>((resolve) => { releaseLoser = resolve; });
    let loserReadError: unknown;
    let loserFinished!: () => void;
    const loserDone = new Promise<void>((resolve) => { loserFinished = resolve; });

    const matched = await tracker.waitFor(async (entry) => {
      if (entry.url.endsWith('/loser')) {
        await loserGate;
        try {
          await entry.response?.text();
        } catch (cause) {
          loserReadError = cause;
        } finally {
          loserFinished();
        }
        return false;
      }
      return (await entry.response?.text()) === 'winner';
    }, { timeout: 1_000 });

    expect(matched.url).toBe('http://localhost/api/winner');
    releaseLoser();
    await loserDone;
    expect(loserBodyCalls).toBe(0);
    expect(loserReadError).toMatchObject({ code: 'CANCELLED' });
  });

  it('marks waitFor as verifies: true so a throwing registration filter aborts an in-flight wait immediately', async () => {
    const activeVerifying = new Set<AbortController>();
    const handlers = new BackgroundHandlers((error) => {
      for (const controller of activeVerifying) controller.abort(error);
    });
    const hub = new RequestTrackerHub(handlers);
    const steps: RecordedStep[] = [];
    const baseStep = testStep(steps);
    const step: typeof baseStep = (options, run) => {
      const verifies = options.verifies ?? options.kind === 'assertion';
      return baseStep(options, (call, ...args) => {
        if (!verifies) return run(call, ...args);
        const reported = new AbortController();
        activeVerifying.add(reported);
        return run({ ...call, signal: AbortSignal.any([call.signal, reported.signal]) }, ...args).finally(() => {
          activeVerifying.delete(reported);
        });
      });
    };
    const fake = makeFakeContext();
    hub.attach(fake.context);

    let seen = 0;
    const tracker = createRequestTracker(
      hub,
      step,
      {
        matches: (req) => {
          seen += 1;
          if (seen === 1) throw new Error('mid-wait filter boom');
          return req.url.includes('/api/second');
        },
        label: 'predicate',
      },
      { captureBodies: false },
    );

    const startedAt = Date.now();
    const waiting = tracker.waitFor({ timeout: 2_000 });
    const rejection = expect(waiting).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('trackRequests predicate failed: mid-wait filter boom'),
    });
    // Let testStep's microtask enter waitFor so the step is actively running when the filter throws.
    await Promise.resolve();

    // First request throws in the registration filter; second would otherwise match.
    const first = fakeRequest('http://localhost/api/first');
    const second = fakeRequest('http://localhost/api/second');
    fake.emitter.emit('request', first);
    fake.emitter.emit('request', second);
    fake.emitter.emit('response', fakeResponse(second, 200));

    await rejection;
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(steps.find((s) => s.name === 'context.trackRequests.waitFor')?.verifies).toBe(true);
  });
});
