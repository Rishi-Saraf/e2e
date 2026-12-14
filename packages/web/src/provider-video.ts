/**
 * The attempt's video as its browser provider records it: one recording of
 * the browser for the whole attempt, whichever pages open and close in it,
 * ended by `stopProviderRecording` into the attempt's one segment, a file in
 * the handle's own video directory or a link.
 */

import { randomUUID } from 'node:crypto';
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { callAborted, EngineError, type VideoSegment } from '@e2e-dev/core/engine';
import { stopProviderRecording } from './provider-recording.ts';
import type { LeaseRecording } from './provider.ts';
import type { AttemptVideo } from './video.ts';

/** How long a recording that started after its attempt gave up gets to stop. */
const LATE_STOP_MS = 10_000;

export class ProviderVideo implements AttemptVideo {
  /** The recording covers the browser, so no page starts a segment of its own. */
  readonly isArmed = false;
  private started: LeaseRecording | undefined;
  /** The stop in flight, shared: a close that retries while a timed-out stop is still running waits for it instead of stopping twice. */
  private stopping: Promise<readonly VideoSegment[]> | undefined;
  /** Set by `abandon`, as the handle closes: a start that lands after it is never kept. */
  private abandoned = false;

  constructor(
    private readonly record: (signal: AbortSignal) => Promise<LeaseRecording>,
    private readonly dir: string,
  ) {}

  /**
   * Starts the provider's recording. One that arrives once `signal` aborted
   * (a start that outlived its budget) or the handle closed is stopped at
   * once and never kept, and never replaces the handle of a recording
   * started after it.
   */
  async arm(_page: Page, signal: AbortSignal): Promise<void> {
    const started = await this.record(signal);
    if (!signal.aborted && !this.abandoned) {
      this.started = started;
      return;
    }
    await this.discard(started);
    throw signal.aborted ? callAborted(signal, 'video') : new EngineError('INVALID_STATE', 'the video started after its handle closed', { retryable: false });
  }

  /** Pages come and go under one recording of the browser. */
  async pageOpened(): Promise<void> {}

  /** Pages come and go under one recording of the browser. */
  async pageClosing(): Promise<void> {}

  /** Pages come and go under one recording of the browser. */
  async pageClosed(): Promise<void> {}

  /**
   * Stops the recording as the attempt's one segment; nothing when none was
   * started. A stop that failed keeps the recording, so the attempt's close
   * tries once more instead of leaving it running on a browser later
   * attempts share.
   */
  stop(signal: AbortSignal): Promise<readonly VideoSegment[]> {
    const started = this.started;
    if (started === undefined) return Promise.resolve([]);
    this.stopping ??= this.stopLease(started, this.recordingDir(), signal).then(
      (segment) => {
        if (this.started === started) this.started = undefined;
        return [segment];
      },
    ).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  /**
   * Stops a recording the attempt never collected, best effort: the attempt
   * keeps nothing of it. A stop that fails keeps the handle, so the recording
   * is never marked stopped while it may still run.
   */
  async abandon(signal: AbortSignal): Promise<void> {
    this.abandoned = true;
    await this.stop(signal).catch(() => undefined);
  }

  /**
   * Stops a recording nobody collects and removes what its stop wrote. Once
   * the handle closed its directory may be gone, and the stop made it again:
   * it goes too, unless the handle still keeps something in it.
   */
  private async discard(started: LeaseRecording): Promise<void> {
    const dir = this.recordingDir();
    await this.stopLease(started, dir, AbortSignal.timeout(LATE_STOP_MS)).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (this.abandoned) await rmdir(this.dir).catch(() => undefined);
  }

  /**
   * Ends one of the provider's recordings as a segment of the attempt, in
   * `dir`, a directory of its own under the handle's (`recordingDir`),
   * removed with the handle: a provider names every file alike, and a later
   * recording on the handle must not overwrite the file an earlier
   * segment's `Blob` reads.
   */
  private stopLease(started: LeaseRecording, dir: string, signal: AbortSignal): Promise<VideoSegment> {
    return stopProviderRecording(started.recording, {
      dir,
      provider: started.provider,
      leaseId: started.leaseId,
      signal,
    });
  }

  private recordingDir(): string {
    return path.join(this.dir, randomUUID().slice(0, 8));
  }
}
