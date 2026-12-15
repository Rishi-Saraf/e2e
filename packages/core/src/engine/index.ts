/**
 * The engine contract: the typed, model-free body of one target.
 *
 * An engine never talks to a model. Its handle declares members - `observe`,
 * `perform`, `locate`, `storage`, `artifacts`, `extend` - and the harness
 * grades what a target can do from them: `observe` unlocks the judgment tier
 * and prompt snapshots, `perform` unlocks the harness-routed node actions
 * (the agent's grammar verbs and the `screen` tier's actions alike), `locate`
 * unlocks `screen`/`expect`. Every piece of model-facing vocabulary is an
 * agent-side `defineTool`.
 *
 * Core knows this contract and never an engine's internals. The one platform
 * noun here is `platform`, the label an engine declares it drives and its
 * target inherits; no member's shape depends on it.
 *
 * The lifecycle has three stages: `prepare` once per run in the orchestrator,
 * `start` once per worker or host, and `open` once per isolated handle (a
 * test's context, and each `context.create()`). Every operation is a member
 * of the handle `open` returns and takes its `EngineCall` last; what the
 * handle declares is what the target can do while it is open.
 *
 * Core checks each handle as it opens: a malformed one fails loudly instead
 * of silently demoting itself to a lower tier.
 */

import type { engineExtension, engineSurfaceTypes } from '../internal/brands.ts';
// Semantics the spec requires every engine to reproduce exactly, exported so
// an engine never carries its own copy: the runner error taxonomy,
// text-pattern matching, locator resolution over a semantic tree, URL
// matching, assertion polling, option-bag validation, the JSON-value rules,
// and the unknown-key check config options get.
export { ConfigurationError, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
export { rejectUnknownKeys, rejectUnknownOptions, timeoutOption } from '../internal/options.ts';
export { validateJsonValue, type JsonValueRules } from '../internal/json-value.ts';
export { describePattern, matchesText, toTextPattern } from '../internal/text.ts';
export { resolveExpression, type ResolveExpressionOptions } from './resolve.ts';
export type { TestContext, TestWindowContext, TextMatch } from '../types.ts';
export { callAborted, CallBudget, raceAbort, translateCallFailure, waitDeadline, type CallFailureTranslation } from './timing.ts';
export { Deadline, pollCondition, sleep, withTimeout, withinCleanupBudget, type PollConditionOptions } from '../internal/time.ts';
export { navigationLabel, resolveNavigationUrl, sameSite, urlMatches, type NormalizedBaseUrl } from '../internal/urls.ts';
export { assertScreenLocator, customLocator, expectable, scopeScreen, type CustomLocatorOptions } from './extend.ts';
import type { NormalizedBaseUrl } from '../internal/urls.ts';
import type { AgentTool, App, JsonPrimitive, JsonValue, Keyboard, LogLevel, LogLocation, Screen, ScreenScope, Secret } from '../types.ts';
import type { DeprecatedContextAlias } from '../types/fixtures.ts';
import type {
  EngineCall,
  KeyModifier,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';

export type {
  CustomLocatorExpression,
  EngineCall,
  EngineErrorCode,
  Key,
  KeyModifier,
  KeyName,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  Momentum,
  NodeRef,
  ObservationPixels,
  ParsedKey,
  PointerAction,
  PointerActionKind,
  QueryKind,
  ScrollDirection,
  ScrollEdge,
  SelectOption,
  SemanticNode,
  SemanticQuery,
  TextPattern,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';
export {
  FIRST_SCREEN,
  EngineError,
  KEY_NAMES,
  LOCATOR_ACTION_KINDS,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  POINTER_ACTION_KINDS,
  isTimeoutReason,
  parseKey,
} from './contract.ts';
export type { AppPermissionState, Expectable, JsonValue, Locator, LogLevel, LogLocation, Screen, ScreenScope, Secret, WebResponse } from '../types.ts';
export { isSecret } from '../secrets.ts';
export { guardKeyboard, keyLabel } from '../internal/keys.ts';

// =====================================================================
// The engine
// =====================================================================

/**
 * The body of one target: static facts, run setup, and an optional `start`. What a
 * target can do is graded from the handle `worker.open()` returns, so one
 * engine may open handles that differ (a second device without a camera).
 * `Extension` is what its handles' `extend` returns, so `launch` from
 * `@e2e-dev/core` and `test.extend` type `context` without a hand-written
 * argument; it is a type only, and no engine carries a value under
 * `engineExtension`.
 */
export interface Engine<WorkerData = unknown, Platform extends string = string, Extension extends AnyEngineExtension = EngineExtension<{}, {}, {}>> {
  // ---- static: read at config load ----

  /** Engine name, for diagnostics. */
  readonly name: string;
  /**
   * Implementation version, recorded as provenance and part of the trace
   * cache identity: an engine that resolves nodes differently must not replay
   * another version's traces, so an unversioned engine is not accepted.
   */
  readonly version: string;
  /**
   * Platform label this engine drives (`web`, `ios`, `android`, or a label of
   * the engine's own). Tests filter on it through `platforms` and tool packs
   * are scoped by it; the harness attaches no meaning to any value.
   */
  readonly platform: Platform;
  /**
   * Checks the app a target declares, at config load, synchronously. Throw
   * `INVALID_CONFIG` for a field the platform needs and the target left out,
   * or one it cannot drive; core prefixes the target's name. Core checks
   * `url`, `basicAuth`, `identity`, and `environment` and passes every other
   * field through as written (`linkBase` among them), so this is the only
   * check they get. `basicAuth.password` arrives as a placeholder: the password itself
   * reaches `open`. May return a stable, non-secret `appIdentity` (a bundle
   * id, a resolved build path) that binds saved sessions when the app has no
   * `url`, and names the pinned app `app.open()` launches.
   */
  validate?(app: EngineAppDeclaration, options: EngineValidateOptions): EngineValidateResult | void;
  /**
   * Read-only checks of this machine for `e2e doctor`: never install,
   * launch, lease, or start anything a check could instead look up. A check
   * that cannot tell reports nothing rather than guess. A throw is reported
   * as one failed check of the target.
   */
  doctor?(options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]>;

  // ---- run setup: once per run, in the orchestrator process ----

  /**
   * Gets ready before any worker starts: download a browser, build a device
   * pool, lease cloud resources. Outside every budget and the run's clock.
   * Returns one `WorkerData` entry per worker this engine can serve (at most
   * `options.maxWorkers`) and an optional `dispose`, called after the last
   * worker ends on every exit path. A `prepare` that throws part-way cleans
   * up its own partial leases before it rethrows.
   */
  prepare?(options: EnginePrepareOptions): Promise<EnginePrepareResult<WorkerData>>;

  // ---- worker / host scope ----

  /**
   * Starts one worker or host scope: one browser process, one device slot.
   * Core calls it once per worker process (or `launch()` host, MCP
   * session), opens isolated handles through `worker.open()`, and
   * calls `worker.dispose()` when the worker or host ends. Left out, every
   * handle declares nothing beside `dispose`: an engine for tests that drive
   * no UI.
   */
  start?(options: EngineStartOptions<WorkerData>): Promise<EngineWorker<Extension>>;
  readonly [engineExtension]?: Extension;
}

/**
 * One isolated handle `worker.open()` returns, and every operation on it.
 * What it declares is what the target can do while it is open: a member it
 * leaves out fails with `UNSUPPORTED_CAPABILITY` when a test reaches for it.
 * Every operation takes its `EngineCall` last.
 */
export interface EngineSessionHandle<Extension extends AnyEngineExtension = AnyEngineExtension> extends EngineDisposable {
  /** One fresh semantic snapshot of the surface. */
  observe?(options: EngineObserveOptions, call: EngineCall): Promise<EngineSnapshot>;
  /**
   * Requires `observe`. Resolves one expression to the nodes it currently
   * matches, once, immediately: the harness owns polling, strictness, and
   * staleness.
   */
  locate?(expression: LocatorExpression, call: EngineCall): Promise<readonly SemanticNode[]>;
  /**
   * Requires `observe`. One action on a ref this engine minted, from the
   * newest observation or from `locate`, with the platform's actionability
   * checks. A `swipe` on the observation root is the viewport swipe. Throw a
   * retryable `NODE_STALE` when the ref no longer binds and
   * `ACTION_MAY_HAVE_COMMITTED` when input may have reached the app: the
   * harness never blindly repeats an uncertain mutation.
   */
  perform?(ref: NodeRef, action: LocatorAction, call: EngineCall): Promise<void>;
  /** What `perform` honors. Required with it. */
  readonly actions?: EngineActions;
  /**
   * Requires `observe`. One pointer action at a viewport point, in the CSS
   * pixels of `SemanticNode.rect`, with no node behind it. Throw
   * `UNSUPPORTED_CAPABILITY` for a declared kind the surface cannot deliver
   * at this particular point.
   */
  performAt?(point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void>;
  /** What `performAt` honors. Required with it. */
  readonly pointerActions?: EnginePointerActions;
  /**
   * Requires `locate`. How much of a node `locate` returned is inside the
   * viewport, for `toBeInViewport`, without scrolling. Throw `NODE_STALE` if
   * the node no longer binds, and `UNSUPPORTED_CAPABILITY` for a node whose
   * geometry the platform does not report.
   */
  measureViewportIntersection?(ref: NodeRef, call: EngineCall): Promise<ViewportIntersection>;
  /**
   * Facts about what the handle runs on, for the trace page:
   * `{ browser: 'chromium 141' }`, `{ device: 'iPhone 16' }`. Read once
   * the handle opens and again as each attempt settles, a later value
   * replacing an earlier one; each read has 5 seconds. The harness redacts
   * and clips them and keeps a handful.
   */
  info?(call: EngineCall): Promise<Readonly<Record<string, string>>>;

  // ---- navigation, app lifecycle & quiesce ----

  /**
   * Opens `url` as the test or the agent wrote it: a path, an absolute URL,
   * or a link into the app under test. The engine resolves it against the
   * app it drives and enforces its own scheme policy: a browser engine
   * through `resolveNavigationUrl`, a device engine against its link base.
   * A path with nothing to resolve against is `APP_URL_REQUIRED`, a refused
   * scheme `POLICY_DENIED`.
   */
  navigate?(options: EngineNavigateOptions, call: EngineCall): Promise<void>;
  /** Navigates back once in the surface's history. */
  back?(call: EngineCall): Promise<void>;
  /** Sets the viewport in CSS pixels, for this screen and every one opened after it. */
  resize?(size: ViewportSize, call: EngineCall): Promise<void>;
  /** Launches or foregrounds the app. Check engine-specific options and relaunch on `{ restart: true }`, keeping storage. */
  openApp?(options: unknown, call: EngineCall): Promise<void>;
  /** Closes the app and keeps storage and the handle. Screen operations without an app throw `INVALID_STATE`. */
  closeApp?(call: EngineCall): Promise<void>;
  /** Clears persisted storage and leaves the app closed. Refuse an unsupported reset before closing the app. */
  reset?(call: EngineCall): Promise<void>;
  /**
   * Waits for in-flight background handlers (a route or dialog callback)
   * before the harness captures failure evidence and fixes the verdict.
   * Failures go to `onEvent` as `error` events, never out of this call.
   * Not called while a reported failure waits: it is the verdict already.
   */
  flush?(call: EngineCall): Promise<void>;

  // ---- member groups ----

  /** Requires `observe`. Input to whatever holds focus. */
  readonly keyboard?: EngineKeyboard;
  /** Requires `observe`. The handle's tabs or windows, each addressable. */
  readonly screens?: EngineScreens;
  /** Reads and replaces persisted app or browser storage. */
  readonly storage?: EngineStorage;
  /** Screenshots and videos. */
  readonly artifacts?: EngineArtifacts;

  // ---- what the handle reports on its own ----

  /**
   * The handle reports what the app writes to its console as `console`
   * events, each with its `screenId` (and `firstScreen`) where the handle
   * has screens, for `app.logs` and `screen.logs`. Without it those fail
   * with `UNSUPPORTED_CAPABILITY`.
   */
  readonly logs?: boolean;
  /**
   * The handle reports each error the app did not catch as a `pageError`
   * event with its `error` parts, for `app.errors` and `screen.errors`.
   * Without it those fail with `UNSUPPORTED_CAPABILITY`.
   */
  readonly errors?: boolean;

  // ---- in-process JS extensions ----

  /**
   * Platform-specific test APIs (`context`, `metadata`, `screen`,
   * `aliases`) and agent tools (`agentTools`), built over this handle for
   * an attempt's fixtures. Core
   * may call it more than once, within an attempt and across the attempts a
   * reused handle serves, so it keeps no state of its own: state that must
   * outlive one call lives on the handle. `step` is bound to that call's
   * step recorder and budgets. `screen` is the focused screen, whichever it
   * is when a call runs, as the context's members act on: build a locator
   * over it with `customLocator`.
   */
  extend?(step: EngineStepFactory, screen: ScreenScope): Extension;
}

// =====================================================================
// App
// =====================================================================

/** The app as the harness resolved it from the target's declaration. */
export interface EngineApp {
  /**
   * The origin of the app's `url` on the run's port (`scheme://host:port`):
   * where credentials an engine injects into requests go by default. Absent
   * for an app without a URL, a file URL, and a free port the run has not
   * assigned (`e2e doctor`).
   */
  readonly origin?: string;
  /**
   * The app's `url`, normalized, on the run's port: what a relative URL a
   * test writes resolves against, through `resolveNavigationUrl`. A file app
   * has one too. Absent where `origin` is, but for a file app.
   */
  readonly base?: NormalizedBaseUrl;
  /**
   * The registrable domain of the app's `url`, as `siteOf` reads it: whose
   * child frames an observation reads. Absent for an app without a URL or
   * with a file for one.
   */
  readonly site?: string;
  /**
   * The declaration `validate` accepted, with every relative path as
   * written. `validate` sees `basicAuth` with its password withheld;
   * `prepare`, `start`, and `doctor` never see it: `open()` gets the
   * resolved credentials.
   */
  readonly declared: EngineAppDeclaration & { readonly basicAuth?: undefined };
}

/** HTTP Basic credentials for the app's origin, as a target declares them. */
export interface EngineBasicAuth {
  readonly username: string;
  readonly password: string | Secret;
}

/**
 * The app a target declares, as written, without the app process core runs
 * (`command`, `readyUrl`). Core checks `url`, `basicAuth`, `identity`, and
 * `environment`; every other field (a bundle id, a build path, a link base,
 * launch arguments, permissions) passes through unchecked, the engine's to
 * check in `validate` and read in `prepare` and `start`.
 */
export interface EngineAppDeclaration {
  /** Base URL the target opens, as declared. */
  readonly url?: string;
  /** HTTP Basic credentials for the app's origin. */
  readonly basicAuth?: EngineBasicAuth;
  readonly [field: string]: unknown;
}

// =====================================================================
// Static
// =====================================================================

/** Handed to `validate` beside the declaration. */
export interface EngineValidateOptions {
  /**
   * The `url` names a file on the runner's disk. Refuse it if this surface
   * cannot read local files. The harness checks only `EngineSnapshot.location`,
   * so `observe` must report the location of the top-level document it read,
   * and leave out a child document unless both the document read and the
   * browser's URL for it after the read are the app's. A URL taken before the
   * read decides nothing.
   */
  readonly fileApp?: boolean;
}

/** What `validate` may return. */
export interface EngineValidateResult {
  /**
   * Stable, non-secret identity of the app (a bundle id, a resolved build
   * path) that binds saved sessions when the app has no `url`.
   */
  readonly appIdentity?: string;
}

/** Handed to `doctor`, once per target in the process `e2e doctor` runs in. */
export interface EngineDoctorOptions {
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /** Whether `--headed` was passed. */
  readonly headed: boolean;
  /** Aborts 30 seconds in or on interrupt; return within 5 seconds of it. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the CLI. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** One finding of `doctor`. */
export interface EngineDoctorCheck {
  /** What was checked, in kebab case: `browser`, `toolchain`. */
  readonly id: string;
  /**
   * `pass`; `warn` for something a run handles on its own, slower (a
   * first-run download); `fail` for something that stops a run; `skip` for
   * a check that does not apply to this target.
   */
  readonly status: 'pass' | 'warn' | 'fail' | 'skip';
  /** One line: what was found and, unless it passed, what to do. */
  readonly message?: string;
}

// =====================================================================
// Run setup & worker scope
// =====================================================================

/** Handed to every `dispose`. */
export interface EngineDisposeOptions {
  /** Aborts on cleanup timeout or a second Ctrl+C. */
  readonly signal: AbortSignal;
  /**
   * The cleanup budget left when the dispose starts, in milliseconds: when
   * `signal` aborts at the latest, short of a second Ctrl+C. Core always
   * gives it; a caller with no budget of its own may leave it out.
   */
  readonly timeoutMs?: number;
  /**
   * Given when a worker is recycled for a replacement that takes over the
   * same `WorkerData` (a leased cloud device). While it is live, close local
   * connections and keep what the replacement resumes; missing or aborted,
   * clean up for good. It aborts when the permission is revoked (the run
   * ends, a second Ctrl+C, the parent process disconnects), so watch it
   * until the dispose settles. It never cancels the cleanup itself, which
   * `signal` bounds.
   */
  readonly reuseSignal?: AbortSignal;
}

/** Teardown of a `prepare` result, a worker, or an open handle. */
export interface EngineDisposable {
  /** Releases what it holds. `options.signal` aborts on cleanup timeout or a second Ctrl+C. */
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/** Handed to `prepare`, once per run and target in the orchestrator process. */
export interface EnginePrepareOptions {
  /** Opaque run id, for a cloud provider's build names and sweep ledgers. */
  readonly runId: string;
  /** The target being prepared, for a cloud provider's tags and logs. */
  readonly targetName: string;
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** The most workers the run starts for this target. Provision for at most these. */
  readonly maxWorkers: number;
  /** Aborts on interrupt only: provisioning has no budget. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the reporter. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** What `prepare` provisioned. Core calls `dispose` after the last worker is gone, on every exit path. */
export interface EnginePrepareResult<WorkerData> extends Partial<EngineDisposable> {
  /**
   * One entry per worker this engine can serve this run, at most
   * `maxWorkers`: the device that worker drives, the cloud browser it
   * leased. Its length caps the target's workers. Core hands worker `n`
   * entry `n` as `start({ worker })` and never reads inside it; it must be
   * JSON, since it crosses to worker processes. Omit when the engine is
   * unbounded and has nothing to hand over.
   */
  readonly workers?: readonly WorkerData[];
}

/** Handed to `start`, once per worker or host. */
export interface EngineStartOptions<WorkerData> {
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /**
   * This worker's entry of `EnginePrepareResult.workers`; a replacement
   * worker gets the same one. Absent when `prepare` returned none.
   */
  readonly worker?: WorkerData;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** Aborts on interrupt and when the start exceeds the launch timeout. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the reporter. Keep secrets out of it. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** One worker or host scope, as `start` returns it. */
export interface EngineWorker<Extension extends AnyEngineExtension = AnyEngineExtension> extends EngineDisposable {
  /**
   * Opens one isolated client handle (a browser context, an app instance)
   * with cookies, storage, and app data of its own, running beside any other
   * this worker has open. Core opens one per attempt and one per
   * `context.create()`, and disposes each when its context ends. Throw
   * `UNSUPPORTED_CAPABILITY` when there is no room for another. What the
   * handle declares is what the target can do while it is open.
   */
  open(options: EngineOpenOptions): Promise<EngineSessionHandle<Extension>>;
}

// =====================================================================
// Handle lifecycle & events
// =====================================================================

/** Handed to `EngineWorker.open`. */
export interface EngineOpenOptions {
  /**
   * The id of the attempt the handle serves. Name what the handle leases or
   * records outside the machine by it. A test's or serial group's handle gets
   * the attempt's `id` in `report.json`; a handle from `context.create()` or
   * `launch()` gets a fresh id of its own (a made context's steps record
   * under its parent attempt). Core passes it on every open; an engine opened
   * another way generates its own when it is absent.
   */
  readonly attemptId?: string;
  /**
   * Resolved HTTP Basic credentials for `app.origin`, when the target's app
   * declares `basicAuth`. The harness has already registered the password
   * and the base64 forms of `username:password` for redaction.
   */
  readonly basicAuth?: { readonly username: string; readonly password: string };
  /** The handle keeps a trace: the engine may emit `snapshot` events. */
  readonly traced?: boolean;
  /** Present with --debug. Use fixed phase names only, never commands, arguments or app content. */
  readonly onTiming?: (phase: string, durationMs: number) => void;
  /** Unprompted events on this handle: what the app did, where it went, what failed. */
  readonly onEvent?: (event: EngineEvent) => void;
  /** Aborts with the attempt, and when `open` exceeds the launch timeout. */
  readonly signal: AbortSignal;
}

/** One line of progress, the one event `doctor`, `prepare`, and `start` report. */
export interface EngineNoticeEvent {
  readonly type: 'notice';
  /** One line. Keep secrets out of it. */
  readonly message: string;
}

/** One thing the app or the engine did on its own, reported through `EngineOpenOptions.onEvent`. */
export type EngineEvent =
  | EngineNoticeEvent
  | ({
      /**
       * A line of the app's console. It is what `app.logs` and `screen.logs`
       * read on a handle that declares `logs`, unless it is `traceOnly`.
       */
      readonly type: 'console';
      /** `debug` reaches `app.logs` only: the trace page leaves it out. */
      readonly level: LogLevel;
      /** The whole line, such as `TypeError: x is undefined`. The trace clips it; `app.logs` cuts it past 65,536 characters. */
      readonly text: string;
      /** Where in the app's code it came from. */
      readonly location?: LogLocation;
    } & EngineLogOrigin)
  | ({
      /**
       * An error nothing in the app caught. It is what `app.errors` and
       * `screen.errors` read on a handle that declares `errors`, unless it
       * is `traceOnly`.
       */
      readonly type: 'pageError';
      /**
       * One line for the trace. With `error`, it may be left out: the trace
       * then shows the error's `name: message` and the top frame of its stack.
       */
      readonly text?: string;
      /** The error's parts, which `app.errors` returns; without them its message is `text`, and its name and stack are empty. */
      readonly error?: { readonly name: string; readonly message: string; readonly stack: string };
    } & EngineLogOrigin)
  | {
      /** A network request observed on the handle: a failure, an error status, or (when `traced`) a completed API/document request. */
      readonly type: 'network';
      readonly method: string;
      readonly url: string;
      readonly status?: number;
      readonly statusText?: string;
      readonly error?: string;
      /** Browser resource classification (`'fetch'`, `'xhr'`, `'document'`, ...), when the engine knows it. */
      readonly resourceType?: string;
      /** Elapsed milliseconds from request start to response or failure, when known. */
      readonly durationMs?: number;
      /** ISO timestamp when the request started, for ordering and step attribution. */
      readonly startedAt?: string;
      /** Response MIME type without parameters (e.g. `application/json`), when known. */
      readonly contentType?: string;
      /** Response payload size in bytes, when known. */
      readonly responseBytes?: number;
      /**
       * Raw response body text for failed requests or 4xx/5xx error responses,
       * only emitted when `traced` is true. Core drops `responseBody` on 2xx/3xx
       * responses and redacts error bodies through the secret ledger before clipping.
       */
      readonly responseBody?: string;
    }
  | {
      /** The system the app runs on: a crash, an OS log. */
      readonly type: 'system';
      readonly level: 'error' | 'warning' | 'info';
      readonly text: string;
    }
  | {
      readonly type: 'navigation';
      /** Where the app went on its own, as one line: `navigated to /login`, `the app opened a new tab at /help`. */
      readonly line: string;
    }
  | {
      readonly type: 'download';
      /**
       * The downloaded file. Core writes it into the attempt's folder, a text
       * file redacted first. A file on disk can be handed over with
       * `openAsBlob` from `node:fs` without reading it into memory; keep such
       * a file until the handle is disposed.
       */
      readonly data: Blob;
      /** The name the app suggested; core keeps only its extension, and only a known one. */
      readonly suggestedFilename?: string;
    }
  | {
      readonly type: 'snapshot';
      /**
       * A screen for the trace: what a `locate` matched against, or one read
       * right after an action. Never an observation: its refs are not valid
       * for `perform`. Only emitted when `traced` was set on `open`.
       */
      readonly snapshot: EngineSnapshot;
    }
  | {
      /**
       * A failure on a path no step awaited (a throwing route or dialog
       * handler, an unhandled native dialog), reported as it happens. The
       * next step that enters the handle fails with it, or the settle when
       * none does; an error already classified keeps its code.
       */
      readonly type: 'error';
      readonly error: unknown;
    };

/** Where a `console` or `pageError` event came from, and who reads it. A malformed event is dropped whole. */
export interface EngineLogOrigin {
  /**
   * The id of the screen it came from (`EngineScreen.id`), for
   * `screen.logs` and `screen.errors`. Without it, only `app.logs` and
   * `app.errors` hold it. An event that uses `FIRST_SCREEN` here is dropped.
   */
  readonly screenId?: string;
  /**
   * It came from the screen `FIRST_SCREEN` names, for the test's own
   * `screen`. Set it beside `screenId` on every event of that screen, from
   * the moment the handle opens and after the screen closes: core matches
   * `FIRST_SCREEN` by this flag alone, never by a listing, so a screen that
   * sends no flag has nothing in its `screen.logs`. Provisional: it may
   * change in a later release. Without `screenId`, the event is dropped.
   */
  readonly firstScreen?: boolean;
  /**
   * It is for the trace page alone, such as a notice of the engine's own
   * or a line of the browser's: `app.logs` and `app.errors` never hold it.
   */
  readonly traceOnly?: boolean;
}

// =====================================================================
// Operations
// =====================================================================

export interface EngineNavigateOptions {
  readonly url: string;
  /** Engine-specific options passed to `screen.navigate(url, options)` after core strips `timeout`. */
  readonly options?: unknown;
}

/** What `perform` honors. */
export interface EngineActions {
  /** The action kinds `perform` honors. Core offers the agent and `screen` exactly these. */
  readonly kinds: readonly LocatorActionKind[];
  /** The tap kinds (`tap`, `doubleTap`, `multiTap`, `secondaryTap`) honor `modifiers`. */
  readonly modifiers?: boolean;
}

/** What `performAt` honors. */
export interface EnginePointerActions {
  /** The pointer action kinds `performAt` honors. */
  readonly kinds: readonly PointerActionKind[];
}

export interface EngineObserveOptions {
  /** Masked pixels of the viewport, or of the whole page with `fullPage`, for the same revision as the tree. */
  readonly pixels?: boolean;
  /** Independently masked pixels may replace a failed semantic capture. */
  readonly pixelFallback?: boolean;
  /**
   * The pixels are compared against a stored screenshot: render what
   * changes on its own outside the app in a fixed state (a status bar's
   * clock, battery, and signal).
   */
  readonly comparable?: boolean;
  /**
   * With `pixels`, the whole scrollable page, with `ObservationPixels.scroll`
   * set. Mask every secure field on the page and count them all in
   * `maskedRegionCount`. Throw `UNSUPPORTED_CAPABILITY` when the surface
   * cannot capture beyond the viewport.
   */
  readonly fullPage?: boolean;
}

/**
 * One fresh semantic snapshot of the surface. The harness owns everything
 * downstream: revision minting, secret redaction, and the observation byte
 * budget apply to every engine equally.
 */
export interface EngineSnapshot {
  /**
   * Where the surface is, as an opaque address the platform understands: a
   * URL, the foreground screen or activity, the front window. Omit when the
   * platform has no notion of a current location.
   */
  readonly location?: string;
  /**
   * The tree under one root whose id is stable across observations, before
   * and after a restart or `reset`: `perform(root, swipe)` is the viewport
   * swipe.
   */
  readonly root: SemanticNode;
  /** The viewport `SemanticNode.rect` and `ViewportPoint` are measured in. */
  readonly viewport: ViewportSize;
  /** `root` leaves out nodes that are on the surface (a node cap, a child document it could not enter). */
  readonly truncated?: boolean;
  /** Whether an on-screen keyboard is showing, measured apart from `root`; omit only when not measured. */
  readonly keyboardVisible?: boolean;
  /**
   * The open screens when two or more are open: `count`, and `active`, the
   * zero-based place of the screen `root` reads in the order `screens.list`
   * gives them. Omit it with one screen open, and on a single-screen engine.
   */
  readonly screens?: { readonly count: number; readonly active: number };
  /**
   * Semantic capture timed out: only the stable root ref, and fresh pixels
   * whose masking was proven independently. Requires `pixelFallback`.
   */
  readonly treeUnavailable?: true;
  /** Masked pixels, when requested and producible. */
  readonly pixels?: ObservationPixels;
  /**
   * Regions masked in the screenshot; the harness checks it covers every
   * secure node. A count with no `pixels` always reads as withheld.
   */
  readonly maskedRegionCount?: number;
}

// =====================================================================
// Groups
// =====================================================================

export interface EngineTypeOptions {
  readonly text: string;
  /** Clears the field first. */
  readonly replace?: boolean;
}

export interface EnginePressOptions {
  /** One key of the contract grammar: `Enter`, `Tab`, `a`. */
  readonly key: string;
  /** Modifiers held for the key. */
  readonly modifiers?: readonly KeyModifier[];
}

/**
 * Requires `observe`. Input to whatever holds focus, with no node behind it.
 */
export interface EngineKeyboard {
  /**
   * Types into the focused field through the platform's keyboard path, so
   * the app receives the key events a person's typing makes. Throw
   * `NOT_ACTIONABLE` when nothing that accepts text has focus.
   */
  type(options: EngineTypeOptions, call: EngineCall): Promise<void>;
  /** Sends one key, with optional held modifiers, to whatever holds focus. */
  press(options: EnginePressOptions, call: EngineCall): Promise<void>;
  /** Hides an on-screen keyboard. Platforms without one leave it out. */
  dismiss?(call: EngineCall): Promise<void>;
}

/** One open screen of a handle: a tab, or a window. */
export interface EngineScreen {
  /** Never reused within a handle, and never `FIRST_SCREEN`. */
  readonly id: string;
  /** Its title as a user reads it; empty when it has none. */
  readonly title: string;
  /** Where it is, as `EngineSnapshot.location` would say. */
  readonly location?: string;
  /** A call that names no `screenId` goes to it. */
  readonly focused: boolean;
  /** `FIRST_SCREEN` names it. */
  readonly first: boolean;
}

/** Names one screen. */
export interface EngineScreenTarget {
  readonly id: string;
}

/**
 * Requires `observe`. The screens of a handle, each addressable: an engine
 * that declares it honors `EngineCall.screenId` on every call that reads or
 * acts on a screen. Every `id` takes `FIRST_SCREEN` too; an id that names no
 * open screen is `ACTION_FAILED`.
 */
export interface EngineScreens {
  /** The open screens, in the order they opened. */
  list(call: EngineCall): Promise<readonly EngineScreen[]>;
  /** Makes a screen the focused one and brings it to the front. */
  focus(options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Closes a screen; the engine focuses another when it was focused. */
  close(options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Opens a blank screen, neither focused nor first. Absent where only the app opens screens. */
  open?(call: EngineCall): Promise<EngineScreen>;
}

/** Persisted storage, as `storage.get` reads it and `storage.set` replaces it. */
export interface EngineStorageData {
  /**
   * Opaque bytes the harness encrypts. The run's session store binds them to
   * the engine, its version, the platform, and the app. `context.storage.get()`
   * hands them to a program as they are, and `storage.set()` and
   * `launch({ storage })` give them back to the engine.
   */
  readonly data: Blob;
  /** ISO-8601 time from which the storage is known to be invalid; the session store refuses it after. */
  readonly expiresAt?: string;
}

/**
 * Persisted app or browser storage (cookies, local
 * storage, an app container). It is a credential: the harness encrypts it
 * at rest with a per-run key and never logs, reports, digests, or sends it
 * to a model. An engine must not persist, cache, or log it, or echo it in an
 * error.
 */
export interface EngineStorage {
  /** Reads the handle's persisted storage. */
  get(call: EngineCall): Promise<EngineStorageData>;
  /** Replaces the handle's whole persisted storage with what `get` returned and leaves the app closed. */
  set(storage: EngineStorageData, call: EngineCall): Promise<void>;
}

/** Screenshots and videos. */
export interface EngineArtifacts {
  /**
   * A PNG screenshot with secure fields masked at the source, as a `Blob`
   * of type `image/png`: the harness names and writes the file. Throw
   * `UNSUPPORTED_CAPABILITY` when the surface cannot capture
   * `options.fullPage`.
   */
  screenshot(options: EngineScreenshotOptions, call: EngineCall): Promise<Blob>;
  /**
   * Starts recording the surface. Declared with `stopVideo`. A handle may
   * start and stop more than once, never overlapping.
   */
  startVideo?(call: EngineCall): Promise<void>;
  /** Stops recording and returns every segment written, in order. */
  stopVideo?(call: EngineCall): Promise<readonly VideoSegment[]>;
}

/** What `artifacts.screenshot` captures when it is not the viewport. */
export interface EngineScreenshotOptions {
  /** The whole scrollable page, every secure field on it masked. */
  readonly fullPage?: boolean;
  /**
   * The part of the page to keep, in CSS pixels from the page's top-left
   * corner, finite and non-empty as the harness checked. Throw
   * `TestError('INVALID_ARGUMENT')` when none of it is on the page.
   */
  readonly clip?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/**
 * One recorded video: the recording itself, which the harness writes into
 * the attempt's folder, or a recording a hosted service keeps, by URL.
 */
export type VideoSegment = VideoFile | VideoLink;

/** A recorded video the harness keeps. */
export interface VideoFile {
  /**
   * The video, typed `video/webm` or `video/mp4`, which names the file's
   * extension. A file on disk can be handed over with
   * `openAsBlob(file, { type: 'video/webm' })` from `node:fs`, which the
   * harness streams to the attempt's folder without reading it into memory;
   * keep such a file until the handle is disposed.
   */
  readonly data: Blob;
  /** When the segment started recording, as an ISO timestamp. */
  readonly startedAt: string;
}

/** A recording a hosted service keeps: the report links to it and the runner never downloads it. */
export interface VideoLink {
  /** `http(s)` URL of the recording. */
  readonly url: string;
  /** Media type of what the URL serves: `video/mp4`, or `text/html` for a player page. */
  readonly mediaType: string;
  /** When the recording started, as an ISO timestamp. */
  readonly startedAt: string;
}

// =====================================================================
// Engine extensions (in-process JS engines)
// =====================================================================

/**
 * The deprecated top-level fixtures an engine may keep (`browser`,
 * `device`), each the object tests read before its
 * members moved onto `context`.
 */
export type EngineContextAliases = Partial<Readonly<Record<DeprecatedContextAlias, object>>>;

/** What any engine's `extend` returns: the bound of an engine's `Extension` type. */
export type AnyEngineExtension = EngineExtension<object, object, EngineContextAliases, object, EngineWindowing, App, boolean>;

/**
 * How many screens an engine's handle holds, as its types read it: `false`
 * one; `true` the windows the app opens, so `context` has `screens()` and
 * `waitForScreen()`; `'opens'` those and `context.newScreen()` too. Left
 * unset, it is the whole union, which types one screen as `false` does.
 */
export type EngineWindowing = boolean | 'opens';

/** Members copied onto the app. An engine advertising required methods must supply them. */
type AppExtension<Members extends object> = {} extends Members ? { readonly app?: Members & object } : { readonly app: Members };

/**
 * What `handle.extend(step, screen)` returns. `Context` is what the engine
 * adds to the test's `context`, `Metadata` what `context.metadata` reads,
 * and `Aliases` the deprecated top-level fixtures it keeps. The rest are
 * types only, for `launch` and `test.extend`: `ScreenMembers` is what
 * each screen has beyond `Screen`, as `screen` adds it, `Windowed` the screens the handle holds
 * (`EngineWindowing`), `AppType` the app's members and open options, and `MultiContext`
 * whether `context.create()` is supported (`false` omits `create()` from the
 * context type, as `desktop()` does).
 */
export type EngineExtension<
  Context extends object = Record<string, unknown>,
  Metadata extends object = Readonly<Record<string, unknown>>,
  Aliases extends EngineContextAliases = EngineContextAliases,
  ScreenMembers extends object = {},
  Windowed extends EngineWindowing = EngineWindowing,
  AppType extends App = App,
  MultiContext extends boolean = boolean,
> = AppExtension<Omit<AppType, keyof App>> & {
  /**
   * Members copied onto the test's `context`, flat: `context.cookies()`,
   * `context.setLocale()`. A member may not shadow a core one
   * (`INVALID_CONFIG`). An expectation surface attached with `expectable`
   * comes along, so `expect(context)` reaches it.
   */
  readonly context?: Context;
  /**
   * What `context.metadata` reads: facts about what the context runs on,
   * such as `{ browser: 'chromium', version: '141.0' }`. Getters are read
   * on each access, so a fact the engine learns late is current.
   */
  readonly metadata?: Metadata;
  /**
   * Members copied onto each screen of the handle, built once per screen.
   * `step` there is bound to that screen's `screenId`. The context's own
   * screen gets `info.id` `FIRST_SCREEN`, with `first` set. Other members may
   * not shadow core ones (`INVALID_CONFIG`), `keyboard` included: it has
   * a hook of its own. An engine may specialize `navigate` or `back`
   * here. Attach an expectation surface with `expectable` for `expect(screen)`.
   */
  readonly screen?: (screen: Screen, info: EngineScreen, step: EngineStepFactory) => Record<string, unknown>;
  /**
   * Each screen's `keyboard`, built once per screen from core's (`core`),
   * as `screen` is: core's with keys of the engine's own beside it, or a
   * keyboard of the engine's own, as a browser's takes every key name.
   * Left out, a screen has core's.
   */
  readonly keyboard?: (core: Keyboard, info: EngineScreen, step: EngineStepFactory) => Keyboard;
  /**
   * Platform-specific tools offered to the agent beside the built-in grammar,
   * by the name the model calls each one: `defineTool` values, as an agent's
   * `tools` are. A name a configured agent tool holds too is `INVALID_CONFIG`.
   */
  readonly agentTools?: Readonly<Record<string, AgentTool>>;
  /**
   * The deprecated top-level fixtures the engine keeps for tests written
   * before its members moved onto `context`: `{ browser }` makes
   * `({ browser })` read that object in a test. Only the names
   * in `DeprecatedContextAlias`; a new engine declares none.
   */
  readonly aliases?: Aliases;
  /** Type only: no extension carries a value under it. */
  readonly [engineSurfaceTypes]?: {
    readonly screen: ScreenMembers;
    readonly windowed: Windowed;
    readonly app: AppType;
    readonly multiContext: MultiContext;
  };
};

/**
 * The step builder `extend` and `EngineExtension.screen` receive, bound to
 * one handle (and screen). The function it returns records one step per
 * call, resolves its budget, and passes `run` the `EngineCall` first.
 */
export type EngineStepFactory = <Args extends unknown[], Result>(
  options: EngineStepOptions<Args>,
  run: (call: EngineCall, ...args: Args) => Promise<Result>,
) => (...args: Args) => Promise<Result>;

/**
 * A step's budget: the harness's action, assertion, or test timeout, the
 * lifecycle timeout (`launch({ timeout })` or the config's `timeout`), or the
 * navigation timeout (defaults to lifecycle). Both are capped by the test.
 * A number sets milliseconds and `false` lets the step own its deadline.
 */
export type EngineStepBudget = 'action' | 'assertion' | 'lifecycle' | 'navigation' | 'test' | number | false;

/** How one step `EngineStepFactory` builds is recorded and budgeted. */
export interface EngineStepOptions<Args extends unknown[]> {
  /** The step's API name in reports and traces, such as `screen.navigate`. */
  readonly name: string;
  /** Step kind in reports and traces; `resource` by default. */
  readonly kind?: 'resource' | 'assertion';
  /** The step's label in reports and traces. */
  readonly label?: (...args: Args) => string;
  /** Read at invocation. A successful step records positive integer dimensions and a finite positive scale. */
  readonly viewport?: (...args: Args) => { readonly width: number; readonly height: number; readonly scale: number } | undefined;
  /**
   * The step's budget: one of the harness's (`action` by default), a number
   * of milliseconds, `false` when the step owns its deadline, or a function
   * of the arguments returning one of those (undefined: the action timeout),
   * such as `(url, options) => options?.timeout ?? 'navigation'`. A step whose
   * arguments ask for time on top of the action (a paced `keyboard.type`)
   * returns `'test'` for them.
   */
  readonly timeout?: EngineStepBudget | ((...args: Args) => EngineStepBudget | undefined);
  /** The step verifies something; assertions do by default. */
  readonly verifies?: boolean;
}

/**
 * `T` when every value in it survives JSON, else a type `T` fails against:
 * functions, symbols, bigints, and class instances such as `URL`, `Date`, or
 * `Map` become `never`. `defineEngine` bounds `WorkerData` by it, since a
 * `prepare` entry crosses to a worker process as JSON.
 */
type JsonShaped<T> = T extends JsonPrimitive | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends readonly unknown[]
      ? { readonly [K in keyof T]: JsonShaped<T[K]> }
      : T extends object
        ? { [K in keyof T]: JsonShaped<T[K]> }
        : never;

/**
 * Nothing when `WorkerData` is JSON or `unknown`, else a member no engine has,
 * so the call fails to compile with the reason as the missing key.
 */
type JsonWorkerCheck<WorkerData> = unknown extends WorkerData
  ? unknown
  : [WorkerData] extends [JsonValue | undefined]
    ? unknown
    : [WorkerData] extends [JsonShaped<WorkerData>]
      ? unknown
      : { readonly 'WorkerData must be JSON: each prepare() entry crosses to a worker process': never };

/**
 * Returns `engine` unchanged with its inferred `WorkerData`, `Platform`, and
 * `Extension` types, checking at compile time that `prepare()`'s worker data
 * survives JSON.
 */
export function defineEngine<WorkerData = undefined, Platform extends string = string, Extension extends AnyEngineExtension = EngineExtension<{}, {}, {}>>(
  engine: Engine<WorkerData, Platform, Extension> & JsonWorkerCheck<NoInfer<WorkerData>>,
): Engine<WorkerData, Platform, Extension> {
  return engine;
}

export { OperationQueue } from '../internal/operation-queue.ts';
export { revocableHandle, type RevocableHandle } from './revocable.ts';
