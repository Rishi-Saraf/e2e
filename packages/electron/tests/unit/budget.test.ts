import { EngineError, sleep, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { answerWithin, Budget, withBudget } from '../../src/budget.ts';

function operation(timeoutMs: number, signal: AbortSignal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(() => undefined, (cause: unknown) => cause);
  return error instanceof EngineError ? error.code : undefined;
}

describe('Budget', () => {
  it('reports a timeout before any input as one the harness may retry around', async () => {
    expect(await codeOf(withBudget(operation(20), 'tap', () => sleep(200)))).toBe('OPERATION_TIMEOUT');
  });

  it('reports a timeout after an input was sent as one that may have reached the app', async () => {
    const work = withBudget(operation(20), 'tap', async (budget) => {
      await budget.send(() => Promise.resolve());
      await sleep(200);
    });
    expect(await codeOf(work)).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('sends nothing once its time ran out or the caller cancelled', async () => {
    const spent = new Budget(operation(0), 'type');
    let sent = false;
    expect(() => spent.send(async () => { sent = true; })).toThrow(/timed out after 0ms/);
    const cancelled = new AbortController();
    cancelled.abort();
    expect(() => new Budget(operation(1000, cancelled.signal), 'type').send(async () => { sent = true; })).toThrow(/cancelled/);
    expect(sent).toBe(false);
  });

  it('sends nothing after its timeout fired, even while the clock still reads before the deadline', async () => {
    const start = Date.now();
    // Timers run on a monotonic clock and the deadline on the wall clock, which can lag the timer by a millisecond.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const budget = new Budget(operation(20), 'type');
      expect(await codeOf(budget.run(() => sleep(200)))).toBe('OPERATION_TIMEOUT');
      let sent = false;
      expect(() => budget.send(async () => { sent = true; })).toThrow(/timed out after 20ms/);
      expect(sent).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('reports the call\'s own timeout abort as a timeout, never a cancellation, and keeps input that went out uncertain', async () => {
    // How core ends a call whose budget ran out: its signal aborts with an `OPERATION_TIMEOUT` engine error.
    const timingOut = (): AbortSignal => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false })), 20);
      return controller.signal;
    };
    expect(await codeOf(withBudget(operation(5000, timingOut()), 'tap', () => sleep(200)))).toBe('OPERATION_TIMEOUT');
    // A wait inside the work that the same signal ended, too.
    expect(await codeOf(withBudget(operation(5000, timingOut()), 'tap', (budget) => sleep(200, budget.call.signal)))).toBe('OPERATION_TIMEOUT');
    const committed = withBudget(operation(5000, timingOut()), 'tap', async (budget) => {
      await budget.send(() => Promise.resolve());
      await sleep(200, budget.call.signal);
    });
    expect(await codeOf(committed)).toBe('ACTION_MAY_HAVE_COMMITTED');
    const cancelled = new AbortController();
    setTimeout(() => cancelled.abort(), 20);
    expect(await codeOf(withBudget(operation(5000, cancelled.signal), 'tap', () => sleep(200)))).toBe('CANCELLED');
    const spent = new AbortController();
    spent.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false }));
    expect(() => new Budget(operation(5000, spent.signal), 'type').check()).toThrow(expect.objectContaining({ code: 'OPERATION_TIMEOUT' }));
  });

  it('ends its waits a little before its own end, so a wait says what it waited for', () => {
    const budget = new Budget(operation(5000), 'tap');
    expect(budget.deadline.remaining() - budget.waits.remaining()).toBeGreaterThanOrEqual(249);
    const short = new Budget(operation(100), 'tap');
    expect(short.deadline.remaining() - short.waits.remaining()).toBeLessThanOrEqual(11);
  });

  it('translates a vanished node by whether input went out', async () => {
    const gone = (): Promise<never> => Promise.reject(new Error('No node with given id found'));
    expect(await codeOf(withBudget(operation(1000), 'fill', gone))).toBe('NODE_STALE');
    expect(await codeOf(withBudget(operation(1000), 'fill', (budget) => budget.send(gone)))).toBe('ACTION_MAY_HAVE_COMMITTED');
  });
});

describe('answerWithin', () => {
  it('answers undefined for a failure or a late answer, and the value otherwise', async () => {
    expect(await answerWithin(Promise.resolve(7), 50)).toBe(7);
    expect(await answerWithin(Promise.reject(new Error('gone')), 50)).toBeUndefined();
    expect(await answerWithin(sleep(200).then(() => 7), 10)).toBeUndefined();
  });
});
