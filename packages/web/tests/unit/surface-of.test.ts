/**
 * `surfaceOf` hands agent-side code the live page and context behind a
 * `web()` handle, and nothing for any other engine. Without an open
 * context there is nothing live, so both accessors refuse with INVALID_STATE.
 */

import { describe, expect, it } from 'vitest';
import { EngineError, defineEngine } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { openHandle, startWorker } from '../helpers/harness.ts';

describe('surfaceOf', () => {
  it('returns a live surface for a playwright handle and undefined for a foreign one', () => {
    const handle = web();
    expect(surfaceOf(handle)).toBeDefined();
    const other = defineEngine({
      name: 'other',
      version: '1',
      platform: 'other',
      start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
    });
    expect(surfaceOf(other)).toBeUndefined();
    expect(surfaceOf({})).toBeUndefined();
  });

  it('reads the context the engine has open, through the engine or the opened handle', async () => {
    const engine = web();
    const { worker } = await startWorker(engine);
    try {
      const opened = await openHandle(worker);
      const page = await opened.handle.ensurePage();
      expect(surfaceOf(engine)?.page()).toBe(page);
      expect(surfaceOf(opened.handle)?.context()).toBe(page.context());
      // A context the test creates beside its own leaves the engine reading the test's.
      const beside = await openHandle(worker);
      const besidePage = await beside.handle.ensurePage();
      expect(besidePage.context()).not.toBe(page.context());
      expect(surfaceOf(engine)?.page()).toBe(page);
      expect(surfaceOf(beside.handle)?.page()).toBe(besidePage);
      await beside.close();
      await opened.close();
      expect(() => surfaceOf(engine)?.page()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('refuses the page and the context before a context is open', () => {
    const live = surfaceOf(web());
    expect(live).toBeDefined();
    for (const read of [() => live?.context(), () => live?.page()]) {
      try {
        read();
        throw new Error('expected INVALID_STATE');
      } catch (error) {
        expect(error).toBeInstanceOf(EngineError);
        expect((error as EngineError).code).toBe('INVALID_STATE');
        // The handle of a second web() is the usual cause inside a test, so the message says to read it while a test runs on the target.
        expect((error as EngineError).message).toContain('while a test runs on the target');
      }
    }
  });
});
