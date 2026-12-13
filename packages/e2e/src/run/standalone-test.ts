/**
 * One collected test run on a standalone attempt: `e2e mcp`'s
 * `open_session {test}`. The test's `beforeAll` and `beforeEach` hooks, its
 * `test.extend()` fixtures, and its body run on the attempt's fixtures under
 * the test's timeout, the way a worker runs them, and the attempt then stays
 * where the body stopped, passed or failed, so a coding agent can look at the
 * screen the test ended on. Teardown (`afterEach` hooks, fixture teardowns,
 * `afterAll` hooks) waits for the attempt's close. The replay cache serves
 * the run as it serves a run's first attempt, settled when the body ends.
 */

import { isModelUnreachable } from '@e2e-dev/core/lib/agent/error';
import { settleStagedTraces, type AgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import { inLoadOf } from '../collect/collect-file.ts';
import { collect, type CollectedFile } from '../collect/collect.ts';
import type { TestIdentity } from '@e2e-dev/core/lib/run/records';
import { consumedSessions, select, type TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import type { EngineCall, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { publishAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { PollScope, runInPollScope } from '@e2e-dev/core/lib/expect/poll-scope';
import { SoftFailures } from '@e2e-dev/core/lib/expect/soft';
import {
  classifyError, ConfigurationError, E2EError, InfrastructureError, redactRecordedText, serializeError, TestError, TestTimeoutError, truncateUtf8, type ErrorPhase, type SerializedError,
} from '@e2e-dev/core/lib/internal/errors';
import { lateExpectedFailureError, type ExpectedFailureInfo } from '@e2e-dev/core/lib/internal/expected-failure';
import type { AnnotationRecord } from '@e2e-dev/core/lib/run/records';
import { AttemptVerdict, createAttemptTestInfo, type AttemptTestInfoHandle } from './attempt-verdict.ts';
import { attemptStep, isRuntimeSkip } from '../internal/skip.ts';
import { publishTestInfo } from './test-info.ts';
import type { WorkerSlots } from './worker/protocol.ts';
import { swapWorkerEnv } from './worker/worker-env.ts';
import { settleExpectedFailure } from './expected-failure.ts';
import { withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { AttemptTimeout, type AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import type { TargetExecutor } from './execute.ts';
import { planAttemptFixtures, type AttemptCleanup, type TestAttemptFixtures } from './fixture-pool.ts';
import { captureFailureEvidence } from './failure-evidence.ts';
import type { ArtifactSink, AttemptFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { findRegistered, runHook, type Realm } from './realm.ts';
import type { FailureEvidence } from '@e2e-dev/core/lib/run/records';
import { sessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { StepRecord, StepRecorder } from '@e2e-dev/core/lib/run/steps';

/** A queue: each piece of work starts once every piece queued before it has settled. */
function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (work) => {
    const turn = tail.then(work, work);
    tail = turn.catch(() => undefined);
    return turn;
  };
}

/**
 * Test code runs one turn at a time per process, a run's hooks and body or
 * its teardown: `expect.poll`, `expect.soft`, and `test.skip` find the running
 * attempt through one slot per process (`publishAttempt`), and a rejection
 * nobody handled is charged to the turn it lands in.
 */
const takeTurn = oneAtATime();
/** Runs `work` in a turn of its own with `slots` in the worker env, as the hooks and body of a test on that worker run. */
export function inWorkerTurn<T>(slots: Pick<WorkerSlots, 'workerIndex' | 'parallelIndex'>, work: () => Promise<T>): Promise<T> {
  return takeTurn(async () => {
    const restoreEnv = swapWorkerEnv(slots);
    try {
      return await work();
    } finally {
      restoreEnv();
    }
  });
}

/** Collection takes one slot per process too (`collectModule`), and a file's top-level await can yield it. */
const collectAlone = oneAtATime();

/** The test `open_session {test}` runs, as `e2e run`'s collection and selection found it on the session's target. */
export interface StandaloneTest {
  readonly pair: TestTargetPair;
  /** The test's file as collection imported it; the attempt adopts that import as the test's realm. */
  readonly file: CollectedFile;
}

/** Tests a `TEST_AMBIGUOUS` message names before it counts the rest. */
const MAX_LISTED_TESTS = 10;

/**
 * Collects the project the way `e2e run <positional>` does and returns the one
 * test the positional selects on `target`. A positional that selects nothing
 * fails with `e2e run`'s `NO_TESTS` message, one that selects several with
 * `TEST_AMBIGUOUS` listing them, and a test a session cannot run alone with
 * `SESSION_TEST_UNSUPPORTED`: a serial group member, a test that starts from
 * a setup test's saved session, and a test that runs as several agents.
 * `graph` is the module graph the project's files load in, so an edit to a
 * file the test imports is seen by the next session.
 */
export async function selectStandaloneTest(
  config: ResolvedConfig,
  target: ResolvedTarget,
  positional: string,
  graph: string | undefined,
): Promise<StandaloneTest> {
  const collection = await collectAlone(() => collect(config, [positional], graph));
  const { pairs } = select(collection, config, { targetIds: [target.name] }, { noTestsHint: 'name a test file the config finds, alone when it holds one test, or with :line on the line its test( call is on, not a line inside the test' });
  // A serial group's other members run beside a selected one; only what the positional named counts.
  const runnable = pairs.filter((pair) => pair.disposition === 'run' && pair.test.kind === 'test' && pair.test.selected);
  const tests = [...new Map(runnable.map((pair) => [pair.test.id, pair.test])).values()];
  if (tests.length > 1) {
    const listed = tests.slice(0, MAX_LISTED_TESTS).map((test) => `${testLocation(test)} "${test.titlePath.join(' › ')}"`);
    const rest = tests.length - listed.length;
    throw new ConfigurationError(
      'TEST_AMBIGUOUS',
      `"${positional}" selects ${tests.length} tests on target "${target.name}", and a session runs one; name it as file:line: ${listed.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`,
    );
  }
  const [pair, ...otherAgents] = runnable;
  if (pair === undefined) throw new ConfigurationError('NO_TESTS', `"${positional}" selects no test on target "${target.name}"`);
  const named = `test "${pair.test.titlePath.join(' › ')}" (${testLocation(pair.test)})`;
  if (pair.test.serialId !== undefined) {
    throw unsupported(`${named} is in a serial group, whose tests run in order on one shared attempt; a session runs a test alone, so run the group with npx e2e run`);
  }
  const [saved] = consumedSessions(pair.options);
  if (saved !== undefined) {
    throw unsupported(`${named} starts from session "${saved}", which a setup test saves first; a session does not run setup tests yet, so run it with npx e2e run`);
  }
  if (otherAgents.length > 0) {
    const agents = [pair, ...otherAgents].map((each) => `"${each.agent}"`).join(', ');
    throw unsupported(`${named} runs as agents ${agents}; a session runs one, so run it with npx e2e run`);
  }
  // Selection pairs only the tests of collected files.
  const file = collection.files.find((candidate) => candidate.file === pair.test.file)!;
  return { pair, file };
}

/** `tests/a.e2e.ts:12`, the line the test is declared on, or the file alone when the declaration is in a module it imports. */
export function testLocation(test: Pick<TestIdentity, 'file' | 'source'>): string {
  return test.source === undefined ? test.file : `${test.file}:${test.source.line}`;
}

function unsupported(message: string): ConfigurationError {
  return new ConfigurationError('SESSION_TEST_UNSUPPORTED', message);
}

/** What a standalone test run reads of the attempt it runs on. */
interface StandaloneTestEnvironment {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly executor: TargetExecutor;
  readonly runId: string;
  readonly attemptId: string;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  /** The test's own budget, which only `fixtures` read; the session's tools have another. */
  readonly budget: AttemptBudget;
  readonly fixtures: AttemptFixtures['fixtures'];
  readonly artifacts: ArtifactSink;
  readonly cache: AgentCacheContext | undefined;
  /** The attempt's cancellation: the body's budget and every teardown hook's follow it. */
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
}

/** How the test's hooks and body ended. */
export interface StandaloneTestOutcome {
  readonly status: 'passed' | 'failed' | 'timed-out' | 'skipped' | 'interrupted';
  readonly error?: SerializedError | undefined;
  /** Failures that landed after the first: a step the body did not await, soft assertions beside a thrown one. */
  readonly secondaryErrors: readonly SerializedError[];
  readonly skipReason?: string | undefined;
  /** Set when the test was marked expected to fail; see `settleExpectedFailure`. */
  readonly expectedFailure?: ExpectedFailureInfo | undefined;
  /** What the screen held when the failure landed: the URL, and the nodes nearest a locator that matched nothing. */
  readonly failure?: FailureEvidence | undefined;
  /** The test's annotations as its body left them, redacted; ones its teardown adds are not reported. */
  readonly annotations: readonly AnnotationRecord[];
  readonly durationMs: number;
  readonly steps: readonly StepRecord[];
}

export interface StandaloneTestRun {
  /** Runs the test's hooks and body, once; the attempt stays where the body stopped. */
  run(): Promise<StandaloneTestOutcome>;
  /**
   * Runs what the body left set up: `afterEach` hooks, fixture teardowns, then
   * `afterAll` hooks. Once, after the run settled; nothing when it never
   * started. Never rejects: every failure is returned, `afterAll`'s through
   * the worker's run errors.
   */
  teardown(): Promise<readonly SerializedError[]>;
}

/** The phases a standalone run moves through before its teardown. */
type RunPhase = 'beforeAll' | 'beforeEach' | 'body';

/**
 * What a run leaves for its teardown: the realm whose scopes it entered, and
 * what its fixtures leave to clean up, when it got as far as binding them.
 */
interface Started {
  readonly realm: Realm;
  readonly teardowns: readonly AttemptCleanup[];
  /** The verdict teardown failures still land on, so a later `afterEach` reads them in `testInfo`. */
  readonly verdict: AttemptVerdict;
  readonly info: AttemptTestInfoHandle;
  readonly startedMs: number;
}

/** Where a rejection nobody handled goes while test code takes its turn. */
let strayInTurn: ((cause: unknown) => void) | undefined;
/** Runs whose turn ended and whose teardown has not, oldest first: a promise their test left can still reject. */
const liveRuns: { readonly late: (cause: unknown) => void }[] = [];
/** The test the run that ended last ran, which a rejection landing once every such session closed most likely came from. */
let lastTest: string | undefined;

/**
 * Takes a rejection nobody in the process handled once a session has run a
 * test, as a run's worker does once a test has run: test code taking its
 * turn fails with it, the way a body cut short by its timeout does; between
 * turns the newest run still open reports it at its close; and once every
 * such session closed, `warn` tells the operator. False before any session
 * ran a test, so the caller treats it as any uncaught error.
 */
export function claimStrayRejection(cause: unknown, warn: (message: string) => void): boolean {
  if (strayInTurn !== undefined) {
    strayInTurn(cause);
    return true;
  }
  const newest = liveRuns.at(-1);
  if (newest !== undefined) {
    newest.late(cause);
    return true;
  }
  if (lastTest === undefined) return false;
  warn(`a promise rejected after its session closed, most likely left by test "${lastTest}": ${classifyError(cause).message}`);
  return true;
}

/** Binds one test to an attempt; nothing runs until `run`. */
export function createStandaloneTestRun(env: StandaloneTestEnvironment, test: StandaloneTest): StandaloneTestRun {
  const { config, executor, steps, budget, attemptId } = env;
  let ran: Promise<Started | undefined> | undefined;
  /** Whether the run's turn came; a teardown before then leaves nothing to tear down. */
  let begun = false;
  let tearingDown: Promise<readonly SerializedError[]> | undefined;
  const serialize = (cause: unknown, phase: ErrorPhase): SerializedError =>
    serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact: env.redact });
  /** What a promise the test left rejected with after its turn ended. */
  const lateErrors: SerializedError[] = [];
  const self = {
    late: (cause: unknown): void => {
      const error = new TestError(
        'UNHANDLED_REJECTION',
        `a promise rejected after the test's body ended, most likely left by "${test.pair.test.titlePath.join(' › ')}": ${classifyError(cause).message}`,
        { cause },
      );
      lateErrors.push(serialize(error, 'body'));
    },
  };
  const operation = (signal: AbortSignal, timeoutMs: number): EngineCall => ({ signal, timeoutMs, origin: 'test' });

  const execute = async (): Promise<{ started: Started; outcome: StandaloneTestOutcome }> => {
    const startedMs = Date.now();
    const { pair } = test;
    const realm = executor.realms.adopt(test.file.registration, test.file);
    // The realm adopts the registration collection made the test from.
    const registered = findRegistered(realm, pair.test)!;
    const verdict = new AttemptVerdict({
      expectedFailure: pair.options.expectedFailure,
      interrupted: () => env.signal.aborted,
      serialize,
    });
    // As in a run's attempt: confirmation stops at what was verified when the
    // failure landed, and a failure only a missing model explains implicates nothing.
    let lastVerifiedAtFailure = -1;
    let implicatesUnconfirmed = false;
    const fail = (cause: unknown, phase: RunPhase): void => {
      const { error, primary } = verdict.fail(cause, phase);
      if (!isModelUnreachable(error)) implicatesUnconfirmed = true;
      if (primary) lastVerifiedAtFailure = steps.lastVerifiedStepIndex;
    };
    let phase: RunPhase = 'beforeAll';
    /** How many steps the test had recorded when its body ended; a body cut short that runs on records more. */
    let stepsRan: number | undefined;
    /** Ends the body the way its timeout does, while the body's race is pending. */
    let cutBody: ((cause: unknown) => void) | undefined;
    // A rejection nobody handled is charged to this turn, as a run's worker charges the attempt in flight.
    strayInTurn = (cause) => (cutBody === undefined ? fail(cause, phase) : cutBody(cause));

    const hookFailure = await executor.realms.enterScopes(realm, registered);
    let fixtures: TestAttemptFixtures | undefined;
    // The test's own timeout bounds its hooks and body; `test.setTimeout` changes it for this run.
    const timeout = new AttemptTimeout(budget, pair.options.timeout, steps);
    const info = createAttemptTestInfo({
      workerInfo: executor.workerInfo,
      projectRoot: config.projectRoot,
      pair,
      retry: 0,
      outputDir: env.artifacts.dir,
      startedMs,
      timeout,
      verdict,
    });
    const { testInfo } = info;
    if (hookFailure !== undefined) {
      fail(new E2EError('test', hookFailure.code, hookFailure.message), 'beforeAll');
    } else {
      const bodyAbort = budget.enter(env.signal, pair.options.timeout);
      // Planned and bound before the attempt is published: a fixture rule broken here leaves nothing to undo.
      const attemptFixtures = planAttemptFixtures(env.target, registered, {
        beforeEach: executor.realms.hooksFor(realm, registered, 'beforeEach'),
        afterEach: executor.realms.hooksFor(realm, registered, 'afterEach'),
      }).open({ builtIns: env.fixtures, pool: executor.workerFixtures, testInfo, signal: budget.signal });
      fixtures = attemptFixtures;
      const soft = new SoftFailures();
      const polls = new PollScope('the test body');
      const publication = new AbortController();
      publishAttempt(
        {
          attemptId,
          testKind: 'test',
          assertionTimeout: config.assertionTimeout,
          toPass: config.toPass,
          recordSecondaryError: (error) => { verdict.note(error, phase); },
          step: attemptStep(steps, budget),
          budget,
          soft,
          expectFailure: (reason) => verdict.expectFailure(reason),
          setTimeout: (update) => {
            if (phase !== 'beforeEach' && phase !== 'body') return 'teardown';
            return timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended';
          },
        },
        publication.signal,
      );
      publishTestInfo(attemptId, testInfo, publication.signal);
      // The session's recorder is the test's while it runs, and the session's again after.
      const sessionOwner = steps.owner;
      // Whatever happens below, the slot is free for the next test once the body is done.
      try {
        /** Set once the body's race settled: a body cut short that runs on is no longer the test's to report. */
        let bodyOver = false;
        const enter = (next: RunPhase, owner: string): void => {
          phase = next;
          steps.phase = next === 'beforeEach' ? 'beforeEach' : undefined;
          steps.owner = owner;
        };
        /** Steps and polls the body left running, failed at their call and cancelled; see `executeAttempt`. */
        const abandonNotAwaited = async (): Promise<E2EError[]> => {
          if (bodyOver) return [];
          const pollsNotAwaited = polls.close();
          const stepsNotAwaited = steps.abandonRunning();
          if (stepsNotAwaited !== undefined) {
            bodyAbort.abort();
            await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new Error('abandoned steps did not settle')).catch(() => undefined);
          }
          return [stepsNotAwaited, pollsNotAwaited].filter((error) => error !== undefined);
        };
        const mainWork = async (): Promise<void> => {
          try {
            await attemptFixtures.run(enter, budget.signal);
          } catch (cause) {
            const notAwaited = await abandonNotAwaited();
            if (isRuntimeSkip(cause)) throw cause;
            for (const secondary of [...notAwaited, soft.close()]) if (secondary !== undefined) verdict.note(secondary, 'body');
            throw cause;
          }
          const [notAwaited, ...moreNotAwaited] = await abandonNotAwaited();
          for (const secondary of moreNotAwaited) verdict.note(secondary, 'body');
          if (notAwaited !== undefined) throw notAwaited;
          const softFailure = soft.close();
          if (softFailure !== undefined) throw softFailure;
        };
        const work = runInPollScope(polls, mainWork);
        const body = Promise.race([
          work,
          new Promise<never>((_, reject) => {
            cutBody = (cause) => {
              bodyAbort.abort();
              reject(cause);
            };
          }),
        ]);
        try {
          await timeout.race(body, () => {
            verdict.timeOut();
            bodyAbort.abort();
            return new TestTimeoutError(`test timed out after ${timeout.timeoutMs} ms in phase ${phase}`);
          });
        } catch (cause) {
          polls.close();
          if (isRuntimeSkip(cause)) verdict.skip(cause);
          else fail(cause, phase);
        } finally {
          cutBody = undefined;
          bodyOver = true;
          stepsRan = steps.all().length;
        }
        // A body cut short still runs until it reaches a harness call, which
        // fails on its aborted budget; it gets the cleanup budget to get there
        // while the turn is still its own.
        await withTimeout(work, config.cleanupTimeout, () => new Error('the test body did not stop')).catch(() => undefined);
        // A rejection the body left unawaited lands once the microtasks drain.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const lateSoft = soft.close();
        if (lateSoft !== undefined) fail(lateSoft, 'body');
        // A callback the engine ran for the body (a route handler) fails on a path no step awaits.
        try {
          await executor.settleAttempt(env.session);
        } catch (cause) {
          fail(cause, 'body');
        }
      } finally {
        steps.phase = undefined;
        steps.owner = sessionOwner;
        publication.abort();
      }
    }

    const status = verdict.settle();
    const { failure, skipped } = verdict;
    // The verdict stands: what lands from here on is noted beside it.
    strayInTurn = (cause) => verdict.note(cause, 'body');
    let evidence: FailureEvidence | undefined;
    if (failure !== undefined && !env.signal.aborted) {
      evidence = await captureFailureEvidence({
        session: env.session,
        error: failure,
        // An e2e mcp test attempt takes in no session beside its own.
        ownStep: true,
        ledger: sessionLedger(env.session, config.allSecrets),
        config,
        appOrigin: env.target.app.base?.origin,
        appBase: env.target.app.base,
        artifacts: env.artifacts,
        operation,
        interrupt: env.signal,
      }).catch(() => undefined);
    }
    if (env.cache !== undefined) {
      await settleStagedTraces(
        env.cache,
        status === 'interrupted'
          ? undefined
          : {
              lastVerifiedStepIndex: failure === undefined ? steps.lastVerifiedStepIndex : lastVerifiedAtFailure,
              implicatesUnconfirmed: failure === undefined || implicatesUnconfirmed,
            },
      );
    }
    // Parked until teardown: a body that outlived its turn finds every harness call refused.
    budget.end();
    // Before the copy below, so a redaction that throws on what the test pushed is reported with it.
    let annotations: readonly AnnotationRecord[] = [];
    try {
      annotations = info.recordAnnotations(env.redact);
    } catch (cause) {
      verdict.note(cause, 'cleanup');
    }
    const error = verdict.serializedFailure();
    const skipReason = skipped === undefined ? undefined : truncateUtf8(redactRecordedText(skipped.reason, env.redact), 8192);
    // A copy: teardown failures land on the verdict after this outcome is reported.
    const settled: { status: StandaloneTestOutcome['status']; error?: SerializedError; skip?: string; secondaryErrors: SerializedError[]; expectedFailure?: ExpectedFailureInfo } = {
      status,
      ...(error === undefined ? {} : { error }),
      ...(skipReason === undefined ? {} : { skip: skipReason }),
      secondaryErrors: [...verdict.secondaryErrors],
    };
    settleExpectedFailure(settled, verdict.expectedFailure, { serialize: (expected) => serialize(expected, 'body'), redact: env.redact });
    const outcome: StandaloneTestOutcome = {
      status: settled.status,
      ...(settled.error === undefined ? {} : { error: settled.error }),
      ...(settled.expectedFailure === undefined ? {} : { expectedFailure: settled.expectedFailure }),
      secondaryErrors: settled.secondaryErrors,
      ...(skipReason === undefined ? {} : { skipReason }),
      ...(evidence === undefined ? {} : { failure: evidence }),
      annotations,
      durationMs: Date.now() - startedMs,
      steps: steps.all().slice(0, stepsRan),
    };
    return { started: { realm, teardowns: fixtures?.cleanup() ?? [], verdict, info, startedMs }, outcome };
  };

  const run = (): Promise<StandaloneTestOutcome> => {
    const executed = takeTurn(async () => {
      // A session closed or cancelled while it waited for its turn runs none of the test's code.
      if (tearingDown !== undefined || env.signal.aborted) throw new InfrastructureError('CANCELLED', 'the session ended before its test ran');
      begun = true;
      lastTest = test.pair.test.titlePath.join(' › ');
      const restoreEnv = swapWorkerEnv(executor.workerInfo);
      try {
        const result = await inLoadOf(test.file.registration, execute);
        liveRuns.push(self);
        return result;
      } finally {
        strayInTurn = undefined;
        restoreEnv();
      }
    });
    ran = executed.then((result) => result.started, () => undefined);
    return withAbort(executed.then((result) => result.outcome), env.signal, () => new InfrastructureError('CANCELLED', 'the session was cancelled while its test ran'));
  };

  const teardown = (): Promise<readonly SerializedError[]> => {
    tearingDown ??= (async () => {
      if (!begun) return [];
      const started = await ran;
      if (started === undefined) return lateErrors;
      return takeTurn(async () => {
        const { verdict } = started;
        const errors: SerializedError[] = [];
        const retryErrors: SerializedError[] = [];
        /** Fails the verdict too, so a later `afterEach` reads the failure in `testInfo.status` and `errors`. */
        const failTeardown = (cause: unknown): void => {
          verdict.fail(cause, 'afterEach');
          errors.push(serialize(cause, 'afterEach'));
        };
        strayInTurn = failTeardown;
        const soft = new SoftFailures();
        // As after a run's body: a soft matcher in a teardown hook finds the collection closed.
        soft.close();
        const publication = new AbortController();
        const restoreEnv = swapWorkerEnv(executor.workerInfo);
        try {
          publishAttempt({
            attemptId, testKind: 'test', assertionTimeout: config.assertionTimeout, toPass: config.toPass,
            budget, soft, setTimeout: () => 'teardown',
            expectFailure: () => { throw lateExpectedFailureError(); },
            step: attemptStep(steps, budget),
            recordSecondaryError: (error) => { retryErrors.push(verdict.note(error, 'afterEach')); },
          }, publication.signal);
          publishTestInfo(attemptId, started.info.testInfo, publication.signal);
          steps.phase = 'afterEach';
          // Each teardown gets its own cleanup budget, as in a run's attempt.
          for (const hook of started.teardowns) {
            const hookAbort = budget.enter(env.signal, config.cleanupTimeout);
            try {
              await runHook(hook.label, hook.run, new AttemptTimeout(budget, config.cleanupTimeout, steps), () => hookAbort.abort());
            } catch (cause) {
              failTeardown(cause);
            }
          }
          await executor.settleAttempt(env.session).catch(failTeardown);
          publication.abort();
          await executor.realms.leave(started.realm).catch((cause: unknown) => errors.push(serialize(cause, 'afterAll')));
        } finally {
          started.info.finish(Date.now() - started.startedMs);
          verdict.finish();
          budget.end();
          steps.phase = undefined;
          publication.abort();
          strayInTurn = undefined;
          restoreEnv();
          const live = liveRuns.indexOf(self);
          if (live !== -1) liveRuns.splice(live, 1);
        }
        return [...lateErrors, ...errors, ...retryErrors];
      }).catch((cause: unknown) => [...lateErrors, serialize(cause, 'cleanup')]);
    })();
    return tearingDown;
  };

  return { run, teardown };
}
