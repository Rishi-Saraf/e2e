/**
 * One attempt on a prepared standalone worker: launch, fixtures, optional
 * session deadline, and close. Used by `@e2e-dev/core` sessions, made contexts,
 * and `e2e mcp` sessions.
 */

import path from 'node:path';
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { AgentContext } from '../agent/invocation.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { EngineContextAliases } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import type { VideoRecording } from '../internal/recording-modes.ts';
import { createAttemptArtifacts, type AttemptArtifacts } from './artifacts.ts';
import { AttemptBudget } from './budget.ts';
import type { ClosingRecord, WorkerEngine, RestoredState } from './worker-engine.ts';
import { createFixtures, type AttemptFixtures, type AttemptEnvironment } from './fixtures.ts';
import { routeDownloads } from './downloads.ts';
import type { AttemptRecord, SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot, SessionVideo } from './records.ts';
import { redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepProgress, type StepRecord } from './steps.ts';
import { WorkerModels } from './worker-models.ts';

export interface StandaloneSessionOptions {
  /** A test keeps its launched clients' secrets redacted until the entire attempt ends. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
  readonly signal: AbortSignal;
  /** Session deadline from launch, positive and finite; omit for an unlimited session. */
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: (progress: StepProgress) => void;
  /** See `StepRecorderOptions.mirror`. */
  readonly mirror?: (progress: StepProgress, record: StepRecord) => void;
  /** Called when a screenshot artifact is registered in this session, while its file is on disk. */
  readonly onScreenshot?: (screenshot: SessionScreenshot) => void;
  /** Called when a recording of `screen.startRecording` is registered in this session, while its file is on disk. */
  readonly onRecording?: (recording: SessionRecording) => void;
  /** Called when a recording of `screen.startRecording` that a hosted service keeps is linked in this session. */
  readonly onRecordingLink?: (recording: SessionRecordingLink) => void;
  /** Called when a download the app made is registered in this session, while its file is on disk. */
  readonly onDownload?: (download: SessionDownload) => void;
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
  /**
   * What the session's fixtures are built from over the attempt's own inputs,
   * given those: a context `launch()` makes is given its test's
   * agent, cache, and screenshots here, so its one fixture graph has them.
   */
  readonly environment?: ((own: FixtureBase) => Partial<AttemptEnvironment>) | undefined;
}

/** The inputs an attempt's own fixtures are built from, but for its budget and agent context. */
export type FixtureBase = Omit<AttemptEnvironment, 'budget' | 'agentContext' | 'contextOwner'> & { readonly contextOwner: { readonly kind: 'none' } };

export interface StandaloneAttempt {
  readonly runId: string;
  readonly attemptId: string;
  readonly fixtures: ReturnType<typeof createFixtures>['fixtures'];
  readonly agentRuntime: AgentContext;
  /** What the engine adds to `context` (`AttemptFixtures.engineMembers`). */
  readonly engineMembers: () => Readonly<Record<string, unknown>>;
  /** The deprecated top-level fixtures the engine keeps (`AttemptFixtures.engineAliases`). */
  readonly engineAliases: () => EngineContextAliases;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: AttemptArtifacts;
  readonly artifactsDir: string;
  /** Build the test's separate fixture graph on this session, with its own budget and title. */
  fixturesForTest(options: Pick<AttemptEnvironment, 'budget' | 'agentContext' | 'test' | 'cache'>, titlePath: ExecutorAttempt['titlePath']): AttemptFixtures['fixtures'];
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

/** What one kind of attempt adds to the shared lifecycle. */
export interface AttemptPolicy {
  /** The attempt's test id and results directory. */
  identity(attemptId: string): AttemptIdentity;
}

/** The prepared worker an attempt runs on. */
export interface AttemptWorker {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly executor: WorkerEngine;
  readonly resultsDir: string;
  readonly debug: DebugTrace;
  /** Aborts when the host closes or its caller cancels it. */
  readonly signal: AbortSignal;
}

/** What the host learns when an attempt's close settles. */
export interface AttemptClosed {
  readonly cleanup: AttemptRecord['cleanup'];
  /** A failed launch's cleanup failures, which no session's close returns. */
  readonly launchErrors?: readonly SerializedError[];
}

/** Validates session opening options before reserving the worker's slot. */
export function checkStandaloneOptions(worker: Pick<AttemptWorker, 'signal'>, options: StandaloneSessionOptions): void {
  if (worker.signal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
}

/**
 * Launches one attempt on `worker` and hands back its fixtures. A launch that
 * fails has already ended what it opened, the same as a run's retry relies
 * on; the worker stays usable unless that ending failed. `onClosed` runs once
 * when `close` settles, before `close` returns, or before a failed launch
 * rejects when its cleanup failed, so the host can retire a worker whose
 * cleanup failed.
 */
export async function launchAttempt(
  worker: AttemptWorker,
  policy: AttemptPolicy,
  options: StandaloneSessionOptions,
  onClosed: (closed: AttemptClosed) => Promise<void>,
): Promise<StandaloneAttempt> {
  const { config, target, executor, runId } = worker;
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([worker.signal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const identity = policy.identity(attemptId);
  const steps = new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
    ...(options.retainSteps === undefined ? {} : { retainSteps: options.retainSteps }),
  });
  steps.owner = 'the session';
  const artifacts = createAttemptArtifacts({
    artifactsRoot: worker.resultsDir, segments: identity.segments, attemptId, currentStepId: () => steps.currentStepId,
    ...(config.artifactStore === undefined ? {} : { store: config.artifactStore }),
    ...(options.onScreenshot === undefined ? {} : { onScreenshot: options.onScreenshot }),
    ...(options.onRecording === undefined ? {} : { onRecording: options.onRecording }),
    ...(options.onRecordingLink === undefined ? {} : { onRecordingLink: options.onRecordingLink }),
    ...(options.onDownload === undefined ? {} : { onDownload: options.onDownload }),
    ledger: () => session === undefined ? undefined : sessionLedger(session, config.allSecrets),
    identity: { runId, testId: identity.testId, attemptId },
  });
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const video = options.video;
  /** Rejects the launch, retiring the worker first when ending what it opened failed. */
  const failLaunch = async (cause: unknown, cleanup: AttemptRecord['cleanup']): Promise<never> => {
    if (cleanup === 'failed') await onClosed({ cleanup, launchErrors: attemptErrors });
    throw cause;
  };
  let launchCleanup: AttemptRecord['cleanup'] = 'complete';
  try {
    session = await executor.launchSession(
      { attemptId, session: options.state, recordings: { trace: undefined, video } }, artifacts.dir, attemptSignal,
      (cause) => { launchCleanup = 'failed'; recordFailure(cause, 'cleanup'); },
    );
  } catch (cause) { return failLaunch(cause, launchCleanup); }
  const opened = session;
  const closeOpened = (record: ClosingRecord): Promise<void> =>
    executor.closeSession(opened, { video, holdSecrets: options.holdSecrets }, record, artifacts.sink, attemptErrors);
  if (attemptSignal.aborted) {
    const record: ClosingRecord = { status: 'interrupted', cleanup: 'complete' };
    await closeOpened(record);
    return failLaunch(new InfrastructureError('CANCELLED', 'opening the session was cancelled'), record.cleanup);
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(opened, config.allSecrets));
  // Launch was the worker's work; the session's deadline (if bounded) starts once its fixtures exist.
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline);
  const attempt: ExecutorAttempt = { testId: identity.testId, attemptId, titlePath: [], index: 0, signal: end.signal, memory: new Map<string, unknown>() };
  const environment = {
    config, target, session: opened, steps, runId, attemptId, attempt, artifacts: artifacts.sink,
    priorSteps: () => steps.completed(), agent: options.agent, saveSession: undefined,
    models: new WorkerModels((error) => recordFailure(error, 'body')), debug: worker.debug, services: executor.services,
    contextOwner: { kind: 'none' },
  } satisfies FixtureBase;
  let acquired: ReturnType<typeof createFixtures>;
  try {
    acquired = createFixtures({ ...environment, budget, agentContext: undefined, ...options.environment?.(environment) });
  } catch (cause) {
    end.abort();
    const record: ClosingRecord = { status: 'failed', cleanup: 'complete' };
    await closeOpened(record);
    return failLaunch(cause, record.cleanup);
  }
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
        if (!worker.signal.aborted) await executor.settleAttempt(opened);
      } catch (cause) { recordFailure(cause, 'body'); }
      const record: ClosingRecord = { status: 'passed', cleanup: 'complete' };
      try {
        await closeOpened(record);
      } catch (cause) { recordFailure(cause, 'cleanup'); record.cleanup = 'failed'; }
      // What the engine reports from here belongs to no attempt: a download routed past the settle registers into a closed record.
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      try { await artifacts.settle(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      await onClosed({ cleanup: record.cleanup });
      return attemptErrors;
    })();
    return ending;
  };
  return {
    runId, attemptId, fixtures: acquired.fixtures, agentRuntime: acquired.agentRuntime, engineMembers: acquired.engineMembers, engineAliases: acquired.engineAliases,
    session: opened, steps, budget, artifacts, artifactsDir: artifacts.dir, signal: attemptSignal, redact, cancel, close,
    fixturesForTest: (inputs, titlePath) => createFixtures({ ...environment, ...inputs, attempt: { ...attempt, titlePath } }).fixtures,
    videos: () => artifacts.records.flatMap((artifact): SessionVideo[] => {
      if (artifact.kind !== 'video') return [];
      if (artifact.path !== undefined) return [{ path: path.join(worker.resultsDir, artifact.path), startedAt: artifact.startedAt }];
      return artifact.url === undefined || artifact.startedAt === undefined ? [] : [{ url: artifact.url, mediaType: artifact.mediaType, startedAt: artifact.startedAt }];
    }),
  };
}
