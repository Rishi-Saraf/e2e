/** Attempt-scoped fixture graph. */

import { BUILT_IN_AGENT, BUILT_IN_CAPABILITIES } from '../agent/agent-brand.ts';
import { createAgentFixture } from '../agent/index.ts';
import { prepareObservation, type NodeRedaction } from '../agent/observation.ts';
import type { AgentContext, AgentSelection } from '../agent/invocation.ts';
import type { ExecutorAttempt, StepExecutor } from '../agent/executor.ts';
import type { AgentCacheContext } from '../cache/context.ts';
import type { WorkerModels } from './worker-models.ts';
import type { EngineContextAliases, EngineExtension, EngineStepFactory } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { didYouMean } from '../internal/suggest.ts';
import { createScreenshotContext, type ScreenshotContext, type WrittenScreenshots } from './screenshots.ts';
import { resolveSecretValue, sessionLedger } from './secrecy.ts';
import { appLifecycle, createApp, type AppLifecycle } from './app.ts';
import { engineStepFactory } from './engine-steps.ts';
import { lazily, pinnedEngine } from './screen-lifecycle.ts';
import { createContext, createLaunchedContext, createSessionContext, ownScreen, type ContextMaker, type ContextOwnerParts, type ContextParts, type OwnerlessContext, type OwnScreen, type ScreenExtender } from './context.ts';
import { DEPRECATED_CONTEXT_ALIASES } from '../internal/context-aliases.ts';
import { createRequest } from './request.ts';
import type { AttemptBudget } from './budget.ts';
import { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext, type SecretResolver } from '../locator/screen.ts';
import { resolveAgentTools, resolveTools } from '../config/agent.ts';
import type { ResolvedAgentConfig, ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { Context } from '../types/context.ts';
import type { AgentTool, App, FixtureScope, SetupSession, TestContext, TestFixtures } from '../types.ts';
import type { StepRecord, StepRecorder } from './steps.ts';

export interface ArtifactSink {
  /** Absolute attempt artifact directory, for runner-written artifacts. */
  readonly dir: string;
  /** Registers a produced artifact and returns its report artifact ID. */
  register(
    kind: 'screenshot' | 'video' | 'download' | 'log',
    relativePath: string,
    options?: ArtifactRegistration,
  ): string;
  /** Registers a video a hosted service keeps, by URL, and returns its report artifact ID; nothing is read or stored. */
  link(url: string, options: ArtifactLink): string;
}

/** What a video a hosted service keeps is, beside its URL. */
export interface ArtifactLink {
  readonly mediaType: string;
  readonly startedAt: string;
  /** The session that produced it when it is not the test's own; see `StepRecord.actor`. */
  readonly actor?: string | undefined;
  /** The step that produced it, when not the recorder's currently running own step. */
  readonly stepId?: string | undefined;
  /** A video `screen.startRecording` recorded, which the sink tells its owner of (`onRecordingLink`). */
  readonly recording?: boolean;
}

/** Facts about a produced artifact its file does not carry. */
export interface ArtifactRegistration {
  /** When a time-based artifact (a video segment) began recording. */
  readonly startedAt?: string;
  /** The session that produced it when it is not the test's own; see `StepRecord.actor`. */
  readonly actor?: string;
  /** The step that produced it, when not the recorder's currently running own step. */
  readonly stepId?: string;
  /** A video `screen.startRecording` recorded, which the sink tells its owner of (`onRecording`). */
  readonly recording?: boolean;
  /**
   * A file that could not be kept: listed without a path and never measured,
   * so a later file written under the same name is never taken for it.
   */
  readonly missing?: boolean;
  /**
   * A download its producer scanned for secrets before writing it, and the
   * label the scan earned. The sink keeps the label and does not read the
   * file again.
   */
  readonly redaction?: 'complete' | 'incomplete';
}

export interface AttemptEnvironment {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  /** The running phase's signal and deadline; read at call time, never captured. */
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  /** The attempt as executors see it: identity, end-of-attempt signal, scratch memory. */
  readonly attempt: ExecutorAttempt;
  readonly artifacts: ArtifactSink;
  /** Completed steps agent prompts quote as prior context; serial members see the whole group. */
  readonly priorSteps: () => readonly StepRecord[];
  /** Trusted test/group agent context appended after the agent's own `context`. */
  readonly agentContext: string | undefined;
  /** The configured agent the pair runs as; undefined falls back to the run's first agent. */
  readonly agent?: string | undefined;
  /** Stages one captured session state; only setup attempts provide this. */
  readonly saveSession: ((name: string) => Promise<void>) | undefined;
  /** The attempt's trace cache context, or undefined when caching is off. */
  readonly cache?: AgentCacheContext;
  /** `--debug` phase timings; absent when the caller collects none. */
  readonly debug?: DebugTrace;
  /** The worker's model adapters, checked once on the first `agent` acquisition. */
  readonly models: WorkerModels;
  /**
   * The test the attempt runs, which `toHaveScreenshot` keeps its screenshots
   * beside, and the screenshots the run wrote; absent for a session with no
   * test (`e2e mcp`).
   */
  readonly test?: { readonly file: string; readonly titlePath: readonly string[]; readonly writtenScreenshots: WrittenScreenshots };
  /** Values of services started by the worker's entry point for the `services` fixture. Empty when omitted. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  /** What owns the `context` these fixtures hold. */
  readonly contextOwner: ContextOwner;
  /** Report use of a deprecated fixture only when this engine supplies it. */
  readonly onDeprecatedFixture?: ((message: string) => void) | undefined;
}

/**
 * What owns an attempt's `context`: its agent, its end, and the contexts
 * `context.create()` makes beside it.
 * - `test`: the test's own context. `contexts` makes its siblings
 *   (`made-contexts.ts`), and it closes with the test.
 * - `made`: a context `context.create()` made, with the key its files are
 *   named after (`MadeContexts`) and what closes it.
 * - `none`: a suite hook or an `e2e mcp` session. No test
 *   attempt could own a made context, so `create()` refuses.
 * - `launched`: a context `launch()` returned or one its `create()` made.
 *   Its `context` is a `Context`, without the members only a test's
 *   has, and its agent, siblings, and end are `launch()`'s.
 */
export type ContextOwner =
  | { readonly kind: 'test'; readonly contexts: ContextMaker }
  | { readonly kind: 'made'; readonly contexts: ContextMaker; readonly name: string; readonly key: string; close(): Promise<void> }
  | { readonly kind: 'none' }
  | ({ readonly kind: 'launched' } & Omit<ContextOwnerParts<Context>, 'agent'>);

/** Builds the lazy fixture graph for one attempt. */
export interface AttemptFixtures<Client extends TestContext | Context = TestContext> {
  readonly fixtures: Omit<TestFixtures, 'context'> & { readonly context: Client; readonly session: SetupSession };
  /** The runtime behind `fixtures.agent`, for a host that opens steps itself (`e2e mcp`). */
  readonly agentRuntime: AgentContext;
  /** What the engine adds to `context` (`EngineExtension.context`), built on first read. */
  readonly engineMembers: () => Readonly<Record<string, unknown>>;
  /** The deprecated top-level fixtures the engine keeps (`EngineExtension.aliases`), built on first read. */
  readonly engineAliases: () => EngineContextAliases;
}

/** What a screen over one engine session is wired to. */
interface ScreenWiring {
  /** The engine session the screen drives. */
  readonly session: TargetSession;
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  readonly config: ResolvedConfig;
  readonly steps: StepRecorder;
  readonly secrets: SecretResolver;
  readonly artifacts: ArtifactSink;
  /** The session's secret ledger, which `screen.tree()` passes its text through. */
  readonly redaction: NodeRedaction;
  /** The app URL's origin, so the tree shows a link on it by its path. */
  readonly appOrigin: string | undefined;
  /** Where `toHaveScreenshot` keeps screenshots; only a test has them. */
  readonly screenshots?: ScreenshotContext | undefined;
}

/**
 * The locator engine and screen context over one engine session, wired to the
 * attempt's budget, step recorder, timeouts, and secret resolver. The test
 * fixtures use it, and so does `e2e mcp`'s `run_code` with a session whose
 * reads pass the secret ledger.
 */
export function createScreenContext(wiring: ScreenWiring): ScreenContext {
  const { config, steps } = wiring;
  const engine = LocatorEngine.create({
    session: wiring.session,
    budget: wiring.budget,
    runId: wiring.runId,
    attemptId: wiring.attemptId,
    actionTimeout: config.actionTimeout,
    assertionTimeout: config.assertionTimeout,
    recordEvent: (event) => steps.recordEvent(event),
    redact: (text) => steps.redactText(text),
  });
  return {
    engine,
    steps,
    secrets: wiring.secrets,
    artifacts: wiring.artifacts,
    projectRoot: config.projectRoot,
    renderTree: (observation) =>
      prepareObservation(observation, {
        redact: wiring.redaction.redact,
        redactCut: wiring.redaction.redactCut,
        maxBytes: config.limits.maxObservationBytes,
        appOrigin: wiring.appOrigin,
      }).text,
    ...(wiring.screenshots === undefined ? {} : { screenshots: wiring.screenshots }),
  };
}

/**
 * `context` with every operation naming the first screen, where the engine
 * addresses screens; else `context` itself. A test's `screen` and MCP
 * `run_code`'s both read through it, so code the one runs and the test it
 * becomes act on one window, even after a popup took focus.
 */
export function pinnedScreenContext(context: ScreenContext): ScreenContext {
  return context.engine.session.windows.addressable ? { ...context, engine: pinnedEngine(context.engine) } : context;
}


/** Builds lazy fixtures with the context selected by the attempt owner. */
export function createFixtures<Owner extends ContextOwner>(environment: AttemptEnvironment & { readonly contextOwner: Owner }): AttemptFixtures<Owner extends { kind: 'launched' } ? Context : TestContext>;
export function createFixtures(environment: AttemptEnvironment): AttemptFixtures<TestContext | Context> {
  const ledger = sessionLedger(environment.session, environment.config.allSecrets);
  const secrets: SecretResolver = {
    resolve: (secret) => resolveSecretValue(secret, environment.config, ledger),
  };

  const screenContext = createScreenContext({
    session: environment.session,
    budget: environment.budget,
    runId: environment.runId,
    attemptId: environment.attemptId,
    config: environment.config,
    steps: environment.steps,
    secrets,
    artifacts: environment.artifacts,
    redaction: ledger,
    appOrigin: environment.target.app.base?.origin,
    ...(environment.test === undefined
      ? {}
      : {
          screenshots: createScreenshotContext({
            projectRoot: environment.config.projectRoot,
            ci: environment.config.ci,
            update: environment.config.updateSnapshots,
            targetName: environment.target.name,
            pathTemplate: environment.config.snapshotPathTemplate,
            file: environment.test.file,
            titlePath: environment.test.titlePath,
            context: environment.contextOwner.kind === 'made' ? environment.contextOwner.key : undefined,
            written: environment.test.writtenScreenshots,
            ignore: environment.config.ignoreSnapshots,
            artifacts: environment.artifacts,
            tolerance: environment.config.toHaveScreenshot,
          }),
        }),
  });
  const { engine } = screenContext;
  /** What the engine adds over the session (`Engine.extend`), built on first read, with its steps in this attempt. */
  const extension = lazily(() => environment.session.extend(engineStepFactory(environment, engine), createScreen(screenContext)));
  const engineMembers = (): Readonly<Record<string, unknown>> => extension()?.context ?? {};
  const engineAliases = (): EngineContextAliases => extension()?.aliases ?? {};

  /**
   * The agents this attempt can run with, resolved once each: the test's pin
   * (else the run's agent) when a call names none, or any configured agent a
   * call names. Each is preflighted on first use, so a second agent's missing
   * credential surfaces where it is first needed, as one run-level failure.
   */
  const { config } = environment;
  const attemptAgentName = environment.agent ?? config.agentNames[0]!;
  const selections = new Map<string, AgentSelection>();
  const select = (requested: string | undefined): AgentSelection => {
    if (requested !== undefined && (typeof requested !== 'string' || requested === '')) {
      throw new TestError('INVALID_ARGUMENT', 'agent must be the name of a configured agent');
    }
    const name = requested ?? attemptAgentName;
    const cached = selections.get(name);
    if (cached !== undefined) return cached;
    const resolved = config.agents.get(name);
    if (resolved === undefined) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `unknown agent "${name}"; configured: ${[...config.agents.keys()].join(', ')}${didYouMean(name, [...config.agents.keys()])}`,
      );
    }
    environment.models.preflight(resolved, name);
    // One object for both, so `resolveAgentTools` resolves the tools once for the model loop and replay.
    const services = environment.services ?? {};
    const tools = () => agentRuntime.withEngineTools(resolveAgentTools(resolved.tools, services, `agents.${name}`), `agents.${name}`);
    const selection: AgentSelection = {
      name,
      config: resolved,
      executor: resolved.executor ?? lazyBuiltInAgent(resolved, tools),
      // The built-in agent's assertions go to the judgment tier, so a
      // configured `judge` judges them. Only a custom executor judges its
      // own assertions through `runStep`.
      customExecutor: resolved.executor !== undefined,
      // Built on first use: a run whose `agent.act()` steps go to a custom
      // executor may have no model at all and must not fail on a
      // MODEL_UNAVAILABLE it would never hit; a judgment still fails with it
      // on its first call, unless the executor answers judgments itself.
      judge: lazily(() => environment.models.judge(resolved, name, environment.attempt)),
      agentContext: joinAgentContext(resolved.context, environment.agentContext),
      ...(resolved.executor === undefined ? { tools } : {}),
    };
    selections.set(name, selection);
    return selection;
  };

  const agentRuntime: AgentContext = {
    engine,
    steps: environment.steps,
    select,
    reportUnservedModel: environment.models.unservedModel,
    config: environment.config,
    target: {
      name: environment.target.name,
      platform: environment.target.platform,
      verbs: environment.session.verbs,
      tapModifiers: environment.session.tapModifiers,
    },
    app: environment.target.app,
    attempt: environment.attempt,
    priorSteps: environment.priorSteps,
    secrets,
    redact: ledger.redact,
    redactCut: ledger.redactCut,
    artifacts: environment.artifacts,
    ...(environment.cache !== undefined ? { cache: environment.cache } : {}),
    ...(environment.debug !== undefined ? { debug: environment.debug } : {}),
    withEngineTools: (project, label) => withEngineTools(project, extension()?.agentTools, environment.target.engine.name, label),
  };

  // A test's `screen` and `app` stay on the first screen; the agent and the engine's context members go to the focused one.
  const pinned = pinnedScreenContext(screenContext);
  const fixtures = {};
  installFixtureGetters(fixtures, () => context);
  const screenExtension = engineScreenExtender(extension, (over) => engineStepFactory(environment, over), environment.target);
  const lifecycleOf = (over: LocatorEngine): AppLifecycle => appLifecycle(environment, over);
  const context: CoreFixtureContext = {
    environment, engine, screenContext, pinned, agentRuntime, fixtures, extension, screenExtension,
    builtInScreen: lazily(() => ownScreen(pinned, screenExtension, lifecycleOf)),
    lifecycleOf,
    builtInApp: lazily(() => createApp(lifecycleOf(pinned.engine), extension()?.app)),
  };
  // Not enumerable, so a spread of the fixtures leaves the deprecated aliases out. One the engine does not keep reads undefined, as ConfigFixtures types it.
  for (const name of DEPRECATED_CONTEXT_ALIASES) {
    Object.defineProperty(fixtures, name, {
      enumerable: false,
      get: lazily(() => {
        const alias = engineAliases()[name];
        if (alias !== undefined) environment.onDeprecatedFixture?.(`The ${name} fixture is deprecated. Use app, screen and context instead.`);
        return alias;
      }),
    });
  }

  return { fixtures, agentRuntime, engineMembers, engineAliases };
}

/** Installs every built-in getter before the fixture graph can read itself. */
function installFixtureGetters(fixtures: object, context: () => CoreFixtureContext): asserts fixtures is CoreFixtureValues {
  for (const [name, fixture] of Object.entries(CORE_FIXTURES)) {
    const get = lazily(() => {
      const own = context();
      if ('ofWorker' in fixture) return fixture.ofWorker({ target: own.environment.target, services: own.environment.services ?? {} });
      return fixture.create(own);
    });
    Object.defineProperty(fixtures, name, { enumerable: true, get });
  }
}

/** How long a core fixture lives: one test attempt or the worker. */
type CoreFixtureScope = 'test' | 'worker';

/** What a core fixture is built from: the attempt, and the parts its fixtures share. */
interface CoreFixtureContext {
  readonly environment: AttemptEnvironment;
  readonly engine: LocatorEngine;
  readonly screenContext: ScreenContext;
  /** `screenContext` with every operation naming the first screen, where the engine addresses screens; else `screenContext` itself. */
  readonly pinned: ScreenContext;
  /** The built-in `screen`, over `pinned`: built on first read and kept, so the `screen` fixture and `context.screen` are one object. */
  readonly builtInScreen: () => OwnScreen;
  readonly agentRuntime: AgentContext;
  /** The attempt's fixtures, for a fixture made of others; read one only inside `create`'s result, never while building. */
  readonly fixtures: CoreFixtureValues;
  /** What the engine adds over the session (`Engine.extend`), built on first read. */
  readonly extension: () => EngineExtension | undefined;
  /** What the engine gives each screen (`EngineExtension`'s `keyboard` and `screen`). */
  readonly screenExtension: ScreenExtender;
  /** The app lifecycle over the screen an engine names. */
  readonly lifecycleOf: (engine: LocatorEngine) => AppLifecycle;
  /** The built-in `app`, over the first screen: built on first read and kept, so the `app` fixture and `context.app` are one object. */
  readonly builtInApp: () => App;
}

/** The owner determines whether the attempt builds a test fixture or a launched context. */
type CoreFixtureValues = AttemptFixtures<TestContext | Context>['fixtures'];

/**
 * What the engine gives each screen (`EngineExtension`'s `keyboard` and
 * `screen`), each hook built with the step factory `stepOf` makes over the
 * screen's engine, so the screen's steps name it.
 */
export function engineScreenExtender(extension: () => EngineExtension | undefined, stepOf: (engine: LocatorEngine) => EngineStepFactory, target: Pick<ResolvedTarget, 'engine'>): ScreenExtender {
  const engineName = target.engine.name;
  const checked = <T>(value: T, hook: string, kind: 'object' | 'function', what: string): T => {
    if (typeof value !== kind || value === null) throw new ConfigurationError('INVALID_CONFIG', `engine ${engineName}: extend().${hook} must return ${what}`);
    return value;
  };
  return (own, info) => {
    const declared = extension();
    if (declared === undefined) return {};
    const step = stepOf(own.engine);
    const { keyboard, screen } = declared;
    return {
      keyboard: keyboard === undefined ? undefined : (core) => checked(keyboard(core, info, step), 'keyboard', 'object', 'an object of keys'),
      // A plain object, as `addMembers` copies own properties only.
      members: screen === undefined ? undefined : (built) => checked(screen(built, info, step), 'screen', 'object', 'an object of members'),
    };
  };
}

/**
 * An agent's project tools with the engine's (`EngineExtension.agentTools`)
 * beside them, each held to what a project tool is held to. A name both hold
 * is refused: which of the two the model would call is not the project's to
 * guess.
 */
function withEngineTools(
  project: Readonly<Record<string, AgentTool>>,
  engineTools: Readonly<Record<string, AgentTool>> | undefined,
  engineName: string,
  label: string,
): Readonly<Record<string, AgentTool>> {
  if (engineTools === undefined) return project;
  const checked = resolveTools(engineTools, `engine ${engineName}'s extend().agentTools`, (message) => new ConfigurationError('INVALID_CONFIG', message));
  for (const name of Object.keys(checked)) {
    if (Object.hasOwn(project, name)) {
      throw new ConfigurationError('INVALID_CONFIG', `${label}.tools.${name}: engine ${engineName} offers the agent a tool of that name; rename it`);
    }
  }
  return { ...project, ...checked };
}

/** What the built-in fixtures of a target are read from: its name, its platform, and its engine's name. */
export type BuiltInTarget = Pick<ResolvedTarget, 'name' | 'platform'> & {
  readonly engine: Pick<ResolvedTarget['engine'], 'name'>;
};

/** What a worker fixture is built from: the target and the worker's service values. */
type WorkerFixtureContext = {
  readonly target: Pick<BuiltInTarget, 'platform'>;
  readonly services: Readonly<Record<string, unknown>>;
};

/**
 * Definition for one core fixture: its scope and how it's built. Most
 * fixtures are built from an attempt (`create`). Fixtures built with
 * `ofWorker` depend only on the target and the worker's service values, so
 * they don't need an attempt and can be read by code that outlives attempts.
 */
type CoreFixture<Value> = {
  readonly scope: CoreFixtureScope;
} & (
  | { create(context: CoreFixtureContext): Value }
  | { ofWorker(worker: WorkerFixtureContext): Value }
);

/**
 * The fixtures every attempt has, whatever its engine: each one's name, its
 * scope, and how it is built. `createFixtures` builds them through this
 * table; everything else reads it through `builtInFixtures`. What an engine
 * adds is on `context` and each screen (`extend`); the deprecated fixtures
 * it keeps (`EngineExtension.aliases`) are test fixtures of their names.
 */
export const CORE_FIXTURES: { readonly [Name in keyof CoreFixtureValues]: CoreFixture<CoreFixtureValues[Name]> } = {
  agent: {
    scope: 'test',
    create({ agentRuntime }) {
      // The attempt's own agent is checked as the fixture is acquired.
      agentRuntime.select(undefined);
      return createAgentFixture(agentRuntime);
    },
  },
  app: { scope: 'test', create: ({ builtInApp }) => builtInApp() },
  screen: { scope: 'test', create: ({ builtInScreen }) => builtInScreen().screen },
  context: {
    scope: 'test',
    create({ environment, screenContext, fixtures, builtInScreen, builtInApp, extension, screenExtension, lifecycleOf, agentRuntime }) {
      const owner = environment.contextOwner;
      const parts: ContextParts = {
        name: owner.kind === 'made' ? owner.name : DEFAULT_CONTEXT,
        target: environment.target.name,
        platform: environment.target.platform,
        screen: builtInScreen(),
        app: builtInApp,
        base: screenContext,
        lifecycle: lifecycleOf,
        members: () => extension()?.context ?? {},
        metadata: () => extension()?.metadata,
        screenExtension,
      };
      if (owner.kind === 'launched') return createLaunchedContext(parts, { ...owner, agent: lazily(() => createAgentFixture(agentRuntime)) });
      return createContext(parts, {
        create: (options) =>
          owner.kind === 'none'
            ? Promise.reject(new ConfigurationError('UNSUPPORTED_CAPABILITY', 'context.create() makes a context of a test that `e2e run` runs, which closes it with the test: nothing here would own one'))
            : owner.contexts.create(options),
        close: () =>
          owner.kind === 'made'
            ? owner.close()
            : Promise.reject(new TestError('INVALID_ARGUMENT', "context.close() closes a context that context.create() made: the test's own context closes with the test. To close the app while keeping the context, call app.close()")),
        dispose: () => (owner.kind === 'made' ? owner.close() : Promise.resolve()),
        agent: () => fixtures.agent,
      });
    },
  },
  platform: { scope: 'worker', ofWorker: ({ target }) => target.platform },
  request: { scope: 'test', create: ({ environment, engine }) => createRequest({ environment, actionTimeout: () => engine.actionTimeout }) },
  services: { scope: 'worker', ofWorker: ({ services }) => services },
  session: {
    scope: 'test',
    create: ({ environment }) => ({
      save: async (name: string) => {
        const saveSession = environment.saveSession;
        if (saveSession === undefined) {
          throw new ConfigurationError(
            'INVALID_CONFIG',
            'session.save() is only available inside setup tests',
          );
        }
        await environment.steps.run('session', 'session.save', name, () => saveSession(name));
      },
    }),
  },
};

/** The name of a test's own context, which no context `context.create()` makes may take. */
export const DEFAULT_CONTEXT = 'default';

/** The table by any name: `CORE_FIXTURES` typed for a lookup that may miss. */
const CORE_FIXTURE: Readonly<Record<string, CoreFixture<unknown> | undefined>> = CORE_FIXTURES;

/** The table's entry for `name`, when it is a core fixture. */
function coreFixture(name: string): CoreFixture<unknown> | undefined {
  return Object.hasOwn(CORE_FIXTURE, name) ? CORE_FIXTURE[name] : undefined;
}

/** Every built-in fixture name: the core ones and the deprecated aliases. */
const BUILT_IN_NAMES: readonly string[] = [...Object.keys(CORE_FIXTURES), ...DEPRECATED_CONTEXT_ALIASES];

/** How long the built-in `name` lives; an alias lives as long as `context`. */
function builtInScope(name: string): FixtureScope | undefined {
  return coreFixture(name)?.scope ?? ((DEPRECATED_CONTEXT_ALIASES as readonly string[]).includes(name) ? 'test' : undefined);
}

/** Returns true when reading `name` requires an attempt, which is every fixture except core fixtures derived from the target or worker. */
function needsAttempt(name: string): boolean {
  const fixture = coreFixture(name);
  return fixture === undefined || !('ofWorker' in fixture);
}

/**
 * The built-in fixtures of a target: the core ones, the same on every
 * target. The one place that knows their names, their scopes, and which of
 * them need an attempt.
 */
export interface BuiltInFixtures {
  /** The target the fixtures are of, for an error to name; undefined before one is known. */
  readonly targetName: string | undefined;
  /** Every built-in fixture name. */
  readonly names: readonly string[];
  /** How long `name` lives: one test attempt or the worker. Undefined when no built-in fixture has that name. */
  scope(name: string): FixtureScope | undefined;
  /** Returns true when reading `name` requires an engine attempt, which is every built-in except those derived from the target or worker. */
  needsAttempt(name: string): boolean;
  /** The value of a built-in that needs no attempt. */
  attemptless(name: string): unknown;
  /** Why the target has no fixture `name`, beside the fixtures `available` to the code that asked. */
  missing(name: string, available: readonly string[]): string;
}

/** Returns the built-in fixtures for `target` with the worker's `services` values. */
export function builtInFixtures(target: BuiltInTarget, services: Readonly<Record<string, unknown>> = {}): BuiltInFixtures {
  return {
    targetName: target.name,
    names: BUILT_IN_NAMES,
    scope: builtInScope,
    needsAttempt,
    attemptless(name) {
      const fixture = coreFixture(name);
      return fixture !== undefined && 'ofWorker' in fixture ? fixture.ofWorker({ target, services }) : undefined;
    },
    missing: (name, available) => unknownFixtureMessage(target, name, available),
  };
}

/**
 * The built-in fixtures as a `test.extend()` call can know them, before any
 * target is: the core ones, which no engine changes or adds to.
 */
export const DECLARED_BUILT_INS: Omit<BuiltInFixtures, 'attemptless'> = {
  targetName: undefined,
  names: BUILT_IN_NAMES,
  scope: builtInScope,
  needsAttempt,
  missing: (name) => `no fixture is called "${name}"`,
};

/** Fixtures other runners hand out, each pointed at the e2e way of doing the same thing. */
const FOREIGN_FIXTURE_HINTS: Readonly<Record<string, string>> = {
  page: 'there is no Playwright page: open the app with app.open() and find elements through screen; what only a browser does is on context, as the engine adds it',
  driver: 'there is no WebDriver session: drive the device through app, screen, and what the engine adds to context',
};

/**
 * Why `target` has no fixture called `property`: the fixtures it does have
 * (`available`), and either the nearest name or, for a fixture another
 * runner hands out, the e2e way of doing the same thing.
 */
function unknownFixtureMessage(target: BuiltInTarget, property: string, available: readonly string[]): string {
  const foreign = FOREIGN_FIXTURE_HINTS[property];
  const hint = foreign === undefined ? didYouMean(property, available) : `; ${foreign}`;
  return `target "${target.name}" has no "${property}" fixture; available: ${available.join(', ')}${hint}`;
}

/** What an engine's context members are built from: the session, and the step recorder and budget their calls run under. */
type EngineMemberEnvironment = Pick<AttemptEnvironment, 'config' | 'target' | 'session' | 'steps' | 'budget' | 'runId' | 'attemptId' | 'artifacts'>;

/** A context over one session, outside any attempt's fixtures. */
export interface EngineMembers {
  /** The shared defaults for every step on these fixtures. */
  readonly engine: LocatorEngine;
  /**
   * The session's context as a `launch()` session holds it: `platform`,
   * `metadata`, `app`, `screen`, the other screens where the engine has
   * them, and what the engine adds (`EngineExtension.context`), with its
   * expectation surface.
   */
  readonly context: OwnerlessContext;
  /** The context's `app`. */
  readonly app: App;
  /** The deprecated top-level fixtures the engine keeps (`EngineExtension.aliases`). */
  readonly aliases: EngineContextAliases;
}

/**
 * A context over one session, with what the engine adds to it and the
 * aliases it keeps, its calls recorded in `environment.steps` under
 * `environment.budget`. `e2e mcp` gives it to the code of a session
 * attached to a held test, whose calls are not the test's steps. What a
 * member changes lives in the session, so the held test sees it.
 */
export function createEngineMembers(environment: EngineMemberEnvironment): EngineMembers {
  const { config, target } = environment;
  const ledger = sessionLedger(environment.session, config.allSecrets);
  const screenContext = createScreenContext({
    session: environment.session,
    budget: environment.budget,
    runId: environment.runId,
    attemptId: environment.attemptId,
    config,
    steps: environment.steps,
    secrets: { resolve: (secret) => resolveSecretValue(secret, config, ledger) },
    artifacts: environment.artifacts,
    redaction: ledger,
    appOrigin: target.app.base?.origin,
  });
  const extension = environment.session.extend(engineStepFactory(environment, screenContext.engine), createScreen(screenContext));
  const screenExtension = engineScreenExtender(() => extension, (engine) => engineStepFactory(environment, engine), target);
  const lifecycle = (engine: LocatorEngine): AppLifecycle => appLifecycle(environment, engine);
  const pinned = pinnedScreenContext(screenContext);
  const screen = ownScreen(pinned, screenExtension, lifecycle);
  const app = createApp(lifecycle(pinned.engine), extension?.app);
  const context = createSessionContext({
    name: DEFAULT_CONTEXT,
    target: target.name,
    platform: target.platform,
    screen,
    app: () => app,
    base: screenContext,
    lifecycle,
    members: () => extension?.context ?? {},
    metadata: () => extension?.metadata,
    screenExtension,
  });
  return { engine: screenContext.engine, context, app, aliases: extension?.aliases ?? {} };
}

/**
 * The built-in agent, built from the entry's `system` and the project tools
 * `tools` resolves, behind a dynamic import, so the agent's loop loads only
 * if an `agent.act()` step actually runs. Deterministic suites and
 * custom-executor projects never pay for it.
 */
function lazyBuiltInAgent(config: ResolvedAgentConfig, tools: () => Readonly<Record<string, AgentTool>>): StepExecutor {
  let executor: StepExecutor | undefined;
  return {
    // Cache provenance and model policyVersion record this wrapper, not the
    // delegate it constructs, so both carry the one identity.
    ...BUILT_IN_AGENT,
    ...BUILT_IN_CAPABILITIES,
    async runStep(context) {
      if (executor === undefined) {
        const { createBuiltInAgent } = await import('../agent/default-agent.ts');
        executor = createBuiltInAgent({ system: config.system, tools: tools() });
      }
      return executor.runStep(context);
    },
  };
}

/** Trusted config context first, then test/group context. */
function joinAgentContext(
  configContext: string | undefined,
  testContext: string | undefined,
): string | undefined {
  const parts = [configContext, testContext].filter(
    (part): part is string => part !== undefined && part.trim() !== '',
  );
  return parts.length === 0 ? undefined : parts.join('\n');
}
