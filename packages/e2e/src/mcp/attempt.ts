/**
 * The runner's standalone worker for `e2e mcp`: a one-shot live session with
 * artifacts under `results/mcp/`, which may run one collected test
 * (`open_session {test}`).
 */

import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import { serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { createTestFixtures } from '../run/test-launch.ts';
import { TestClients } from '../run/test-clients.ts';
import { openWorker, type WorkerScope, type WorkerScopeOptions } from '@e2e-dev/core/lib/run/worker-scope';
import { createFixtures, type AttemptFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { openClientSession, type ClientSession } from '@e2e-dev/core/lib/run/client-session';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { TargetExecutor } from '../run/execute.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

export interface StandaloneAttemptOptions extends WorkerScopeOptions {
  readonly timeoutMs: number;
  readonly agent?: string;
  /**
   * The collected test the attempt runs (`open_session {test}`): the attempt
   * takes its identity, agent context, and replay cache, and exposes the run
   * as `test`.
   */
  readonly test?: StandaloneTest | undefined;
}

/** MCP's attempt, with the test it runs when its options named one. */
export interface OneShotAttempt extends ClientSession, AttemptFixtures {
  readonly test: StandaloneTestRun | undefined;
}

/**
 * MCP's one attempt on a worker of its own, closed together. The teardown of a
 * test the attempt ran drives the app, so it runs before the worker's close
 * cancels the attempt's operations.
 */
export async function openStandaloneAttempt(options: StandaloneAttemptOptions): Promise<OneShotAttempt> {
  const { config, target, test } = options;
  const releaseRegistry = holdSecretRegistry(config);
  let worker: WorkerScope<TargetExecutor> | undefined;
  let opened: ClientSession | undefined;
  let clients: TestClients | undefined;
  const shutdown = async (): Promise<readonly SerializedError[]> => {
    const errors: SerializedError[] = [];
    try {
      try {
        if (clients !== undefined && opened !== undefined) {
          // MCP never retains automatic video, so the outcome cannot change retention.
          for (const cause of await clients.settle('passed')) {
            errors.push(serializeError(cause, { phase: 'cleanup', projectRoot: config.projectRoot, redact: opened.redact }));
          }
        }
      } finally {
        if (opened !== undefined) errors.push(...await opened.close());
      }
    } finally {
      try {
        if (worker !== undefined) errors.push(...await worker.close());
      } finally {
        clients?.release();
        releaseRegistry();
      }
    }
    return errors;
  };
  try {
    worker = await openWorker(options, (input) => new TargetExecutor({ ...input, isolated: false }));
    const attempt = await openClientSession(worker.engine, {
      timeoutMs: options.timeoutMs, signal: options.signal, agent: options.agent,
      identity: (attemptId) => ({
        testId: test?.pair.test.id ?? `session:${target.name}`,
        segments: ['mcp', `${target.name}-${attemptId}`],
      }),
    });
    opened = attempt;
    const interactive = createFixtures(attempt.environment);
    let testRun: StandaloneTestRun | undefined;
    if (test !== undefined) {
      // The test's fixtures have a budget of their own, so a body its timeout
      // cut short cannot drive the session the agent uses afterwards. Its
      // agent steps replay and record as on a run's first attempt, and its
      // screenshots count as written by a run of their own: a baseline one
      // session wrote is compared against in the next, as the next run would.
      // Its agent steps read the test's title, as they do in a run.
      const testBudget = new AttemptBudget(attempt.signal, new Deadline(test.pair.options.timeout));
      const cacheIdentity = {
        cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
        target: targetIdentity(target), attemptIndex: 0, recordings: storedRecordingsFor(config.cache),
      };
      clients = new TestClients(attempt.steps, attempt.artifacts.sink, { cacheIdentity, keep: undefined, videoPrefix: '', cleanupTimeout: config.cleanupTimeout });
      const { fixtures } = createTestFixtures({
        ...attempt.environment,
        attempt: { ...attempt.environment.attempt, titlePath: test.pair.test.titlePath },
        budget: testBudget,
        agentContext: test.pair.options.agentContext,
        test: { file: test.pair.test.file, titlePath: test.pair.test.titlePath, writtenScreenshots: new WrittenScreenshots(attempt.artifactsDir) },
      }, worker.engine, clients);
      testRun = createStandaloneTestRun({
        config, target, executor: worker.engine, runId: attempt.runId, attemptId: attempt.attemptId,
        session: attempt.session, steps: attempt.steps, budget: testBudget, fixtures,
        artifacts: attempt.artifacts.sink, clients, signal: attempt.signal, redact: attempt.redact,
      }, test);
    }
    let closing: Promise<readonly SerializedError[]> | undefined;
    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= Promise.resolve().then(async () => {
        const errors: SerializedError[] = [];
        try {
          if (testRun !== undefined) errors.push(...await testRun.teardown());
        } finally {
          // A failed beforeAll was already reported when the test ran.
          errors.push(...(await shutdown()).filter((error) => testRun === undefined || error.phase !== 'beforeAll'));
        }
        return errors;
      });
      return closing;
    };
    return { ...attempt, ...interactive, test: testRun, close };
  } catch (cause) {
    await shutdown();
    throw cause;
  }
}
