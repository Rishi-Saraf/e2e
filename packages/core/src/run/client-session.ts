/** One session on a worker, shared by standalone core, named test clients and MCP. */

import path from 'node:path';
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { ResolvedConfig } from '../config/resolve.ts';
import { outputLayout } from './output.ts';
import type { TargetSession } from '../engine/surface.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import type { VideoRecording } from '../internal/recording-modes.ts';
import { createAttemptArtifacts, type AttemptArtifacts, type ArtifactObservers } from './artifacts.ts';
import { AttemptBudget } from './budget.ts';
import type { ClosingRecord, WorkerEngine, RestoredState } from './worker-engine.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import { routeDownloads } from './downloads.ts';
import type { SessionVideo } from './records.ts';
import { redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepProgress, type StepRecord } from './steps.ts';
import { WorkerModels } from './worker-models.ts';

interface SessionInputs {
  /** A test keeps its launched clients' secrets redacted until the entire attempt ends. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
  readonly signal: AbortSignal;
  /** Session deadline from launch, positive and finite; omit for an unlimited session. */
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: (progress: StepProgress) => void;
  /** See `StepRecorderOptions.mirror`. */
  readonly mirror?: (progress: StepProgress, record: StepRecord) => void;
  readonly observers?: ArtifactObservers;
  /**
   * Makes closing the way the session's owner cancels what runs on it.
   * Absent, a step still running at close was not awaited and fails the
   * attempt as `STEP_NOT_AWAITED`.
   */
  readonly cancelsOnClose?: {
    /** What an operation started after the close fails with. */
    readonly closed: () => E2EError;
    /** What a step still running at the close fails with; `call` is its api and, when it has one, its quoted label. */
    readonly cut: (call: string) => E2EError;
  };
  /** Classifies and redacts the errors the session's operations throw; see `StepRecorderOptions.redactThrown`. */
  readonly redactThrown?: boolean;
  /** How many finished steps the session keeps; see `StepRecorderOptions.retainSteps`. */
  readonly retainSteps?: number;
  /** A state an earlier session captured, restored at launch. */
  readonly state?: RestoredState | undefined;
  /** The video this session records; absent records none. Kept always: a session's close records it as passed. */
  readonly video?: (VideoRecording & { readonly keep: 'always' }) | undefined;
  readonly clientName?: string;
  identity(attemptId: string): AttemptIdentity;
  /** A test launch stages its artifacts separately, even on the test's own worker. */
  readonly config?: ResolvedConfig;
  readonly test?: AttemptEnvironment['test'];
  readonly index?: number;
  readonly cache?: AttemptEnvironment['cache'];
  readonly models?: WorkerModels;
  readonly agentContext?: string | undefined;
  /** A standalone family retires its worker if a handle failed to release. */
  readonly onWorkerDirty?: () => void;
  /** No session reaches the caller when opening fails, so close() cannot report these errors. */
  readonly onLaunchCleanupFailure?: (errors: readonly SerializedError[]) => void;
}

export interface ClientSession {
  readonly environment: AttemptEnvironment;
  readonly runId: string;
  readonly attemptId: string;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: AttemptArtifacts;
  readonly artifactsDir: string;
  /** The worker's, the caller's, and the attempt's own cancellation together. */
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  /** The videos the attempt recorded, files and hosted links, once it is closed. */
  videos(): readonly SessionVideo[];
  /** Cuts the calls running on the session and refuses new ones, as `close()` does first; nothing else of the close. */
  cancel(): void;
  close(): Promise<readonly SerializedError[]>;
}

/** Where an attempt's results go, and the test id its records carry. */
export interface AttemptIdentity {
  readonly testId: string;
  /** Directory segments under the results root. */
  readonly segments: readonly string[];
}

/**
 * Opens a session on an existing worker. Closing it releases only its handle.
 * The owner decides when the worker has no remaining users.
 */
export async function openClientSession(
  executor: WorkerEngine,
  options: SessionInputs,
): Promise<ClientSession> {
  const { target, runId, interruptSignal: workerSignal } = executor;
  const { config = executor.config } = options;
  const resultsDir = outputLayout(config.output).results;
  if (workerSignal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([workerSignal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const identity = options.identity(attemptId);
  const steps = new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
    ...(options.retainSteps === undefined ? {} : { retainSteps: options.retainSteps }),
  });
  steps.owner = 'the session';
  const artifacts = createAttemptArtifacts({
    artifactsRoot: resultsDir, segments: identity.segments, attemptId, currentStepId: () => steps.currentStepId,
    ...(config.artifactStore === undefined ? {} : { store: config.artifactStore }),
    ...options.observers,
    ledger: () => session === undefined ? undefined : sessionLedger(session, config.allSecrets),
    identity: { runId, testId: identity.testId, attemptId },
  });
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const { video, holdSecrets } = options;
  const reportFailedCleanup = (): void => {
    options.onWorkerDirty?.();
    options.onLaunchCleanupFailure?.(attemptErrors);
  };
  session = await executor.launchSession(
    { attemptId, session: options.state, recordings: { trace: undefined, video }, holdSecrets }, artifacts.dir, attemptSignal,
    (cause) => {
      recordFailure(cause, 'cleanup');
      reportFailedCleanup();
    },
  );
  const opened = session;
  const closeOpened = (record: ClosingRecord): Promise<void> =>
    executor.closeSession(opened, { video, holdSecrets }, record, artifacts.sink, attemptErrors);
  if (attemptSignal.aborted) {
    const record: ClosingRecord = { status: 'interrupted', cleanup: 'complete' };
    await closeOpened(record);
    if (record.cleanup === 'failed') reportFailedCleanup();
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(opened, config.allSecrets));
  // Launch was the worker's work; the session's deadline (if bounded) starts once its fixtures exist.
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline);
  const attempt: ExecutorAttempt = { testId: identity.testId, attemptId, titlePath: options.test?.titlePath ?? [], index: options.index ?? 0, signal: end.signal, memory: new Map<string, unknown>() };
  const environment: AttemptEnvironment = {
    config, target, session: opened, steps, runId, attemptId, attempt, artifacts: artifacts.sink,
    priorSteps: () => steps.completed(), agent: options.agent, saveSession: undefined,
    models: options.models ?? new WorkerModels((error) => recordFailure(error, 'body')), debug: executor.debug, services: executor.services,
    ...(options.clientName === undefined ? {} : { clientName: options.clientName }),
    budget, agentContext: options.agentContext,
    ...(options.test === undefined ? {} : { test: options.test }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  };
  let timedOut = false;
  /** Fails a bounded session as timed out, once, and cuts whatever is still in flight. */
  const expire = (): void => {
    if (timedOut) return;
    timedOut = true;
    const timeout = new TestTimeoutError(`session timed out after ${timeoutMs} ms`);
    recordFailure(timeout, 'body');
    end.abort(timeout);
  };
  // An engine that ignores its operation's timeout, or a model call, must not
  // outlive a bounded session's deadline. One tick after it, so an operation
  // that honors the deadline reports its own failure first. A session with no
  // deadline sets no timer.
  const remaining = deadline.remaining() + 1;
  const expiry = remaining <= MAX_TIMER_MS ? setTimeout(expire, remaining) : undefined;
  expiry?.unref();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(expiry);
    // The deadline decides the outcome, not whether the timer ran before close.
    if (deadline.expired()) expire();
    let reason: E2EError | undefined;
    let abandonedStep: E2EError | undefined;
    if (options.cancelsOnClose === undefined) {
      abandonedStep = steps.abandonRunning();
    } else {
      reason = options.cancelsOnClose.closed();
      steps.nameRunning(reason, options.cancelsOnClose.cut);
    }
    end.abort(reason);
    if (abandonedStep !== undefined) recordFailure(abandonedStep, 'body');
  };
  let ending: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    ending ??= (async () => {
      cancel();
      try {
        await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'abandoned session steps did not settle'));
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      try {
        // Settling runs under the worker's signal; an interrupted host still ends its attempt below.
        if (!workerSignal.aborted) await executor.settleAttempt(opened);
      } catch (cause) { recordFailure(cause, 'body'); }
      const record: ClosingRecord = { status: 'passed', cleanup: 'complete' };
      try {
        await closeOpened(record);
      } catch (cause) { recordFailure(cause, 'cleanup'); record.cleanup = 'failed'; }
      // What the engine reports from here belongs to no attempt: a download routed past the settle registers into a closed record.
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      try { await artifacts.settle(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      if (record.cleanup === 'failed') options.onWorkerDirty?.();
      return attemptErrors;
    })();
    return ending;
  };
  return {
    environment, runId, attemptId,
    session: opened, steps, budget, artifacts, artifactsDir: artifacts.dir, signal: attemptSignal, redact, cancel, close,
    videos: () => artifacts.records.flatMap((artifact): SessionVideo[] => {
      if (artifact.kind !== 'video') return [];
      if (artifact.path !== undefined) return [{ path: path.join(resultsDir, artifact.path), startedAt: artifact.startedAt }];
      return artifact.url === undefined || artifact.startedAt === undefined ? [] : [{ url: artifact.url, mediaType: artifact.mediaType, startedAt: artifact.startedAt }];
    }),
  };
}
