import { afterAll, beforeAll } from 'vitest';
import type { EngineCall, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web, type WebEngine } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import type { WebWorker } from '../../src/worker.ts';
import { startFixtureApp, type FixtureApp } from './fixture-app.ts';
import { appAt, call, openHandle, startWorker } from './harness.ts';

export const cleanup = () => ({ signal: AbortSignal.timeout(30_000) });

export function operation(signal = new AbortController().signal): EngineCall {
  return call({ signal, timeoutMs: 30_000 });
}

export function byRole(role: string): LocatorExpression {
  return { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: role, exact: true } } };
}

/** Starts a worker of `engine` for `app`. */
export function startOn(engine: WebEngine, app: FixtureApp): Promise<WebWorker> {
  return startWorker(engine, { app: appAt(`${app.url}/`) }).then(({ worker }) => worker);
}

/** Runs `body` on one handle of a fresh worker and always tears both down. */
export async function withHandle(engine: WebEngine, app: FixtureApp, body: (handle: PlaywrightSurface) => Promise<void>): Promise<void> {
  const worker = await startOn(engine, app);
  try {
    const opened = await openHandle(worker);
    try {
      await body(opened.handle);
    } finally {
      await opened.close();
    }
  } finally {
    await worker.dispose(cleanup());
  }
}

/** Opens the app on `handle` and reads its heading. */
export async function openHome(engine: WebEngine, handle: PlaywrightSurface, app: FixtureApp): Promise<string> {
  await handle.navigate({ url: `${app.url}/` }, operation());
  const nodes = await handle.locate(byRole('heading'), operation());
  return nodes[0]?.name ?? '';
}

/** Starts the suite's app and closes it after its last test. */
export function lifecycleApp(): () => FixtureApp {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  return () => app;
}

/** Starts one browser for the suite, with a fresh context per test. */
export function sharedHandles(app: () => FixtureApp) {
  const engine = web();
  let worker: WebWorker;

  /** Runs `body` on one handle of the shared worker and always closes it. */
  async function inHandle(body: (handle: PlaywrightSurface) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await body(opened.handle);
    } finally {
      await opened.close();
    }
  }

  beforeAll(async () => {
    worker = await startOn(engine, app());
  });

  afterAll(async () => {
    await worker.dispose(cleanup());
  });

  return { engine, inHandle };
}

/** Depth-first walk of one observation tree. */
export function* walk(node: SemanticNode): Generator<SemanticNode> {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}
