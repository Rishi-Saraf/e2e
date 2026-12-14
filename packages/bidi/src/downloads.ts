/**
 * Downloads (`context.waitForDownload` and `context.waitForDownloads`) over
 * WebDriver BiDi's `browser.setDownloadBehavior`, `browsingContext.downloadWillBegin`,
 * and `browsingContext.downloadEnd` events.
 */

import { openAsBlob } from 'node:fs';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import {
  ConfigurationError,
  EngineError,
  raceAbort,
  TestError,
  waitDeadline,
  withTimeout,
  type EngineCall,
} from '@e2e-dev/core/engine';
import type { BidiConnection, BidiEventParams } from './protocol/connection.ts';

/** A saved download as `waitForDownload` and `waitForDownloads` return it. */
export interface DownloadedFile {
  readonly path: string;
  readonly suggestedFilename: string;
}

/** One active download started by the browser in this context. */
interface PendingDownload {
  readonly id: string;
  readonly context: string;
  readonly url: string;
  readonly suggestedFilename: string;
  readonly finished: Promise<{ readonly status: 'complete'; readonly filepath: string } | { readonly status: 'canceled' }>;
  resolveEnd: (result: { readonly status: 'complete'; readonly filepath: string } | { readonly status: 'canceled' }) => void;
}

/** Sanitizes a suggested filename for use as a file path component. */
function sanitizeFilename(name: string): string {
  // oxlint-disable-next-line no-control-regex -- strips control chars from untrusted filenames
  const base = path.basename(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return base === '' || base === '.' || base === '..' ? 'download' : base;
}

/**
 * Tracks downloads for one `BidiSurface`. Configures a per-context download
 * directory via `browser.setDownloadBehavior`, correlates `downloadWillBegin`
 * and `downloadEnd` events, and detects when a navigation turned into a download.
 */
export class DownloadTracker {
  private readonly pending = new Map<string, PendingDownload>();
  private readonly listeners = new Set<(download: PendingDownload) => void>();
  /** Recent download-begin timestamps per browsing context, used to detect navigations that turned into downloads. */
  private readonly recentByContext = new Map<string, { readonly url: string; readonly at: number }>();
  private behaviorError: string | undefined;

  /** Configures `browser.setDownloadBehavior` on `userContext` to save files under `destinationFolder`. */
  async configureUserContext(connection: BidiConnection, userContext: string, destinationFolder: string): Promise<void> {
    this.behaviorError = undefined;
    await mkdir(destinationFolder, { recursive: true });
    try {
      await connection.send('browser.setDownloadBehavior', {
        downloadBehavior: { type: 'allowed', destinationFolder },
        userContexts: [userContext],
      });
    } catch (cause) {
      this.behaviorError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  /** Handles `browsingContext.downloadWillBegin`. */
  onDownloadWillBegin(event: BidiEventParams<'browsingContext.downloadWillBegin'>): void {
    this.recentByContext.set(event.context, { url: event.url, at: Date.now() });
    let resolveEnd!: PendingDownload['resolveEnd'];
    const finished = new Promise<{ readonly status: 'complete'; readonly filepath: string } | { readonly status: 'canceled' }>((resolve) => {
      resolveEnd = resolve;
    });
    const entry: PendingDownload = {
      id: event.download,
      context: event.context,
      url: event.url,
      suggestedFilename: event.suggestedFilename,
      finished,
      resolveEnd,
    };
    this.pending.set(event.download, entry);
    for (const listener of this.listeners) listener(entry);
  }

  /** Handles `browsingContext.downloadEnd`. */
  onDownloadEnd(event: BidiEventParams<'browsingContext.downloadEnd'>): void {
    const entry = this.pending.get(event.download);
    if (entry === undefined) return;
    this.pending.delete(event.download);
    if (event.status === 'complete' && event.filepath !== null && event.filepath !== '') {
      entry.resolveEnd({ status: 'complete', filepath: event.filepath });
    } else {
      entry.resolveEnd({ status: 'canceled' });
    }
  }

  /**
   * Checks whether `context` started a download for `navigationUrl`, waiting
   * briefly (`waitMs`) when `browsingContext.navigate` rejects with
   * `net::ERR_ABORTED` slightly before `downloadWillBegin` arrives.
   */
  async waitForNavigationDownload(context: string, navigationUrl: string, waitMs = 150): Promise<boolean> {
    if (this.consumeNavigationDownload(context, navigationUrl)) return true;
    const matches = (url: string): boolean => {
      if (url === navigationUrl) return true;
      try {
        return new URL(url).pathname === new URL(navigationUrl).pathname;
      } catch {
        return true;
      }
    };
    return await new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const onBegin = (download: PendingDownload): void => {
        if (download.context !== context || !matches(download.url)) return;
        clearTimeout(timer);
        this.listeners.delete(onBegin);
        this.recentByContext.delete(context);
        resolve(true);
      };
      timer = setTimeout(() => {
        this.listeners.delete(onBegin);
        resolve(this.consumeNavigationDownload(context, navigationUrl));
      }, waitMs);
      this.listeners.add(onBegin);
    });
  }
  consumeNavigationDownload(context: string, navigationUrl: string): boolean {
    const recent = this.recentByContext.get(context);
    if (recent === undefined || Date.now() - recent.at > 2_000) return false;
    this.recentByContext.delete(context);
    // Avoid misattributing an unrelated network failure when a different page URL triggered a background download.
    if (recent.url === navigationUrl) return true;
    try {
      return new URL(recent.url).pathname === new URL(navigationUrl).pathname;
    } catch {
      return true;
    }
  }

  /**
   * Runs `trigger` once and waits for `count` downloads to begin and complete,
   * copying each into `workDir` and emitting `download` artifacts through `emitDownload`.
   */
  async collect(
    workDir: string,
    call: EngineCall,
    trigger: () => Promise<void>,
    count: number,
    api: 'context.waitForDownload' | 'context.waitForDownloads',
    emitDownload: (data: Blob, suggestedFilename: string) => void,
  ): Promise<DownloadedFile[]> {
    if (this.behaviorError !== undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}: this browser refused to configure downloads: ${this.behaviorError}`);
    }
    const deadline = waitDeadline(call.timeoutMs);
    const waitMs = Math.round(deadline.remaining());
    const scope = new AbortController();
    const signal = AbortSignal.any([call.signal, scope.signal]);
    const started: PendingDownload[] = [];
    let triggerFailure: { cause: unknown } | undefined;
    let triggerMs: number | undefined;
    const timedOut = (): TestError =>
      new TestError(
        'ACTION_FAILED',
        triggerMs === undefined
          ? `${api} exceeded its timeout of ${waitMs}ms`
          : started.length < count
            ? `${count === 1 ? 'no download' : `${started.length} of ${count} downloads`} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`
            : `${count === 1 ? 'the download' : `${count} downloads`} did not finish within ${waitMs}ms`,
      );
    const requireOpen = (): void => {
      if (scope.signal.aborted || deadline.expired()) throw timedOut();
    };

    let allStarted!: () => void;
    const received = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const onBegin = (download: PendingDownload): void => {
      if (scope.signal.aborted || started.length >= count) return;
      started.push(download);
      if (started.length === count) allStarted();
    };
    this.listeners.add(onBegin);

    try {
      return await withTimeout(
        (async () => {
          const triggerStart = Date.now();
          try {
            await trigger();
          } catch (cause) {
            triggerFailure = { cause };
            throw cause;
          }
          triggerMs = Date.now() - triggerStart;
          await raceAbort(received, signal, 'download');
          const results = await raceAbort(Promise.all(started.map((entry) => entry.finished)), signal, 'download');
          requireOpen();
          await mkdir(workDir, { recursive: true });
          const dir = await mkdtemp(path.join(workDir, 'download-'));
          const files: DownloadedFile[] = [];
          for (let index = 0; index < started.length; index += 1) {
            const entry = started[index]!;
            const end = results[index]!;
            if (end.status !== 'complete') {
              throw new EngineError('ENGINE_FAILURE', `${api}: download "${entry.suggestedFilename}" was canceled`, { retryable: false });
            }
            const dest = path.join(dir, `${String(index + 1)}-${sanitizeFilename(entry.suggestedFilename)}`);
            await copyFile(end.filepath, dest);
            files.push({ path: dest, suggestedFilename: entry.suggestedFilename });
          }
          const copies = await mkdtemp(path.join(workDir, 'download-report-'));
          const opened: Blob[] = [];
          for (let index = 0; index < files.length; index += 1) {
            requireOpen();
            const saved = files[index]!.path;
            const copy = path.join(copies, path.basename(saved) || String(index + 1));
            await copyFile(saved, copy);
            opened.push(await openAsBlob(copy));
          }
          requireOpen();
          for (let index = 0; index < files.length; index += 1) {
            emitDownload(opened[index]!, files[index]!.suggestedFilename);
          }
          return files;
        })(),
        deadline.remaining(),
        timedOut,
      );
    } catch (cause) {
      if (triggerFailure !== undefined && Object.is(cause, triggerFailure.cause)) throw cause;
      throw cause;
    } finally {
      scope.abort();
      this.listeners.delete(onBegin);
    }
  }

  /** Cancels any pending download waiters when the context closes. */
  dispose(): void {
    this.listeners.clear();
    for (const entry of this.pending.values()) entry.resolveEnd({ status: 'canceled' });
    this.pending.clear();
    this.recentByContext.clear();
  }
}
