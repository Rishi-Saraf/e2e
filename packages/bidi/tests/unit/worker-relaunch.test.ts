/** A worker whose browser went away launches it again once, and no handle opens before the new browser's events are followed. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { cleanup, deferred, fakeBrowser, listening, startedWorker, type Answer } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

describe('worker relaunch', () => {
  it('holds every open until the relaunched browser follows its events', async () => {
    const first = fakeBrowser();
    const worker = await startedWorker(first);
    // The first browser went away.
    (first.browser as { running: boolean }).running = false;
    const second = fakeBrowser();
    const subscribed = deferred<Answer>();
    second.answers.set('session.subscribe', () => subscribed.promise);
    vi.mocked(launchBrowser).mockResolvedValue(second.browser);

    const a = worker.open(listening());
    await vi.waitFor(() => expect(second.calls('session.subscribe').length).toBeGreaterThan(0));
    // The relaunched browser runs, but its events are not followed yet: a second open must wait too.
    const b = worker.open(listening());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.calls('browser.createUserContext')).toHaveLength(0);

    subscribed.resolve({ result: {} });
    const [handleA, handleB] = await Promise.all([a, b]);
    expect(vi.mocked(launchBrowser)).toHaveBeenCalledTimes(2);
    expect(second.calls('browser.createUserContext')).toHaveLength(2);
    await Promise.all([handleA.dispose(cleanup), handleB.dispose(cleanup)]);
    await worker.dispose(cleanup);
  });

  it('stops a relaunch under way when the worker is disposed, and closes a browser that launched anyway', async () => {
    const first = fakeBrowser();
    const worker = await startedWorker(first);
    (first.browser as { running: boolean }).running = false;
    const second = fakeBrowser();
    let closed = false;
    (second.browser as { close: () => Promise<void> }).close = async () => {
      closed = true;
    };
    let launchSignal: AbortSignal | undefined;
    // A launch that ignores its abort and hands back a browser all the same.
    vi.mocked(launchBrowser).mockImplementation(({ signal }) => {
      launchSignal = signal;
      return new Promise((resolve) => signal.addEventListener('abort', () => setTimeout(() => resolve(second.browser), 10), { once: true }));
    });

    const opening = worker.open(listening()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(launchSignal).toBeDefined());
    expect(launchSignal?.aborted).toBe(false);
    await worker.dispose(cleanup);
    expect(launchSignal?.aborted).toBe(true);
    // The dispose waited for the relaunch, which closed the browser it got after the worker closed.
    expect(closed).toBe(true);
    expect(await opening).toMatchObject({ code: 'INVALID_STATE' });
  });
});
