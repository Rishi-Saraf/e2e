/**
 * The cancellation and cleanup primitives every engine wraps its calls in:
 * `raceAbort` never dispatches cancelled work, never leaks the rejection of
 * work it abandoned, and tells a timeout from a cancellation; `CallBudget`
 * reports a failure after input went out as one that may have committed; and
 * `withinCleanupBudget` never outlives its budget.
 */

import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallBudget, EngineError, raceAbort, sleep, TestError, translateCallFailure, withinCleanupBudget, type EngineCall } from '@e2e-dev/core/lib/engine/index';

afterEach(() => {
  vi.useRealTimers();
});

describe('raceAbort', () => {
  it('refuses an already-aborted signal before dispatching the work', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 'ran');
    await expect(raceAbort(work, controller.signal, 'call')).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'call cancelled',
      retryable: false,
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('abandons pending work at abort and absorbs its late rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const controller = new AbortController();
      let reject!: (cause: unknown) => void;
      const abandoned = new Promise<never>((_resolve, r) => {
        reject = r;
      });
      const raced = raceAbort(abandoned, controller.signal, 'call');
      controller.abort();
      await expect(raced).rejects.toMatchObject({ code: 'CANCELLED' });
      reject(new Error('late'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it.each([
    ['an OPERATION_TIMEOUT engine error, as itself', () => new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 5ms budget', { retryable: false })],
    ['one from another copy of the contract', () => Object.assign(new Error('timed out elsewhere'), { name: 'EngineError', code: 'OPERATION_TIMEOUT' })],
    ['a native TimeoutError', () => new DOMException('signal timed out', 'TimeoutError')],
  ] as const)('keeps a timeout reason a timeout: %s', async (_name, reason) => {
    const controller = new AbortController();
    const raced = raceAbort(new Promise<never>(() => undefined), controller.signal, 'call');
    const timeout = reason();
    controller.abort(timeout);
    const failure = await raced.catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'EngineError', code: 'OPERATION_TIMEOUT', retryable: false });
    if (timeout instanceof EngineError) expect(failure).toBe(timeout);
  });

  it('reads AbortSignal.timeout as a timeout, before and after dispatch', async () => {
    await expect(raceAbort(new Promise<never>(() => undefined), AbortSignal.timeout(5), 'call')).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'call timed out' });
    const spent = AbortSignal.timeout(0);
    await sleep(5);
    const work = vi.fn(async () => 'ran');
    await expect(raceAbort(work, spent, 'call')).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(work).not.toHaveBeenCalled();
  });

  it('keeps a timeout one when the work\'s own wait on the signal rejects first with CANCELLED', async () => {
    const signal = AbortSignal.timeout(20);
    await expect(raceAbort(() => sleep(200, signal), signal, 'call')).rejects.toMatchObject({ name: 'EngineError', code: 'OPERATION_TIMEOUT', message: 'call timed out' });
  });
});

describe('CallBudget', () => {
  const call = (timeoutMs: number, signal = new AbortController().signal): EngineCall => ({ signal, timeoutMs, origin: 'test' });
  const codeOf = (pending: Promise<unknown>): Promise<unknown> => pending.then(() => 'resolved', (error: { readonly code?: unknown }) => error.code);

  it('times out a call that outlives its budget, and says so before any input', async () => {
    const budget = new CallBudget(call(20), 'tap');
    await expect(budget.run(() => sleep(200))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'tap timed out after 20ms' });
    expect(budget.live()).toBe(false);
    expect(() => budget.check()).toThrow(expect.objectContaining({ code: 'OPERATION_TIMEOUT' }));
    expect(() => budget.send(async () => undefined)).toThrow(expect.objectContaining({ code: 'OPERATION_TIMEOUT' }));
  });

  it('reports a timeout or a cancellation after input went out as ACTION_MAY_HAVE_COMMITTED', async () => {
    const timedOut = new CallBudget(call(20), 'tap');
    expect(await codeOf(timedOut.run(() => timedOut.send(() => sleep(200))))).toBe('ACTION_MAY_HAVE_COMMITTED');
    const controller = new AbortController();
    const cancelled = new CallBudget(call(5_000, controller.signal), 'tap');
    const sent = cancelled.run(() => cancelled.send(() => sleep(200)));
    controller.abort();
    expect(await codeOf(sent)).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('tells the call\'s own timeout from a cancellation of its signal', async () => {
    const timingOut = new AbortController();
    const budget = new CallBudget(call(5_000, timingOut.signal), 'tap');
    const running = budget.run(() => sleep(200));
    timingOut.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 5000ms budget', { retryable: false }));
    await expect(running).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'tap timed out after 5000ms' });
    const cancelling = new AbortController();
    const cancelled = new CallBudget(call(5_000, cancelling.signal), 'tap');
    const waiting = cancelled.run(() => sleep(200));
    cancelling.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('withdraws an input that reached nothing, so a later timeout is not one that may have committed', async () => {
    const budget = new CallBudget(call(20), 'tap');
    const failed = budget.run(async () => {
      await budget.send(async () => 'refused');
      budget.withdraw();
      expect(budget.sent).toBe(false);
      await sleep(200);
    });
    expect(await codeOf(failed)).toBe('OPERATION_TIMEOUT');
  });

  it('hands its failures to the engine\'s translation with whether input went out', async () => {
    const seen: [string, boolean][] = [];
    const translate = (cause: unknown, label: string, committed: boolean): Error => {
      seen.push([label, committed]);
      return new EngineError('NODE_STALE', `${label}: ${String(cause)}`, { retryable: true });
    };
    const budget = new CallBudget(call(1_000), 'tap', translate);
    await expect(budget.run(() => budget.send(() => Promise.reject(new Error('No node found'))))).rejects.toMatchObject({ code: 'NODE_STALE' });
    expect(seen).toEqual([['tap', true]]);
  });

  it('never runs work once its deadline passed', async () => {
    const work = vi.fn(async () => 'ran');
    await expect(new CallBudget(call(0), 'tap').run(work)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const spent = new CallBudget(call(5), 'tap');
    await sleep(20);
    await expect(spent.run(work)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(work).not.toHaveBeenCalled();
  });

  it('reports a cancellation the caller classified, after input went out, as ACTION_MAY_HAVE_COMMITTED', async () => {
    const closing = new AbortController();
    const budget = new CallBudget(call(5_000, closing.signal), 'tap');
    const sent = budget.run(() => budget.send(() => sleep(200, closing.signal)));
    closing.abort(new TestError('CANCELLED', 'the context closed'));
    await expect(sent).rejects.toMatchObject({ name: 'EngineError', code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'CANCELLED' } });
    const unsent = new AbortController();
    const held = new CallBudget(call(5_000, unsent.signal), 'tap');
    const waiting = held.run(() => sleep(200, unsent.signal));
    const closed = new TestError('CANCELLED', 'the context closed');
    unsent.abort(closed);
    await expect(waiting).rejects.toBe(closed);
  });

  it('keeps its own timeout one when the work\'s wait on the call\'s signal rejects first with CANCELLED', async () => {
    const timingOut = new AbortController();
    const sleeping = sleep(200, timingOut.signal);
    const budget = new CallBudget(call(5_000, timingOut.signal), 'tap');
    const running = budget.run(() => sleeping);
    timingOut.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 5000ms budget', { retryable: false }));
    await expect(running).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'tap timed out after 5000ms' });
    expect(budget.live()).toBe(false);
  });

  it('clears its deadline timer once a cancellation settles the call, so nothing holds the process', async () => {
    vi.useFakeTimers();
    const cancelling = new AbortController();
    const budget = new CallBudget(call(60_000, cancelling.signal), 'tap');
    const waiting = budget.run(() => new Promise<never>(() => undefined));
    expect(vi.getTimerCount()).toBe(1);
    cancelling.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes its abort listener from the call\'s signal once its timer ends work that hangs', async () => {
    const controller = new AbortController();
    const budget = new CallBudget(call(20, controller.signal), 'tap');
    await expect(budget.run(() => new Promise<never>(() => undefined))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
    await expect(new CallBudget(call(1_000, controller.signal), 'tap').run(async () => 'done')).resolves.toBe('done');
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  });

  it('keeps a classified failure as it is, and makes an unclassified one ENGINE_FAILURE', async () => {
    const refused = new EngineError('NOT_ACTIONABLE', 'covered', { retryable: false });
    await expect(new CallBudget(call(1_000), 'tap').run(() => Promise.reject(refused))).rejects.toBe(refused);
    await expect(new CallBudget(call(1_000), 'tap').run(() => Promise.reject(new Error('socket hang up\nat ...')))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'tap failed: socket hang up' });
  });
});

describe('withinCleanupBudget', () => {
  it('resolves when the work fails, without rethrowing', async () => {
    const budget = { signal: new AbortController().signal, timeoutMs: 1_000 };
    await expect(withinCleanupBudget(Promise.reject(new Error('close failed')), budget)).resolves.toBeUndefined();
  });

  it('resolves at abort while the work still hangs', async () => {
    const controller = new AbortController();
    const waiting = withinCleanupBudget(new Promise<never>(() => undefined), { signal: controller.signal, timeoutMs: 60_000 });
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('resolves once the budget elapses while the work still hangs, and not before', async () => {
    vi.useFakeTimers();
    let settled = false;
    void withinCleanupBudget(new Promise<never>(() => undefined), { signal: new AbortController().signal, timeoutMs: 500 }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });
});

describe('translateCallFailure', () => {
  const foreign = (code: string, retryable: boolean): Error => Object.assign(new Error(`${code} elsewhere`), { name: 'EngineError', code, retryable });

  it('keeps an engine error from another copy of the contract as it is, retryable included', () => {
    const stale = foreign('NODE_STALE', true);
    expect(translateCallFailure(stale, 'tap', false)).toBe(stale);
  });

  it('reports one after input went out as ACTION_MAY_HAVE_COMMITTED, as its own copy\'s', () => {
    expect(translateCallFailure(foreign('NODE_STALE', true), 'tap', true)).toMatchObject({ name: 'EngineError', code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(translateCallFailure(foreign('OPERATION_TIMEOUT', false), 'tap', true)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const refused = foreign('NOT_ACTIONABLE', false);
    expect(translateCallFailure(refused, 'tap', true)).toBe(refused);
  });
});
