/**
 * Downloads from a browser on another machine. Playwright asks a CDP-attached
 * browser to save each file under a directory of the runner's, which a
 * remote browser does not have, so the download is canceled. A provider
 * that serves downloads names a directory on the browser's own disk; the
 * browser saves there, and the provider reads each finished file back.
 * Wherever the browser runs, a download is heard on the context
 * (`onDownloads`): the tab that starts one need not be the active one.
 */

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser, BrowserContext, CDPSession, Download, Page } from 'playwright-core';
import { EngineError, TestError } from '@e2e-dev/core/engine';
import type { LeaseDownloads } from './provider.ts';
import { invalidState, message } from './support.ts';
import { NO_PAGE_OPEN } from './tab-target.ts';

/** Distinguish a trigger that stalled from downloads that never started or never finished. */
export function downloadTimeout(api: string, waitMs: number, triggerMs: number | undefined, started: number, count: number): TestError {
  if (triggerMs === undefined) return new TestError('ACTION_FAILED', `${api} exceeded its timeout of ${waitMs}ms`);
  if (started < count) {
    const progress = count === 1 ? 'no download' : `${started} of ${count} downloads`;
    return new TestError('ACTION_FAILED', `${progress} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`);
  }
  const subject = count === 1 ? 'the download' : `${count} downloads`;
  return new TestError('ACTION_FAILED', `${subject} did not finish within ${waitMs}ms`);
}

/** One browser-level CDP session per connection: a download behavior lives as long as the session that set it. */
const browserSessions = new WeakMap<Browser, Promise<CDPSession>>();

/**
 * Has the browser behind `context` save the downloads of every tab of it
 * under `dir` on its own disk, each file named by its download id, with the
 * download events Playwright's waiter reads left on. The browser names the
 * context to one of its pages only, so one has to be open.
 */
export async function saveDownloadsTo(context: BrowserContext, dir: string, signal?: AbortSignal): Promise<void> {
  const browser = context.browser();
  if (browser === null) throw invalidState('the context has no browser to set a download directory on');
  const page = context.pages().find((each) => !each.isClosed());
  if (page === undefined) throw invalidState(NO_PAGE_OPEN);
  const pageSession = await context.newCDPSession(page);
  let browserContextId: string | undefined;
  try {
    ({ targetInfo: { browserContextId } } = await pageSession.send('Target.getTargetInfo'));
  } finally {
    await pageSession.detach().catch(() => undefined);
  }
  let session = browserSessions.get(browser);
  if (session === undefined) {
    session = browser.newBrowserCDPSession();
    browserSessions.set(browser, session);
    session.catch(() => browserSessions.delete(browser));
  }
  const browserSession = await session;
  signal?.throwIfAborted();
  await browserSession.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: dir,
    eventsEnabled: true,
    ...(browserContextId === undefined ? {} : { browserContextId }),
  });
}

/**
 * Hears the downloads of every tab of a context, the ones that open later
 * too, until what it returns is called. Playwright tells a download to its
 * page only, and the trigger's tab need not be the active one.
 */
export function onDownloads(context: BrowserContext, listener: (download: Download) => void): () => void {
  const watched = new Set<Page>();
  const watch = (page: Page): void => {
    watched.add(page);
    page.on('download', listener);
  };
  for (const page of context.pages()) watch(page);
  context.on('page', watch);
  return () => {
    context.off('page', watch);
    for (const page of watched) page.off('download', listener);
  };
}

/**
 * Copies a finished download off the browser's disk to `file` through the
 * provider: it lies under `dir`, named by its download id, as
 * `saveDownloadsTo` had the browser name it. A download that failed or was
 * canceled fails with the browser's reason.
 */
export async function saveFromBrowser(download: Download, downloads: LeaseDownloads, file: string, signal: AbortSignal): Promise<void> {
  const failure = await download.failure();
  if (failure !== null) throw new EngineError('ENGINE_FAILURE', `download failed: ${failure}`, { retryable: false });
  // Playwright names its own record of the file by the same download id.
  const saved = path.posix.join(downloads.dir, path.basename(await download.path()));
  await writeFile(file, await downloads.read(saved, signal, download.suggestedFilename()));
}

/**
 * Saves a download Playwright received for the runner to `file`. When the
 * file may have stayed on another machine, `unserved` says why, and a failed
 * save names it.
 */
export async function saveLocally(download: Download, file: string, unserved: string | undefined): Promise<void> {
  try {
    await download.saveAs(file);
  } catch (cause) {
    if (unserved === undefined) throw cause;
    throw new EngineError('ENGINE_FAILURE', `download failed: ${message(cause)}; ${unserved}`, { retryable: false, cause });
  }
}
