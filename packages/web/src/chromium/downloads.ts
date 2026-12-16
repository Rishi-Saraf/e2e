/**
 * Context-scoped download capture over CDP `Browser.setDownloadBehavior`
 * (`allowAndName` + `eventsEnabled: true`), backing `context.waitForDownload`
 * and `context.waitForDownloads`.
 */

import { openAsBlob } from 'node:fs';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { raceAbort, TestError, waitDeadline, withTimeout, type EngineCall, type EngineEvent } from '@e2e-dev/core/engine';
import type { DownloadedFile } from '../browser.ts';
import { callTimedOut } from '../operation-budget.ts';
import { sanitizeFilename } from '../support.ts';
import type { CdpConnection } from './cdp/connection.ts';

interface PendingDownload {
  readonly guid: string;
  readonly suggestedFilename: string;
  readonly done: Promise<string>;
  resolveDone: (filePath: string) => void;
  rejectDone: (err: Error) => void;
}

/** Tracks browser downloads for one isolated `browserContextId`. */
export class CdpDownloadManager {
  private readonly rawDir: string;
  private readonly inFlight = new Map<string, PendingDownload>();
  private readonly listeners = new Set<(download: PendingDownload) => void>();
  private unsubs: (() => void)[] = [];

  constructor(
    private readonly connection: CdpConnection,
    private readonly browserContextId: string,
    private readonly handleDir: string,
    private readonly emit: (event: EngineEvent) => void,
    private readonly ownsFrame: (frameId: string) => boolean,
  ) {
    this.rawDir = path.join(handleDir, 'cdp-downloads');
  }

  /** Enables CDP download events and routes downloaded files into this handle's temp folder. */
  async start(): Promise<void> {
    await mkdir(this.rawDir, { recursive: true });
    this.unsubs.push(
      this.connection.root.on('Browser.downloadWillBegin', (event) => {
        if (!this.ownsFrame(event.frameId)) return;
        let resolveDone!: (filePath: string) => void;
        let rejectDone!: (err: Error) => void;
        const done = new Promise<string>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        done.catch(() => undefined);
        const item: PendingDownload = {
          guid: event.guid,
          suggestedFilename: event.suggestedFilename || 'download',
          done,
          resolveDone,
          rejectDone,
        };
        this.inFlight.set(event.guid, item);
        for (const listener of Array.from(this.listeners)) listener(item);
      }),
    );
    this.unsubs.push(
      this.connection.root.on('Browser.downloadProgress', (event) => {
        const item = this.inFlight.get(event.guid);
        if (item === undefined) return;
        if (event.state === 'completed') {
          this.inFlight.delete(event.guid);
          item.resolveDone(path.join(this.rawDir, event.guid));
        } else if (event.state === 'canceled') {
          this.inFlight.delete(event.guid);
          item.rejectDone(new TestError('ACTION_FAILED', `download "${item.suggestedFilename}" was canceled`));
        }
      }),
    );
    await this.connection.root.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: this.rawDir,
      browserContextId: this.browserContextId,
      eventsEnabled: true,
    });
  }

  /** Runs `trigger` and waits for `count` downloads to complete, emitting `download` events. */
  async collect(
    call: EngineCall,
    trigger: () => Promise<void>,
    count: number,
    api: 'context.waitForDownload' | 'context.waitForDownloads',
  ): Promise<DownloadedFile[]> {
    const deadline = waitDeadline(call.timeoutMs);
    const waitMs = Math.round(deadline.remaining());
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

    let allStarted!: () => void;
    const received = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const onStart = (download: PendingDownload): void => {
      if (started.length === count) return;
      started.push(download);
      if (started.length === count) allStarted();
    };
    this.listeners.add(onStart);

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
          await raceAbort(received, call.signal, 'download');
          const outDir = await mkdtemp(path.join(this.handleDir, 'download-'));
          const copyDir = await mkdtemp(path.join(this.handleDir, 'download-report-'));
          const files: DownloadedFile[] = [];
          const blobs: Blob[] = [];
          for (const [index, item] of started.entries()) {
            const rawPath = await raceAbort(item.done, call.signal, 'download');
            const dest = path.join(outDir, `${String(index + 1)}-${sanitizeFilename(item.suggestedFilename)}`);
            await copyFile(rawPath, dest);
            const copy = path.join(copyDir, path.basename(dest) || String(index + 1));
            await copyFile(dest, copy);
            blobs.push(await openAsBlob(copy));
            files.push({ path: dest, suggestedFilename: item.suggestedFilename });
          }
          if (call.signal.aborted) throw timedOut();
          for (const [index, file] of files.entries()) {
            this.emit({ type: 'download', data: blobs[index]!, suggestedFilename: file.suggestedFilename });
          }
          return files;
        })(),
        deadline.remaining(),
        timedOut,
      );
    } catch (cause) {
      if (triggerFailure !== undefined && Object.is(cause, triggerFailure.cause)) throw cause;
      throw callTimedOut(call) ? timedOut() : cause;
    } finally {
      this.listeners.delete(onStart);
    }
  }

  /** Stops listening for download events. */
  dispose(): void {
    for (const off of this.unsubs) off();
    this.unsubs = [];
    this.listeners.clear();
    this.inFlight.clear();
  }
}
