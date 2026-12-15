import { EngineError, sleep, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/budget.ts';

function operation(timeoutMs: number, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

/** The abort reason core gives a call whose budget ran out. */
const timeoutReason = () => new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false });

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(() => undefined, (cause: unknown) => cause);
  return error instanceof EngineError ? error.code : undefined;
}

describe('Budget', () => {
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

  it('reads a timeout abort of its call as OPERATION_TIMEOUT, and one with input sent as ACTION_MAY_HAVE_COMMITTED', async () => {
    const quiet = new AbortController();
    const waiting = new Budget(operation(5_000, quiet.signal), 'read').run(() => sleep(1_000));
    quiet.abort(timeoutReason());
    expect(await codeOf(waiting)).toBe('OPERATION_TIMEOUT');

    const typing = new AbortController();
    const budget = new Budget(operation(5_000, typing.signal), 'type');
    const sent = budget.run(() => budget.send(() => sleep(1_000)));
    typing.abort(timeoutReason());
    expect(await codeOf(sent)).toBe('ACTION_MAY_HAVE_COMMITTED');
    expect(() => budget.check()).toThrow(/timed out/);
  });

  it('reads any other abort as CANCELLED', async () => {
    const cancelled = new AbortController();
    const waiting = new Budget(operation(5_000, cancelled.signal), 'read').run(() => sleep(1_000));
    cancelled.abort(new Error('the test ended'));
    expect(await codeOf(waiting)).toBe('CANCELLED');
  });
});
