import { setTimeout as delay } from 'node:timers/promises';
import { vi } from 'vitest';

/**
 * Runs `run` with `Date` and timeouts faked, advancing them 200ms every 20ms
 * of real time: the runner's settle and poll waits pass ten times faster,
 * while the real 20ms between ticks lets sockets and child processes answer.
 */
export async function withAcceleratedClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let running = true;
  const advance = async (): Promise<void> => {
    for (;;) {
      await delay(20);
      if (!running) return;
      await vi.advanceTimersByTimeAsync(200);
    }
  };
  const clock = advance().then(
    () => undefined,
    (cause: unknown) => {
      vi.useRealTimers();
      return { cause };
    },
  );

  // A timer callback that throws stops the clock, and the fake timers still
  // pending never fire: `run` could then wait forever, so the failure ends it.
  const stopped = clock.then(async (failure): Promise<never> => {
    if (failure !== undefined) throw failure.cause;
    return new Promise<never>(() => {});
  });

  let result: T;
  let failure: { cause: unknown } | undefined;
  try {
    result = await Promise.race([run(), stopped]);
  } finally {
    running = false;
    failure = await clock;
    vi.useRealTimers();
  }
  if (failure !== undefined) throw failure.cause;
  return result;
}
