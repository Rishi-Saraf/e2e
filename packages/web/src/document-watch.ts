/** Watching a page for the documents it replaces while a capture or a page call reads one. */

import type { EventEmitter } from 'node:events';
import type { Frame, Page } from 'playwright-core';

/**
 * How long a screenshot or a page call waits for the navigation event after Playwright has
 * already reported the document's context destroyed. The event is the commit
 * that destroyed the context, queued behind the capture's rejection.
 */
export const NAVIGATION_EVENT_GRACE_MS = 250;

/**
 * Playwright 1.65 emits the frame's navigation details immediately before
 * the public framenavigated event drops them. Only skip a confirmed history
 * update. Without the internal emitter every navigation invalidates the masks.
 */
function watchHistory(frame: Frame, sameDocument: Set<Frame>): () => void {
  const events = Reflect.get(frame, '_eventEmitter') as EventEmitter | undefined;
  const navigated = (event: { newDocument?: unknown; error?: string }): void => {
    if (event.newDocument === undefined && event.error === undefined) sameDocument.add(frame);
    else sameDocument.delete(frame);
  };
  events?.on('navigated', navigated);
  return () => events?.off('navigated', navigated);
}

/**
 * Watches the main frame or every frame for navigation and detachment.
 * Screenshot masks also depend on frame attachments, but history updates
 * leave the same documents in place.
 */
export function watchDocuments(page: Page, frames: 'main' | 'every' | 'tree' = 'every'): {
  readonly replaced: () => boolean;
  readonly stop: () => void;
  /** Resolves when a document has been replaced, or after `timeoutMs` if none was. */
  readonly whenReplaced: (timeoutMs: number) => Promise<void>;
} {
  let replaced = false;
  let notify: (() => void) | undefined;
  const mark = (frame: Frame): void => {
    if (frames === 'main' && frame !== page.mainFrame()) return;
    replaced = true;
    notify?.();
  };
  const sameDocument = new Set<Frame>();
  const stopHistory = frames === 'tree' ? page.frames().map((frame) => watchHistory(frame, sameDocument)) : [];
  const navigated = (frame: Frame): void => {
    if (!sameDocument.delete(frame)) mark(frame);
  };
  if (frames === 'tree') page.on('frameattached', mark);
  page.on('framenavigated', navigated);
  page.on('framedetached', mark);
  return {
    replaced: () => replaced,
    whenReplaced: (timeoutMs) => {
      if (replaced || timeoutMs <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(done, timeoutMs);
        notify = done;
        function done(): void {
          clearTimeout(timer);
          notify = undefined;
          resolve();
        }
      });
    },
    stop: () => {
      if (frames === 'tree') page.off('frameattached', mark);
      for (const stop of stopHistory) stop();
      page.off('framenavigated', navigated);
      page.off('framedetached', mark);
    },
  };
}
