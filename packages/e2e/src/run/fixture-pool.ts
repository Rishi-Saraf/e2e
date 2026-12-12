/**
 * One pool for every fixture a piece of test code reads: the built-in ones
 * (`agent`, `app`, `screen`, `context`, `platform`, `request`, `services`, and
 * each member the engine adds to `context`, under its own name) and the
 * `test.extend()` chain it was registered through. Each has a scope, and
 * code sees the fixtures that live at least as long as it does: a test and
 * its per-test hooks see test and worker fixtures, a suite hook and a worker
 * fixture see worker fixtures only. A chain fixture is set up on demand: for
 * code that names it, for a fixture that names it, or because it is `auto`.
 * The plan (`planAttempt`, `planSuiteHook`) decides all of that before
 * anything runs; the pool sets up what it lists and hands each function the
 * fixtures it names.
 */

import { planAttempt, type FixtureInputs, type FixturePlan, type FixtureUser, type PlannedFixture } from '../collect/fixture-plan.ts';
import type { FixtureDefinition, RegisteredTest, TestHook } from '../collect/registry.ts';
import { HELD_FIXTURES, withHeldOverrides, type HeldOverrides } from '@e2e-dev/core/lib/run/context';
import type { TestHookFn } from '../types/test.ts';
import type { TestInfo, WorkerInfo } from '../types/test-info.ts';
import { builtInFixtures, type BuiltInFixtures, type BuiltInTarget } from '@e2e-dev/core/lib/run/fixtures';
import { pollLineage, type PollLineage } from '@e2e-dev/core/lib/expect/poll-scope';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

/** Reads one built-in fixture by name, off whatever attempt runs the code. */
export type BuiltInReader = (name: string) => unknown;

/** The built-in fixtures of an attempt, read lazily off the object `createFixtures` built for it. */
export function attemptBuiltIns(fixtures: object): BuiltInReader {
  return (name) => Reflect.get(fixtures, name) as unknown;
}

/**
 * Returns a built-in fixture reader for code running without an attempt.
 * Only fixtures derived from the target or worker (`platform` and
 * `services`) are available. Reading any other fixture throws the error
 * returned by `unavailable`.
 */
export function attemptlessBuiltIns(target: BuiltInTarget, services: Readonly<Record<string, unknown>>, unavailable: (name: string) => Error): BuiltInReader {
  const builtIns = builtInFixtures(target, services);
  return (name) => {
    if (builtIns.needsAttempt(name)) throw unavailable(name);
    return builtIns.attemptless(name);
  };
}

/** One set-up fixture's teardown: the rest of its function after `use`. */
export interface FixtureTeardown {
  readonly name: string;
  run(): Promise<void>;
}

/**
 * Runs one fixture function until it hands its value to `use`. `accept`
 * receives the value and the fixture's teardown synchronously, at `use`; it
 * returns false when nobody can take the value anymore (the attempt that
 * asked gave up), and the function then runs on detached with `use`
 * resolved at once. Resolves once the value was handed over; rejects with
 * the function's failure, or when it returned without calling `use`.
 * `outlivesTest` says the fixture is a worker's: set up inside the first
 * test that names it, it is no part of that test.
 */
function startFixture(
  definition: FixtureDefinition,
  fixtures: object,
  info: TestInfo | WorkerInfo,
  accept: (value: unknown, teardown: FixtureTeardown) => boolean,
  outlivesTest = false,
): Promise<void> {
  const { name } = definition;
  let ready!: () => void;
  let failed!: (cause: unknown) => void;
  const provided = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let used = false;
  let misuse: ConfigurationError | undefined;
  // The function's polls are its user's until `use` returns, then its teardown's.
  const polls: PollLineage = pollLineage({ outlivesTest });
  const use = (value: unknown): Promise<void> => {
    if (used) {
      misuse = new ConfigurationError(
        'TEST_SETUP_FAILED',
        `fixture "${name}" called use() twice; a fixture hands one value per instance`,
      );
      const rejected = Promise.reject(misuse);
      // The violation is reported at teardown whether or not the fixture awaits this.
      rejected.catch(() => undefined);
      return rejected;
    }
    used = true;
    const teardown: FixtureTeardown = {
      name,
      run: async () => {
        polls.handOver();
        release();
        await run;
        if (misuse !== undefined) throw misuse;
      },
    };
    if (!accept(value, teardown)) {
      // Nobody can take the value, and holding the function here would keep
      // whatever it allocated alive forever.
      release();
    }
    ready();
    return released;
  };
  const run = Promise.resolve()
    .then(() => polls.run(() => definition.fn(fixtures, use, info)))
    .then(
      () => {
        if (!used) {
          failed(
            new ConfigurationError(
              'TEST_SETUP_FAILED',
              `fixture "${name}" returned without calling use(); a fixture awaits use(value) to hand its value over`,
            ),
          );
        }
      },
      (cause: unknown) => {
        failed(cause);
        throw cause;
      },
    );
  // A fixture whose setup failed is never torn down, and one released
  // detached runs on alone, so nothing else would observe its rejection; a
  // torn-down one is awaited by its teardown.
  run.catch(() => undefined);
  return provided;
}

/** One instance of a worker fixture, and the instances of the chain fixtures it was set up with. */
interface WorkerInstance {
  readonly inputs: readonly Promise<unknown>[];
  readonly instance: Promise<unknown>;
}

/**
 * The worker-scoped `test.extend()` fixtures of one worker and target: one
 * instance per fixture and the instances of the chain fixtures it names, set
 * up the first time a test or suite hook of its chain needs it, and torn
 * down when the worker ends. A chain that overrides a fixture it names,
 * directly or through another fixture, hands it another instance, so it
 * gets an instance of its own. A module that is evaluated again (the test
 * file after a failed test, a module that registers hooks with each file
 * that imports it) defines its fixtures again, and they keep their
 * instance: a fixture is known by its `identity`, and by the definition
 * itself only where it has none.
 */
export class WorkerFixturePool {
  private readonly instances = new Map<FixtureDefinition | string, readonly WorkerInstance[]>();
  private readonly active: FixtureTeardown[] = [];
  private closed = false;

  private readonly builtInFixtures: BuiltInFixtures;

  constructor(
    target: BuiltInTarget,
    /** Information about this worker, passed as the third argument to worker-scoped fixtures. */
    readonly workerInfo: WorkerInfo,
    /** The service values the worker's entry point started, for the `services` fixture. */
    services: Readonly<Record<string, unknown>> = {},
  ) {
    this.builtInFixtures = builtInFixtures(target, services);
  }

  /**
   * The value of `definition`, set up on first use with `fixtures`, the
   * worker fixtures it names. `inputs` are the instances of the chain
   * fixtures among them, as `acquire` returned them, in the order it names
   * them: an instance is shared only with code that hands it the same ones.
   * Instances rather than definitions, so an override deeper in the chain
   * reaches every fixture above it; rather than values, so an override that
   * hands over the very object it extends still gets instances of its own.
   * A setup that fails is forgotten, so the next test to need the fixture
   * tries again; one still running is shared by everyone who asks
   * meanwhile.
   */
  acquire(definition: FixtureDefinition, inputs: readonly Promise<unknown>[], fixtures: object): Promise<unknown> {
    const key = definition.identity ?? definition;
    const known = this.instances.get(key) ?? [];
    const same = known.find((entry) => entry.inputs.length === inputs.length && entry.inputs.every((input, index) => input === inputs[index]));
    if (same !== undefined) return same.instance;
    let value: unknown;
    const instance = startFixture(definition, fixtures, this.workerInfo, (provided, teardown) => {
      if (this.closed) return false;
      value = provided;
      this.active.push(teardown);
      return true;
    }, true).then(() => value);
    const entry: WorkerInstance = { inputs, instance };
    this.instances.set(key, [...known, entry]);
    instance.catch(() => {
      const left = this.instances.get(key)?.filter((other) => other !== entry);
      if (left === undefined) return;
      if (left.length === 0) this.instances.delete(key);
      else this.instances.set(key, left);
    });
    return instance;
  }

  /**
   * Ends the pool: the teardowns of every fixture whose setup completed, last
   * set up first. A setup still running when the pool closes finds nobody to
   * hand its value to, and its teardown runs detached.
   */
  close(): readonly FixtureTeardown[] {
    this.closed = true;
    this.instances.clear();
    return this.active.splice(0).toReversed();
  }

  /**
   * Returns built-in fixture `name` for a worker fixture: one derived from
   * the target or worker. The plan refuses a worker fixture that names a
   * test fixture, so any other name is a runner bug.
   */
  builtIn(name: string): unknown {
    if (this.builtInFixtures.needsAttempt(name)) throw new Error(`a worker fixture reached the test fixture "${name}"`);
    return this.builtInFixtures.attemptless(name);
  }
}

/** A registered test body or hook: what the pool calls with the fixtures it names and its info object. */
type BoundUser<Info extends WorkerInfo = WorkerInfo> = FixtureUser & { readonly fn: TestHookFn<object, Info> };

/** The fixtures set up for one piece of user code, and the way to run that code with them. */
export interface BoundFixtures<Info extends WorkerInfo = WorkerInfo> {
  /**
   * Sets up the fixtures the plan lists, in its order: a worker fixture is
   * taken from the pool (set up there on first use), a test fixture set up
   * for this attempt. Rejects with the first failure; the test fixtures set
   * up before it still get torn down. `starting` hears each fixture's name
   * right before its setup runs.
   */
  setUp(starting?: (fixture: string) => void): Promise<void>;
  /**
   * Runs the test body or hook `user` with the fixtures it names, and no
   * others. A built-in one is acquired as the function destructures it.
   */
  call(user: BoundUser<Info>): void | Promise<void>;
  /**
   * Whether every chain fixture `user` names was set up. A hook that names
   * one whose setup failed, or was never reached, has nothing to run with.
   */
  ready(user: FixtureUser): boolean;
  /**
   * The teardowns of the test fixtures whose setup completed, last set up
   * first. Taking them ends setup, as does `signal`: a test fixture still
   * running that reaches `use` afterwards finds no attempt to hand its value
   * to, so `use` resolves at once and its teardown runs detached. Worker
   * fixtures are the pool's to tear down.
   */
  teardowns(): readonly FixtureTeardown[];
}

export interface BindOptions<Info extends WorkerInfo = WorkerInfo> {
  /** What to set up, and what each function receives: `planAttempt` or `planSuiteHook`. */
  readonly plan: FixturePlan;
  /** The built-in fixtures of the attempt the code runs in; see `attemptlessBuiltIns`. */
  readonly builtIns: BuiltInReader;
  readonly pool: WorkerFixturePool;
  /** `TestInfo` for a test attempt, or `WorkerInfo` for a suite hook. */
  readonly info: Info;
  /** The attempt's abort signal: setup stops once it fires. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Binds one plan to the code about to run with it: a test attempt, or a
 * suite hook. Every function, a fixture's included, receives a plain object
 * holding the fixtures it names: the value a chain fixture handed over, or a
 * built-in read off the attempt when the function destructures it.
 */
export function bindFixtures<Info extends WorkerInfo>(options: BindOptions<Info>): BoundFixtures<Info> {
  const { plan, builtIns, pool, info, signal } = options;
  /** The value each fixture handed over. */
  const provided = new Map<FixtureDefinition, unknown>();
  /** The pool's instance of each worker fixture acquired, which keys the worker fixtures that name it. */
  const workerInstances = new Map<FixtureDefinition, Promise<unknown>>();
  /** The test's own context with each set of overrides it was handed with, so every function given the same ones gets the same object. */
  const contexts: { readonly held: readonly (FixtureDefinition | undefined)[]; readonly context: object }[] = [];
  /**
   * The built-in `context` for a function that receives `inputs`: holding
   * the overrides of `app`, `screen`, and `agent` among them, as the plan
   * resolved them for that function. One whose setup never handed a value
   * over (an `afterEach` after a failed setup) leaves the built-in in place.
   */
  const ownContext = (inputs: FixtureInputs, builtIn: BuiltInReader): unknown => {
    const held = HELD_FIXTURES.map((name) => {
      const definition = inputs.get(name);
      return definition !== undefined && provided.has(definition) ? definition : undefined;
    });
    const context = builtIn('context');
    if (held.every((definition) => definition === undefined) || typeof context !== 'object' || context === null) return context;
    const known = contexts.find((each) => each.held.every((definition, index) => definition === held[index]));
    if (known !== undefined) return known.context;
    const overrides: HeldOverrides = {};
    HELD_FIXTURES.forEach((name, index) => {
      const definition = held[index];
      if (definition !== undefined) overrides[name] = provided.get(definition);
    });
    const made = withHeldOverrides(context, overrides);
    contexts.push({ held, context: made });
    return made;
  };
  const receive = (inputs: FixtureInputs, builtIn: BuiltInReader): object => {
    const fixtures = {};
    for (const [name, definition] of inputs) {
      const read = name === 'context' ? () => ownContext(inputs, builtIn) : () => builtIn(name);
      Object.defineProperty(fixtures, name, definition === undefined ? { enumerable: true, get: read } : { enumerable: true, value: provided.get(definition) });
    }
    return fixtures;
  };
  const inputsOf = (user: FixtureUser): FixtureInputs => {
    const inputs = plan.inputs.get(user);
    if (inputs === undefined) throw new Error('the fixture plan does not cover this test body or hook');
    return inputs;
  };

  const active: FixtureTeardown[] = [];
  let abandoned = signal?.aborted === true;
  const abandon = (): void => {
    abandoned = true;
  };
  if (!abandoned) signal?.addEventListener('abort', abandon, { once: true });
  /** Stops setup once its attempt has given up on it. */
  const requireActive = (): void => {
    if (abandoned) throw new ConfigurationError('TEST_SETUP_FAILED', 'fixture setup ended after the attempt was abandoned');
  };

  const setUpOne = async ({ definition, scope, inputs }: PlannedFixture): Promise<void> => {
    if (scope === 'worker') {
      // A worker fixture names worker fixtures only, each set up before it. A
      // built-in stays out of the key: it is the same for every acquisition.
      const chained = [...inputs.values()].flatMap((input) => {
        const instance = input === undefined ? undefined : workerInstances.get(input);
        return instance === undefined ? [] : [instance];
      });
      const instance = pool.acquire(definition, chained, receive(inputs, (name) => pool.builtIn(name)));
      workerInstances.set(definition, instance);
      const value = await instance;
      // The pool keeps a value that came after the attempt gave up; the attempt's cleanup, already under way, does not take it, as for a test fixture.
      if (!abandoned) provided.set(definition, value);
      return;
    }
    await startFixture(definition, receive(inputs, builtIns), info, (value, teardown) => {
      if (abandoned) return false;
      provided.set(definition, value);
      active.push(teardown);
      return true;
    });
  };

  return {
    async setUp(starting): Promise<void> {
      requireActive();
      for (const planned of plan.order) {
        starting?.(planned.definition.name);
        await setUpOne(planned);
        requireActive();
      }
    },
    call: (user) => user.fn(receive(inputsOf(user), builtIns), info),
    ready: (user) => {
      // Only what the function names: the overrides it gets only through `context` never make it skip.
      const inputs = inputsOf(user);
      return user.names.every((name) => {
        const definition = inputs.get(name);
        return definition === undefined || provided.has(definition);
      });
    },
    teardowns(): readonly FixtureTeardown[] {
      abandon();
      signal?.removeEventListener('abort', abandon);
      return active.toReversed();
    },
  };
}

/** What one attempt's fixtures are bound to. */
export interface AttemptFixturesOptions {
  /** The attempt's built-in fixtures, `createFixtures`' object. */
  readonly builtIns: object;
  readonly pool: WorkerFixturePool;
  /** The attempt's `TestInfo`, the third argument of its test fixtures and the second of its body and hooks. */
  readonly testInfo: TestInfo;
  readonly signal: AbortSignal;
}

/** The `beforeEach` and `afterEach` hooks that apply to one test, each list in the order it runs. */
export interface AttemptHooks {
  readonly beforeEach: readonly TestHook[];
  readonly afterEach: readonly TestHook[];
}

/** A fixture's setup as `StepRecorder.owner` names it. */
function fixtureSetup(fixture: string): string {
  return `the fixture "${fixture}" setup`;
}

/** One step of an attempt's cleanup: a label for its timeout, and what to run within its own cleanup budget. */
export interface AttemptCleanup {
  readonly label: string;
  run(): void | Promise<void>;
}

/** The fixtures of one test attempt, bound to its built-ins. */
export interface TestAttemptFixtures {
  /**
   * Sets the fixtures up, runs the `beforeEach` hooks, then the body.
   * `running` is told the phase about to run and the code that runs in it,
   * as `StepRecorder.owner` names it; `signal` stops the sequence between
   * two of them.
   */
  run(running: (phase: 'beforeEach' | 'body', owner: string) => void, signal: AbortSignal): Promise<void>;
  /**
   * What the attempt leaves to clean up: the `afterEach` hooks, then the test
   * fixtures' teardowns, last set up first. A hook that names a fixture
   * whose setup failed is left out. Taking the list ends fixture setup.
   */
  cleanup(): readonly AttemptCleanup[];
}

/**
 * Plans the fixtures of one attempt of `test` on `target`, resolved as one
 * unit over its body and `hooks`, before any session exists: a fixture rule
 * one of them breaks throws here. `open` binds the plan to the attempt once
 * its built-in fixtures exist.
 */
export function planAttemptFixtures(
  target: BuiltInTarget,
  test: RegisteredTest,
  hooks: AttemptHooks,
): { open(options: AttemptFixturesOptions): TestAttemptFixtures } {
  const plan = planAttempt(target, test, [...hooks.beforeEach, ...hooks.afterEach]);
  return {
    open({ builtIns, pool, testInfo, signal }) {
      const bound = bindFixtures({ plan, builtIns: attemptBuiltIns(builtIns), pool, info: testInfo, signal });
      return {
        async run(running, stop) {
          running('beforeEach', 'the beforeEach hook');
          await bound.setUp((fixture) => running('beforeEach', fixtureSetup(fixture)));
          stop.throwIfAborted();
          for (const hook of hooks.beforeEach) {
            running('beforeEach', 'the beforeEach hook');
            await bound.call(hook);
            stop.throwIfAborted();
          }
          running('body', 'the test body');
          await bound.call(test);
        },
        cleanup: () => [
          ...hooks.afterEach.filter((hook) => bound.ready(hook)).map((hook) => ({ label: `${hook.kind} hook`, run: () => bound.call(hook) })),
          ...bound.teardowns().map((teardown) => ({ label: `fixture "${teardown.name}" teardown`, run: teardown.run })),
        ],
      };
    },
  };
}
