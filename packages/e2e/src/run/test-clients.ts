/** One test owns its named clients, pending launches, recordings and artifact copies. */

import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { hostedVideoUrl } from '@e2e-dev/core/lib/internal/urls';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, classifyErrors, InfrastructureError, TestError, withHint, E2EError } from '@e2e-dev/core/lib/internal/errors';
import { keeps, type Keep } from '@e2e-dev/core/lib/internal/recording-modes';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { ClosingFailure } from '@e2e-dev/core/lib/run/launch-resources';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/fixtures';
import { mirrorGuestSteps, type GuestMirror } from '@e2e-dev/core/lib/run/guest-steps';
import type { AttemptRecord, SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot, SessionVideo } from '@e2e-dev/core/lib/run/records';
import { ContextRecordings, type AttemptCacheIdentity } from './context-recordings.ts';
import type { StepRecorder } from '@e2e-dev/core/lib/run/steps';

/** Where an attempt's videos go, beside its own `video.webm`; a report path, so POSIX. */
const VIDEO_DIR = 'video';
/** Where an attempt's screenshots go, beside its own; a report path, so POSIX. */
const SCREENSHOT_DIR = 'screenshots';
/** Where a session's `screen.startRecording` recordings go, as the test's own do. */
const RECORDING_DIR = 'recordings';
/** Where a session's downloads go, as the test's own do. */
const DOWNLOAD_DIR = 'downloads';

/** A video a session handed over: the attempt's own copy of a file, or a hosted link. */
type HeldVideo = { readonly actor: string } & (
  | { readonly file: string; readonly startedAt: string | undefined }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string }
);

export interface ClientEvents extends Pick<GuestMirror, 'progress' | 'verified' | 'placed'> {
  readonly signal: AbortSignal;
  readonly recordsVideo: boolean;
  holdSecrets(release: () => void): void;
  onLaunchCleanupFailure(errors: readonly ClosingFailure[]): void;
  video(recording: SessionVideo): Promise<void>;
  screenshot(capture: SessionScreenshot): Promise<void>;
  recording(capture: SessionRecording): Promise<void>;
  recordingLink(link: SessionRecordingLink): Promise<void>;
  download(capture: SessionDownload): Promise<void>;
}

interface LiveClient {
  readonly steps: Pick<StepRecorder, 'busy' | 'abandonRunning'>;
  settle(): Promise<void>;
  close(): Promise<void>;
}

interface Held extends LiveClient {
  readonly name: string;
  closing?: Promise<void>;
}

interface ClientOptions {
  /** The attempt's own video rule, undefined when it records none: a session's video is kept, or dropped, by the same rule. */
  readonly keep: Keep | undefined;
  /** Goes before a video's file name. A serial group's members share one artifact directory and name their sessions alike, so each passes its own. */
  readonly videoPrefix: string;
  /** How long closing one context may take, every phase of its own cleanup included. */
  readonly cleanupTimeout: number;
  readonly cacheIdentity?: AttemptCacheIdentity | undefined;
}

export class TestClients {
  /** The sessions of the contexts the test made, which the attempt closes. */
  private readonly sessions: Held[] = [];
  private readonly mirrors: GuestMirror[] = [];
  private readonly names = new Set<string>();
  private readonly opening = new Map<AbortController, Promise<void>>();
  private readonly releases = new Set<() => void>();
  private released = false;
  private readonly videos: HeldVideo[] = [];
  /** Screenshot and recording paths reserved under the attempt's artifacts so concurrent or repeated captures never collide. */
  private readonly reserved = new Set<string>();
  /** Serializes guest screenshot copies so report artifact order matches capture order. */
  private screenshotQueue: Promise<void> = Promise.resolve();
  /** Copies still being written; `settle` waits for them, so none outlives it unregistered. */
  private readonly copying = new Set<Promise<void>>();
  private readonly failures: E2EError[] = [];
  /** Whether the attempt still takes contexts; false from the start of `settle`. */
  private taking = true;
  /** Whether a session may still hand over a video: until the ones `settle` closes have. */
  private holding = true;

  readonly recordings: ContextRecordings;

  constructor(private readonly steps: StepRecorder, private readonly artifacts: ArtifactSink, private readonly options: ClientOptions) {
    this.recordings = new ContextRecordings(options.cacheIdentity);
  }

  /** Reserve a name before starting work and keep the opening in the attempt's cleanup budget. */
  async open<T>(name: string, phase: AbortSignal, start: (events: ClientEvents) => Promise<LiveClient & { value: T }>): Promise<T> {
    const key = name.toLowerCase();
    if (this.names.has(key)) throw new TestError('INVALID_ARGUMENT', `launch() already used the name "${name}" in this test: use a unique name even after close()`);
    if (!this.taking || phase.aborted) throw new InfrastructureError('CANCELLED', 'the test has already ended');
    this.names.add(key);
    const controller = new AbortController();
    const { signal } = controller;
    // Only the opening belongs to this phase. A returned client survives into afterEach.
    const cancel = () => controller.abort();
    phase.addEventListener('abort', cancel, { once: true });
    // Cleanup waits for completion without handling a rejection the test forgot to await.
    let done!: () => void;
    this.opening.set(controller, new Promise<void>((resolve) => { done = resolve; }));
    try {
      const client = await start(this.events(name, signal));
      if (signal.aborted) {
        await client.close().catch((error: unknown) => this.failures.push(...classifyErrors(error)));
        throw new InfrastructureError('CANCELLED', `the test that made context "${name}" ended before it was open`);
      }
      this.sessions.push({ name, steps: client.steps, settle: client.settle, close: client.close });
      return client.value;
    } catch (cause) {
      // Only an opening that never returned a client can reuse its name.
      this.names.delete(key);
      if (signal.aborted) markAbandonedRejection(cause);
      throw cause;
    } finally {
      phase.removeEventListener('abort', cancel);
      this.opening.delete(controller);
      done();
    }
  }

  /**
   * Fails the steps the body left running on the contexts it made and
   * closes those contexts, which cancels the steps: teardown starts with
   * none of them running, as it does for the test's own. Returns the errors
   * naming them.
   */
  async abandonRunning(): Promise<E2EError[]> {
    const errors: E2EError[] = this.sessions.flatMap(({ steps }) => {
      const error = steps.abandonRunning();
      return error === undefined ? [] : [classifyError(error)];
    });
    // An opening still in flight was not awaited either; `quiesce` cancels it, and its rejection is expected.
    for (let index = 0; index < this.opening.size; index++) {
      errors.push(new TestError('STEP_NOT_AWAITED', withHint('the test body returned before launch() finished', 'put `await` in front of it')));
    }
    await this.quiesce();
    return errors;
  }

  /**
   * Stops what the body left in flight once it is over, however it ended:
   * an opening still under way is cancelled, and a context the test made
   * with a step still running is closed, which cuts the step. A timeout or
   * an interrupt cuts the test's own steps at once, and a session's must not
   * go on driving the app through teardown.
   */
  async quiesce(): Promise<void> {
    this.cancelOpenings();
    await Promise.all(this.sessions.filter(({ steps }) => steps.busy).map((session) => this.close(session)));
  }

  /** Drain pending engine errors on every client before the phase verdict, keeping idle clients open for teardown. */
  async settlePhase(primary: Promise<void>): Promise<E2EError[]> {
    const results = await Promise.allSettled([primary, ...this.sessions.map((client) => client.settle())]);
    return results.flatMap((result) => result.status === 'rejected' ? [classifyError(result.reason)] : []);
  }

  /**
   * Ends the attempt's part in the contexts the test made: closes them, then
   * keeps or drops the videos they handed over by how the attempt ended.
   * Returns what closing found. Call it once the status is set and before
   * the artifacts settle.
   */
  async settle(status: AttemptRecord['status']): Promise<readonly E2EError[]> {
    this.taking = false;
    this.cancelOpenings();
    // A cancelled opening closes what it had opened by itself: the attempt only waits for that, so none of it runs into the next test.
    await Promise.all([...this.sessions.map((session) => this.close(session)), ...[...this.opening.values()].map((opening) => this.waitOut(opening))]);
    this.holding = false;
    while (this.copying.size > 0) await Promise.all(this.copying);
    for (const mirror of this.mirrors) mirror.cut();
    const kept = this.options.keep !== undefined && keeps(this.options.keep, status);
    for (const video of this.videos.splice(0)) {
      if ('url' in video) {
        if (kept) this.artifacts.link(video.url, { mediaType: video.mediaType, startedAt: video.startedAt, actor: video.actor });
      } else if (kept) {
        this.artifacts.register('video', video.file, { actor: video.actor, ...(video.startedAt === undefined ? {} : { startedAt: video.startedAt }) });
      } else {
        await rm(path.join(this.artifacts.dir, video.file), { force: true });
      }
    }
    return this.failures;
  }

  /**
   * Stops sharing the secrets of the contexts the test made. Call it last,
   * once the artifacts have settled: a download still being rewritten is
   * redacted with them.
   */
  release(): void {
    this.released = true;
    for (const release of this.releases) release();
    this.releases.clear();
  }

  private cancelOpenings(): void {
    for (const opening of this.opening.keys()) opening.abort();
  }

  /** Waits for an opening the attempt cancelled within the cleanup budget; one still closing past it is the attempt's cleanup failure. */
  private waitOut(opening: Promise<void>): Promise<void> {
    return withTimeout(opening, this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'launch() was cancelled when the test ended, and did not finish closing what it had opened')).catch(
      (cause: unknown) => {
        this.failures.push(classifyError(cause));
      },
    );
  }

  private events(name: string, signal: AbortSignal): ClientEvents {
    const mirror = mirrorGuestSteps(this.steps, name);
    this.mirrors.push(mirror);
    return {
      signal,
      recordsVideo: this.options.keep !== undefined,
      holdSecrets: (release: () => void) => {
        if (this.released) release();
        else this.releases.add(release);
      },
      onLaunchCleanupFailure: (errors) => {
        for (const error of errors) this.failures.push(new E2EError(error.category, error.code, error.message));
      },
      progress: mirror.progress,
      verified: mirror.verified,
      placed: mirror.placed,
      video: (recording: SessionVideo) => this.hold(name, recording),
      screenshot: (capture: SessionScreenshot) => this.copyCapture('screenshot', name, mirror, capture),
      recording: (capture: SessionRecording) => this.copyCapture('recording', name, mirror, capture),
      recordingLink: (link: SessionRecordingLink) => this.holdRecordingLink(name, mirror, link),
      download: (capture: SessionDownload) => this.copyCapture('download', name, mirror, capture),
    };
  }

  /** Closes a context within the cleanup budget, once; a failure is the attempt's cleanup failure, not a throw. */
  private close(held: Held): Promise<void> {
    held.closing ??= withTimeout(held.close(), this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', `the context "${held.name}" the test made with launch() did not close`)).catch(
      (cause: unknown) => {
        // A close throws what it found as one `AggregateError`: each failure keeps its own code.
        this.failures.push(...classifyErrors(cause));
      },
    );
    return held.closing;
  }

  /** Takes a video a session recorded. A file is copied under the attempt's artifacts first: its host deletes the original when it closes. */
  private hold(actor: string, recording: SessionVideo): Promise<void> {
    if (!this.holding || this.options.keep === undefined) return Promise.resolve();
    if ('url' in recording) {
      this.videos.push({ actor, ...recording });
      return Promise.resolve();
    }
    const earlier = this.videos.filter((video) => 'file' in video && video.actor === actor).length;
    // `~` is in no session's name, so a part's file is no other session's: one named `guest-part2` keeps `guest-part2.webm`.
    const name = `${this.options.videoPrefix}${actor}${earlier === 0 ? '' : `~part${earlier + 1}`}${path.extname(recording.path)}`;
    const file = path.posix.join(VIDEO_DIR, name);
    // Counted before the copy starts, so a second part of the same session takes the next name.
    this.videos.push({ actor, file, startedAt: recording.startedAt });
    const copying = (async () => {
      await mkdir(path.join(this.artifacts.dir, VIDEO_DIR), { recursive: true });
      await copyFile(recording.path, path.join(this.artifacts.dir, VIDEO_DIR, name));
    })().catch((cause: unknown) => {
      this.failures.push(classifyError(cause));
      const failed = this.videos.findIndex((video) => 'file' in video && video.file === file);
      if (failed !== -1) this.videos.splice(failed, 1);
    });
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  /** Copy before the session removes its files. Screenshots keep capture order in the report. */
  private copyCapture(kind: 'screenshot' | 'recording' | 'download', actor: string, mirror: GuestMirror, capture: SessionRecording): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const step = mirror.step(capture.stepId);
    const dir = kind === 'screenshot' ? SCREENSHOT_DIR : kind === 'recording' ? RECORDING_DIR : DOWNLOAD_DIR;
    const ext = kind === 'screenshot' ? '.png' : kind === 'recording' ? '.webm' : '';
    const file = this.reservePath(dir, actor, capture, { name: kind, ext });
    const copy = async (): Promise<void> => {
      await mkdir(path.join(this.artifacts.dir, dir), { recursive: true });
      await copyFile(capture.path, path.join(this.artifacts.dir, file));
      const id = this.artifacts.register(kind === 'recording' ? 'video' : kind, file, {
        actor,
        ...(step === undefined ? {} : { stepId: step.id }),
        ...(capture.startedAt === undefined ? {} : { startedAt: capture.startedAt }),
      });
      step?.attachArtifact(id);
    };
    const copying = (kind === 'screenshot' ? this.screenshotQueue.then(copy) : copy()).catch((cause: unknown) => {
      this.failures.push(classifyError(cause));
    });
    if (kind === 'screenshot') this.screenshotQueue = copying;
    this.copying.add(copying);
    void copying.finally(() => this.copying.delete(copying));
    return copying;
  }

  private holdRecordingLink(actor: string, mirror: GuestMirror, link: SessionRecordingLink): Promise<void> {
    if (!this.holding) return Promise.resolve();
    const url = hostedVideoUrl(link.url);
    if (url === undefined) {
      this.failures.push(new InfrastructureError('ENGINE_FAILURE', `session "${actor}" handed on a recording link that is not an http(s) URL`));
      return Promise.resolve();
    }
    const step = mirror.step(link.stepId);
    const id = this.artifacts.link(url, { mediaType: link.mediaType, startedAt: link.startedAt, actor, ...(step === undefined ? {} : { stepId: step.id }) });
    step?.attachArtifact(id);
    return Promise.resolve();
  }

  /** Reserves a report-relative path under `dir` for one file a guest hands on, deduplicating collisions; `fallback` names one that has no usable name. */
  private reservePath(dir: string, key: string, capture: SessionScreenshot, fallback: { readonly name: string; readonly ext: string }): string {
    const rawBase = path.posix.basename(capture.relativePath.replaceAll('\\', '/'));
    const safeBase = rawBase === '' || rawBase === '.' || rawBase === '..' ? `${fallback.name}${fallback.ext}` : rawBase;
    const ext = path.posix.extname(safeBase) || path.extname(capture.path) || fallback.ext;
    const stem = safeBase.endsWith(ext) ? safeBase.slice(0, -ext.length) : safeBase;
    const prefix = `${this.options.videoPrefix}${key}-${stem}`;
    let file = path.posix.join(dir, `${prefix}${ext}`);
    for (let n = 2; this.reserved.has(file) || existsSync(path.join(this.artifacts.dir, file)); n += 1) {
      file = path.posix.join(dir, `${prefix}-${n}${ext}`);
    }
    this.reserved.add(file);
    return file;
  }
}
