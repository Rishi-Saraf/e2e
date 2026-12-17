/**
 * Page code the page's own navigation can cut off. A read that changes
 * nothing is read again on the new document; work that may have changed
 * something lets the new document load and then throws its failure. Both
 * decide the same way whether the page replaced the document under them.
 */

import type { Page } from 'playwright-core';
import { Deadline, EngineError, sleep, type EngineCall } from '@e2e-dev/core/engine';
import { NAVIGATION_EVENT_GRACE_MS, watchDocuments } from './document-watch.ts';
import { isClassified, isNavigationRace, isPwTimeout } from './support.ts';

/** Give frames mounting in quick succession time to settle before rebuilding the masks. */
const FRAME_SETTLE_MS = 50;

/**
 * Runs page code that may send the page to another document. When it fails
 * because the page replaced its document under it, the new document is left
 * to load before the failure is thrown, so the step after it does not race
 * that navigation. The failure itself is thrown unchanged.
 */
export async function throughNavigation<T>(page: Page, operation: EngineCall, work: () => Promise<T>): Promise<T> {
  const deadline = new Deadline(operation.timeoutMs);
  const documents = watchDocuments(page);
  try {
    return await work();
  } catch (cause) {
    if (await replacedUnder(documents, cause, operation, deadline)) await untilLoaded(page, deadline);
    throw cause;
  } finally {
    documents.stop();
  }
}

/**
 * Runs a read of `page` that changes nothing, and reads again when the page
 * replaced the document it read: a page can leave its document from a timer
 * or a tool that answered first, and the read would otherwise fail on the
 * document being torn down. With `waitForMainFrameLoad`, only a new document
 * in the main frame counts, and it loads before the next read, within the
 * operation's deadline: a frame inside the page detaches before the main
 * frame commits, while the old document still reports itself loaded. A read
 * that ends before the navigation commits reads the old document. A
 * classified failure is the page's answer and is thrown unchanged.
 * With `requireStableFrames`, even a successful read is discarded if a frame
 * attached, detached or replaced its document, including a same-URL reload.
 */
export async function readThroughNavigation<T>(
  page: Page,
  operation: EngineCall,
  label: string,
  read: (deadline: Deadline) => Promise<T>,
  options: { readonly waitForMainFrameLoad?: boolean; readonly requireStableFrames?: boolean } = {},
): Promise<T> {
  const deadline = new Deadline(operation.timeoutMs);
  const frames = options.requireStableFrames === true ? 'tree' : options.waitForMainFrameLoad === true ? 'main' : 'every';
  for (;;) {
    const documents = watchDocuments(page, frames);
    try {
      const result = await read(deadline);
      if (frames !== 'tree' || !documents.replaced()) return result;
      throw new Error(`${label}: frames changed during capture`);
    } catch (cause) {
      if (!(await replacedUnder(documents, cause, operation, deadline))) throw cause;
      const load = options.waitForMainFrameLoad === true ? await untilLoaded(page, deadline) : undefined;
      if (frames === 'tree' && !deadline.expired()) {
        // Leave room for another capture even on a short fallback budget.
        await sleep(Math.min(FRAME_SETTLE_MS, Math.ceil(deadline.remaining() / 2)), operation.signal);
      }
      if (operation.signal.aborted) throw cause;
      if (load === 'timed-out' || deadline.expired()) {
        const reason = frames === 'tree' ? 'frames kept changing' : 'the page replaced its document';
        throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms while ${reason}`, { retryable: false, cause });
      }
    } finally {
      documents.stop();
    }
  }
}

/** Playwright can time out just before the deadline clock expires. Other failures are left to the next read or step. */
async function untilLoaded(page: Page, deadline: Deadline): Promise<'loaded' | 'timed-out' | 'failed'> {
  try {
    await page.waitForLoadState('load', { timeout: Math.max(1, deadline.remaining()) });
    return 'loaded';
  } catch (cause) {
    return isPwTimeout(cause) ? 'timed-out' : 'failed';
  }
}

/**
 * Whether `cause` came from the page replacing its document while `documents`
 * watched it: a frame committed a new document or detached. The commit's
 * event can arrive after the rejection, so a failure that reads like a
 * navigation race waits a short grace for it. A classified failure is the
 * page's answer, and a timeout, or a failure of an aborted operation, never
 * counts.
 */
async function replacedUnder(documents: ReturnType<typeof watchDocuments>, cause: unknown, operation: EngineCall, deadline: Deadline): Promise<boolean> {
  if (isClassified(cause) || isPwTimeout(cause) || operation.signal.aborted) return false;
  if (!documents.replaced() && isNavigationRace(cause)) await documents.whenReplaced(Math.min(NAVIGATION_EVENT_GRACE_MS, deadline.remaining()));
  return documents.replaced();
}
