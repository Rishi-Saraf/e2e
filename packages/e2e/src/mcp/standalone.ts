/** MCP owns standalone sessions. Attaching to a worker never starts or stops these resources. */
import path from 'node:path';
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import { classifyError, errorMessage, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import { holdSecretRegistry, withSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { ResolvedTarget } from '../config/project.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { startDeclaredProcesses } from '../run/app-processes.ts';
import { createAttemptArtifacts } from '../run/artifacts.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import type { AppProcesses } from '../run/managed-process.ts';
import { outputLayout } from '../run/output.ts';
import type { ProcessPool, SharedProcesses } from '../run/process-pool.ts';
import { copyServiceValues, mergeServices, neededServices, NO_SERVICES, startServices, type RunServices } from '../run/services.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

interface SessionOptions {
  readonly config: ResolvedRunConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly processes?: ProcessPool;
  readonly services?: { file: string; pool: SharedProcesses<RunServices> };
  /** Whether to install `config` in the process-wide secret registry; default true. Ad-hoc `engine` sessions disable this so they never displace a coexisting project config's credentials. */
  readonly holdSecrets?: boolean | undefined;
  readonly notice?: StandaloneHostOptions['notice'];
  readonly test?: StandaloneTest | undefined;
}

export interface StandaloneSession {
  readonly automation: AutomationSession;
  readonly test: StandaloneTestRun | undefined;
  close(): Promise<readonly SerializedError[]>;
}

/** Failed opens and normal closes release the same resources in reverse order. */
export async function openStandaloneSession(options: SessionOptions): Promise<StandaloneSession> {
  const { config, target, test, signal, headed, notice } = options;
  let releaseRegistry: (() => void) | undefined;
  let services = NO_SERVICES;
  let processes: AppProcesses | undefined;
  let host: StandaloneHost | undefined;
  let automation: AutomationSession | undefined;
  let guests: AttemptGuestSessions | undefined;
  let testRun: StandaloneTestRun | undefined;
  const errors: SerializedError[] = [];
  const failure = (cause: unknown) => errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  const scoped = <T>(run: () => T): T => (options.holdSecrets === false ? withSecretRegistry(config, run) : run());
  const finish = () => scoped(async () => {
    // Hooks can still drive the app. Guest secrets must cover the last primary download.
    try { if (testRun) errors.push(...await testRun.teardown()); } catch (cause) { failure(cause); }
    try { if (guests) for (const cause of await guests.settle('passed')) failure(cause); } catch (cause) { failure(cause); }
    try { if (automation) errors.push(...await automation.close()); } catch (cause) { failure(cause); }
    try { if (host) errors.push(...await host.close()); } catch (cause) { failure(cause); }
    try { await processes?.stop(failure); } catch (cause) { failure(cause); }
    try { await services.stop(failure); } catch (cause) { failure(cause); }
    guests?.[Symbol.dispose]();
    releaseRegistry?.();
    return errors;
  });
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = () => closing ??= finish();
  try {
    // Start or join the services the target sees before the app command
    // runs, since its `env` function reads them: the services that start
    // on their own and the ones the target needs, in config order. A
    // service another session on this config file started is joined as it
    // runs, even when the config was edited since.
    const shared = options.services;
    const seen = neededServices(config.services, [target]);
    const needed = shared === undefined ? [] : seen.map(([name, service]) => ({
      name,
      hold: (holdSignal: AbortSignal) => shared.pool.acquire(
        JSON.stringify([shared.file, name]),
        // The `force` signal never aborts. The server handles one Ctrl+C or
        // SIGTERM and stops every session. A second signal ends the process,
        // so there's no later signal to pass on.
        (scope) =>
          startServices([[name, service]], scope, NEVER_ABORTS, {
            starting: () => undefined,
            ready: (started, ms) => notice?.('service', `"${started}" started in ${ms} ms`),
            stopFailed: (cause) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning'),
          }, config),
        holdSignal,
      ),
    }));
    const held: RunServices[] = [];

    try {
      for (const { hold } of needed) {
        held.push(await hold(signal));
      }
    } finally {
      // A failed start releases the services already held when the open fails.
      services = mergeServices(held);
    }

    // A session that joins this app command later can come from an edited
    // config that drops a service the command's `env` function read. The
    // command holds the services its `env` function read until it stops, so
    // closing this session doesn't stop a service the running command still
    // uses. It holds no others, so a service only this session needs stops
    // when this session closes, whichever session started the command.
    const read = new Set<string>();
    const apps = options.processes;
    const pool: ProcessPool | undefined = apps === undefined ? undefined : {
      acquire: (key, start, acquireSignal) =>
        apps.acquire(key, async (scope, exited) => {
          const kept: RunServices[] = [];
          // Each service is released once, in reverse order.
          const stopKept = async (onFailure: (cause: unknown) => void) => {
            for (const service of kept.splice(0).toReversed()) {
              try {
                await service.stop(onFailure);
              } catch (cause) {
                onFailure(cause);
              }
            }
          };

          try {
            for (const { name, hold } of needed) {
              if (read.has(name)) {
                kept.push(await hold(scope));
              }
            }

            const app = await start(scope, exited);
            // The pool stops a command that exits on its own, and again when
            // its last session closes, possibly while the first stop still
            // runs. Each call waits for the one stop and gets its failures.
            const failures: unknown[] = [];
            const record = (cause: unknown) => failures.push(cause);
            const stopAll = async () => {
              try {
                await app.stop(record);
              } finally {
                await stopKept(record);
              }
            };
            let stopping: Promise<void> | undefined;

            return {
              stop: async (onFailure) => {
                stopping ??= stopAll();
                await stopping;

                for (const cause of failures) {
                  onFailure(cause);
                }
              },
            };
          } catch (cause) {
            await stopKept((stopFailure) => notice?.('service', `cleanup after a failed start: ${errorMessage(stopFailure)}`, 'warning'));

            throw cause;
          }
        }, acquireSignal),
    };
    const hiddenNames = config.services.flatMap(([name]) => (seen.some(([seenName]) => seenName === name) ? [] : [name]));
    const values = copyServiceValues({ ...services.wire, hiddenNames }, services.call);
    // The `env` function returns before the pool starts the command, so
    // `read` holds every service it read by then. Listing the services, as
    // `Object.keys` or a spread does, reads them all.
    const recordRead = (key: string | symbol) => {
      if (typeof key === 'string' && seen.some(([name]) => name === key)) {
        read.add(key);
      }
    };
    const recording = new Proxy(values, {
      get: (object, key, receiver) => {
        recordRead(key);

        return Reflect.get(object, key, receiver);
      },
      has: (object, key) => {
        recordRead(key);

        return Reflect.has(object, key);
      },
      getOwnPropertyDescriptor: (object, key) => {
        recordRead(key);

        return Reflect.getOwnPropertyDescriptor(object, key);
      },
      ownKeys: (object) => {
        for (const [name] of seen) {
          read.add(name);
        }

        return Reflect.ownKeys(object);
      },
    });
    checkAgentTools(config.agents, values);
    if (options.holdSecrets !== false) {
      releaseRegistry = holdSecretRegistry(config);
    }
    const launched = await scoped(async () => {
      host = await startHost({
        config, target, headed, signal, services: values,
        ...(notice && { notice }),
        beforeStart: async (starting, debug) => {
          processes = await startDeclaredProcesses([target], config.projectRoot, {
            ci: config.ci, env: options.env,
            notice: (message) => notice?.('app', processSecrets.redact(message)),
            commandExited: (_targets, cause) => notice?.('app', processSecrets.redact(cause.message), 'warning'),
          }, starting, debug, { services: () => recording, pool });
        },
      });
      const testId = test?.pair.test.id ?? `session:${target.name}`;
      const { runId } = host;
      automation = await launchSession(host, {
        signal, timeoutMs: options.timeoutMs, agent: test?.pair.agent,
        test: { testId, titlePath: [], index: 0 },
        output: ({ id: attemptId, steps, ledger }) => {
          const artifactsRoot = outputLayout(config.output).results;
          const segments = ['mcp', `${target.name}-${attemptId}`];
          if (!test && !config.artifactStore) return localArtifacts(path.join(artifactsRoot, ...segments), attemptId, ledger);
          const artifacts = createAttemptArtifacts({
            artifactsRoot, segments,
            attemptId, identity: { runId, testId }, currentStepId: () => steps.currentStepId, ledger,
            ...(config.artifactStore && { store: config.artifactStore }),
          });
          if (test) guests = new AttemptGuestSessions(steps, artifacts, { keep: undefined, videoPrefix: '', cleanupTimeout: config.cleanupTimeout });
          return artifacts;
        },
      });
      return { host, automation };
    });
    if (test && guests) {
      testRun = createStandaloneTestRun(launched.automation, test, {
        config, target, headed, engine: launched.host.engine, guests,
        onLaunchCleanup: (error) => errors.push(error),
        notice: (message) => notice?.(target.name, message),
      });
    }
    return { automation: launched.automation, test: testRun, close };
  } catch (cause) {
    for (const error of await close()) notice?.(target.name, error.message, 'warning');
    throw cause;
  }
}
