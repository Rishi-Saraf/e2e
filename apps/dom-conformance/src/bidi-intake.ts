/** The bidi engine's intake: `script.callFunction` carries its reader into Chromium or Firefox. */

import { InfrastructureError } from '@e2e-dev/core/engine';
import { decodeJsonTransfer, prefersBase64Transfer } from '@e2e-dev/dom';
import { ensureBrowser, type BrowserName } from '../../../packages/bidi/src/install/index.ts';
import { launchBrowser } from '../../../packages/bidi/src/launch/launch.ts';
import { decodeReadNodes, installPreloadScripts } from '../../../packages/bidi/src/page-lib.ts';
import type { BidiConnection } from '../../../packages/bidi/src/protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from '../../../packages/bidi/src/read.ts';
import { Tab } from '../../../packages/bidi/src/tab.ts';
import { READ_TIMEOUT_MS, TEST_ID_ATTRIBUTE, VIEWPORT, type Intake, type RawNode } from './intake.ts';

const LAUNCH_TIMEOUT_MS = 60_000;
// With the launch after it this stays under the suite's hook timeout, so a stalled download unwinds and lets go of the install lock before the run gives up on it.
const INSTALL_TIMEOUT_MS = 110_000;

async function install(browser: BrowserName): Promise<string> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new InfrastructureError('BROWSER_INSTALL_FAILED', `installing ${browser} for the goldens took over ${INSTALL_TIMEOUT_MS}ms`)), INSTALL_TIMEOUT_MS);
  try {
    return await ensureBrowser(browser, false, { env: process.env, log: () => undefined, signal: deadline.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The raw node list of a `read` call's answer, or undefined for any other
 * command. The engine decodes the same answer in `pageRead`, which hands it
 * to the projection with nothing in between to listen at, so the connection
 * is where a read is seen.
 */
function readNodes(method: string, params: unknown, answer: unknown): RawNode[] | undefined {
  if (method !== 'script.callFunction') return undefined;
  const name = (params as { arguments?: readonly { value?: unknown }[] }).arguments?.[0]?.value;
  const result = (answer as { result?: { value?: readonly { value?: unknown }[] } }).result;
  const meta = result?.value?.[0]?.value;
  if (name !== 'read' || typeof meta !== 'string') return undefined;
  return decodeReadNodes(decodeJsonTransfer<Parameters<typeof decodeReadNodes>[0]>(meta)) as unknown as RawNode[];
}

/** `executable` names the build to launch; without it the engine's own pinned build is installed and launched. */
export function bidiIntake(browser: BrowserName, executable?: () => Promise<string>): Intake {
  return {
    name: `bidi-${browser}`,
    async open(site) {
      const path = await (executable ?? (() => install(browser)))();
      const launched = await launchBrowser({ browser, executable: path, headed: false, touchscreen: false, args: [], env: process.env, timeoutMs: LAUNCH_TIMEOUT_MS, signal: new AbortController().signal });
      const { connection } = launched;
      let documents: RawNode[][] = [];
      const listened = new Proxy(connection, {
        get(target, property) {
          if (property === 'send') {
            return async (method: string, params: unknown) => {
              const answer: unknown = await (target.send as (method: string, params: unknown) => Promise<unknown>)(method, params);
              const nodes = readNodes(method, params, answer);
              if (nodes !== undefined) documents.push(nodes);
              return answer;
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as BidiConnection;
      const setUp = async (): Promise<{ context: string; tab: Tab }> => {
        // As the engine opens an attempt (`BidiSurface.openUserContext`): its own user context, the engine's preload scripts, one sized tab.
        const { userContext } = await connection.send('browser.createUserContext', {});
        await installPreloadScripts(connection, userContext);
        const { context } = await connection.send('browsingContext.create', { type: 'tab', userContext });
        await connection.send('browsingContext.setViewport', { context, viewport: { ...VIEWPORT } });
        const tab = new Tab(listened, context);
        await tab.mouse.move(0, 0);
        return { context, tab };
      };
      const { context, tab } = await setUp().catch(async (cause: unknown) => {
        await launched.close();
        throw cause;
      });
      let nextId = 1;
      const readContext: ReadContext = {
        testIdAttribute: TEST_ID_ATTRIBUTE,
        site,
        base64Transfer: prefersBase64Transfer(browser),
        reserveIds: (count) => {
          const first = nextId;
          nextId += count;
          return first;
        },
      };
      return {
        async read(url) {
          await connection.send('browsingContext.navigate', { context, url, wait: 'complete' });
          documents = [];
          const snapshot = await observeTab(tab, readContext, Date.now() + READ_TIMEOUT_MS);
          return { documents, tree: snapshot.root };
        },
        async locate(url, expressions) {
          await connection.send('browsingContext.navigate', { context, url, wait: 'complete' });
          const located = [];
          // Matches `BidiSurface.locate` without its dialog check or timeout budget.
          for (const expression of expressions) {
            located.push((await locateInTab(tab, readContext, expression, Date.now() + READ_TIMEOUT_MS)).nodes);
            documents = [];
          }

          return located;
        },
        close: () => launched.close(),
      };
    },
  };
}
