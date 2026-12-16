/**
 * Video recording over CDP `Page.startScreencast`, encoding JPEG frames to
 * VP9 WebM segments via ffmpeg (resolved from `E2E_FFMPEG_PATH`, Playwright's
 * cached ffmpeg binary, or system `ffmpeg` on PATH).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openAsBlob, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError, type VideoFile } from '@e2e-dev/core/engine';
import { playwrightFfmpegPath } from '../install.ts';
import type { WebScreencastOptions } from '../options.ts';
import { message } from '../support.ts';
import type { CdpPage } from './page-target.ts';

const FPS = 25;
const DEFAULT_JPEG_QUALITY = 80;
const FRAME_GRACE_MS = 500;
const CLOSE_TIMEOUT_MS = 10_000;
const STOP_SCREENCAST_MS = 2_000;
const STDERR_TAIL = 2_000;

let cachedFfmpeg: string | null | undefined;

async function resolveFfmpeg(): Promise<string> {
  const envPath = process.env['E2E_FFMPEG_PATH'];
  if (envPath !== undefined && envPath !== '') return envPath;
  if (cachedFfmpeg !== undefined) {
    if (cachedFfmpeg === null) throw noFfmpegError();
    return cachedFfmpeg;
  }
  const pwFfmpeg = await playwrightFfmpegPath();
  if (pwFfmpeg !== undefined) {
    cachedFfmpeg = pwFfmpeg;
    return pwFfmpeg;
  }
  const check = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10_000 });
  if (check.status === 0 && check.stdout.includes('libvpx-vp9')) {
    cachedFfmpeg = 'ffmpeg';
    return 'ffmpeg';
  }
  cachedFfmpeg = null;
  throw noFfmpegError();
}

function noFfmpegError(): EngineError {
  return new EngineError(
    'UNSUPPORTED_CAPABILITY',
    'video recording requires ffmpeg with libvpx-vp9 (install Playwright ffmpeg or set E2E_FFMPEG_PATH)',
    { retryable: false },
  );
}

interface ActiveSegment {
  readonly page: CdpPage;
  readonly relative: string;
  readonly absolute: string;
  readonly startedAt: string;
  readonly encoder: FrameEncoder;
  readonly off: () => void;
}

/** Multi-segment screencast recorder matching `VideoRecorder`'s contract. */
export class CdpVideoRecorder {
  private armed = false;
  private current: ActiveSegment | null = null;
  private finished: { readonly path: string; readonly startedAt: string }[] = [];
  private count = 0;
  private lost: { readonly relative: string; readonly cause: unknown } | undefined;

  constructor(
    private readonly dir: string,
    private readonly options: WebScreencastOptions = {},
  ) {}

  async arm(page: CdpPage | null): Promise<void> {
    if (page !== null && this.current === null) await this.begin(page);
    this.armed = true;
  }

  async pageOpened(page: CdpPage): Promise<void> {
    if (this.armed) await this.begin(page);
  }

  pageClosing(): Promise<void> {
    return this.end(false);
  }

  pageClosed(): Promise<void> {
    return this.end(true);
  }

  abandon(): Promise<void> {
    this.armed = false;
    return this.end(true);
  }

  async stop(): Promise<readonly VideoFile[]> {
    await this.end(false);
    this.armed = false;
    const lost = this.lost;
    this.lost = undefined;
    if (lost !== undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `video segment ${lost.relative} could not be finalized: ${message(lost.cause)}`,
        { retryable: false, cause: lost.cause },
      );
    }
    return Promise.all(
      this.finished.splice(0).map(async ({ path: file, startedAt }) => ({
        data: await openAsBlob(file, { type: 'video/webm' }),
        startedAt,
      })),
    );
  }

  private async begin(page: CdpPage): Promise<void> {
    await this.end(false);
    if (page.isClosed()) return;
    const ffmpeg = await resolveFfmpeg();
    this.count += 1;
    const name = this.count === 1 ? 'video' : `video-part${String(this.count)}`;
    const relative = `${name}.webm`;
    const absolute = path.join(this.dir, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    const vp = this.options.size ?? (await page.viewport());
    const size = {
      width: Math.max(2, Math.floor(vp.width / 2) * 2),
      height: Math.max(2, Math.floor(vp.height / 2) * 2),
    };
    const quality = this.options.quality ?? DEFAULT_JPEG_QUALITY;
    const encoder = new FrameEncoder(ffmpeg, size, absolute);
    const { session } = page;
    const off = session.on('Page.screencastFrame', (frame) => {
      const taken = encoder.frame(Buffer.from(frame.data, 'base64'));
      void taken.then(() => session.send('Page.screencastFrameAck', { sessionId: frame.sessionId })).catch(() => undefined);
    });
    page.setRecording(true);
    try {
      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality,
        maxWidth: size.width,
        maxHeight: size.height,
      });
    } catch (cause) {
      off();
      page.setRecording(false);
      await encoder.abort();
      throw cause;
    }
    this.current = { page, relative, absolute, startedAt: new Date().toISOString(), encoder, off };
    // Capture an initial frame so a static page still produces a non-empty segment.
    const snap = await session.send('Page.captureScreenshot', { format: 'jpeg', quality }).catch(() => undefined);
    if (snap !== undefined) await encoder.frame(Buffer.from(snap.data, 'base64'));
  }

  private async end(closed: boolean): Promise<void> {
    const seg = this.current;
    if (seg === null) return;
    this.current = null;
    seg.off();
    seg.page.setRecording(false);
    if (!closed && !seg.page.isClosed()) {
      const quality = this.options.quality ?? DEFAULT_JPEG_QUALITY;
      const snap = await raceMs(seg.page.session.send('Page.captureScreenshot', { format: 'jpeg', quality }), STOP_SCREENCAST_MS);
      if (snap !== undefined) await seg.encoder.frame(Buffer.from(snap.data, 'base64'));
      await raceMs(seg.page.session.send('Page.stopScreencast'), STOP_SCREENCAST_MS);
    }
    try {
      await seg.encoder.close();
    } catch (cause) {
      if ((statSync(seg.absolute, { throwIfNoEntry: false })?.size ?? 0) === 0) {
        rmSync(seg.absolute, { force: true });
        if (!closed) this.lost ??= { relative: seg.relative, cause };
        return;
      }
    }
    if (existsSync(seg.absolute) && (statSync(seg.absolute, { throwIfNoEntry: false })?.size ?? 0) > 0) {
      this.finished.push({ path: seg.absolute, startedAt: seg.startedAt });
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
    readonly size: { readonly width: number; readonly height: number },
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
    if (code !== 0) {
      throw new Error(
        `ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`,
      );
    }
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

async function raceMs<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
