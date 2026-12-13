/**
 * The runner's standalone worker for `e2e mcp`: a one-shot live session with
 * artifacts under `results/mcp/`, which may run one collected test
 * (`open_session {test}`).
 */

import { createAgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import type { SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { openSingleAttempt, type SingleAttempt, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { StandaloneAttempt, StandaloneSessionOptions } from '@e2e-dev/core/lib/run/standalone-attempt';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { TargetExecutor } from '../run/execute.ts';
import type { WorkerSlots } from '../run/worker/protocol.ts';
import { createStandaloneTestRun, inWorkerTurn, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

export interface StandaloneAttemptOptions extends StandaloneHostOptions, StandaloneSessionOptions {
  /**
   * The collected test the attempt runs (`open_session {test}`): the attempt
   * takes its identity, agent context, and replay cache, and exposes the run
   * as `test`.
   */
  readonly test?: StandaloneTest | undefined;
}

/** MCP's attempt, with the test it runs when its options named one. */
export interface OneShotAttempt extends StandaloneAttempt {
  readonly test: StandaloneTestRun | undefined;
}

/** The parallel slots of the live attempts in this process. */
const liveParallel = new Set<number>();
/** The next attempt's `workerIndex`, never reused, as a run numbers the workers it spawns. */
let nextWorkerIndex = 0;

/**
 * The slots of a new attempt's worker. Each attempt is a worker of its own,
 * the only one on its engine, so its `workerSlot` is 0; several may be live
 * in one `e2e mcp` process, so each takes the lowest `parallelIndex` none of
 * them holds, until `release`.
 */
export function claimAttemptSlots(): { readonly slots: WorkerSlots; readonly release: () => void } {
  let parallelIndex = 0;
  while (liveParallel.has(parallelIndex)) parallelIndex += 1;
  liveParallel.add(parallelIndex);
  const slots: WorkerSlots = { workerSlot: 0, workerIndex: nextWorkerIndex, parallelIndex };
  nextWorkerIndex += 1;
  let released = false;
  return {
    slots,
    release: () => {
      if (released) return;
      released = true;
      liveParallel.delete(parallelIndex);
    },
  };
}

/**
 * MCP's one attempt on a worker of its own, closed together. The teardown of a
 * test the attempt ran drives the app, so it runs before the worker's close
 * cancels the attempt's operations.
 */
export async function openStandaloneAttempt(options: StandaloneAttemptOptions): Promise<OneShotAttempt> {
  const { config, target, test } = options;
  const releaseRegistry = holdSecretRegistry(config);
  const slots = claimAttemptSlots();
  const release = (): void => {
    slots.release();
    releaseRegistry();
  };
  let single: SingleAttempt<TargetExecutor>;
  try {
    single = await openSingleAttempt(options, options, {
      engine: (engineOptions) => new TargetExecutor({
        ...engineOptions, slots: slots.slots, isolated: false, testCodeTurn: (work) => inWorkerTurn(slots.slots, work),
      }),
      identity: (attemptId) => ({
        testId: test?.pair.test.id ?? `session:${target.name}`,
        segments: ['mcp', `${target.name}-${attemptId}`],
      }),
    });
  } catch (cause) {
    release();
    throw cause;
  }
  try {
    const { attempt } = single;
    let testRun: StandaloneTestRun | undefined;
    if (test !== undefined) {
      // The test's fixtures have a budget of their own, so a body its timeout
      // cut short cannot drive the session the agent uses afterwards. Its
      // agent steps replay and record as on a run's first attempt, and its
      // screenshots count as written by a run of their own: a baseline one
      // session wrote is compared against in the next, as the next run would.
      // Its agent steps read the test's title, as they do in a run.
      const testBudget = new AttemptBudget(attempt.signal, new Deadline(test.pair.options.timeout));
      const cache = createAgentCacheContext({
        cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
        target: targetIdentity(target), attemptIndex: 0, recordings: storedRecordingsFor(config.cache),
      });
      const { fixtures } = createFixtures({
        ...attempt.fixtureBase,
        attempt: { ...attempt.fixtureBase.attempt, titlePath: test.pair.test.titlePath },
        budget: testBudget,
        agentContext: test.pair.options.agentContext,
        ...(cache === undefined ? {} : { cache }),
        test: { file: test.pair.test.file, titlePath: test.pair.test.titlePath, writtenScreenshots: new WrittenScreenshots(attempt.artifactsDir) },
      });
      testRun = createStandaloneTestRun({
        config, target, executor: single.engine, runId: attempt.runId, attemptId: attempt.attemptId,
        session: attempt.session, steps: attempt.steps, budget: testBudget, fixtures,
        artifacts: attempt.artifacts.sink, cache, signal: attempt.signal, redact: attempt.redact,
      }, test);
    }
    let closing: Promise<readonly SerializedError[]> | undefined;
    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= (async () => {
        try {
          const torn = (await testRun?.teardown()) ?? [];
          // A test's `beforeAll` failure is a run error too, and was its outcome when the session opened.
          const closed = (await single.close()).filter((error) => testRun === undefined || error.phase !== 'beforeAll');
          return [...torn, ...closed];
        } finally {
          release();
        }
      })();
      return closing;
    };
    return { ...attempt, test: testRun, close };
  } catch (cause) {
    try {
      await single.close();
    } finally {
      release();
    }
    throw cause;
  }
}
