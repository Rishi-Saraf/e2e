/** Attempt-scoped step timeline. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentError, isAgentError } from '../agent/error.ts';
import type { ReplayHandOffReason } from '../agent/executor.ts';
import type { CacheWrite, TraceStep } from '../cache/context.ts';
import type { TraceReplayMissReason } from '../cache/decide.ts';
import { MAX_TRACE_DESCRIPTOR_CHARS, type RecordedModel, type DerivedReason } from '../cache/trace.ts';
import { readRecordedModel } from '../cache/trace-fields.ts';
import { bound } from '../internal/text.ts';
import { obj } from '../internal/objects.ts';
import { markAbandonedRejection, relocateStack } from '../internal/abandoned.ts';
import { withAiTraceStep } from '../internal/ai-trace.ts';
import { asEngineError, classifyError, redactErrorDetails, serializeError, TestError, withHint, type SerializedError } from '../internal/errors.ts';
import { timestamp } from '../internal/ids.ts';
import { abortError, cancelledError, withAbort } from '../internal/time.ts';
import { sourceLocation, type SourceLocation } from '../internal/source.ts';
import type { PhaseTimeout } from './budget.ts';
import type { AppEvent, AppLogEntry, AppLogSource, AppNetworkEvent } from '../engine/surface.ts';
import { APP_LOG_LIMITS, isNetworkErrorOrWarning, NETWORK_LOG_LIMITS, networkUrlLabel } from '../engine/session-routes.ts';
import { MAX_EVENT_DETAIL_CHARS, type STEP_KINDS, type StepEvent, type StepEventNetwork } from './step-event.ts';
import { compareScreens, type ScreenText, type StepScreen } from './step-screens.ts';
import { readSignal } from './operation-scope.ts';
import { processSecrets, registerProviderKeys } from './secrecy.ts';
import { AppLogStore } from './log-stream.ts';

export { MAX_EVENT_DETAIL_CHARS, type StepEvent, type StepEventNetwork };

/** The api of a step the test names with `test.step`, the one step of kind `step`. */
export const TEST_STEP_API = 'test.step';

export type StepKind = (typeof STEP_KINDS)[number];

/** Required accounting for every agent step. */
export interface StepMetrics {
  modelCalls: number;
  actionSteps: number;
  observationBytes: number;
  contextBytes: number;
  ledgerBytes: number;
  /** Largest masked image sent to the model in this step, in bytes. */
  pixelBytes?: number;
}

/**
 * Why a vision step fell back to tree-only input. Pixel evidence degrades
 * rather than failing the step.
 */
export type VisionDegradation = 'MASKING_UNPROVEN' | 'UNSUPPORTED_CAPABILITY';

/** Model provenance and usage for one model-backed step. */
export interface StepModelInfo {
  provider: string;
  model: string;
  endpoint: string;
  adapterVersion: string;
  policyVersion: string;
  calls: number;
  tokenAccounting: 'provider' | 'adapter-upper-bound';
  peakTokensPerCall: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens the provider served from its prompt cache and wrote to it,
   * summed over the step's calls; present only when the provider reports the
   * split. Cached reads are part of `inputTokens`, not in addition to it.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
}

/**
 * How the trace cache participated in one agent step. `self-finalized` means
 * the full trace replayed and the step passed with zero model calls;
 * `agent-concluded` means a replayed prefix handed the step to the executor;
 * `missed` means the executor ran the step from the top, or under
 * `cache.strict` that the step failed without reaching the executor
 * (`replayedActions` says how far a replay got).
 */
export interface StepCacheInfo {
  mode: 'self-finalized' | 'agent-concluded' | 'missed';
  /** The miss or hand-off reason token; absent on `self-finalized`. */
  reason?: TraceReplayMissReason | ReplayHandOffReason;
  /**
   * On a `gap` at a typed value: the rule that made the value this run's
   * data rather than the flow's. Absent for a gap at a project tool.
   */
  derived?: DerivedReason;
  /**
   * Why a passing step that ran live was still not recorded, when the cause
   * is the call itself: `param-collision` when a `unique()` value equals, is
   * spelled inside, or is the encoded form of another param's value, so the
   * recording could not tell which param a recorded input came from.
   */
  notRecorded?: 'param-collision';
  replayedActions: number;
  totalActions: number;
  /** The step's cache key, which names its entry file (`<cache.dir>/<entry>.json` in the file store). */
  entry?: string;
  /**
   * Why the replay missed or handed off, past what the reason token says:
   * the recorded action it stopped at and what went wrong there, or the
   * screen the recording started on against the one the step did.
   */
  detail?: string;
  /** Configured model when the consulted entry was recorded; absent on older entries. */
  recordedBy?: RecordedModel;
}

/** The cache detail as the report keeps it: what `agent.act()` returns, and what became of the recording once the attempt settled. */
export type StepCacheRecord = StepCacheInfo & {
  /** Set when the attempt ends, so a step's own `result.cache` never has it; see `CacheWrite`. */
  write?: CacheWrite;
};

/** Agent-specific step detail attached while the step is still running. */
export interface StepAgentDetails {
  metrics?: StepMetrics;
  model?: StepModelInfo;
  cache?: StepCacheInfo;
  /** Absent when the step failed before capturing an observation. */
  observationRevision?: string;
  /** True when at least one semantic observation in the step was truncated. */
  observationTruncated?: boolean;
  /** Absent when capture failed before a judgment could be requested. */
  explanation?: string;
  /** True when masked pixel evidence was model input, not just an artifact. */
  visionInput?: boolean;
  visionDegraded?: VisionDegradation;
  /**
   * True when `vision: 'only'` withheld the semantic tree, leaving the masked
   * screenshot as the model's only evidence. `metrics.observationBytes` is then
   * zero, because the observation contributed nothing to the request.
   */
  visionOnly?: boolean;
  /** The step's last model turns, bounded; see `StepTurn`. */
  turns?: StepTurn[];
}

/**
 * One model turn of an agent step, as the report keeps it: the tool calls
 * the model made and what came back, each bounded. Enough to read why the
 * step ended where it did without the full transcript.
 */
export interface StepTurn {
  /** One-based turn number within the step. */
  index: number;
  /** `tap({"target":"n19"})`, one per tool call, arguments clipped. */
  calls: string[];
  /** The tool results of the turn, clipped; a screen diff reads as its first lines. */
  outcome: string;
}

/** A completed operation. Each recorder assigns its own identity, timing origin and attachments. */
export interface StepResult {
  status: 'passed' | 'failed' | 'blocked' | 'timed-out' | 'cancelled';
  durationMs: number;
  observationRevision?: string;
  /** True when at least one semantic observation in the step was truncated. */
  observationTruncated?: boolean;
  explanation?: string;
  visionInput?: boolean;
  visionDegraded?: VisionDegradation;
  visionOnly?: boolean;
  viewport?: { width: number; height: number; scale: number };
  metrics?: StepMetrics;
  cache?: StepCacheRecord;
  /** The model turns of an agent step, most recent last, bounded. */
  turns?: StepTurn[];
  model?: StepModelInfo;
  /** The configured agent an agent step ran with, by name. */
  agent?: string;
  error?: SerializedError;
}

export interface StepRecord extends StepResult {
  id: string;
  index: number;
  kind: StepKind;
  api: string;
  label: string;
  /**
   * The context the step ran on, when it is not the test's own: one the test
   * made beside it with `launch()`, by its name. Absent for a step
   * of the test's own session.
   */
  actor?: string;
  /** The index of the `test.step` the step ran inside; absent for a step outside one. */
  parent?: number;
  /** The test line the step was called from; absent when no project line was on the stack. */
  source?: SourceLocation;
  startedAt: string;
  events: StepEvent[];
  /** The hook the step ran in; absent for a step of the test body. */
  phase?: StepPhase;
  /** How the last screen the step saw differs from the step before's; absent when it saw none. */
  screen?: StepScreen;
  artifacts: string[];
}

/** Whether a step ran on the test's own session, not on one the test drives beside it. */
export function isOwnStep(step: Pick<StepRecord, 'actor'>): boolean {
  return step.actor === undefined;
}

/** The hooks a step can run in outside the test body. */
export type StepPhase = 'beforeEach' | 'afterEach';

/**
 * Live progress notification for one step, streamed to reporters as the step
 * runs. Derived from the same records the report persists; the report stays
 * the canonical record.
 */
/** The work a running agent step can be waiting on; see `StepProgressFact`. */
export type StepActivity = 'observe' | 'model' | 'action';

export type StepProgressFact =
  | {
      readonly phase: 'start';
      readonly kind: StepKind;
      readonly api: string;
      readonly label: string;
      /** Where the test called the step, as its record has it; absent when the call site is not in the project. */
      readonly source?: SourceLocation;
    }
  | {
      readonly phase: 'end';
      readonly kind: StepKind;
      readonly api: string;
      readonly label: string;
      readonly status: StepRecord['status'];
      readonly durationMs: number;
      readonly modelCalls: number;
      /** How the trace cache took part, as the finished step records it; absent when the cache was not consulted. */
      readonly cache?: Pick<StepCacheInfo, 'mode' | 'reason'>;
      /** The same redacted error the finished step records. */
      readonly error?: SerializedError;
      readonly explanation?: string;
    }
  | { readonly phase: 'event'; readonly api: string; readonly event: StepEvent }
  /**
   * What the running step is waiting on right now: a device or browser being
   * read (`observe`), an action landing (`action`), or a model turn
   * (`model`). Emitted as each begins; the matching `event` reports its end.
   * On a device a snapshot or a tap takes seconds, so between events the
   * model is not always the one working.
   */
  | { readonly phase: 'activity'; readonly api: string; readonly activity: StepActivity }
  /**
   * The trace cache took the step (`active`), or handed it to the model after
   * a replay that could not finish it; a step the replay finishes ends while
   * the cache has it. While the cache has the step, recorded actions execute
   * with no model in the loop, so the wait between events is on the app
   * settling, not on a model turn.
   */
  | { readonly phase: 'replay'; readonly api: string; readonly active: boolean };

/** Per-step options for `StepRecorder.run`. */
export interface StepRunOptions {
  /**
   * Whether the step checks state rather than producing it: a deterministic
   * assertion, a locator wait, or an agent judgment. Only such a step passing
   * can confirm a staged action trace (cache/context.ts) — an `agent.act`
   * passing is the executor's opinion of its own work, and an `app` or
   * `locator` action passing proves only that the action could be performed.
   * Declared where the step is minted, so the rule cannot drift from the api
   * names.
   */
  readonly verifies?: boolean;
  /** The configured agent an agent step runs with, recorded on the step. */
  readonly agent?: string | undefined;
}

/**
 * How a step that threw ended. A blocked verdict is a distinct outcome, not a
 * product failure: the step's error names what stood in the way, and the
 * report says so.
 */
function failedStatus(error: { readonly code: string }, cause: unknown): StepRecord['status'] {
  if (error.code === 'CANCELLED') return 'cancelled';
  return isAgentError(cause) && cause.blocked ? 'blocked' : 'failed';
}

/** How many causes down a thrown error is redacted; a chain is rarely three deep. */
const MAX_REDACTED_CAUSES = 8;

/** Replaces secret values in the message, stack, and details of a thrown error and of the causes under it, keeping each error's identity. */
function redactErrorInPlace(thrown: unknown, redact: (text: string) => string): void {
  let error: unknown = thrown;
  for (let depth = 0; error instanceof Error && depth < MAX_REDACTED_CAUSES; depth += 1) {
    try {
      error.message = redact(error.message);
      if (error.stack !== undefined) error.stack = redact(error.stack);
      // An agent error keeps its message twice: as `message` and as `explanation`.
      if (isAgentError(error)) (error as { explanation: string }).explanation = redact(error.explanation);
      redactErrorDetails(error, redact);
    } catch {
      // A frozen error keeps its text; nothing more can be done to it here.
    }
    error = error.cause;
  }
}

/**
 * A failed model call, rebuilt as this copy's own agent error with its code,
 * its `blocked` flag, and its text redacted, and no cause. Whoever catches a
 * step's error gets this: the cause is the provider SDK's error, whose own
 * fields (a response body, the request) no redaction reaches, and a provider
 * may quote the key back in them. An agent error from another installed copy
 * of core is rebuilt the same way. Every other error is left to the caller.
 */
function modelFailure(cause: unknown, redact: (text: string) => string): AgentError | undefined {
  if (!isAgentError(cause)) return undefined;
  if (cause.code !== 'MODEL_PROVIDER_FAILED' && cause.code !== 'CONTEXT_OVERFLOW' && cause.code !== 'MODEL_OUTPUT_INVALID') {
    return undefined;
  }
  const error = new AgentError(cause.code, redact(cause.explanation), {
    blocked: cause.blocked,
    ...(cause.screenshot === undefined ? {} : { screenshot: cause.screenshot }),
  });
  if (cause.stack !== undefined) error.stack = redact(cause.stack);
  return error;
}

export interface StepRecorderOptions {
  /** Caps events retained per step (resolved limits.maxEventsPerStep). */
  readonly maxEventsPerStep?: number;
  /** The record is live. Copy any fields needed beyond the callback. */
  readonly onProgress?: (progress: StepProgressFact, record: StepRecord) => void;
  /** The project root; with it, every step and step error names the test line it came from. */
  readonly projectRoot?: string;
  /** Replaces secret values in a step's label, and in its error's message and details, before the record keeps them. */
  readonly redact?: (text: string) => string;
  /** Cuts every running step when it aborts: the step fails with the signal's error and its body is abandoned. */
  readonly signal?: AbortSignal;
  /**
   * Throws a failed step's error classified and redacted, as its record
   * keeps it: a program with no report around it reads the thrown error
   * itself, so it must carry a `code`, and an engine's message quotes the
   * screen. Off in a run, whose report classifies and redacts.
   */
  readonly redactThrown?: boolean;
  /**
   * Set `hold` to wait at held steps and pauses. Without it, a pause returns
   * right away.
   */
  readonly hold?: RecorderHold;
  /**
   * Where `recordAppEvent` keeps what `app.logs` and `app.errors` read; a
   * store of its own by default. `e2e mcp`'s code on a held test shares the
   * test's.
   */
  readonly appLogs?: AppLogStore;
}

/** Options for holding an attempt at steps and pauses. */
type RecorderHold = {
  /**
   * Waits at each `screen.pause()` call, and before each step when `steps` is
   * set.
   *
   * - If the promise resolves, the attempt continues.
   * - If it rejects, the attempt fails.
   *
   * The signal is aborted if the wait is abandoned.
   */
  readonly ask: (request: StepHoldRequest, signal: AbortSignal) => Promise<void>;
  /**
   * Set `steps` to wait at `ask` before each top-level step in a holdable
   * phase (`e2e run --step`). The step isn't recorded until `ask` resolves.
   * Otherwise, only `screen.pause()` waits at `ask`.
   */
  readonly steps: boolean;
};

/** A step or pause about to wait at `StepRecorderOptions.hold`: what the person stepping through the test is shown. */
export interface StepHoldRequest {
  /**
   * The kind of wait. `step` means a step is held before it runs. `pause`
   * means the test has reached `screen.pause()`.
   */
  readonly kind: 'step' | 'pause';
  /** Expected position in the trace, from 1. A pause uses 0. */
  readonly number: number;
  readonly api: string;
  /** Already redacted. */
  readonly label: string;
  readonly source?: SourceLocation;
}

/** A step call waiting at its hold, kept so a body that returns without awaiting it still fails as `STEP_NOT_AWAITED`. */
interface HeldCall {
  /** The `test.step` the call was made in, kept for a call recorded from outside it. */
  readonly group: ActiveGroup | undefined;
  readonly kind: StepKind;
  readonly api: string;
  readonly label: string;
  readonly stack: string | undefined;
  readonly options: StepRunOptions;
  readonly cancel: AbortController;
  promise: Promise<unknown>;
}

/**
 * A pause waiting at `hold`. If the body returns without awaiting it, the
 * test fails with `STEP_NOT_AWAITED`.
 */
interface HeldPause {
  readonly api: string;
  /** The `owner` the pause was started by. */
  readonly owner: string;
  readonly stack: string | undefined;
  readonly cancel: AbortController;
  promise: Promise<void>;
}

/** Frames kept when a step captures where it was called from; the user's line is a few frames up. */
const STEP_STACK_FRAMES = 20;

/**
 * The stack at a step's start, or nothing without a project root to read it
 * against. Every step pays the capture, since the failing one is not known
 * until it fails, and a report that names the line is worth it. The stack
 * outlives the source it yields: a step the body abandoned reports its
 * failure from the line it was called on.
 */
function stepStack(projectRoot: string | undefined): string | undefined {
  if (projectRoot === undefined) return undefined;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STEP_STACK_FRAMES;
  try {
    return new Error().stack;
  } finally {
    Error.stackTraceLimit = limit;
  }
}

/**
 * One line the app logged during an attempt, redacted and bounded: where it
 * came from, how bad it was, when, and the index of the step that was running
 * (else the one that started last); absent before the attempt's first step.
 */
export interface AppLogRecord {
  readonly source: AppLogSource;
  readonly level: Exclude<AppLogEntry['level'], 'debug'>;
  readonly text: string;
  readonly at: string;
  readonly step?: number;
}
/** Characters of a network event's URL the report admits, after redaction. */
export const MAX_NETWORK_URL_CHARS = 1_024;
/** Characters of a network event's metadata tokens (`method`, `resourceType`, `contentType`). */
const MAX_NETWORK_META_CHARS = 128;

/** Whether two network events on the same step represent identical repeated calls that fold together. */
function sameNetworkFold(a: StepEventNetwork, b: StepEventNetwork): boolean {
  return (
    a.method === b.method &&
    a.url === b.url &&
    a.status === b.status &&
    a.error === b.error &&
    a.resourceType === b.resourceType &&
    a.contentType === b.contentType &&
    a.responseBytes === b.responseBytes &&
    a.responseBody === b.responseBody
  );
}

/** Returns the final event on `step` if it is a `kind: 'network'` event, so only consecutive requests fold. */
function lastNetworkEvent(step: StepRecord): StepEvent | undefined {
  const candidate = step.events.at(-1);
  return candidate?.kind === 'network' ? candidate : undefined;
}

/** Characters of a step label an error message quotes before clipping it. */
const MAX_QUOTED_LABEL_CHARS = 80;
/**
 * Characters of an app log line the trace keeps until it is read: far past
 * the cut `appLog` makes, so a secret learned later that starts before that
 * cut is still whole when it redacts again, and bounded, so an app that
 * logs megabytes holds no more than this per line.
 */
const KEPT_APP_LOG_CHARS = 4_096;

function quoted(label: string): string {
  return `"${label.length > MAX_QUOTED_LABEL_CHARS ? `${label.slice(0, MAX_QUOTED_LABEL_CHARS - 3)}...` : label}"`;
}

/** A step as an error message names it: its api, and its quoted label when it has one. */
function callName(step: { readonly api: string; readonly label: string }): string {
  return step.label === '' ? step.api : `${step.api} ${quoted(step.label)}`;
}

/** Per-call options for `StepRecorder.group`. */
export interface StepGroupOptions {
  /** Whether a thrown value ends the test without failing it (a skip): the step it passes through then passes. */
  readonly passesThrough?: (thrown: unknown) => boolean;
  /** Cuts the step when it aborts, as the engine cuts the calls inside it, beside what cuts any step. */
  readonly signal?: AbortSignal;
}

/** What the recorder keeps about one step while its body runs; dropped whole when the body ends. */
interface ActiveStep {
  readonly record: StepRecord;
  /** Shared with a staged recording until this step passes. */
  completion?: TraceStep;
  /** The `test.step` the step runs inside. */
  readonly group: ActiveGroup | undefined;
  /** The `owner` that started the step, as `abandonRunning` names it. */
  readonly owner: string;
  /** The stack the step was started from, for the error it fails with when abandoned or named. */
  readonly stack?: string;
  /** The promise the step returned to its caller, observed when the caller did not. */
  pending?: Promise<unknown>;
  /** Set once the code that started the step returned without awaiting it: recorded as failed already, whatever it does next. */
  abandoned?: true;
  /** What the step fails with in place of the abort reason `nameRunning` named it for. */
  named?: { readonly reason: Error; readonly error: Error };
  /** The last screen the step saw, read only when it ends. */
  seenScreen?: () => ScreenText | undefined;
}

/** A running `test.step`. */
interface ActiveGroup extends ActiveStep {
  /** What the steps that failed inside it threw on. Each is that step's error, which this one does not record again. */
  readonly rethrown: Set<unknown>;
  /** The calls still running directly inside it, a made context's included. */
  readonly inside: Set<Promise<unknown>>;
}

/** What one recorder's calls run inside in an async context. */
interface StepScope {
  /** The step whose body this code was started in, running or not. */
  readonly record?: StepRecord;
  /** The `test.step` this code runs inside, with the ones around it. Apart from `record`: a step called in a `test.step` is still a top-level step, held and verified as one. */
  readonly group?: ActiveGroup;
}

/**
 * Every recorder's scope, by its `scopeKey`. One store for all of them: Node
 * 22 copies each AsyncLocalStorage that has run into every new promise until
 * the process exits, so a store per recorder slowed a worker down with every
 * test it had run.
 */
const scopes = new AsyncLocalStorage<ReadonlyMap<symbol, StepScope>>();

export class StepRecorder {
  private readonly steps: StepRecord[] = [];
  /** Not the recorder itself: work an attempt left behind keeps its scope, and must not keep the attempt's records with it. */
  private readonly scopeKey = Symbol('StepRecorder');
  /** The hook steps run in from now on; undefined while the test body runs. */
  phase: StepPhase | undefined = undefined;
  /**
   * The code that starts steps from now on, as the error for one it leaves
   * running names it: it completes "... returned before", as in
   * `the beforeEach hook`.
   */
  owner = 'the test body';
  /**
   * Whether a top-level step started now waits at `hold`: in `beforeEach` and
   * the body, never in launch or teardown. A pause fails outside these parts
   * of the attempt, and after the body ends.
   */
  holdable = false;
  /** What times the running phase out, while a race does. */
  private phaseTimeout: PhaseTimeout | undefined;
  /** Step calls waiting at their hold, in call order. */
  private readonly held = new Set<HeldCall>();
  /** Pauses waiting at `hold`, ordered by when they were called. */
  private readonly pauses = new Set<HeldPause>();
  /** Steps whose bodies are still executing, by id, in the order they started. */
  private readonly active = new Map<string, ActiveStep>();
  /** The promises of abandoned steps, for the wait before teardown. */
  private readonly abandonedPromises: Promise<unknown>[] = [];
  /** Latest verification boundary, or -1 when no check has passed. */
  private lastVerified = -1;
  /** A failure and an action can finish in either order without another step starting between them. */
  private completedAgents = 0;
  /** What the app logged this attempt, within `APP_LOG_LIMITS`: redacted when it arrived, and cut only to `KEPT_APP_LOG_CHARS`, so `appLog` can redact it again before its own cut. */
  private readonly logged: AppLogRecord[] = [];
  /** What `app.logs` and `app.errors` read: the console entries and errors, whole, apart from `logged`. */
  readonly appLogs: AppLogStore;
  /** App log entries of each kind `APP_LOG_LIMITS` counts, kept so far. */
  private readonly loggedCounts = { errorsAndWarnings: 0, info: 0 };
  /** The last screen a finished step saw, the one the next step's is compared with. */
  private lastScreen: { readonly step: number; readonly screen: ScreenText } | undefined;
  /** Where the app went before the attempt's first step, told under it once it starts. */
  private readonly earlyNavigations: { line: string; at: string }[] = [];
  /** Network requests seen before the attempt's first step, told under it once it starts. */
  private readonly earlyNetwork: { network: AppNetworkEvent; at: string }[] = [];
  /** Folded network events kept so far in this attempt, split by error/warning vs info. */
  private readonly networkCounts = { errors: 0, info: 0 };
  /** Redacted error response body characters kept so far in this attempt. */
  private networkBodyChars = 0;
  private readonly maxEventsPerStep: number;
  private readonly onProgress: StepRecorderOptions['onProgress'];
  /** The root step sources are read against. */
  readonly projectRoot: string | undefined;
  private readonly redact: ((text: string) => string) | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly redactThrown: boolean;
  private retainSteps: number | undefined;
  /** Steps opened so far, the next step's index: `steps` may have dropped its oldest. */
  private opened = 0;
  private readonly hold: RecorderHold | undefined;
  /** The recorder whose record this one files its steps in: itself, but for a context's (`forContext`). */
  private readonly report: StepRecorder;
  /** The context this recorder's steps ran on when it is not the test's own; see `StepRecord.actor`. */
  private readonly actor: string | undefined;
  /** Set once the attempt settled without this context: a call made later is refused, not filed. */
  private cut = false;

  constructor(
    private readonly idPrefix: string,
    options: StepRecorderOptions = {},
    context?: { readonly report: StepRecorder; readonly actor: string },
  ) {
    this.report = context?.report ?? this;
    this.actor = context?.actor;
    this.maxEventsPerStep = options.maxEventsPerStep ?? 1_000;
    this.onProgress = options.onProgress;
    this.projectRoot = options.projectRoot;
    this.redact = options.redact;
    this.signal = options.signal;
    this.redactThrown = options.redactThrown === true;
    this.hold = options.hold;
    this.appLogs = options.appLogs ?? new AppLogStore((text) => this.redactText(text));
  }

  /** Names what times the running phase out, until the returned function is called. One at a time: a phase has one timeout. */
  timedBy(timeout: PhaseTimeout): () => void {
    this.phaseTimeout = timeout;
    return () => {
      if (this.phaseTimeout === timeout) this.phaseTimeout = undefined;
    };
  }

  /**
   * A recorder for another context of the same attempt, one a test made with
   * `launch()`. Its steps are filed in this record under `actor`, at
   * the index their start takes among every context's, and told to this
   * recorder's reporters. What it runs, abandons, and hands an agent as the
   * steps before its own stays the context's. Its prose is redacted by
   * `redact`, then by this recorder: either may know a value the other does not.
   */
  forContext(actor: string, options: Pick<StepRecorderOptions, 'redact' | 'signal'>): StepRecorder {
    const { redact } = options;
    return new StepRecorder(
      this.idPrefix,
      {
        maxEventsPerStep: this.maxEventsPerStep,
        redact: (text) => this.redactText(redact?.(text) ?? text),
        ...(this.onProgress === undefined ? {} : { onProgress: this.onProgress }),
        ...(this.projectRoot === undefined ? {} : { projectRoot: this.projectRoot }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      { report: this, actor },
    );
  }

  /**
   * Ends a context's part in the record once its attempt has settled: a
   * step still running is told as cancelled with what it did so far, and
   * what the context does afterwards is neither filed nor told.
   */
  cutOff(): void {
    this.cut = true;
    this.appLogs.close();
    for (const step of this.active.values()) {
      if (step.abandoned) continue;
      step.abandoned = true;
      step.pending?.catch(() => undefined);
      step.record.status = 'cancelled';
      this.finalizeAgentRecord(step.record, `${step.record.api} cancelled`);
      step.record.durationMs = Math.max(0, Date.now() - Date.parse(step.record.startedAt));
      this.publishEnd(step.record);
    }
  }

  /** Replaces secret values in text the way every record is redacted; identity without a redactor. */
  redactText(text: string): string {
    return this.redact?.(text) ?? text;
  }

  /** Whether a step is still executing. */
  get busy(): boolean {
    return this.active.size > 0;
  }

  /** The step currently executing, when inside StepRecorder.run. */
  get currentStepId(): string | undefined {
    return this.current()?.id;
  }

  /** A staged trace outlives the step. Until it passes, no check can confirm it. */
  trackCompletion(): Readonly<TraceStep> | undefined {
    const step = this.currentStep();
    if (step === undefined) return undefined;
    step.completion ??= { index: step.record.index, firstCheck: Infinity, completionOrder: Infinity };
    return step.completion;
  }

  /** Agent steps that have passed across this report's contexts. */
  get completedAgentSteps(): number {
    return this.report.completedAgents;
  }

  /** Latest verification boundary, or -1 when no check has passed. */
  get lastVerifiedStepIndex(): number {
    return this.report.lastVerified;
  }

  /** Runs one public API call as a recorded top-level step. */
  run<T>(
    kind: StepKind,
    api: string,
    rawLabel: string,
    body: () => Promise<T>,
    options: StepRunOptions = {},
  ): Promise<T> {
    const refused = this.refuseInAbortedRead();
    if (refused !== undefined) return refused;
    if (this.cut) return Promise.reject(new TestError('CANCELLED', `${api} cancelled`));
    // The label is published, reported, and traced as is: a secret the test
    // spelled into an instruction or a locator stops here, once.
    const label = this.redact?.(rawLabel) ?? rawLabel;
    // Only the test names steps, so a made context's call stands in the `test.step` the test made it in.
    const group = this.report.enclosingGroup();
    const stack = stepStack(this.projectRoot);
    // A step inside another (an `onAction` hook's) or inside an `expect.poll`
    // read or a `toPass` block is part of what holds it, so only a top-level step waits.
    if (this.hold?.steps === true && this.holdable && this.current() === undefined && readSignal() === undefined) {
      return this.runHeld(this.hold.ask, { group, kind, api, label, stack, options, cancel: new AbortController(), promise: Promise.resolve() }, body);
    }
    return this.start(kind, api, label, stack, body, options, group);
  }

  /**
   * Runs `body` as one step the test names (`test.step`). The steps `body`
   * starts are recorded as they would be outside it, each with this step as
   * its `parent`, so the group itself is never held and verifies nothing.
   * It fails with what `body` throws, keeping the error only when no step
   * inside it already did.
   */
  group<T>(rawTitle: string, body: () => T | Promise<T>, options: StepGroupOptions = {}): Promise<T> {
    const refused = this.refuseInAbortedRead();
    if (refused !== undefined) return refused;
    const opened = this.open('step', TEST_STEP_API, this.redactText(rawTitle), stepStack(this.projectRoot), {}, this.enclosingGroup());
    const step: ActiveGroup = Object.assign(opened, { rethrown: new Set<unknown>(), inside: new Set<Promise<unknown>>() });
    const promise = this.executeGroup(step, body, options);
    step.pending = promise;
    this.runsInside(step.group, promise);
    return promise;
  }

  /**
   * The rejection of a step called in an `expect.poll` read or a `toPass`
   * block that already ended, or nothing when the step may start. A hook or
   * test may set a provider key after the session opened, so a step that
   * starts takes them in before its label is redacted.
   */
  private refuseInAbortedRead(): Promise<never> | undefined {
    const reading = readSignal();
    if (reading?.aborted === true) {
      const error = abortError(reading, cancelledError);
      markAbandonedRejection(error);
      return Promise.reject(error);
    }
    registerProviderKeys(process.env);
    return undefined;
  }

  private async executeGroup<T>(step: ActiveGroup, body: () => T | Promise<T>, options: StepGroupOptions): Promise<T> {
    const { record } = step;
    const startedMs = Date.now();
    const reading = readSignal();
    const cut = this.cutAfterCallsInside(step, this.cutSignal(reading, options.signal));
    try {
      const work = this.inside({ group: step }, async () => body());
      // A body waiting on something that is no step would never end it.
      return await (cut === undefined ? work : withAbort(work, cut.signal, () => cut.signal.reason));
    } catch (thrown) {
      // The body may have set a provider key since the step started, and quote it in what it threw.
      registerProviderKeys(process.env);
      if (step.abandoned || reading?.aborted === true) markAbandonedRejection(thrown);
      if (step.abandoned) throw thrown;
      if (options.passesThrough?.(thrown) !== true) {
        const error = classifyError(thrown);
        record.status = failedStatus(error, thrown);
        if (!step.rethrown.has(thrown)) record.error = serializeError(error, { projectRoot: this.projectRoot, redact: this.redact });
      }
      step.group?.rethrown.add(thrown);
      throw thrown;
    } finally {
      cut?.release();
      this.active.delete(record.id);
      if (!step.abandoned) {
        record.durationMs = Date.now() - startedMs;
        this.publishEnd(record);
      }
    }
  }

  /**
   * A signal that aborts with the step's own cancellation once `signal` has
   * and the calls running inside `group` have ended. Their engine calls are
   * cut by the same abort, and each keeps its own outcome: a `test.step` that
   * ended first would leave them running past the body, to be recorded as
   * not awaited. A step that waited for such a call does not record the
   * cancellation again.
   */
  private cutAfterCallsInside(group: ActiveGroup, signal: AbortSignal | undefined): { readonly signal: AbortSignal; release(): void } | undefined {
    if (signal === undefined) return undefined;
    const after = new AbortController();
    const cut = async (): Promise<void> => {
      const cancelled = new TestError('CANCELLED', `${group.record.api} cancelled`);
      if (group.inside.size > 0) group.rethrown.add(cancelled);
      // A body may answer a cut call by starting another.
      while (group.inside.size > 0) await Promise.allSettled(group.inside);
      after.abort(cancelled);
    };
    if (signal.aborted) void cut();
    else signal.addEventListener('abort', cut, { once: true });
    return { signal: after.signal, release: () => signal.removeEventListener('abort', cut) };
  }

  /** Keeps `call` among what runs inside `group` until it settles. */
  private runsInside(group: ActiveGroup | undefined, call: Promise<unknown>): void {
    if (group === undefined) return;
    group.inside.add(call);
    const ended = (): void => void group.inside.delete(call);
    call.then(ended, ended);
  }

  /**
   * Pauses the attempt at `screen.pause()` until `hold.ask` resolves. Without
   * `hold`, as in a program or an MCP session, it returns right away.
   *
   * With `hold`, the call fails outside a holdable part of the attempt or
   * inside another step or an `expect.poll` read or a `toPass` block. The timers there keep
   * running during a pause.
   *
   * The pause and any error that ends it are reported at the test line that
   * called it, even if the runner sent the error from another process.
   */
  async pause(): Promise<void> {
    if (this.hold === undefined) {
      return;
    }

    const request: StepHoldRequest = { kind: 'pause', number: 0, api: 'screen.pause', label: '' };
    const stack = stepStack(this.projectRoot);
    const source = sourceLocation(stack, this.projectRoot);
    const pause: HeldPause = { api: request.api, owner: this.owner, stack, cancel: new AbortController(), promise: Promise.resolve() };

    try {
      // Teardown's separate timer would count time spent paused.
      // Code the test didn't await would pause a test that has ended.
      if (!this.holdable) {
        throw new TestError(
          'INVALID_ARGUMENT',
          withHint(
            `${request.api}() was called after the test body ended (in an afterEach hook, a fixture teardown, or code the test did not await)`,
            'call it in fixture setup, a beforeEach hook, or the test body, and await it',
          ),
        );
      }

      // Another step or an `expect.poll` read or a `toPass` block has a separate timer that
      // counts the pause.
      if (this.current() !== undefined || readSignal() !== undefined) {
        throw new TestError(
          'INVALID_ARGUMENT',
          withHint(
            `${request.api}() was called inside another step (an onAction hook or a project tool), an expect.poll read, or a toPass block`,
            'call it between steps in fixture setup, a beforeEach hook, or the test body',
          ),
        );
      }

      this.pauses.add(pause);
      pause.promise = this.hold.ask(source === undefined ? request : { ...request, source }, pause.cancel.signal);
      await pause.promise;
    } catch (cause) {
      if (cause instanceof Error) {
        relocateStack(cause, stack);
      }

      // Only `abandonRunning` cancels a pause and records its failure.
      if (pause.cancel.signal.aborted) {
        markAbandonedRejection(cause);
      }

      throw cause;
    } finally {
      this.pauses.delete(pause);
    }
  }

  /**
   * Waits at the hold, then starts the step as if it were called now: its
   * index, start, and verification boundary are those of its release, so
   * steps called together in one `Promise.all` keep their call order.
   * The prompt uses the position the step would get if the pending holds
   * started in order with no other steps recorded between them.
   */
  private runHeld<T>(ask: RecorderHold['ask'], call: HeldCall, body: () => Promise<T>): Promise<T> {
    const source = sourceLocation(call.stack, this.projectRoot);
    this.held.add(call);
    const number = this.steps.length + this.held.size;
    const promise = (async () => {
      try {
        await ask({ kind: 'step', number, api: call.api, label: call.label, ...(source === undefined ? {} : { source }) }, call.cancel.signal);
        // Released in the same turn the body abandoned it: it must not run.
        call.cancel.signal.throwIfAborted();
      } catch (cause) {
        // Only `abandonRunning` cancels a call: its failure is recorded, so
        // whatever wrapped the call must not reach the worker as a stray.
        if (call.cancel.signal.aborted) markAbandonedRejection(cause);
        throw cause;
      } finally {
        this.held.delete(call);
      }
      return this.start(call.kind, call.api, call.label, call.stack, body, call.options, call.group);
    })();
    call.promise = promise;
    return promise;
  }

  /** Records the step as started now and runs its body inside its `test.step`, if any. */
  private start<T>(
    kind: StepKind,
    api: string,
    label: string,
    stack: string | undefined,
    body: () => Promise<T>,
    options: StepRunOptions,
    group: ActiveGroup | undefined,
  ): Promise<T> {
    const step = this.open(kind, api, label, stack, options, group);
    const promise = this.execute(step, body, options);
    step.pending = promise;
    this.runsInside(group, promise);
    return promise;
  }

  /** Mints a step's record at the next index, started now in the running phase. */
  private file(step: Pick<StepRecord, 'kind' | 'api' | 'label'> & { readonly [Key in 'source' | 'agent' | 'parent']?: StepRecord[Key] | undefined }): StepRecord {
    const index = this.report.opened;
    this.report.opened += 1;
    const record: StepRecord = {
      id: `${this.idPrefix}:${index}`,
      index,
      kind: step.kind,
      api: step.api,
      label: step.label,
      ...(this.actor === undefined ? {} : { actor: this.actor }),
      ...(step.parent === undefined ? {} : { parent: step.parent }),
      ...(step.source === undefined ? {} : { source: step.source }),
      status: 'passed',
      startedAt: timestamp(),
      durationMs: 0,
      events: [],
      ...(step.agent === undefined ? {} : { agent: step.agent }),
      ...(this.report.phase === undefined ? {} : { phase: this.report.phase }),
      artifacts: [],
    };
    this.steps.push(record);
    // Actor names can be reused. Keep references to this context's own steps for its agent.
    if (this.report !== this) this.report.steps.push(record);
    return record;
  }

  /** Once no report needs the full history, keep a bounded window for agent prompts. */
  limitHistory(count = 500): void {
    this.retainSteps = count;
  }

  /** Records a step as started now and tells reporters. */
  private open(kind: StepKind, api: string, label: string, stack: string | undefined, options: StepRunOptions, group: ActiveGroup | undefined): ActiveStep {
    const record = this.file({ kind, api, label, source: sourceLocation(stack, this.projectRoot), agent: options.agent, parent: group?.record.index });
    const step: ActiveStep = { record, group, owner: this.owner, ...(stack === undefined ? {} : { stack }) };
    this.active.set(record.id, step);
    // Only a finished step is dropped, and only from the front, so a running
    // one keeps its record, the one opened here included: with nothing
    // retained it is still there for `abandonRunning` to fail.
    while (this.retainSteps !== undefined && this.steps.length > this.retainSteps && !this.active.has(this.steps[0]!.id)) this.steps.shift();
    this.publishStart(record);
    for (const { line, at } of this.earlyNavigations.splice(0)) this.fileNavigation(record, line, at);
    for (const { network, at } of this.earlyNetwork.splice(0)) this.fileNetwork(record, network, at);
    return step;
  }

  /** What cuts a running step: the attempt's signal, and that of the `expect.poll` read or `toPass` block it runs in. */
  private cutSignal(reading: AbortSignal | undefined, also?: AbortSignal): AbortSignal | undefined {
    const signals = [reading, this.signal, also].filter((signal) => signal !== undefined);
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  }

  private async execute<T>(step: ActiveStep, body: () => Promise<T>, options: StepRunOptions): Promise<T> {
    const { record } = step;
    const startedMs = Date.now();
    const reading = readSignal();
    const signal = this.cutSignal(reading);
    try {
      // Model calls made inside the body are attributed to this step.
      const work = this.inside({ record }, () => withAiTraceStep(record.api, record.label, body));
      const result = await (signal === undefined ? work : withAbort(work, signal, () => new TestError('CANCELLED', `${record.api} cancelled`)));
      if (step.abandoned) return result;
      record.durationMs = Date.now() - startedMs;
      if (step.completion !== undefined) {
        step.completion.firstCheck = this.report.opened;
        this.report.completedAgents += 1;
        step.completion.completionOrder = this.report.completedAgents;
      }
      if (options.verifies === true) this.report.lastVerified = Math.max(this.report.lastVerified, record.index);
      return result;
    } catch (thrown) {
      registerProviderKeys(process.env);
      // A step that failed on its own, or that another abort reached first, keeps that failure.
      const name = step.named;
      const cause = name !== undefined && thrown === name.reason ? name.error : thrown;
      const failure = modelFailure(cause, this.redact ?? processSecrets.redact);
      if (step.abandoned) {
        const rejection = failure ?? cause;
        markAbandonedRejection(rejection);
        throw rejection;
      }
      record.durationMs = Date.now() - startedMs;
      const failed = classifyError(cause);
      // A step that fails as its phase's deadline arrives lost to the deadline: it is cut, as the timeout cuts a step still running.
      const cut = failed.code !== 'CANCELLED' && this.phaseTimeout?.timeOutIfDue() === true ? cancelledError(failure ?? cause) : undefined;
      const error = cut ?? failed;
      record.status = failedStatus(error, cause);
      record.error = serializeError(error, { projectRoot: this.projectRoot, redact: this.redact });
      // A test catching a handle failure must see the same public code as the step report.
      const onward = cut ?? failure ?? (this.redactThrown || asEngineError(cause) !== undefined ? error : cause);
      if (reading?.aborted === true && (error.code === 'CANCELLED' || thrown === reading.reason)) {
        markAbandonedRejection(onward);
      }
      if (failure === undefined && this.redactThrown && this.redact !== undefined) redactErrorInPlace(error, this.redact);
      step.group?.rethrown.add(onward);
      throw onward;
    } finally {
      this.active.delete(record.id);
      // An abandoned step reported its end when the body returned; what it did since is not the test's.
      if (!step.abandoned) {
        this.finalizeAgentRecord(record, record.error?.message ?? `${record.api} ${record.status}`);
        this.settleScreen(record, step.seenScreen);
        this.publishEnd(record);
      }
    }
  }

  /**
   * Fails every step still running once the code that started it has
   * settled (the test body, a hook, a fixture), and returns the error that
   * names them, or nothing when every step was awaited. The error says
   * which code left the step running: the `owner` it was started under.
   * Each such step is recorded as failed at the line it was called on, its
   * later outcome is dropped, and its rejection is observed here: a step its
   * code abandoned must not take the worker down as an unhandled rejection.
   * Waiting pauses are cancelled the same way.
   */
  abandonRunning(): TestError | undefined {
    // A step still held never ran: it is recorded here, at its call, so it
    // fails like one the body left running, and its hold is let go.
    const held = [...this.held].map((call) => {
      this.held.delete(call);
      call.cancel.abort();
      const step = this.open(call.kind, call.api, call.label, call.stack, call.options, call.group);
      step.pending = call.promise;
      return step;
    });
    // A pause doesn't record a step, so it's cancelled here.
    const pauses = [...this.pauses];
    for (const pause of pauses) {
      this.pauses.delete(pause);
      pause.cancel.abort();
      this.abandonedPromises.push(pause.promise);
    }
    const running = [...this.active.values()].filter((step) => step.abandoned === undefined);
    const count = running.length + pauses.length;
    const [pause] = pauses;
    let first: TestError | undefined;
    if (pause !== undefined) {
      const more = count > 1 ? ` and ${count - 1} more` : '';
      first = new TestError(
        'STEP_NOT_AWAITED',
        withHint(`${pause.owner} returned before ${pause.api}()${more} finished`, 'put `await` in front of screen.pause()'),
      );
      relocateStack(first, pause.stack);
    }
    for (const step of running) {
      const { record } = step;
      const more = first === undefined && count > 1 ? ` and ${count - 1} more` : '';
      const error = new TestError(
        'STEP_NOT_AWAITED',
        withHint(
          `${step.owner} returned before ${callName(record)}${more} finished`,
          record.kind === 'step' ? "put `await` in front of test.step(); a fixture can't call use() inside one" : 'put `await` in front of every step call',
        ),
      );
      relocateStack(error, step.stack);
      first ??= error;
      step.abandoned = true;
      record.status = 'failed';
      this.finalizeAgentRecord(record, error.message);
      record.durationMs = Math.max(0, Date.now() - Date.parse(record.startedAt));
      record.error = serializeError(error, { projectRoot: this.projectRoot, redact: this.redact });
      if (step.pending !== undefined) {
        step.pending.catch(() => undefined);
        this.abandonedPromises.push(step.pending);
      }
      this.publishEnd(record);
    }
    // No body runs for a held step, so nothing else ends what it started.
    for (const { record } of held) this.active.delete(record.id);
    return first;
  }

  /**
   * Names every step still running in the error it fails with once the
   * recorder's signal aborts with `reason`: what `error` builds for the call,
   * at the line that made it. Call it right before that abort. Unlike
   * `abandonRunning`, nothing is recorded as not awaited and no rejection is
   * observed: a program closes a session to cancel what runs on it, and the
   * calls it cut are its own to handle.
   */
  nameRunning(reason: Error, error: (call: string) => Error): void {
    for (const step of this.active.values()) {
      const named = error(callName(step.record));
      relocateStack(named, step.stack);
      step.named = { reason, error: named };
    }
  }

  /** Resolves once every abandoned step has settled, however it did; the caller bounds the wait. */
  async settleAbandoned(): Promise<void> {
    await Promise.allSettled(this.abandonedPromises);
  }

  /**
   * Freezes live agent metrics before the step ends or is abandoned, and ensures
   * unfinished `agent.assert` steps with model calls still satisfy the report-1 schema.
   */
  private finalizeAgentRecord(record: StepRecord, fallbackExplanation: string): void {
    if (record.kind !== 'agent') return;
    record.metrics = record.metrics === undefined
      ? {
        modelCalls: record.events.filter((item) => item.kind === 'model').length,
        actionSteps: 0,
        observationBytes: record.visionOnly === true
          ? 0
          : record.events.reduce(
            (max, item) => (item.kind === 'observation' && item.bytes !== undefined ? Math.max(max, item.bytes) : max),
            0,
          ),
        contextBytes: 0,
        ledgerBytes: 0,
      }
      : { ...record.metrics };
    if (record.api === 'agent.assert' && record.metrics.modelCalls >= 1) {
      record.observationRevision ??= 'abandoned';
      record.explanation ??= this.redact?.(fallbackExplanation) ?? fallbackExplanation;
    }
  }

  private publishEnd(record: StepRecord): void {
    this.onProgress?.({
      phase: 'end',
      kind: record.kind,
      api: record.api,
      label: record.label,
      status: record.status,
      durationMs: record.durationMs,
      modelCalls: record.events.filter((event) => event.kind === 'model').length,
      ...(record.cache === undefined ? {} : { cache: { mode: record.cache.mode, ...(record.cache.reason === undefined ? {} : { reason: record.cache.reason }) } }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.explanation === undefined ? {} : { explanation: record.explanation }),
    }, record);
  }

  /**
   * Attaches an artifact ID to the running step, or to the most recent step
   * when none is running. The running step wins so a step that ran a nested
   * step (a fixture call that clicked a link, say) still owns what it produced.
   */
  attachArtifact(artifactId: string): void {
    this.captureAttachment().attach(artifactId);
  }

  /**
   * Captures the step that owns an artifact right now, so an asynchronous
   * write (such as a streamed download) still attaches to the step that
   * triggered it after that step returns.
   */
  captureAttachment(): { readonly stepId: string | undefined; readonly attach: (artifactId: string) => void } {
    // Cleanup outside a scope may attach to the last step. Work inherited
    // from a closed scope must never attach to a newer step.
    const target = this.scope()?.record === undefined ? this.lastOwn() : this.current();
    return {
      stepId: target?.id,
      attach: (artifactId: string): void => {
        if (target !== undefined) target.artifacts.push(artifactId);
      },
    };
  }

  /** Records one child event of the running step. */
  recordEvent(event: StepEvent): void {
    const current = this.current();
    if (current === undefined) return;
    if (event.network !== undefined) {
      const safeUrl = networkUrlLabel(this.redactText(event.network.url)).trim();
      if (safeUrl === '') return;
      const normalized = safeUrl === event.network.url ? event : { ...event, network: { ...event.network, url: safeUrl } };
      this.push(current, normalized);
      return;
    }
    this.push(current, event);
  }

  /**
   * Keeps one thing the app did on its own, with the step running in this
   * async context, else the step that started last: an engine reports from
   * its own event callbacks, outside any step's context, so a request that
   * fails after a tap resolved lands with the tap. A log line goes to the
   * attempt's app log (`appLog`), within `APP_LOG_LIMITS`, and a console
   * line or an error also to `appLogs`, whole; where the app went is an
   * event of the step, and one before the first step waits for it.
   */
  recordAppEvent(event: AppEvent, at: string = timestamp()): void {
    const target = this.current() ?? this.lastOwn();
    if (event.kind === 'navigation') {
      if (target === undefined) {
        // A step takes no more events than this, so no more wait for one.
        if (this.earlyNavigations.length < this.maxEventsPerStep) this.earlyNavigations.push({ line: event.line, at });
      }
      else this.fileNavigation(target, event.line, at);
      return;
    }
    if (event.kind === 'network') {
      // Redact before stripping query/fragment so secrets spanning path and query never leave their path behind.
      const safeUrl = networkUrlLabel(this.redactText(event.network.url)).trim();
      if (safeUrl === '') return;
      const network = safeUrl === event.network.url ? event.network : { ...event.network, url: safeUrl };
      // File delayed async network events under the step active when the request started, not when the body read finished.
      const networkTarget = this.stepForTime(network.startedAt) ?? target;
      if (isNetworkErrorOrWarning(network)) {
        const level = network.error !== undefined || (network.status ?? 0) >= 500 ? 'error' : 'warning';
        this.pushAppLog({ source: 'network', level, text: this.networkRawLine(network) }, at, networkTarget);
      }
      if (networkTarget === undefined) {
        const earlyCap = NETWORK_LOG_LIMITS.perStep * 2;
        if (this.earlyNetwork.length < earlyCap) {
          this.earlyNetwork.push({ network, at });
        } else if (isNetworkErrorOrWarning(network)) {
          const oldestInfo = this.earlyNetwork.findIndex(({ network: held }) => !isNetworkErrorOrWarning(held));
          if (oldestInfo !== -1) {
            this.earlyNetwork.splice(oldestInfo, 1);
            this.earlyNetwork.push({ network, at });
          }
        }
      } else {
        this.fileNetwork(networkTarget, network, at);
      }
      return;
    }
    this.pushAppLog(event.entry, at, target);
  }

  private pushAppLog(entry: AppLogEntry, at: string, target: StepRecord | undefined): void {
    this.appLogs.push(entry, at);
    // The report's app log has no debug level: debug entries are for `app.logs` alone.
    if (entry.level === 'debug') return;
    const counted = entry.level === 'info' ? 'info' : 'errorsAndWarnings';
    if (this.loggedCounts[counted] >= APP_LOG_LIMITS[counted]) return;
    this.loggedCounts[counted] += 1;
    const { location } = entry;
    const line = entry.text.replace(/\s+/g, ' ').trim();
    const raw =
      entry.source === 'console' && location !== undefined && location.url !== ''
        ? `${line} (at ${location.url}${location.line === undefined ? '' : `:${location.line}`})`
        : line;
    // Redacted now, while a session beside this one still shares its secrets, and cut only to `KEPT_APP_LOG_CHARS` until read.
    registerProviderKeys(process.env);
    const text = bound(this.redactText(raw), KEPT_APP_LOG_CHARS);
    this.logged.push({ source: entry.source, level: entry.level, text, at, ...(target === undefined ? {} : { step: target.index }) });
  }

  /**
   * What the app logged this attempt, oldest first. Redacted again with
   * what the attempt has learned since each line arrived, before it is cut,
   * so no cut leaves the head of a secret behind.
   */
  appLog(): readonly AppLogRecord[] {
    registerProviderKeys(process.env);
    return this.logged.map((record) => ({ ...record, text: bound(this.redactText(record.text), MAX_EVENT_DETAIL_CHARS) }));
  }

  /**
   * Notes a screen the running step saw; the newest one stands. `read`
   * renders it, redacted, and runs once, when the step ends, so a step that
   * observes many times pays for one. A screen no step is running for (the
   * failure evidence, a launch) is the trace's only through the screen at failure.
   */
  recordScreen(read: () => ScreenText | undefined): void {
    const step = this.currentStep();
    if (step !== undefined) step.seenScreen = read;
  }

  /** Compares the last screen a step saw with the one before it, once the step has ended. */
  private settleScreen(record: StepRecord, read: (() => ScreenText | undefined) | undefined): void {
    if (read === undefined) return;
    let screen: ScreenText | undefined;
    try {
      screen = read();
    } catch {
      return;
    }
    if (screen === undefined) return;
    record.screen = compareScreens(this.lastScreen, screen);
    this.lastScreen = { step: record.index, screen };
  }

  private fileNavigation(target: StepRecord, line: string, at: string): void {
    this.push(target, { kind: 'navigation', startedAt: at, durationMs: 0, status: 'passed', detail: line.replace(/\s+/g, ' ').trim() });
  }

  private redactMethod(raw: string): string {
    const trimmed = raw.replace(/\s+/g, ' ').trim();
    const redacted = this.redactText(trimmed);
    return bound(redacted === trimmed && /^[a-zA-Z]+$/.test(redacted) ? redacted.toUpperCase() : redacted, MAX_NETWORK_META_CHARS);
  }

  /**
   * Redacts and bounds a network event whose `url` was already normalized once
   * with `navigationLabel`. Kept idempotent on already-redacted URLs (e.g. a
   * `<secret:name>` placeholder in a hostname mirrored from a guest recorder).
   */
  private redactNetwork(network: StepEventNetwork): StepEventNetwork {
    const allowBody = network.status !== undefined && network.status >= 400;
    // Redacted before it is cut, so no cut leaves the head of a secret behind.
    const clean = (text: string, max: number): string => bound(this.redactText(text.replace(/\s+/g, ' ').trim()), max);
    const method = this.redactMethod(network.method);
    const body = allowBody && network.responseBody !== undefined ? bound(this.redactText(network.responseBody).trim(), NETWORK_LOG_LIMITS.errorBodyChars) : undefined;
    return obj({
      method,
      url: clean(network.url, MAX_NETWORK_URL_CHARS),
      status: network.status,
      error: network.error === undefined ? undefined : clean(network.error, MAX_EVENT_DETAIL_CHARS),
      resourceType: network.resourceType === undefined ? undefined : clean(network.resourceType, MAX_NETWORK_META_CHARS),
      contentType: network.contentType === undefined ? undefined : clean(network.contentType, MAX_NETWORK_META_CHARS),
      responseBytes: network.responseBytes,
      responseBody: body === '' ? undefined : body,
    });
  }

  /**
   * Finds the non-group own step active at `startedAt` (preferring one whose
   * execution interval contains `eventMs`, falling back to the latest started
   * at or before `eventMs`), so delayed body reads stay with their initiating step.
   */
  private stepForTime(startedAt: string | undefined): StepRecord | undefined {
    if (startedAt === undefined) return undefined;
    const eventMs = Date.parse(startedAt);
    if (!Number.isFinite(eventMs)) return undefined;
    let fallback: StepRecord | undefined;
    for (let index = this.steps.length - 1; index >= 0; index -= 1) {
      const candidate = this.steps[index]!;
      if (candidate.actor !== this.actor || candidate.kind === 'step') continue;
      const stepMs = Date.parse(candidate.startedAt);
      if (!Number.isFinite(stepMs) || stepMs > eventMs) continue;
      if (this.active.has(candidate.id) || eventMs <= stepMs + candidate.durationMs) {
        return candidate;
      }
      fallback ??= candidate;
    }
    return fallback;
  }

  private networkRawLine(network: AppNetworkEvent): string {
    const reason = network.statusText !== undefined && network.statusText !== '' ? ` ${network.statusText}` : '';
    const statusPart = network.status === undefined ? undefined : `${network.status}${reason}`;
    const outcome = [statusPart, network.error].filter((part) => part !== undefined && part !== '').join(' ');
    const method = this.redactMethod(network.method);
    return `${method} ${network.url}${outcome === '' ? '' : ` ${outcome}`}`.replace(/\s+/g, ' ').trim();
  }

  private fileNetwork(target: StepRecord, raw: AppNetworkEvent, at: string): void {
    const isError = isNetworkErrorOrWarning(raw);
    const bucket = isError ? 'errors' : 'info';
    const last = lastNetworkEvent(target);

    let stepNetworkCount = 0;
    let oldestInfoIndex = -1;
    for (let index = 0; index < target.events.length; index += 1) {
      const existing = target.events[index]!;
      if (existing.kind !== 'network') continue;
      stepNetworkCount += 1;
      if (oldestInfoIndex === -1 && existing.network !== undefined && !isNetworkErrorOrWarning(existing.network)) {
        oldestInfoIndex = index;
      }
    }
    // Skip redaction work when quotas already reject this event and it cannot fold into the final event.
    const mightFold =
      last?.network !== undefined &&
      last.network.status === raw.status &&
      (last.network.error === undefined) === (raw.error === undefined);
    if (!mightFold) {
      if (this.report.networkCounts[bucket] >= NETWORK_LOG_LIMITS[bucket]) return;
      if ((stepNetworkCount >= NETWORK_LOG_LIMITS.perStep || target.events.length >= this.maxEventsPerStep) && (!isError || oldestInfoIndex === -1)) {
        return;
      }
    }

    const redacted = this.redactNetwork(raw);
    // Keep the step event's `detail` byte-for-byte identical to the mirrored `appLog` text so renderers deduplicate cleanly.
    const rawLine = this.networkRawLine(raw);
    const detail = bound(this.redactText(rawLine), MAX_EVENT_DETAIL_CHARS);
    const durationMs = raw.durationMs ?? 0;
    const startedAt = raw.startedAt ?? at;
    const status: StepEvent['status'] = redacted.error !== undefined || (redacted.status ?? 0) >= 500 ? 'failed' : 'passed';

    const foldInto = (existing: StepEvent): void => {
      existing.count = (existing.count ?? 1) + 1;
      existing.durationMs = durationMs;
    };

    // Fold consecutive identical requests (e.g. polling endpoints) before charging quotas.
    if (last?.network !== undefined && last.detail === detail && sameNetworkFold(last.network, redacted)) {
      foldInto(last);
      return;
    }

    // Check attempt-wide error body char budget without charging yet; drop body if over budget.
    let storedNetwork = redacted;
    let bodyCharsCharged = 0;
    if (redacted.responseBody !== undefined) {
      if (this.report.networkBodyChars + redacted.responseBody.length <= NETWORK_LOG_LIMITS.errorBodyBudgetChars) {
        bodyCharsCharged = redacted.responseBody.length;
      } else {
        const { responseBody: _dropped, ...withoutBody } = redacted;
        storedNetwork = withoutBody;
      }
    }
    if (storedNetwork !== redacted && last?.network !== undefined && last.detail === detail && sameNetworkFold(last.network, storedNetwork)) {
      foldInto(last);
      return;
    }

    if (this.report.networkCounts[bucket] >= NETWORK_LOG_LIMITS[bucket]) return;

    // Enforce per-step cap; an error/warning may evict the oldest 2xx/3xx request on the step and refund its count quota.
    if (stepNetworkCount >= NETWORK_LOG_LIMITS.perStep || target.events.length >= this.maxEventsPerStep) {
      if (!isError || oldestInfoIndex === -1) return;
      target.events.splice(oldestInfoIndex, 1);
      this.report.networkCounts.info = Math.max(0, this.report.networkCounts.info - 1);
    }
    if (target.events.length >= this.maxEventsPerStep) return;

    this.report.networkBodyChars += bodyCharsCharged;
    this.report.networkCounts[bucket] += 1;
    this.appendEvent(target, { kind: 'network', startedAt, durationMs, status, count: 1, detail, network: storedNetwork });
  }

  /** Appends an event to a step, its prose redacted, within the per-step cap. */
  private push(step: StepRecord, event: StepEvent): void {
    // Redacted before it is cut, so no cut leaves the head of a secret behind.
    const detail = event.detail === undefined ? undefined : bound(this.redactText(event.detail), MAX_EVENT_DETAIL_CHARS);
    const network = event.network === undefined ? undefined : this.redactNetwork(event.network);
    const reasoning = event.reasoning === undefined ? undefined : this.forReport(event.reasoning);
    const redacted: StepEvent = {
      ...event,
      ...(detail === undefined ? {} : { detail }),
      ...(network === undefined ? {} : { network }),
      ...(reasoning === undefined ? {} : { reasoning }),
    };
    this.appendEvent(step, redacted);
  }

  /** Appends an already-redacted event to a step within the per-step cap and notifies listeners. */
  private appendEvent(step: StepRecord, redacted: StepEvent): void {
    if (step.events.length >= this.maxEventsPerStep) return;
    step.events.push(redacted);
    this.onProgress?.({ phase: 'event', api: step.api, event: redacted }, step);
  }

  /**
   * Tells reporters the trace cache has the running step (`true`), or has
   * handed it to the model (`false`). Nothing is recorded: the step's `cache`
   * detail says how the replay went. Outside a running step this is a no-op,
   * as `recordEvent` is.
   */
  replaying(active: boolean): void {
    const current = this.current();
    if (current === undefined) return;
    this.onProgress?.({ phase: 'replay', api: current.api, active }, current);
  }

  /**
   * Tells reporters what the running step waits on now; the phase's `event`
   * later reports how it went. Nothing is recorded. Outside a running step
   * this is a no-op, as `recordEvent` is.
   */
  activity(activity: StepActivity): void {
    const current = this.current();
    if (current === undefined) return;
    this.onProgress?.({ phase: 'activity', api: current.api, activity }, current);
  }

  /** Merges agent metrics, provenance, and judgment detail into the running step. */
  attachAgentDetails(details: StepAgentDetails): void {
    const current = this.current();
    if (current === undefined) return;
    if (details.metrics !== undefined) current.metrics = details.metrics;
    // A key given as a model id or an agent's model label is redacted like any other text the report holds.
    if (details.model !== undefined) current.model = { ...details.model, provider: processSecrets.redact(details.model.provider), model: processSecrets.redact(details.model.model) };
    if (details.cache !== undefined) current.cache = this.cacheForReport(details.cache);
    if (details.observationRevision !== undefined) {
      current.observationRevision = details.observationRevision;
    }
    if (details.observationTruncated !== undefined) {
      current.observationTruncated = details.observationTruncated;
    }
    if (details.explanation !== undefined) {
      current.explanation = this.redact?.(details.explanation) ?? details.explanation;
    }
    if (details.visionInput !== undefined) current.visionInput = details.visionInput;
    if (details.visionDegraded !== undefined) current.visionDegraded = details.visionDegraded;
    if (details.visionOnly !== undefined) current.visionOnly = details.visionOnly;
    if (details.turns !== undefined) {
      current.turns = details.turns.map((turn) => ({ ...turn, calls: turn.calls.map((call) => this.forReport(call)), outcome: this.forReport(turn.outcome) }));
    }
  }

  /** Prose a context's agent already redacted with its own ledger, redacted again by the test's for the record they share. */
  private forReport(text: string): string {
    return this.report === this ? text : this.report.redactText(text);
  }

  /** Records the viewport a step established. */
  attachViewport(viewport: { width: number; height: number; scale: number }): void {
    const current = this.current();
    if (current !== undefined) current.viewport = viewport;
  }

  /** Every step of the attempt, each context's among the others in the order they began. */
  all(): readonly StepRecord[] {
    return this.report.steps;
  }

  /** Steps of this recorder's own context whose execution has finished, e.g. as prior-step prompt context. */
  completed(): readonly StepRecord[] {
    return this.steps.filter((step) => step.actor === this.actor && !this.active.has(step.id));
  }

  /** The report may know values that an older recording or a guest session did not. */
  private cacheForReport(told: StepCacheRecord): StepCacheRecord {
    const cache = told.detail === undefined ? told : { ...told, detail: this.forReport(told.detail) };
    if (cache.recordedBy === undefined) return cache;
    const { recordedBy, ...rest } = cache;
    const redact = this.redact ?? processSecrets.redact;
    const model = readRecordedModel({ provider: redact(recordedBy.provider), model: redact(recordedBy.model) }, MAX_TRACE_DESCRIPTOR_CHARS);
    return model === undefined ? rest : { ...rest, recordedBy: model };
  }

  /** The last call on this recorder's own context, the one an event with no running step belongs to; a `test.step` is a name over calls, not one. */
  private lastOwn(): StepRecord | undefined {
    return this.steps.findLast((step) => step.actor === this.actor && step.kind !== 'step');
  }

  /** This recorder's scope in the running async context. */
  private scope(): StepScope | undefined {
    return scopes.getStore()?.get(this.scopeKey);
  }

  /** Runs `body` with `scope` laid over this recorder's own, and every other recorder's as it is here. */
  private inside<T>(scope: StepScope, body: () => T): T {
    return scopes.run(new Map(scopes.getStore()).set(this.scopeKey, { ...this.scope(), ...scope }), body);
  }

  /** The step whose body this call runs inside, unless it ended or was abandoned. */
  private currentStep(): ActiveStep | undefined {
    const record = this.scope()?.record;
    const step = record === undefined ? undefined : this.active.get(record.id);
    return step?.abandoned === undefined ? step : undefined;
  }

  private current(): StepRecord | undefined {
    return this.currentStep()?.record;
  }

  /** The innermost `test.step` still running that this call is inside; one that ended is no parent to work it left behind. */
  private enclosingGroup(): ActiveGroup | undefined {
    for (let group = this.scope()?.group; group !== undefined; group = group.group) {
      if (this.active.has(group.record.id) && group.abandoned === undefined) return group;
    }
    return undefined;
  }

  /** Tells that `record`'s step began, from where the test called it. */
  private publishStart(record: StepRecord): void {
    const { kind, api, label, source } = record;
    this.onProgress?.({ phase: 'start', kind, api, label, ...(source === undefined ? {} : { source }) }, record);
  }
}
