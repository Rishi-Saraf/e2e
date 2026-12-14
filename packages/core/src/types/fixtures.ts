/**
 * Fixture scopes and the per-engine fixture types read from an engine
 * handle's type. The test runner builds `test.extend()` on them.
 */

import type { EngineWindowing } from '../engine/index.ts';
import type { engineExtension, engineSurfaceTypes } from '../internal/brands.ts';
import type { App, Screen, TestContext, WindowScreen } from '../types.ts';
import type { WindowScreens } from './context.ts';

/**
 * How long one fixture instance lives. `test`, the default, is one instance
 * per test attempt that names it, shared by its `beforeEach` hooks, its
 * body, and its `afterEach` hooks. `worker` is one instance per worker and
 * target, set up the first time a test or suite hook names it and torn down
 * when the worker ends.
 */
export type FixtureScope = 'test' | 'worker';

/** What an engine's `extend` returns, from its handle's type. */
type ExtensionOf<Engine> = Engine extends { readonly [engineExtension]?: infer Extension } ? NonNullable<Extension> : {};

/** One key of an engine's extension type, or `Fallback` when the engine leaves it untyped. */
type ExtensionMember<Engine, Key extends string, Fallback> = ExtensionOf<Engine> extends { readonly [K in Key]?: infer Value } ? (unknown extends Value ? Fallback : NonNullable<Value>) : Fallback;

/** The type-only surface an engine's extension declares, or one screen and the core app when it declares none. */
type SurfaceOf<Engine> = ExtensionOf<Engine> extends { readonly [engineSurfaceTypes]?: infer Surface }
  ? unknown extends Surface
    ? DefaultSurface
    : NonNullable<Surface>
  : DefaultSurface;

interface DefaultSurface {
  readonly screen: {};
  readonly windowed: false;
  readonly app: App;
  readonly multiContext: true;
}

/** Whether an engine's handle holds more than one screen, from its handle's type: an engine that leaves it unset holds one. */
type WindowedOf<Engine, Windowed = SurfaceOf<Engine>['windowed']> = EngineWindowing extends Windowed ? false : [Windowed] extends [false] ? false : true;

/**
 * An engine's `screen`, from its handle's type: a `WindowScreen` on an
 * engine with tabs or windows, with what the engine adds to each screen
 * (`EngineExtension.screen`).
 */
export type EngineScreenOf<Engine> = Engine extends unknown
  ? (WindowedOf<Engine> extends true ? WindowScreen : Screen) & SurfaceOf<Engine>['screen']
  : never;

/** An engine's `app`, from its handle's type: `App`, or the engine's own, such as the web's with `baseUrl`. */
export type EngineAppOf<Engine> = SurfaceOf<Engine>['app'];

/**
 * The screens of an engine's context, from its handle's type: `screen`, and
 * on an engine with tabs or windows `screens()` and `waitForScreen()`, with
 * `newScreen()` where the engine opens one.
 */
type EngineScreensOf<Engine, S = EngineScreenOf<Engine>> = WindowedOf<Engine> extends true
  ? S extends WindowScreen
    ? { readonly screen: S } & WindowScreens<S> & ('opens' extends SurfaceOf<Engine>['windowed'] ? { newScreen(url?: string): Promise<S> } : {})
    : never
  : { readonly screen: S };

/**
 * What an engine adds to `context`, from its handle's type: its members
 * (`EngineExtension.context`), `metadata`, `platform` as the target's
 * label, so a union of targets narrows on it, its `app`, and its screens.
 */
export type EngineContextOf<Engine, Platform extends string = never> = Engine extends unknown ? {
  readonly platform: [Platform] extends [never] ? EnginePlatformOf<Engine> : Platform;
  readonly metadata: ExtensionMember<Engine, 'metadata', Readonly<Record<string, unknown>>>;
  readonly app: EngineAppOf<Engine>;
} & EngineScreensOf<Engine> & ExtensionMember<Engine, 'context', {}> : never;

/**
 * Keep TestContext's polymorphic `this` so a sibling has the same engine
 * members, including in emitted declarations. Only single-context engines
 * omit `create`.
 */
export type EngineTestContextOf<Engine> =
  (SurfaceOf<Engine>['multiContext'] extends false ? Omit<TestContext, 'create'> : TestContext) & EngineContextOf<Engine>;

/**
 * The top-level fixtures kept so tests written before an engine's members
 * moved onto `context` still run. Use `context.<fn>()`.
 */
export type DeprecatedContextAlias = 'browser' | 'device';

/** The deprecated top-level fixtures an engine keeps (`EngineExtension.aliases`), from its handle's type. */
export type EngineAliasesOf<Engine> = Readonly<Pick<ExtensionMember<Engine, 'aliases', {}>, Extract<keyof ExtensionMember<Engine, 'aliases', {}>, DeprecatedContextAlias>>>;

/** The platform label of an engine, from its handle's type. */
export type EnginePlatformOf<Engine> = Engine extends { readonly platform: infer Platform extends string } ? Platform : string;
