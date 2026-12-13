import { describe, expect, it } from 'vitest';
import { waitAtMost } from '../../src/internal/time.ts';

describe('waitAtMost', () => {
  it('stops waiting on a promise that never settles once the time is up', async () => {
    const started = Date.now();
    await waitAtMost(new Promise(() => undefined), 50);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('ends with the promise when it settles first, and throws its rejection', async () => {
    await expect(waitAtMost(Promise.resolve('done'), 1_000)).resolves.toBeUndefined();
    await expect(waitAtMost(Promise.reject(new Error('store down')), 1_000)).rejects.toThrow('store down');
  });
});
