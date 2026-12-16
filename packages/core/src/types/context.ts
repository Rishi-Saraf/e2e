/** Contexts shared by programs and the test runner. */
import type { Engine, EngineLaunchOptions } from '../engine/index.ts';
import type { ActionOptions, Agent, App, Screen, ScreenMatcher, WindowScreen } from '../types.ts';
import type { engineSurfaceTypes } from '../internal/brands.ts';

/** Per-context overrides supported by the engine. */
export type EngineOverridesOf<E> = RuntimeOf<E> extends { launch(options: EngineLaunchOptions<infer Overrides>): unknown }
  ? keyof Overrides extends never ? never : Overrides
  : never;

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
   * stay open. A one-off launch also releases its engine.
   * Repeated calls return the same promise, including any rejection.
   * Cleanup failures are reported together in an `AggregateError`.
   */
  dispose(): Promise<void>;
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

/** Inputs that vary between clients of a prepared engine. */
export interface ContextOptions<Overrides extends object = object> {
  /** Engine-specific settings for this client. */
  readonly overrides?: Overrides | undefined;
  /** Distinguishes replay recordings for different clients. */
  readonly name?: string | undefined;
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into the new context. */
  readonly storage?: Blob | undefined;
  /** Cancels opening the context and every operation on it. */
  readonly signal?: AbortSignal | undefined;
}

type RuntimeOf<E> = E extends { start?(...args: never[]): Promise<infer R> } ? R : {};
type OpenedHandle<E> = RuntimeOf<E> extends { launch(...args: never[]): Promise<infer H> } ? H : {};
type ExtensionOf<E> = OpenedHandle<E> extends { extend?(...args: never[]): infer X } ? NonNullable<X> : {};
type Member<X, K extends string> = X extends Record<K, infer V extends object> ? V : {};
type FromHooks<X> = Member<X, 'context'> & {
  readonly metadata: Member<X, 'metadata'>;
  readonly app: App & Member<X, 'app'>;
  readonly screen: Screen
    & (X extends { screen(...args: never[]): infer S } ? S : {})
    & (X extends { keyboard(...args: never[]): infer K } ? { readonly keyboard: K } : {});
};

type Windows<H, S extends WindowScreen> = H extends { observe: unknown; screens: infer W }
  ? WindowMembers<W, S & (W extends { url: unknown } ? { url(): Promise<string> } : {})>
  : {};

type WindowMembers<W, S extends WindowScreen> =
  WindowScreens<S> & { readonly screen: S } & (W extends { open: unknown } ? { newScreen(url?: string): Promise<S> } : {});

type Surface<E> = typeof engineSurfaceTypes extends keyof ExtensionOf<E> ? NonNullable<ExtensionOf<E>[typeof engineSurfaceTypes]> : never;

export type EnginePlatformOf<E> = E extends { readonly platform: infer P extends string } ? P : string;
export type SupportsMultipleContexts<E> = [Surface<E>] extends [never] ? true : Surface<E> extends { multiContext: false } ? false : true;

/** Explicit context for a typed engine, otherwise infer the members returned by extend(). */
export type EngineContextOf<E> = E extends unknown
  ? { readonly platform: EnginePlatformOf<E> } & ([Surface<E>] extends [never]
    ? ContextBase & FromHooks<ExtensionOf<E>> & Windows<OpenedHandle<E>, WindowScreen & FromHooks<ExtensionOf<E>>['screen']>
    : Surface<E> extends { context: infer C extends ContextBase } ? C : ContextBase)
  : never;

/** An engine with or without typed extensions. */
export type LaunchEngine = Engine<unknown, string>;

/**
 * A single isolated client returned by launch().
 */
export type Context<E extends LaunchEngine = LaunchEngine> = EngineContextOf<E>;

/** Screen operations shared by launched and test contexts on windowed engines. */
export interface WindowScreens<S extends WindowScreen> {
  /** The open screens: the primary window first while it is open, then the others in the order they opened; with `match`, only the ones it picks. */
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
   * Resolves with an open screen `match` picks, waiting for one to open: for
   * a screen the app opens on its own. When `match` includes `title`, a
   * screen whose raw title matches verbatim (for a string or RegExp) is
   * preferred over an earlier whitespace- or NFC-normalized match; otherwise
   * the first open matching screen is returned. It does not become the active
   * one. Rejects with `ACTION_FAILED` when none is open in time.
   */
  waitForScreen(match: ScreenMatcher, options?: ActionOptions): Promise<S>;
}

/** A launched context whose engine addresses individual tabs or windows. */
export interface WindowContext<S extends WindowScreen = WindowScreen> extends Context, WindowScreens<S> {
  readonly screen: S;
}
