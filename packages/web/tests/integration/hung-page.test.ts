/**
 * Every operation ends at its budget, whatever the page does: a server that
 * never answers a navigation, which Playwright's own timeout ends, and a
 * renderer stuck in a script a button started. Playwright cannot answer an
 * evaluate or a point tap there at all, so the engine's own deadline ends
 * the call: `OPERATION_TIMEOUT`, or `ACTION_MAY_HAVE_COMMITTED`
 * for input, which may have reached the page.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Locator } from 'e2e';
import { EngineError, type EngineCall, type LocatorExpression, type NodeRef } from '@e2e-dev/core/engine';
import type { BrowserExpectation } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { appAt, browserOf, call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

const BUDGET_MS = 1_000;
/** The action timeout a read left to the harness's default budget takes. */
const ACTION_TIMEOUT_MS = 30_000;
/** How long past its budget a call may still be pending before the test calls it unbounded. */
const SLACK_MS = 1_000;
/** How much sooner than the budget a call may fail: Playwright's own timeout is set 250 ms short of it. */
const EARLY_MS = 300;

const BUSY_PAGE = `<!doctype html><title>Busy</title>
<button onclick="while (true) {}">Freeze</button>
<button>Next</button>`;

const COVERED_PAGE = `<!doctype html><title>Covered</title>
<button>Pay</button>
<div id="overlay" style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.3)"></div>`;

/** A call as core makes one: its signal aborts with a timeout reason when its budget runs out. */
function operation(): EngineCall {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', `the call exceeded its ${BUDGET_MS}ms budget`, { retryable: false })), BUDGET_MS).unref();
  return { signal: controller.signal, timeoutMs: BUDGET_MS, origin: 'test' };
}

function button(name: string): LocatorExpression {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: 'button', exact: true },
      name: { kind: 'string', value: name, exact: true },
    },
  };
}

/**
 * Settles one call, or gives up on it a while after its budget: a call
 * still pending then is reported as such, so an unbounded one fails the test
 * at once instead of holding it to the vitest timeout. A call that failed
 * well before its budget fails the test too: the budget must bound it, not
 * cut it short.
 */
async function bounded(work: () => Promise<unknown>): Promise<{ error: unknown }> {
  const started = Date.now();
  const pending = Symbol('pending');
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    work().then(() => undefined, (error: unknown) => error),
    new Promise<typeof pending>((resolve) => { timer = setTimeout(() => resolve(pending), BUDGET_MS + SLACK_MS); }),
  ]);
  clearTimeout(timer);
  if (outcome === pending) throw new Error(`still pending ${BUDGET_MS + SLACK_MS}ms into a ${BUDGET_MS}ms budget`);
  expect(Date.now() - started).toBeGreaterThanOrEqual(BUDGET_MS - EARLY_MS);
  return { error: outcome };
}

describe('operations on a hung page', () => {
  let server: Server;
  let origin: string;
  let worker: WebWorker;
  let opened: OpenedHandle;
  let handle: PlaywrightSurface;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/never') return;
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(request.url === '/covered' ? COVERED_PAGE : BUSY_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  afterEach(async () => {
    await opened.close();
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
  });

  /** Boots a fresh engine and opens a context. */
  async function start(): Promise<void> {
    ({ worker } = await startWorker({}, { app: appAt(`${origin}/`) }));
    opened = await openHandle(worker);
    handle = opened.handle;
  }

  /** Opens the busy page, observes it, and taps the button that starts the endless script. */
  async function freeze(): Promise<void> {
    await handle.navigate({ url: `${origin}/` }, operation());
    await handle.observe({}, operation());
    const [target] = await handle.locate(button('Freeze'), operation());
    const tap = await bounded(() => handle.perform(target!.ref as NodeRef, { kind: 'tap' }, operation()));
    expect(tap.error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  }

  /**
   * `expect(context.browser)` over the context, with the harness's budgets:
   * a step with no explicit timeout gets the action timeout.
   */
  function browserExpectation(): BrowserExpectation {
    const browser = browserOf(handle, [], { test: 60_000, action: ACTION_TIMEOUT_MS, assertion: BUDGET_MS });
    return Reflect.get(browser, Symbol.for('e2e.expectation.v1')) as BrowserExpectation;
  }

  it('ends a browser assertion on a stuck page at its own timeout, not the action timeout', async () => {
    await start();
    await freeze();
    const expectation = browserExpectation();
    const title = await bounded(() => expectation.toHaveTitle('Other', { timeout: BUDGET_MS }));
    expect(title.error).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // A locator read waits out the action timeout, as the harness's does.
    const card = {
      count: async () => 1,
      getAttribute: async () => {
        await handle.locate(button('Next'), call({ timeoutMs: ACTION_TIMEOUT_MS }));
        return 'card';
      },
    } as unknown as Locator;
    const negated = await bounded(() => expectation.not.toHaveClass(card, 'card', { timeout: BUDGET_MS }));
    expect(negated.error).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('times out a navigation to a server that never answers', async () => {
    await start();
    const open = await bounded(() => handle.navigate({ url: `${origin}/never` }, operation()));
    expect(open.error).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('times out a locate and a point tap on a page whose renderer is stuck in a script', async () => {
    await start();
    await freeze();
    const locate = await bounded(() => handle.locate(button('Next'), operation()));
    expect(locate.error).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const tap = await bounded(() => handle.performAt({ x: 10, y: 10 }, { kind: 'tap' }, operation()));
    expect(tap.error).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('keeps the reason Playwright gives for a tap that cannot land, ahead of the deadline', async () => {
    await start();
    await handle.navigate({ url: `${origin}/covered` }, operation());
    const [target] = await handle.locate(button('Pay'), operation());
    const tap = await bounded(() => handle.perform(target!.ref as NodeRef, { kind: 'tap' }, operation()));
    expect(tap.error).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('intercepts pointer events') });
  });
});
