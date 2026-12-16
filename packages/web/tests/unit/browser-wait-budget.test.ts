/** Request and response waits hand their configured budget to the operation guard once. */

import { describe, expect, it } from 'vitest';
import { TestError, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';

describe('context.waitForResponse and context.waitForRequest budget', () => {
  it('passes the configured timeout to the operation guard without subtracting the wait margin first', async () => {
    const budgets: number[] = [];
    const step: EngineStepFactory = (options, run) => (...args) => {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      return run({ signal: new AbortController().signal, timeoutMs: typeof declared === 'number' ? declared : 30_000, origin: 'test' }, ...args);
    };
    const surface = {
      handlers: {},
      guard: (call: EngineCall) => {
        budgets.push(call.timeoutMs);
        return Promise.reject(new TestError('ACTION_FAILED', 'stopped'));
      },
    } as unknown as PlaywrightSurface;
    const { members } = createBrowser(surface, step, () => 'http://localhost:3000/');

    await expect(members.waitForResponse('**/never', { timeout: 1_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(members.waitForRequest('**/never', { timeout: 1_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(budgets).toEqual([1_000, 1_000]);
  });
});
