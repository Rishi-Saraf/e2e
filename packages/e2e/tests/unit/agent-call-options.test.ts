import { describe, expect, it } from 'vitest';
import { resolveTimeout } from '@e2e-dev/core/lib/agent/call-options';

describe('resolveTimeout', () => {
  it('takes the fallback, or a positive integer up to the longest timer', () => {
    expect(resolveTimeout(undefined, 30_000)).toBe(30_000);
    expect(resolveTimeout(2 ** 31 - 1, 30_000)).toBe(2 ** 31 - 1);
  });

  it('refuses a timeout no timer can wait for', () => {
    expect(() => resolveTimeout(2 ** 31, 30_000)).toThrow(expect.objectContaining({
      code: 'INVALID_ARGUMENT',
      message: 'timeout must be at most 2147483647 milliseconds, got 2147483648',
    }));
    for (const timeout of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => resolveTimeout(timeout, 30_000)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });
});
