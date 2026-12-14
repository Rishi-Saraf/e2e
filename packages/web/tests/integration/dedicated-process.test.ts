import { expect, it } from 'vitest';
import { surfaceOf, web } from '../../src/engine.ts';
import { appAt, openHandle, startWorker } from '../helpers/harness.ts';

it.each([false, true])('isolates cookies and honors dedicatedProcess=%s', async (dedicatedProcess) => {
  const { worker } = await startWorker(web({ dedicatedProcess }), { app: appAt('https://example.com') });
  try {
    const alice = await openHandle(worker);
    const bob = await openHandle(worker);
    const first = surfaceOf(alice.handle)!.context();
    const second = surfaceOf(bob.handle)!.context();
    expect(first).not.toBe(second);
    expect(first.browser() === second.browser()).toBe(!dedicatedProcess);
    const url = 'https://example.com';
    await first.addCookies([{ name: 'user', value: 'alice', url }]);
    expect(await first.cookies(url)).toMatchObject([{ name: 'user', value: 'alice' }]);
    expect(await second.cookies(url)).toEqual([]);
    await alice.close();
    expect(first.browser()!.isConnected()).toBe(!dedicatedProcess);
    expect(second.browser()!.isConnected()).toBe(true);
    await bob.close();
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
  }
});
