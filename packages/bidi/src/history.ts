/**
 * A move through a tab's history, and the wait for the entry it went to.
 * The browser can answer the command while the document being left still
 * says `complete`, so that document is marked first: the traversal happened
 * once a document without the mark shows, or a `popstate` in the marked one
 * says it moved to an entry of its own, which can have the same URL.
 */

import { randomUUID } from 'node:crypto';
import { EngineError, pollCondition, withTimeout } from '@e2e-dev/core/engine';
import { answerWithin, type Budget } from './budget.ts';
import { notActionable } from './errors.ts';
import type { BidiConnection } from './protocol/connection.ts';
import type { Tab } from './tab.ts';

/** The sandbox a history traversal marks the document it leaves in, where the page does not see the mark. */
const TRAVERSAL_SANDBOX = 'e2e-traversal';
/** Marks the document a traversal leaves: another document has no mark, and a traversal inside this one replaces it. */
const MARK_DOCUMENT = "(mark) => { globalThis.e2eTraversal = mark; addEventListener('popstate', () => { globalThis.e2eTraversal = 'popped'; }, { once: true }); }";
/** `here` while the marked document shows the entry it was marked on, else the readiness of the document that shows. */
const TRAVERSAL_STATE = "(mark) => (globalThis.e2eTraversal === mark ? 'here' : document.readyState)";

/**
 * Moves the tab `delta` entries through its history and waits until it
 * shows the entry it went to, loaded. Every read is bounded by the budget,
 * so a reply that never comes holds the tab no longer than the operation.
 * `connection` is asked for each command, so a browser that went away says so.
 */
export async function traverseHistory(connection: () => BidiConnection, tab: Tab, delta: number, budget: Budget): Promise<void> {
  const mark = randomUUID();
  const inSandbox = (functionDeclaration: string): Promise<string | undefined> =>
    connection()
      .send('script.callFunction', {
        functionDeclaration,
        target: { context: tab.context, sandbox: TRAVERSAL_SANDBOX },
        arguments: [{ type: 'string', value: mark }],
        awaitPromise: false,
        resultOwnership: 'none',
      })
      .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : undefined));
  await withTimeout(inSandbox(MARK_DOCUMENT), Math.max(1, budget.waits.remaining()), () => new EngineError('OPERATION_TIMEOUT', 'the tab did not answer before its history was traversed', { retryable: false }));
  await budget.send(() => connection().send('browsingContext.traverseHistory', { context: tab.context, delta })).catch((cause: unknown) => {
    if (cause instanceof Error && /no such history entry/i.test(cause.message)) throw notActionable(`the tab has no page to go ${delta < 0 ? 'back' : 'forward'} to`);
    throw cause;
  });
  await pollCondition({
    deadline: budget.waits,
    signal: budget.call.signal,
    negated: false,
    evaluate: async () => (await answerWithin(inSandbox(TRAVERSAL_STATE), budget.waits.remaining())) === 'complete',
    onTimeout: () => new EngineError('OPERATION_TIMEOUT', `the tab did not show its ${delta < 0 ? 'previous' : 'next'} page in time`, { retryable: false }),
  });
}
