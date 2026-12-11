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
import { createRequestTracker, RequestTrackerHub } from '../../src/request-tracker.ts';
import { ErrorLatch } from '../../src/support.ts';
import { testStep } from '../helpers/harness.ts';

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

function fakeResponse(request: Request, status = 200): Response {
  return {
    request: () => request,
    url: () => request.url(),
    status: () => status,
    headers: () => ({ 'content-length': '0' }),
    body: async () => Buffer.alloc(0),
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
    const latch = new ErrorLatch();
    const hub = new RequestTrackerHub(latch);
    const step = testStep();

    const first = makeFakeContext();
    hub.attach(first.context);
    expect(first.listenerCount()).toBe(0);

    const tracker = createRequestTracker(
      hub,
      step,
      () => latch.throwPending(),
      { matches: () => true, label: '"**/*"' },
      { captureBodies: false },
    );
    expect(first.listenerCount()).toBe(3);

    // Registering a second tracker on the same context must not duplicate listeners.
    const secondTracker = createRequestTracker(
      hub,
      step,
      () => latch.throwPending(),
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
    const latch = new ErrorLatch();
    const hub = new RequestTrackerHub(latch);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      () => latch.throwPending(),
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
    const latch = new ErrorLatch();
    const hub = new RequestTrackerHub(latch);
    const step = testStep();
    const fake = makeFakeContext();
    hub.attach(fake.context);

    const tracker = createRequestTracker(
      hub,
      step,
      () => latch.throwPending(),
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
});
