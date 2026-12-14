/** Compiled semantic readers belong to a single Playwright frame's execution context. */

import type { Frame, JSHandle, Page } from 'playwright-core';
import { EngineError } from '@e2e-dev/core/engine';
import { readDocumentSemanticsFunction } from '@e2e-dev/dom';
import type { CaptureScope } from './capture-scope.ts';
import { isNavigationRace, message } from './support.ts';

type Reader = typeof readDocumentSemanticsFunction;

const readerSource = `(${readDocumentSemanticsFunction})`;

interface PageReaders {
  readonly handles: Map<Frame, JSHandle<Reader>>;
  ended?: 'crashed' | 'closed';
}

const pageReaders = new WeakMap<Page, PageReaders>();

/** Releases the reader even when Playwright has already destroyed its context. */
function forgetReader(handles: PageReaders['handles'], frame: Frame): void {
  const handle = handles.get(frame);
  handles.delete(frame);
  if (handle !== undefined) void handle.dispose().catch(() => undefined);
}

/** One set of lifecycle listeners per page, shared by all its frames. */
function readersFor(page: Page): PageReaders {
  const existing = pageReaders.get(page);
  if (existing !== undefined) return existing;
  const state: PageReaders = { handles: new Map() };
  const detach = (frame: Frame): void => forgetReader(state.handles, frame);
  const clear = (reason: NonNullable<PageReaders['ended']>): void => {
    state.ended ??= reason;
    for (const frame of state.handles.keys()) detach(frame);
  };
  const crash = (): void => clear('crashed');
  page.once('crash', crash);
  page.on('framedetached', detach);
  page.once('close', () => {
    clear('closed');
    page.off('framedetached', detach);
    page.off('crash', crash);
  });
  pageReaders.set(page, state);
  return state;
}

/** Keeps a failed page distinct from a frame that can be read again. */
export function checkReaderPage(page: Page, cause?: unknown): void {
  const ended = pageReaders.get(page)?.ended;
  if (ended === 'crashed') throw new EngineError('ENGINE_FAILURE', 'Target crashed', { retryable: false, cause });
  if (ended === 'closed' || page.isClosed()) {
    throw new EngineError('ENGINE_FAILURE', 'Target page, context or browser has been closed', { retryable: false, cause });
  }
}

/** Asks the normal observation retry to read the new document. */
function staleReader(cause?: unknown): EngineError {
  return new EngineError('NODE_STALE', 'observation lost its document reader', { retryable: true, cause });
}

/** A detached frame stays detached even when another document takes its place. */
function checkReaderTarget(page: Page, frame: Frame, cause?: unknown): void {
  checkReaderPage(page, cause);
  if (frame.isDetached()) throw staleReader(cause);
}

/** Runs a fresh read. Compilation that outlasts its capture never enters the cache. */
export async function readDocument(scope: CaptureScope, host: Page | Frame, options: Parameters<Reader>[0]): Promise<JSHandle<ReturnType<Reader>>> {
  const frame = 'mainFrame' in host ? host.mainFrame() : host;
  const page = 'mainFrame' in host ? host : frame.page();
  checkReaderTarget(page, frame);
  const { handles } = readersFor(page);
  for (let attempt = 0; ; attempt += 1) {
    let reader = handles.get(frame);
    try {
      if (reader === undefined) {
        const compiled = await scope.read(() => host.evaluateHandle<Reader>(readerSource), (handle) => scope.own(handle));
        checkReaderTarget(page, frame);
        // Another capture may have cached its reader while this one compiled.
        reader = handles.get(frame) ?? compiled;
        if (reader === compiled) {
          handles.set(frame, reader);
          scope.release(reader);
        }
      }
      return await reader.evaluateHandle((read, readOptions) => read(readOptions), options);
    } catch (cause) {
      checkReaderTarget(page, frame, cause);
      if (!isNavigationRace(cause) && !/JSHandle is disposed!|object has been collected to prevent unbounded heap growth/.test(message(cause))) throw cause;
      // Same-document navigations keep the reader alive. Replace it only when
      // the handle itself fails, leaving any newer reader another capture installed.
      if (reader !== undefined && handles.get(frame) === reader) forgetReader(handles, frame);
      if (reader === undefined || attempt > 0) throw staleReader(cause);
      scope.check();
    }
  }
}
