/** Contexts shared by programs and the test runner. */
import type { AnyEngineExtension, EngineHandle } from '../engine/index.ts';
import type { ActionOptions, Agent, App, Screen, ScreenMatcher, WindowScreen } from '../types.ts';
import type { EngineContextOf } from './fixtures.ts';

/** One isolated client of the app, with its own screen, agent, and lifecycle. */
export interface ContextBase<Platform extends string = string, Metadata = object> extends AsyncDisposable {
  /** The target's platform label: `web`, `ios`, `android`, or an engine's own string. */
  readonly platform: Platform;
  /**
   * Facts about what the context runs on, as its engine reports them: a
   * browser's name and version, a device's id. Read when accessed, so a
   * value the engine learns late is current. Empty on an engine that
   * reports none.
   */
  readonly metadata: Metadata;
  /** App lifecycle of this context. */
  readonly app: App;
  /** Persisted storage shared by the screens of this context. */
  readonly storage: ContextStorage;
  /** Agent steps on this context. */
  readonly agent: Agent;
  /** The first screen of this context, for its lifetime. */
  readonly screen: Screen;
  /**
   * Cancels outstanding calls on this context and closes it. Other contexts
   * stay open. The last context of a launch releases the shared worker.
   * Repeated calls return the same promise, including any rejection.
   * Cleanup failures are reported together in an `AggregateError`.
   */
  close(): Promise<void>;
  /** Called by `await using` to close the context at the end of its scope. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** A context's persisted storage, as one opaque `Blob` a context of the same engine and app restores. */
export interface ContextStorage {
  /** Reads the storage: cookies and local storage on a browser. The Blob holds credentials in plaintext: keep it out of logs and version control. */
  get(): Promise<Blob>;
  /** Replaces the storage with a Blob from `get()` and leaves the app closed. Call `app.open()` to load it. */
  set(storage: Blob): Promise<void>;
  /** Clears the storage and leaves the app closed. Call `app.open()` to start again. */
  clear(): Promise<void>;
}

/** What `context.create()` takes. */
export interface ContextOptions {
  /**
   * What scopes the context's replay recordings: 1 through 64 ASCII
   * letters, numbers, "_", "-", or "."; never `default` or `video`. Left
   * out, a test assigns context-1, context-2, and so on. A standalone
   * context shares the first context's recordings.
   */
  readonly name?: string | undefined;
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into the new context. */
  readonly storage?: Blob | undefined;
  /** Cancels opening the context and every operation on it. */
  readonly signal?: AbortSignal | undefined;
}

/** An engine handle with or without typed extensions. */
export type LaunchEngine = EngineHandle<unknown, string, AnyEngineExtension>;

/**
 * The context returned by `launch()`. Pass the engine type to keep its
 * platform, metadata, app, screens, and engine-specific methods on siblings.
 */
export type Context<Engine extends LaunchEngine = LaunchEngine> = Engine extends LaunchEngine ? ContextBase & EngineContextOf<Engine> & {
  /**
   * Opens another context on the same worker with storage of its own.
   * For parallel calls, use `Promise.allSettled` and close each context
   * that opened, even if another call failed.
   */
  create(options?: ContextOptions): Promise<Context<Engine>>;
} : never;

/** Screen operations shared by launched and test contexts on windowed engines. */
export interface WindowScreens<S extends WindowScreen> {
  /** The open screens: `screen` first while it is open, then the others in the order they opened; with `match`, only the ones it picks. */
  screens(match?: ScreenMatcher): Promise<readonly S[]>;
  /**
   * Runs `trigger` and resolves with the screen it opened: a popup, a new
   * window. The new screen does not become the active one, and `screen`
   * stays the first. Rejects with `ACTION_FAILED` when none opens in time.
   * `timeout` runs from the call and never cuts `trigger` short, whose
   * calls keep their own timeouts: once `trigger` resolves, the screen is
   * looked for at least once, and waited for only for what is left.
   */
  waitForScreen(trigger: () => Promise<void>, options?: ActionOptions): Promise<S>;
  /**
   * Resolves with the first open screen `match` picks, waiting for one to
   * open: for a screen the app opens on its own. It does not become the
   * active one. Rejects with `ACTION_FAILED` when none is open in time.
   */
  waitForScreen(match: ScreenMatcher, options?: ActionOptions): Promise<S>;
}

/** A launched context whose engine addresses individual tabs or windows. */
export interface WindowContext<S extends WindowScreen = WindowScreen> extends Context, WindowScreens<S> {
  readonly screen: S;
  create(options?: ContextOptions): Promise<this>;
}
