/** Named clients of one test. The attempt owns their lifetime, report and replay settlement. */

import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { classifyErrors, ConfigurationError, E2EError, InfrastructureError, TestError, withHint } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { checkContextName, checkStorage } from '@e2e-dev/core/lib/run/context-options';
import { restoredStorage } from '@e2e-dev/core/lib/run/storage-blob';
import { openClientSession, type ClientSession } from '@e2e-dev/core/lib/run/client-session';
import type { CacheTargetIdentity } from '@e2e-dev/core/lib/cache/identity';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { isEngineHandle } from '@e2e-dev/core/lib/engine/manifest';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { openWorker, type WorkerScope } from '@e2e-dev/core/lib/run/worker-scope';

import { createOutput, throwClosingErrors, type ClosingFailure } from '@e2e-dev/core/lib/run/launch-resources';
import { createContext } from '@e2e-dev/core/lib/run/context';
import { createClientRuntime, createFixtures, type AttemptEnvironment, type AttemptFixtures } from '@e2e-dev/core/lib/run/fixtures';
import type { WorkerEngine } from '@e2e-dev/core/lib/run/worker-engine';
import type { ClientEvents, TestClients } from './test-clients.ts';

type TestEnvironment = Omit<AttemptEnvironment, 'clientName' | 'launch'>;

const OFF = { mode: 'off', source: 'default' } as const;

interface LaunchDestination {
  readonly target: ResolvedTarget;
  readonly replayKey?: string;
}

interface LaunchRequest extends LaunchDestination {
  readonly name: string;
  readonly storage: Blob | undefined;
  readonly session: string | undefined;
}

/** Resolve once, so storage, replay, fixtures and worker acquisition all use the same destination. */
function launchTarget(environment: Pick<AttemptEnvironment, 'config' | 'target'>, name: unknown, options: unknown): LaunchDestination {
  const target = name === undefined || name === environment.target.name ? environment.target : environment.config.targets.find((item) => item.name === name);
  if (target === undefined) throw new ConfigurationError('UNKNOWN_TARGET', `launch() needs a configured target name, got ${JSON.stringify(name)}`);
  if (target.name !== environment.target.name && target.app.command !== undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot start app.command on another target "${target.name}": start the app separately`);
  }
  if (options === undefined) return { target };
  if (!isRecord(options)) throw new TestError('INVALID_ARGUMENT', 'launch() options must be an object');
  if (target.engine.forLaunch === undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${target.name}" does not accept launch() options`);
  }
  const result = target.engine.forLaunch(options);
  if (typeof result?.replayKey !== 'string') throw new ConfigurationError('INVALID_CONFIG', 'forLaunch() must return a replayKey string');
  const { engine, replayKey } = result;
  if (!isEngineHandle(engine) || engine.name !== target.engine.name || engine.platform !== target.platform || engine.version !== target.engine.version) {
    throw new ConfigurationError('INVALID_CONFIG', 'forLaunch() must return a configured engine with the same name, version and platform');
  }
  return engine === target.engine ? { target } : { target: { ...target, engine }, replayKey };
}

/** Keep the destination visible in traces while separating parent targets and engine overrides. */
function replayIdentity(parent: ResolvedTarget, launch: LaunchDestination): CacheTargetIdentity {
  const target = targetIdentity(launch.target);
  if (target.targetId === parent.name && launch.replayKey === undefined) return target;
  const { targetId, platform, engineName, appIdentity } = targetIdentity(parent);
  return {
    ...target,
    appIdentity: canonicalDigest({
      parent: { targetId, platform, engineName, appIdentity },
      destination: target.appIdentity,
      options: launch.replayKey ?? null,
    }),
  };
}

function checkOptions(input: unknown, environment: TestEnvironment, sessions: readonly string[]): LaunchRequest {
  if (!isRecord(input)) throw new TestError('INVALID_ARGUMENT', 'launch() takes an options object with a name');
  rejectUnknownOptions('launch', input, ['name', 'session', 'storage', 'target', 'options']);
  const { name, session } = input;
  checkContextName(name, 'launch()');
  const storage = checkStorage('launch()', input['storage']);
  const destination = launchTarget(environment, input['target'], input['options']);
  const { target } = destination;
  if (session !== undefined) {
    if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'launch() takes either storage or session, never both');
    if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'launch() session must be the name of a session a setup test saves');
    if (target.name !== environment.target.name) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot restore session "${session}" on "${target.name}": setup sessions run on the test's own target`);
    }
    if (!sessions.includes(session)) {
      throw new ConfigurationError('INVALID_CONFIG', withHint(
        `launch({ name: "${name}", session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
        `add sessions: ["${session}"] to the test's options`,
      ));
    }
  }
  return { name, session, storage, ...destination };
}

/** The runner and MCP test sessions use the same default client and named launch fixture. */
export function createTestFixtures(
  environment: TestEnvironment,
  executor: WorkerEngine,
  clients: TestClients,
  sessions: readonly string[] = [],
): AttemptFixtures {
  const launch = async (input: unknown) => {
    const { signal, deadline } = environment.budget;
    if (signal.aborted || deadline.expired()) throw new InfrastructureError('CANCELLED', 'launch() called after the test phase ended');
    const made = checkOptions(input, environment, sessions);
    return clients.open(made.name, signal, (events) => openNamedClient(environment, executor, clients, made, events));
  };
  const cache = clients.recordings.primary;
  return createFixtures({ ...environment, launch, ...(cache === undefined ? {} : { cache }) });
}

/** A named client owns only its session unless its target requires a separate worker. */
async function openNamedClient(environment: TestEnvironment, executor: WorkerEngine, clients: TestClients, made: LaunchRequest, guest: ClientEvents) {
  const { name, session, storage } = made;
  const target: ResolvedTarget = {
    ...made.target, trace: OFF, video: OFF,
    app: { ...made.target.app, command: undefined, readyUrl: undefined },
  };
  const state = storage !== undefined ? restoredStorage('launch()', storage, target) : session === undefined ? undefined : await executor.loadSession(session);
  const output = await createOutput(undefined, 'e2e-context-');
  // Only the copies the test keeps belong in the artifact store.
  const config: ResolvedConfig = { ...environment.config, output: output.dir, artifactStore: undefined };
  const { signal } = guest;
  const shared = made.target === environment.target;
  const onNotice = (message: string): void => executor.notice(processSecrets.redact(`context "${name}": ${message}`));
  let worker: WorkerScope | undefined;
  let client: ClientSession | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= Promise.resolve().then(async () => {
      const errors: ClosingFailure[] = [];
      try {
        if (client !== undefined) {
          errors.push(...await client.close());
          for (const video of client.videos()) await guest.video(video);
        }
      } finally {
        if (worker !== undefined) errors.push(...await worker.close());
        await output.remove();
      }
      throwClosingErrors(errors, `closing context "${name}"`, `context "${name}": `);
    });
    return closing;
  };
  try {
    if (signal.aborted) throw new InfrastructureError('CANCELLED', 'launch() was cancelled before opening the client');
    if (!shared) worker = await openWorker({
      onLaunchCleanupFailure: guest.onLaunchCleanupFailure,
      reservedResources: executor.reservedResources(target.engine.name),
      config, target, env: {}, headed: executor.headed, signal, services: environment.services,
      ...(environment.debug === undefined ? {} : { debug: environment.debug }),
      notice: (_target, message) => onNotice(message),
    });
    const engine = worker?.engine ?? executor;
    const opened = await openClientSession(engine, {
      config, signal, state, onNotice,
      identity: () => ({ testId: environment.attempt.testId, segments: ['context', name] }),
      holdSecrets: guest.holdSecrets,
      onLaunchCleanupFailure: guest.onLaunchCleanupFailure,
      clientName: name,
      test: environment.test,
      index: environment.attempt.index,
      agentContext: environment.agentContext,
      models: environment.models,
      cache: clients.recordings.cache(replayIdentity(environment.target, made), name, guest.placed),
      agent: environment.agent,
      mirror: (progress, record) => {
        guest.progress(progress, record);
        // A check that passed here confirms what the test's other contexts did before it, as one of the test's own does.
        if (progress.phase === 'end' && client !== undefined) guest.verified(client.steps.lastVerifiedStepIndex);
      },
      observers: {
        onScreenshot: guest.screenshot,
        onRecording: guest.recording,
        onRecordingLink: guest.recordingLink,
        onDownload: guest.download,
      },
      ...(guest.recordsVideo ? { video: { keep: 'always', policy: 'best-effort' } as const } : {}),
      cancelsOnClose: {
        closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
        cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
      },
    });
    client = opened;
    const { parts, testAgent } = createClientRuntime(client.environment);
    const value = createContext(parts(), { close, dispose: close, agent: testAgent });
    const settle = async (): Promise<void> => {
      if (closing === undefined) await engine.settleAttempt(opened.session);
    };
    return { value, steps: client.steps, settle, close };
  } catch (cause) {
    await close().catch((error: unknown) => guest.onLaunchCleanupFailure(classifyErrors(error)));
    throw cause;
  }
}
