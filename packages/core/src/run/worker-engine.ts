/**
 * The engine side of one worker: the worker scope the engine starts once
 * (`Engine.start`) and disposes at the end, and each attempt's handle from
 * open to dispose. The runner's `TargetExecutor` runs tests on top of it; an
 * `@e2e-dev/core` host drives it directly.
 */

import type { EngineReservations } from './provision.ts';
import type { EngineStorageData, EngineWorker } from '../engine/index.ts';
import { diagnosticCall, type TargetSession, type EngineCall, type SessionVideoSegment } from '../engine/surface.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, translateEngineError, type SerializedError } from '../internal/errors.ts';
import { DebugTrace } from '../internal/debug.ts';
import { engineApp } from '../config/app.ts';
import { abortError, cancelledError, NEVER_ABORTS, withAbort, withScopedBudget } from '../internal/time.ts';
import { keeps, type AttemptRecordings, type VideoRecording } from '../internal/recording-modes.ts';
import { createHandleSession, type SessionEvent } from '../engine/session.ts';
import type { ArtifactSink } from './fixtures.ts';
import type { AttemptRecord, RunError } from './records.ts';
import { adoptSecrets, registerDerivedSecrets, releaseSessionLedger, resolveSecretValue, sessionLedger, type SavedSecrets } from './secrecy.ts';
import { targetIdentity, type SessionIdentity, type SessionStore } from './sessions.ts';
import { EngineError } from '../engine/contract.ts';
import { hostedVideoUrl } from '../internal/urls.ts';
import { sessionRecordings } from './recordings.ts';

/** What a worker's engine needs: the target, its config, and the worker's entry of what the engine prepared. */
export interface WorkerEngineOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly sessionStore: SessionStore;
  readonly headed: boolean;
  /**
   * This worker's entry of `EnginePrepareResult.workers`, handed to
   * `Engine.start` as it is; absent when the engine prepared none.
   */
  readonly worker?: unknown;
  readonly reservations?: readonly EngineReservations[] | undefined;
  readonly interruptSignal: AbortSignal;
  readonly debug?: DebugTrace;
  /**
   * Where the engine's notices go, as the engine wrote them: the listener
   * names the target, as the runner and `e2e mcp` do, and
   * a program's own ear on each handle (`launch({ onEvent })`).
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  /**
   * Names this worker in front of each of the engine's notices
   * (`<label>: <line>`), so the lines of several workers on one target can
   * be told apart. `launch()` and `e2e mcp` run one worker and leave it out.
   */
  readonly noticeLabel?: string | undefined;
  /**
   * Takes a notice about the target rather than this worker, sent once per
   * worker: a run-wide video its handle cannot record. A runner with
   * several workers on the target prints it once. Without it, the notice
   * goes to `onEvent`.
   */
  readonly onTargetNotice?: ((message: string) => void) | undefined;
  /** Values of services started by the worker's entry point for the `services` fixture. Empty when omitted. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * The slice of an attempt record a session close reads and writes: the
 * verdict the caller has already reached, and the cleanup outcome the close
 * reports.
 */
export interface ClosingRecord {
  readonly status: AttemptRecord['status'];
  cleanup: AttemptRecord['cleanup'];
}

/**
 * What one attempt's session opens with: the saved session to restore, and
 * what the attempt captures (`pairRecordings`): the video it records, and
 * whether it keeps a trace, which decides whether screens are taken at all.
 */
export interface SessionPlan {
  /**
   * Handed to `worker.open()` (`EngineOpenOptions.attemptId`): the attempt's
   * `id` in `report.json` for a test or serial group, a fresh id for a
   * handle opened by a fixture or standalone launch.
   */
  readonly attemptId: string;
  /** A saved session to restore: its name in the run's store, or a state an `@e2e-dev/core` session holds. */
  readonly session: string | RestoredState | undefined;
  readonly recordings: AttemptRecordings;
  readonly holdSecrets?: SessionClose['holdSecrets'];
  readonly onNotice?: ((message: string) => void) | undefined;
}

/** A captured state handed back to a launch, and the secret values the capturing session had learned. */
export interface RestoredState {
  readonly state: EngineStorageData;
  readonly secrets: SavedSecrets;
  /** Refuses the state once it can no longer be restored, such as storage past its expiry; called right before it is. */
  readonly check?: () => void;
}

/** What closing an attempt's session needs besides its verdict: the video it started. */
export interface SessionClose {
  /** A test retains secrets of its closed clients until the report and artifacts settle. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
  readonly video: VideoRecording | undefined;
}

/** One worker's engine: one worker scope (`Engine.start`), then one handle per session (`worker.open()`). */
export class WorkerEngine {
  readonly target: ResolvedTarget;
  get headed(): boolean {
    return this.options.headed;
  }

  /** A launch with engine overrides still restores from the runner's session store. */
  loadSession(name: string): Promise<RestoredState> {
    return this.options.sessionStore.load(name, this.sessionIdentity);
  }

  /** A replacement worker keeps its slot even while the previous process has released the resource. */
  reservedResources(engine: string): readonly string[] {
    return this.options.reservations?.flatMap((entry) => entry.engine === engine ? entry.ids : []) ?? [];
  }

  get runId(): string {
    return this.options.runId;
  }
  readonly interruptSignal: AbortSignal;
  readonly debug: DebugTrace;
  /** See `WorkerEngineOptions.services`. */
  readonly services: Readonly<Record<string, unknown>>;

  protected readonly runErrors: RunError[] = [];
  protected readonly sessionIdentity: SessionIdentity;
  /** The worker scope `Engine.start` returned, once asked for. */
  private worker: Promise<EngineWorker> | undefined;
  private workerFailed = false;
  private videoSkipNoticed = false;

  constructor(protected readonly options: WorkerEngineOptions) {
    this.target = options.target;
    this.interruptSignal = options.interruptSignal;
    this.debug = options.debug ?? new DebugTrace(false);
    this.services = options.services ?? {};
    this.sessionIdentity = targetIdentity(options.target);
  }

  get config(): ResolvedConfig {
    return this.options.config;
  }

  /** Hands one line of the engine's progress to `onEvent`, behind the worker's `noticeLabel`. */
  notice(message: string): void {
    const { noticeLabel } = this.options;
    this.options.onEvent?.({ type: 'notice', message: noticeLabel === undefined ? message : `${noticeLabel}: ${message}` });
  }

  /** Says once per worker that the run-wide video skips this target. */
  private noticeVideoSkipped(): void {
    if (this.videoSkipNoticed) return;
    this.videoSkipNoticed = true;
    const message = `video records only on targets whose engine can record it; target "${this.target.name}" (engine ${this.target.engine.name}) records no video`;
    if (this.options.onTargetNotice !== undefined) this.options.onTargetNotice(message);
    else this.options.onEvent?.({ type: 'notice', message });
  }

  /** Builds one engine call. */
  protected op(timeoutMs: number, signal: AbortSignal): EngineCall {
    return { signal, timeoutMs, origin: 'test' };
  }

  /** Run-level errors recorded so far, in order. */
  collectedRunErrors(): readonly RunError[] {
    return this.runErrors;
  }

  /**
   * Starts the engine's worker scope once per worker, before the first
   * session. Boot work (simulators, device leases) is bounded by the launch
   * timeout but never charged against a step budget.
   */
  startWorkerOnce(): Promise<EngineWorker> {
    const engine = this.target.engine;
    // Memoized for the worker's lifetime, failure included: an engine that
    // could not boot fails every attempt on this worker with the same cause
    // instead of re-running a broken boot per test. The scope outlives any
    // single attempt, so it aborts on worker interrupt, not on one test's deadline.
    this.worker ??= this.debug.time('engine.start', () =>
      this.lifecycle(
        `starting engine ${engine.name}`,
        this.config.launchTimeout,
        'LAUNCH_TIMEOUT',
        this.interruptSignal,
        async (signal) => {
          const reservedResources = this.reservedResources(engine.name);
          const worker = await engine.start({
            ...(reservedResources.length === 0 ? {} : { reservedResources }),
            app: engineApp(this.target.app),
            projectRoot: this.config.projectRoot,
            ...(this.options.worker === undefined ? {} : { worker: this.options.worker }),
            headed: this.options.headed,
            signal,
            onEvent: (event) => this.notice(event.message),
          });
          if (typeof worker !== 'object' || worker === null || typeof worker.open !== 'function' || typeof worker.dispose !== 'function') {
            throw new EngineError('ENGINE_FAILURE', `engine ${engine.name}: start() must return { open, dispose }`, { retryable: false });
          }
          // A start that outlived its budget or an interrupt: the lifecycle already failed, and no one else disposes it.
          if (signal.aborted) {
            await worker.dispose({ signal: AbortSignal.timeout(this.config.cleanupTimeout), timeoutMs: this.config.cleanupTimeout }).catch(() => undefined);
            throw abortError(signal, cancelledError);
          }
          return worker;
        },
      ),
    );
    this.worker.catch(() => {
      this.workerFailed = true;
    });
    return this.worker;
  }

  /**
   * Whether another attempt on this worker can end differently. False once
   * the engine failed to start: the failure is memoized, so a retry would
   * only record it again.
   */
  get canRetry(): boolean {
    return !this.workerFailed;
  }

  /**
   * Runs one lifecycle call on the engine seam within the given budget. The
   * signal handed to `run` follows `parent` and is aborted the moment the call
   * fails, timeout included, so a hook that outlived its budget is told to
   * stop instead of running on into the retry. Synchronous throws are caught,
   * and every failure is translated onto the runner taxonomy: an engine
   * failing outside its contract is infrastructure, never a test error.
   */
  protected async lifecycle<T>(
    label: string,
    timeoutMs: number,
    code: 'LAUNCH_TIMEOUT' | 'CLEANUP_TIMEOUT',
    parent: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await withScopedBudget(timeoutMs, parent, () => new InfrastructureError(code, `${label} timed out`), run);
    } catch (cause) {
      throw translateEngineError(cause, ` while ${label}`);
    }
  }

  /**
   * Disposes the worker scope at worker end of life, bounded by the cleanup
   * budget. A worker that never started, or failed to, holds nothing.
   * `reuseSignal`: a replacement worker takes over the same `WorkerData`.
   */
  async dispose(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    const started = this.worker;
    if (started === undefined) return;
    const worker = await started.catch(() => undefined);
    if (worker === undefined) return;
    try {
      await this.lifecycle(
        'disposing the engine worker',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => worker.dispose({ signal, timeoutMs: this.config.cleanupTimeout, ...(options.reuseSignal === undefined ? {} : { reuseSignal: options.reuseSignal }) }),
      );
    } catch (cause) {
      this.runErrors.push({ error: serializeError(classifyError(cause), { phase: 'cleanup' }) });
    }
  }

  /**
   * Opens one handle on the worker, restores the planned session, and starts
   * the planned video. A launch that fails ends what it opened;
   * `onCleanupFailure` hears when that fails too, and the launch's own error
   * is still the one thrown.
   */
  async launchSession(
    plan: SessionPlan,
    artifactsDir: string,
    signal: AbortSignal,
    onCleanupFailure: (cause: unknown) => void = () => undefined,
  ): Promise<TargetSession> {
    const worker = await this.startWorkerOnce();
    const engine = this.target.engine;
    const sessionName = plan.session;
    const { video } = plan.recordings;
    const notice = plan.onNotice ?? ((message: string) => this.notice(message));
    const { session, open } = createHandleSession({
      engine,
      targetName: this.target.name,
      artifactsDir,
      traced: plan.recordings.trace !== undefined,
      ...(this.debug.enabled ? { onTiming: this.debug.record.bind(this.debug) } : {}),
      onEvent: (event) => {
        if (event.type === 'notice') notice(event.message);
        else this.options.onEvent?.(event);
      },
      redact: (text) => sessionLedger(session, this.config.allSecrets).redact(text),
    });
    const launch = <T>(label: string, run: (launchSignal: AbortSignal) => Promise<T>) =>
      this.lifecycle(label, this.config.launchTimeout, 'LAUNCH_TIMEOUT', signal, run);
    const launchOp = (launchSignal: AbortSignal) => this.op(this.config.launchTimeout, launchSignal);
    try {
      // A password provider is user code: bounded like the open it feeds, by the launch budget and the attempt's signal.
      const basicAuth = this.target.app.basicAuth === undefined
        ? undefined
        : await launch('resolving app.basicAuth', (launchSignal) => withAbort(this.resolveBasicAuth(session), launchSignal, cancelledError));
      await this.debug.time('session.launch', () =>
        launch(`opening a handle on engine ${engine.name}`, (launchSignal) =>
          open(worker, { attemptId: plan.attemptId, ...(basicAuth === undefined ? {} : { basicAuth }), signal: launchSignal }),
        ),
      );
      if (sessionName !== undefined) {
        // Session restore rides the storage the handle declared; the handle
        // is open by now, so the catch below disposes it.
        const { restoreState } = session;
        if (restoreState === undefined) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${this.target.name}" has no engine storage capability for session restore: the handle engine ${engine.name} opened declares no storage`);
        }
        if (typeof sessionName !== 'string') sessionName.check?.();
        const saved = typeof sessionName === 'string' ? await this.loadSession(sessionName) : sessionName;
        // The values the saving session learned come back with its state, so
        // a stored value the app echoes is redacted here too.
        adoptSecrets(sessionLedger(session, this.config.allSecrets), saved.secrets);
        await launch('restoring the session', (launchSignal) => restoreState(saved.state, diagnosticCall(launchOp(launchSignal))));
      }
      // A video a target or a test set needs a handle that records one; a
      // run-wide mode skips a handle that does not with a notice, and a
      // default one quietly.
      if (video !== undefined && session.artifacts.startVideo === undefined) {
        if (video.source === 'target' || video.source === 'test') {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `target "${this.target.name}" (engine ${engine.name}) cannot record video: the handle it opened declares no artifacts.startVideo, and the ${video.source} sets video`,
          );
        }
        if (video.source === 'run') this.noticeVideoSkipped();
      }
      // A required video's failure fails the launch; a default one's is swallowed.
      if (video !== undefined && session.artifacts.startVideo !== undefined) {
        const recordings = sessionRecordings(session, this.target.name);
        const starting = launch('starting the video', (launchSignal) => recordings.startAttemptVideo(launchOp(launchSignal)));
        if (video.policy === 'required') await starting;
        else await starting.catch(() => undefined);
      }
    } catch (cause) {
      // The handle may be open: dispose it within the cleanup budget, or the
      // retry opens a second one. A session whose open failed holds none.
      await this.endAttempt(session, plan.holdSecrets).catch(onCleanupFailure);
      throw cause;
    }
    return session;
  }

  /**
   * The target's `app.basicAuth` with its password's plaintext, registered
   * for the session's and the process's redaction before the engine sees
   * it, with the base64 `username:password` an `Authorization` header
   * carries (padded and unpadded) under the same name, so its text and text
   * downloads are redacted of them. Its pixels stay as they are, since
   * nothing was typed.
   */
  private async resolveBasicAuth(session: TargetSession): Promise<{ username: string; password: string } | undefined> {
    const declared = this.target.app.basicAuth;
    if (declared === undefined) return undefined;
    const ledger = sessionLedger(session, this.config.allSecrets);
    const { username } = declared;
    const name = typeof declared.password === 'string' ? `${this.target.name}.basicAuth.password` : declared.password.name;
    const password =
      typeof declared.password === 'string' ? declared.password : await resolveSecretValue(declared.password, this.config, ledger);
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    registerDerivedSecrets(name, [password, encoded, encoded.replace(/=+$/, '')], ledger);
    return { username, password };
  }

  /**
   * Collects a failure the engine holds from a path no step awaited, within
   * the cleanup budget; the interrupt is the one thing that cuts it short.
   * The error is the test's, thrown as it was so `classifyError` keeps its
   * code: `lifecycle` would name every non-engine error an engine failure.
   */
  settleAttempt(session: TargetSession): Promise<void> {
    return withScopedBudget(
      this.config.cleanupTimeout,
      this.interruptSignal,
      () => new InfrastructureError('CLEANUP_TIMEOUT', 'settling the attempt timed out'),
      (signal) => session.settle(this.op(this.config.cleanupTimeout, signal)),
    );
  }

  /** Disposes one session's handle within the cleanup budget; the session's secrets are its own again from here. */
  private endAttempt(session: TargetSession, holdSecrets?: SessionClose['holdSecrets']): Promise<void> {
    return this.lifecycle(
      'disposing the handle',
      this.config.cleanupTimeout,
      'CLEANUP_TIMEOUT',
      NEVER_ABORTS,
      (signal) => session.close(this.op(this.config.cleanupTimeout, signal)),
    ).finally(() => {
      const release = (): void => releaseSessionLedger(session);
      if (holdSecrets === undefined) release();
      else holdSecrets(release);
    });
  }

  /**
   * Finalizes the video, then ends the attempt with a fresh cleanup
   * budget. The caller has classified the attempt by now: `record.status`
   * decides whether an `on-failure` recording is kept.
   */
  async closeSession(
    session: TargetSession,
    close: SessionClose,
    record: ClosingRecord,
    artifactSink: ArtifactSink,
    secondaryErrors: SerializedError[],
  ): Promise<void> {
    const { video } = close;
    await this.stopRunningRecording(session, record, artifactSink, secondaryErrors);
    if (session.artifacts.stopVideo !== undefined && video !== undefined) {
      const recordings = sessionRecordings(session, this.target.name);
      await this.stopVideo(video, record, secondaryErrors, async (operation) => {
        // Recorded so a failure could be looked at; a pass has nothing to show, so its recording is never written.
        const kept = keeps(video.keep, record.status);
        const segments = await recordings.stopAttemptVideo(operation, { discard: !kept });
        if (kept) registerVideos(artifactSink, segments);
      });
    }
    try {
      await this.debug.time('session.close', () => this.endAttempt(session, close.holdSecrets));
    } catch (cause) {
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

  /**
   * Stops a recording the test started with `screen.startRecording` and left
   * running, within the cleanup budget, and keeps it as the attempt's
   * artifact. One that cannot be finalized is a cleanup failure.
   */
  protected async stopRunningRecording(
    session: TargetSession,
    record: ClosingRecord,
    artifactSink: ArtifactSink,
    secondaryErrors: SerializedError[],
  ): Promise<void> {
    const recordings = sessionRecordings(session, this.target.name);
    if (!recordings.spanRunning) return;
    try {
      await this.lifecycle(
        'stopping the recording',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => recordings.stopSpan(this.op(this.config.cleanupTimeout, signal), artifactSink),
      );
    } catch (cause) {
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

  /**
   * Stops the video the attempt started, within the cleanup budget. A
   * required video that cannot be finalized is a cleanup failure the report
   * must show; a best-effort one fails quietly.
   */
  private async stopVideo(
    recording: VideoRecording,
    record: ClosingRecord,
    secondaryErrors: SerializedError[],
    stop: (operation: EngineCall) => Promise<void>,
  ): Promise<void> {
    try {
      await this.lifecycle(
        'stopping the video',
        this.config.cleanupTimeout,
        'CLEANUP_TIMEOUT',
        NEVER_ABORTS,
        (signal) => stop(this.op(this.config.cleanupTimeout, signal)),
      );
    } catch (cause) {
      if (recording.policy !== 'required') return;
      record.cleanup = 'failed';
      secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
    }
  }

}

/**
 * The status of a failed attempt. An interrupt outranks everything except a
 * timeout that had already fired: the attempt then timed out, whatever
 * arrived after.
 */
export function classifyAttemptStatus(
  failure: { readonly code: string },
  timedOut: boolean,
  interrupted: boolean,
): 'failed' | 'timed-out' | 'interrupted' {
  if (interrupted && !timedOut) return 'interrupted';
  if (timedOut || failure.code === 'TEST_TIMEOUT') {
    return 'timed-out';
  }
  return 'failed';
}

/**
 * Registers an attempt's kept recordings, in order: a file under its path, a
 * link by URL. An engine's own link is held to what a provider's is, an
 * http(s) URL; one that is not fails the cleanup once every other recording
 * is registered, so it costs no other video.
 */
function registerVideos(sink: ArtifactSink, segments: readonly SessionVideoSegment[]): void {
  const rejected: string[] = [];
  for (const segment of segments) {
    if ('path' in segment) {
      sink.register('video', segment.path, { startedAt: segment.startedAt });
      continue;
    }
    const url = hostedVideoUrl(segment.url);
    if (url === undefined) rejected.push(JSON.stringify(segment.url));
    else sink.link(url, { mediaType: segment.mediaType, startedAt: segment.startedAt });
  }
  if (rejected.length > 0) {
    throw new EngineError('ENGINE_FAILURE', `the engine returned a video link that is not an http(s) URL: ${rejected.join(', ')}`, { retryable: false });
  }
}