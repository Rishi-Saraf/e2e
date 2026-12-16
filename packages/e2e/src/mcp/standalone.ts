/** MCP owns standalone sessions. Attaching to a worker never starts or stops these resources. */
import path from 'node:path';
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import { classifyError, errorMessage, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { ResolvedTarget } from '../config/project.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { startDeclaredProcesses } from '../run/app-processes.ts';
import { createAttemptArtifacts } from '../run/artifacts.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import type { AppProcesses } from '../run/managed-process.ts';
import { outputLayout } from '../run/output.ts';
import type { ProcessPool, SharedProcesses } from '../run/process-pool.ts';
import { copyServiceValues, NO_SERVICES, startServices, type RunServices } from '../run/services.ts';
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
  readonly notice?: StandaloneHostOptions['notice'];
  readonly onOpenCleanup?: (error: SerializedError) => void;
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
  const cleanupError = (cause: unknown): SerializedError =>
    serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact });
  const failure = (cause: unknown) => errors.push(cleanupError(cause));
  const finish = async () => {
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
  };
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = () => closing ??= finish();
  const onStartupCleanup = options.onOpenCleanup;
  const reportCleanup = (cause: unknown): void => onStartupCleanup?.(cleanupError(cause));
  try {
    // Sessions sharing an app must share its services even if the config changed between opens.
    if (options.services) {
      services = await options.services.pool.acquire(options.services.file, (scope) =>
        startServices(config.services, scope, NEVER_ABORTS, {
          starting: () => undefined,
          ready: (name, ms) => notice?.('service', `"${name}" started in ${ms} ms`),
          stopFailed: onStartupCleanup ? reportCleanup : (cause) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning'),
        }, config), signal);
    }
    const values = copyServiceValues(services.wire, services.call);
    checkAgentTools(config.agents, values);
    releaseRegistry = holdSecretRegistry(config);
    host = await startHost({
      config, target, headed, signal, services: values,
      ...(notice && { notice }),
      ...(onStartupCleanup && { onStartupCleanup }),
      beforeStart: async (starting, debug) => {
        processes = await startDeclaredProcesses([target], config.projectRoot, {
          ci: config.ci, env: options.env,
          notice: (message) => notice?.('app', processSecrets.redact(message)),
          commandExited: (_targets, cause) => notice?.('app', processSecrets.redact(cause.message), 'warning'),
        }, starting, debug, { services: values, pool: options.processes, ...(onStartupCleanup && { onCleanupFailure: reportCleanup }) });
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
    if (test && guests) {
      testRun = createStandaloneTestRun(automation, test, {
        config, target, headed, engine: host.engine, guests,
        onLaunchCleanup: (error) => errors.push(error),
        notice: (message) => notice?.(target.name, message),
      });
    }
    return { automation, test: testRun, close };
  } catch (cause) {
    for (const error of await close()) {
      if (options.onOpenCleanup) options.onOpenCleanup(error);
      else notice?.(target.name, error.message, 'warning');
    }
    throw cause;
  }
}
