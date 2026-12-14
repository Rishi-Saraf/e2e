/**
 * Video recording for `bidi()`: captures JPEG frames from whichever tab is
 * currently shown (via Chromium's CDP `Page.startScreencast` when available,
 * or BiDi `browsingContext.captureScreenshot` on Firefox) and encodes them
 * into a VP9 `.webm` file with ffmpeg.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openAsBlob, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError, type VideoSegment, type ViewportSize } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import type { BrowserName } from './install/index.ts';
import type { BidiScreencastOptions } from './options.ts';
import type { Tab } from './tab.ts';

const FPS = 25;
const DEFAULT_JPEG_QUALITY = 80;
const FIREFOX_FRAME_INTERVAL_MS = 100;
const FRAME_GRACE_MS = 1_000;
const CLOSE_TIMEOUT_MS = 10_000;
const STDERR_TAIL = 2_000;
const LAST_SCREEN_MS = 2_000;
const SWITCH_WAIT_MS = 2_000;
const STOP_SCREENCAST_MS = 2_000;

interface Source {
  readonly tab: Tab;
  stop(): Promise<void>;
}

/** Records the shown tab of a `BidiSurface` into a VP9 WebM file. */
export class BidiVideoRecorder {
  private encoder: FrameEncoder | undefined;
  private startedAt: string | undefined;
  private source: Source | undefined;
  private switching: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly absolute: string;
  private readonly quality: number;

  constructor(
    private readonly ffmpeg: string,
    private readonly browser: BrowserName,
    directory: string,
    private readonly relative: string,
    private readonly screencast: BidiScreencastOptions = {},
    private readonly fallbackViewport: () => ViewportSize,
  ) {
    this.absolute = path.join(directory, relative);
    this.quality = screencast.quality ?? DEFAULT_JPEG_QUALITY;
  }

  /** Moves recording to `tab`, or pauses frame capture when no tab is shown. */
  follow(tab: Tab | undefined): void {
    this.switching = this.switching.then(() => this.switchTo(tab)).catch(() => undefined);
  }

  private async switchTo(tab: Tab | undefined): Promise<void> {
    if (this.stopped || this.source?.tab === tab) return;
    await this.source?.stop();
    if (this.stopped) return;
    this.source = undefined;
    if (tab === undefined || tab.closed) return;

    if (this.encoder === undefined) {
      const targetSize = this.screencast.size ?? (await this.readViewport(tab));
      if (this.stopped) return;
      const evenSize = {
        width: Math.max(2, Math.floor(targetSize.width / 2) * 2),
        height: Math.max(2, Math.floor(targetSize.height / 2) * 2),
      };
      mkdirSync(path.dirname(this.absolute), { recursive: true });
      this.startedAt = new Date().toISOString();
      this.encoder = new FrameEncoder(this.ffmpeg, evenSize, this.absolute);
    }

    const encoder = this.encoder;
    if (this.browser === 'chromium') {
      const cdp = await this.startChromiumScreencast(tab, encoder);
      if (cdp !== undefined) {
        this.source = cdp;
        if (this.stopped) {
          await cdp.stop();
          return;
        }
        await this.snap();
        return;
      }
    }

    // Firefox (or Chromium without CDP session support): capture viewport JPEG frames on a steady loop.
    this.source = this.startScreenshotLoop(tab, encoder);
    await this.snap();
  }

  private async readViewport(tab: Tab): Promise<ViewportSize> {
    const metrics = await answerWithin(tab.call('metrics'), 1_500).catch(() => undefined);
    if (metrics !== undefined && metrics.width > 0 && metrics.height > 0) {
      return { width: metrics.width, height: metrics.height };
    }
    return this.fallbackViewport();
  }

  private async startChromiumScreencast(tab: Tab, encoder: FrameEncoder): Promise<Source | undefined> {
    const connection = tab.connection;
    let session: string | undefined;
    try {
      const res = (await connection.send('goog:cdp.getSession' as never, { context: tab.context } as never)) as { session?: unknown };
      if (typeof res?.session === 'string') session = res.session;
    } catch {
      return undefined;
    }
    if (session === undefined) return undefined;

    const cdpSession = session;
    const subscription = await connection
      .send('session.subscribe', { events: ['goog:cdp.Page.screencastFrame'], contexts: [tab.context] })
      .catch(() => undefined);
    const subId = (subscription as { subscription?: string } | undefined)?.subscription;

    const off = connection.on('goog:cdp.Page.screencastFrame' as never, ((payload: {
      readonly session?: string;
      readonly params?: { readonly data: string; readonly sessionId: number };
    }) => {
      if (payload.session !== cdpSession || payload.params === undefined || this.stopped) return;
      const { data, sessionId } = payload.params;
      void encoder
        .frame(Buffer.from(data, 'base64'))
        .then(() =>
          connection.send('goog:cdp.sendCommand' as never, {
            method: 'Page.screencastFrameAck',
            params: { sessionId },
            session: cdpSession,
          } as never),
        )
        .catch(() => undefined);
    }) as never);

    try {
      await connection.send('goog:cdp.sendCommand' as never, {
        method: 'Page.startScreencast',
        params: {
          format: 'jpeg',
          quality: this.quality,
          maxWidth: encoder.size.width,
          maxHeight: encoder.size.height,
        },
        session: cdpSession,
      } as never);
    } catch {
      off();
      if (subId !== undefined) await connection.send('session.unsubscribe', { subscriptions: [subId] }).catch(() => undefined);
      return undefined;
    }

    return {
      tab,
      stop: async () => {
        off();
        await answerWithin(
          connection
            .send('goog:cdp.sendCommand' as never, {
              method: 'Page.stopScreencast',
              params: {},
              session: cdpSession,
            } as never)
            .catch(() => undefined),
          STOP_SCREENCAST_MS,
        );
        if (subId !== undefined) await connection.send('session.unsubscribe', { subscriptions: [subId] }).catch(() => undefined);
      },
    };
  }

  private startScreenshotLoop(tab: Tab, encoder: FrameEncoder): Source {
    let active = true;
    let timer: NodeJS.Timeout | undefined;
    const jpegQuality = Math.max(0, Math.min(1, this.quality / 100));

    const tick = async (): Promise<void> => {
      if (!active || this.stopped || tab.closed) return;
      const started = performance.now();
      const shot = await answerWithin(
        tab.connection
          .send('browsingContext.captureScreenshot', {
            context: tab.context,
            origin: 'viewport',
            format: { type: 'image/jpeg', quality: jpegQuality },
          })
          .catch(() => undefined),
        LAST_SCREEN_MS,
      );
      if (!active || this.stopped) return;
      if (shot !== undefined) {
        await encoder.frame(Buffer.from(shot.data, 'base64')).catch(() => undefined);
      }
      if (!active || this.stopped || tab.closed) return;
      const elapsed = performance.now() - started;
      timer = setTimeout(() => void tick(), Math.max(10, FIREFOX_FRAME_INTERVAL_MS - elapsed));
    };

    timer = setTimeout(() => void tick(), FIREFOX_FRAME_INTERVAL_MS);
    return {
      tab,
      stop: async () => {
        active = false;
        clearTimeout(timer);
      },
    };
  }

  /** Captures one current frame of the shown tab so still screens always appear in the output. */
  async snap(): Promise<void> {
    const { source, encoder } = this;
    if (source === undefined || encoder === undefined || source.tab.closed) return;
    const jpegQuality = Math.max(0, Math.min(1, this.quality / 100));
    const shot = await answerWithin(
      source.tab.connection
        .send('browsingContext.captureScreenshot', {
          context: source.tab.context,
          origin: 'viewport',
          format: { type: 'image/jpeg', quality: jpegQuality },
        })
        .catch(() => undefined),
      LAST_SCREEN_MS,
    );
    if (shot !== undefined) {
      await encoder.frame(Buffer.from(shot.data, 'base64')).catch(() => undefined);
    }
  }

  /** Finalizes the recording and returns the written `.webm` segment(s) as `VideoSegment[]`. */
  async stop(): Promise<readonly VideoSegment[]> {
    return await this.withinCloseTime(async () => {
      await answerWithin(this.switching, SWITCH_WAIT_MS);
      this.stopped = true;
      const { source, encoder, startedAt } = this;
      if (encoder === undefined || startedAt === undefined) return [];
      try {
        await this.snap();
        await source?.stop();
      } finally {
        this.source = undefined;
        await encoder.close().catch((cause: unknown) => {
          if ((statSync(this.absolute, { throwIfNoEntry: false })?.size ?? 0) > 0) return;
          rmSync(this.absolute, { force: true });
          throw new EngineError('ENGINE_FAILURE', `the video ${this.relative} could not be finalized: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
        });
      }
      if (!existsSync(this.absolute)) return [];
      return [{ data: await openAsBlob(this.absolute, { type: 'video/webm' }), startedAt }];
    });
  }

  /** Aborts an uncollected recording and deletes any partial file. */
  async abandon(): Promise<void> {
    await this.withinCloseTime(async () => {
      await answerWithin(this.switching, SWITCH_WAIT_MS);
      this.stopped = true;
      await this.source?.stop();
      this.source = undefined;
      await this.encoder?.abort();
    });
  }

  private async withinCloseTime<T>(end: () => Promise<T>): Promise<T> {
    const stuck = setTimeout(() => this.encoder?.kill(), CLOSE_TIMEOUT_MS);
    try {
      return await end();
    } finally {
      clearTimeout(stuck);
    }
  }
}

class FrameEncoder {
  private readonly process: ChildProcess;
  private last: Buffer | undefined;
  private written = 0;
  private readonly startedAt = performance.now();
  private writing: Promise<void> = Promise.resolve();
  private stderr = '';
  private failure: Error | undefined;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    ffmpeg: string,
    readonly size: ViewportSize,
    private readonly output: string,
  ) {
    const { width, height } = size;
    const args = [
      '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-y', '-an',
      '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8',
      '-b:v', '1M', '-row-mt', '1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray,format=yuv420p`,
      output,
    ];
    this.process = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    this.process.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.process.stdin?.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.exited = new Promise((resolve) => {
      this.process.once('error', () => resolve({ code: null, signal: null }));
      this.process.once('close', (code, signal) => resolve({ code, signal }));
    });
  }

  frame(jpeg: Buffer): Promise<void> {
    const due = this.due(0);
    this.fill(due);
    if (this.written === due) this.write(jpeg);
    this.last = jpeg;
    return this.writing;
  }

  async close(): Promise<void> {
    if (this.last === undefined) {
      await this.abort();
      return;
    }
    const timer = setTimeout(() => this.process.kill('SIGKILL'), CLOSE_TIMEOUT_MS);
    this.fill(this.due(FRAME_GRACE_MS));
    await Promise.race([this.writing, this.exited]);
    this.process.stdin?.end();
    const { code, signal } = await this.exited.finally(() => clearTimeout(timer));
    if (this.failure !== undefined) throw new Error(`ffmpeg failed: ${this.failure.message}`);
    if (code !== 0) throw new Error(`ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`);
  }

  kill(): void {
    this.process.kill('SIGKILL');
    this.process.stdin?.destroy();
  }

  async abort(): Promise<void> {
    this.process.kill('SIGKILL');
    await this.exited;
    rmSync(this.output, { force: true });
  }

  private due(aheadMs: number): number {
    return Math.floor(((performance.now() + aheadMs - this.startedAt) / 1000) * FPS);
  }

  private fill(due: number): void {
    if (this.last === undefined) return;
    while (this.written < due) this.write(this.last);
  }

  private write(jpeg: Buffer): void {
    this.written += 1;
    this.writing = this.writing.then(() => this.push(jpeg));
  }

  private push(jpeg: Buffer): Promise<void> | undefined {
    const stdin = this.process.stdin;
    if (stdin === null || !stdin.writable || this.failure !== undefined) return undefined;
    if (stdin.write(jpeg)) return undefined;
    return new Promise((resolve) => {
      const done = (): void => {
        stdin.off('drain', done);
        stdin.off('close', done);
        resolve();
      };
      stdin.once('drain', done);
      stdin.once('close', done);
    });
  }
}
