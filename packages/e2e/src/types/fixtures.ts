/**
 * The fixture types of `test.extend()`: worker fixtures, fixture
 * definitions and overrides, and the per-target fixtures a config's engines
 * add. The ones `test.extend()` takes are re-exported from the package entry.
 */

import type { EngineHandle } from '@e2e-dev/core/lib/engine/index';
import type { targetAnnotation } from '@e2e-dev/core/lib/internal/brands';
import type { FixtureScope, TestLaunchOptions } from '@e2e-dev/core/lib/types';
import type { AllowsSibling, EngineAliasesOf, EngineAppOf, EnginePlatformOf, EngineScreenOf, EngineTestContextOf } from '@e2e-dev/core/lib/types/fixtures';
import type { ServiceValues } from './services.ts';

/**
 * The fixtures that outlive a test: what `beforeAll`, `afterAll`, and a
 * worker-scoped `test.extend()` fixture receive. `app`, `screen`, and
 * `context` are test fixtures on every engine: each test opens its own handle.
 */
export interface WorkerFixtures {
  /** The target's platform label: `web`, `ios`, `android`, or an engine's own string. */
  readonly platform: string;
  /**
   * Values yielded by the config's `services`, keyed by name. Each worker and
   * each `e2e mcp` session receives a copy of the data. Each function becomes
   * an async
   * function called in the process that started the services.
   */
  readonly services: Readonly<Record<string, unknown>>;
}

/** @deprecated `beforeAll` and `afterAll` receive the worker fixtures: use `WorkerFixtures`. */
export type SuiteFixtures = WorkerFixtures;

/**
 * Defines one fixture: everything before `await use(value)` is its setup,
 * everything after is its teardown. The fixtures it destructures in its
 * first parameter are the ones it depends on, set up before it; one that
 * needs none writes `async ({}, use) => {}`. The body, its hooks, and the
 * fixtures that name it run while `use` is pending; it resolves once they
 * are done, whether or not the body failed.
 */
export type FixtureFn<Fixtures, Value> = (
  fixtures: Fixtures,
  use: (value: Value) => Promise<void>,
) => Promise<void>;
/**
 * A test fixture: its function, or the function and its options. With
 * `auto: true` it is set up for every test of its chain, whether or not
 * anything names it.
 */
export type TestFixtureDefinition<Fixtures, Value> =
  | FixtureFn<Fixtures, Value>
  | readonly [FixtureFn<Fixtures, Value>, { readonly scope?: 'test'; readonly auto?: boolean }];
/**
 * A worker fixture: its function and `{ scope: 'worker' }`. It sees worker
 * fixtures only. With `auto: true` it is set up once per worker, before the
 * first test or suite hook of its chain, whether or not anything names it.
 */
export type WorkerFixtureDefinition<Worker, Value> = readonly [
  FixtureFn<Worker, Value>,
  { readonly scope: 'worker'; readonly auto?: boolean },
];
/**
 * One definition per fixture `test.extend()` adds: `Extra` holds the test
 * fixtures, `ExtraWorker` the worker fixtures. A definition sees the fixtures
 * of the `test` it extends and the ones declared beside it, in any order: it
 * is set up after the ones it names. A test fixture sees every fixture a
 * test sees; a worker fixture sees worker fixtures only, since it outlives
 * every test fixture.
 *
 * A name the base already has is not a new fixture, so declaring it in
 * `Extra` or `ExtraWorker` is a type error. Defined beside them, it extends
 * that fixture, a built-in one included: inside its function its own name is
 * the fixture it extends, and it keeps that fixture's type. The override of
 * a worker fixture is declared with `scope: 'worker'` here, since the
 * fixtures this call returns keep it a worker fixture:
 *
 *   base.extend({ app: async ({ app }, use) => { await app.open(); await use(app); } })
 */
export type FixtureDefinitions<Base, Extra, Worker = {}, ExtraWorker = {}> = {
  readonly [K in keyof Extra]: K extends keyof Base
    ? never
    : TestFixtureDefinition<Base & NoInfer<Extra> & NoInfer<ExtraWorker>, Extra[K]>;
} & {
  // Not inferred: an `extend({ ... })` without type arguments infers its test
  // fixtures from the definitions, as before worker fixtures; a worker
  // fixture is declared through the second type argument.
  readonly [K in keyof NoInfer<ExtraWorker>]: K extends keyof Base | keyof Extra
    ? never
    : WorkerFixtureDefinition<Worker & NoInfer<ExtraWorker>, NoInfer<ExtraWorker>[K]>;
} & {
  readonly [K in Extract<keyof Base, PropertyKey>]?: K extends keyof Worker
    ? WorkerFixtureDefinition<Worker & NoInfer<ExtraWorker>, Base[K]>
    : TestFixtureDefinition<Base & NoInfer<Extra> & NoInfer<ExtraWorker>, Base[K]>;
};
/**
 * Fixtures that extend ones the base already has, each optional. `Sees` and
 * `WorkerSees` are what an override's function receives: the base's
 * fixtures, and the ones declared beside it.
 */
export type FixtureOverrides<Sees, WorkerSees, Base = Sees, Worker = WorkerSees> = {
  // Map over keys shared by all members of a union `Base`, such as
  // `ConfigFixtures`. Mapping directly over `keyof Base` would map each
  // member separately. Each override type would then be a union of fixture
  // functions, and the parameter types could not be inferred.
  readonly [K in Extract<keyof Base, PropertyKey>]?: FixtureOverride<Base, Worker, K, Sees, WorkerSees>;
};
/**
 * A fixture that extends `K`, one the base already has: it hands over the
 * same type. Its scope is the one it declares, else `test`, and only the
 * override of a worker fixture can be a worker fixture.
 *
 * The override of a worker fixture with options receives worker fixtures
 * (`WorkerSees`) only, whatever its scope: TypeScript can't type the
 * function of a tuple by the `scope` beside it. A function without options
 * is a test fixture, so it receives every fixture (`Sees`).
 */
export type FixtureOverride<Base, Worker, K extends keyof Base, Sees, WorkerSees> = K extends keyof Worker
  ? FixtureFn<Sees, Base[K]> | readonly [FixtureFn<WorkerSees, Base[K]>, { readonly scope?: FixtureScope; readonly auto?: boolean }]
  : TestFixtureDefinition<Sees, Base[K]>;

/** The names in `Overrides` that are test fixtures: every override not declared with `scope: 'worker'`. */
export type TestOverrides<Overrides> = {
  [K in keyof Overrides]-?: Overrides[K] extends readonly [unknown, { readonly scope: 'worker' }] ? never : K;
}[keyof Overrides];

/**
 * `Worker` without the fixtures in `Names`, one target at a time, so the
 * union of `ConfigFixtures` keeps a member per target.
 */
export type OmitEach<Worker, Names extends PropertyKey> = Worker extends unknown ? Omit<Worker, Names> : never;

/**
 * The fixtures in `Names` that `Worker` has, one target at a time. `platform`
 * is kept, so a member pairs only with the test fixtures of its own target.
 */
export type PickEach<Worker, Names extends PropertyKey> = Worker extends unknown ? Pick<Worker, Extract<Names | 'platform', keyof Worker>> : never;

type OverridesOf<Engine> = Engine extends EngineHandle<infer _Worker, infer _Platform, infer _Extension, infer Options> ? keyof Options extends never ? never : Options : never;
type NamedTargets<Config> = Config extends { readonly targets: readonly (infer Entry)[] }
  ? Entry extends { readonly engine: infer Engine }
    ? { name: Entry extends { readonly name: infer Name extends string } ? Name : EnginePlatformOf<Engine>; engine: Engine }
    : never
  : never;
type MatchingEngine<Entry, Name> = Entry extends { name: infer Target; engine: infer Engine } ? Name extends Target ? Engine : never : never;
type TargetEngineFor<Config, Engine, Name> = Name extends string ? MatchingEngine<NamedTargets<Config>, Name> : Engine;

type LaunchRequest<Config, Engine, Self, Name> = Name extends string
  ? { target: Name } & TestLaunchOptions<OverridesOf<TargetEngineFor<Config, Engine, Name>>> & (Name extends Self ? {} : { session?: never })
  : AllowsSibling<Engine> extends false ? never : { target?: never } & TestLaunchOptions<OverridesOf<Engine>>;

/** Distribute the request by target so a union name cannot take one engine's options. */
export interface ConfigLaunch<Config, Engine, Self extends string = NamedTargets<Config>['name']> {
  <Name extends NamedTargets<Config>['name'] | undefined = undefined>(
    options: { target?: Name } & (AllowsSibling<Engine> extends false ? { target: Exclude<Name, Self> } : {}) & (
      | LaunchRequest<Config, Engine, Self, Name>
      | ({ target: Name & string; session?: never } & TestLaunchOptions<never>)
    ),
  ): Promise<EngineTestContextOf<TargetEngineFor<Config, Engine, Name>>>;
}

/**
 * Test or worker fixture types for each target in `Config`, the third type
 * argument of `test.extend`. Each union member is one target, its `context`
 * with the target's `platform` and the members and `metadata` that target's
 * engine adds (`EngineExtension`), so checking `context.platform` narrows
 * to one engine's members. The deprecated fixtures the engine keeps
 * (`EngineExtension.aliases`) are test fixtures of their names.
 *
 * `app`, `screen`, and `context` are test fixtures on every target.
 * `platform` is in both halves, so an intersection of members with
 * different platforms reduces to `never`. The `services` fixture lives in the
 * worker half and gets its type from the config's `services`.
 */
export type ConfigFixtures<Config, Half extends FixtureScope, Entry = NamedTargets<Config>> = {} extends Config
  ? {}
  : Entry extends { name: infer Self extends string; engine: infer Engine }
    ? { readonly platform: EnginePlatformOf<Engine> }
      & (Half extends 'worker' ? { readonly services: ConfigServices<Config> } : {})
      & (Half extends 'test'
        ? { readonly app: EngineAppOf<Engine>; readonly screen: EngineScreenOf<Engine> }
          & { readonly context: EngineTestContextOf<Engine>; readonly launch: ConfigLaunch<Config, Engine, Self> }
          & EngineAliasesOf<Engine>
          // Another target's aliases, as undefined here, so a test can destructure every alias of the config.
          & { readonly [Name in Exclude<ConfigMemberNames<ConfigEngines<Config>>, keyof EngineAliasesOf<Engine>>]?: undefined }
        : {})
    : never;

/**
 * `Base` without the fixtures that `ConfigFixtures` types per target. Without
 * this, a fixture typed on the base `test` would keep that type on every
 * target, whatever the target's engine adds.
 */
export type ConfigBase<Base, Config> = {} extends Config ? Base : Omit<Base, 'app' | 'screen' | 'context' | 'launch' | 'services' | ConfigMemberNames<ConfigEngines<Config>>>;

/** Mapped service values from `Config`, keyed by name. Empty when the config doesn't declare any services. */
type ConfigServices<Config> = Config extends { readonly services?: infer Services } ? ServiceValues<NonNullable<Services>> : {};

/**
 * `Config` with `targets` replaced by an error message when the targets
 * weren't inferred. It's the constraint for `test.extend`'s third type
 * argument, so an annotated config fails to compile instead of leaving
 * fixtures typed wrong.
 */
export type InferredConfig<Config> = {
  readonly [Key in keyof Config]: Key extends 'targets' ? InferredTargets<Config[Key]> : Config[Key];
};

/** `Targets` when the target types were inferred, or the error message. */
type InferredTargets<Targets> = Targets extends readonly (infer Each)[]
  ? [UninferredTarget<Each>] extends [never]
    ? Targets
    : "The config's targets don't have inferred types because of a type annotation. Write the config with `as const satisfies E2EConfig` or `defineConfig` instead."
  : Targets;

/**
 * Targets typed by an annotation, or `never`: they carry the key only the
 * `Target` type declares, and their engine is still the `EngineHandle` it
 * declares. A target spread from an annotated one that sets an inferred
 * engine of its own keeps the key but has engine types again.
 */
type UninferredTarget<Each> = Each extends unknown
  ? typeof targetAnnotation extends keyof Each
    ? Each extends { readonly engine: infer Engine }
      ? [EngineHandle] extends [Engine]
        ? Each
        : never
      : Each
    : never
  : never;

/**
 * `Fixtures` without the targets that a test's `platforms` option skips: a
 * target whose platform isn't in `Platform`. A target whose platform type is
 * `string` is kept for any `Platform`.
 */
export type SelectedFixtures<Fixtures, Platform> = Fixtures extends unknown
  ? Fixtures extends { readonly platform: infer Own }
    ? [Extract<Own, Platform> | Extract<Platform, Own>] extends [never]
      ? never
      : Fixtures
    : Fixtures
  : never;

/** The engine handle of each target in `Config`. */
type ConfigEngines<Config> = NamedTargets<Config>['engine'];

/** The names of the deprecated top-level fixtures any of `Engine` keeps. */
type ConfigMemberNames<Engine> = Engine extends unknown ? keyof EngineAliasesOf<Engine> : never;
