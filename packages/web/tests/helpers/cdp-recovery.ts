import { afterAll, afterEach, beforeAll } from 'vitest';
import type { EngineCall } from '@e2e-dev/core/engine';
import { web, type WebConnectOptions, type WebEngine, type WebOptions, type Browser } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import type { WebWorker } from '../../src/worker.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from './cdp-host.ts';
import { startFixtureApp, type FixtureApp } from './fixture-app.ts';
import { appAt, browserOf, call, openHandle, startWorker } from './harness.ts';

/** One operation's budget, independent of model calls or the runner's test timeout. */
export function operation(timeoutMs = 10_000, signal = new AbortController().signal): EngineCall {
  return call({ timeoutMs, signal });
}

/** Cleanup owns transports; the test host owns terminating Chrome. */
export function cleanup() {
  return { signal: AbortSignal.timeout(10_000) };
}

export const heading = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } } as const;

/** A context on a host-provisioned browser, and the engine that drives it. */
interface Started {
  readonly engine: WebEngine;
  readonly handle: PlaywrightSurface;
}

/** Starts and disposes test-owned CDP hosts and engine workers. */
export function cdpRecoveryFixture() {
  let app: FixtureApp;
  const activeWorkers = new Set<WebWorker>();
  const activeHosts = new Set<RemoteChrome>();

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(async () => {
    try {
      await Promise.all([...activeWorkers].map((worker) => worker.dispose(cleanup())));
    } finally {
      await Promise.all([...activeHosts].map(closeRemoteChrome));
      activeWorkers.clear();
      activeHosts.clear();
    }
  });

  /** Registers the host before the context opens, so a failed setup cannot leak Chrome. */
  async function host(): Promise<RemoteChrome> {
    const remote = await launchRemoteChrome();
    activeHosts.add(remote);
    return remote;
  }

  /** `context.browser` with the same operation budget as its caller. */
  function fixtureOf(handle: PlaywrightSurface, timeoutMs = 10_000): Browser {
    return browserOf(handle, [], { action: timeoutMs, assertion: timeoutMs, test: timeoutMs });
  }

  /** Starts a worker against a host-provisioned browser and opens one context on the app's login page. */
  async function start(connect: WebConnectOptions, options: Omit<WebOptions, 'connect'> = {}): Promise<Started> {
    const { engine, worker } = await startWorker(web({ ...options, connect }), { app: appAt(app.url) });
    activeWorkers.add(worker);
    const { handle } = await openHandle(worker);
    await handle.navigate({ url: `${app.url}/login` }, operation());
    return { engine, handle };
  }

  return { app: () => app, host, fixtureOf, start };
}
