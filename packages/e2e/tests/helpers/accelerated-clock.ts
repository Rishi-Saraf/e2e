import { setTimeout as delay } from 'node:timers/promises';
import { vi } from 'vitest';

const realDelay = delay;

/** Speeds up fixture waits by advancing virtual time in small steps between real I/O. */
export async function withAcceleratedClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let running = true;
  const advance = async (): Promise<void> => {
    for (;;) {
      await realDelay(20);
      if (!running) return;
      await vi.advanceTimersByTimeAsync(200);
    }
  };
  const clock = advance().catch((cause: unknown) => {
    vi.useRealTimers();
    return { cause };
  });
  let result: T;
  let failure: { cause: unknown } | void;
  try {
    result = await run();
  } finally {
    running = false;
    failure = await clock;
    vi.useRealTimers();
  }
  if (failure !== undefined) throw failure.cause;
  return result;
}
