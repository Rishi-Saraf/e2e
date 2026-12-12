/** Child-process `UnitRunner`: spawn, messaging, exit tracking. */

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WARNED_TSCONFIGS_ENV, warnedTsconfigs } from '../../config/tsconfig.ts';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import type { ServiceCaller } from '../services.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from '../unit-runner.ts';
import type {
  ChildProcessInbound,
  ChildProcessOutbound,
  MainToWorker,
  WorkerBootstrap,
} from './protocol.ts';

/**
 * Resolves the worker entry for both src (vitest, .ts) and dist (.js)
 * layouts. From source, e2e's own loader is registered before the entry
 * loads (`config/register.ts`): Node.js strips types but does not compile
 * the rest of TypeScript.
 */
function resolveEntry(): { path: string; execArgv: string[] } {
  const js = fileURLToPath(new URL('./entry.js', import.meta.url));
  if (existsSync(js)) return { path: js, execArgv: [] };
  const ts = fileURLToPath(new URL('./entry.ts', import.meta.url));
  if (existsSync(ts)) {
    return { path: ts, execArgv: ['--import', new URL('../../config/register.ts', import.meta.url).href] };
  }
  throw new InfrastructureError('WORKER_ENTRY_MISSING', 'e2e worker entry module not found');
}

/** Run-wide settings every child-process worker boots with. */
export type ChildProcessSpawnOptions = Omit<WorkerBootstrap, 'targetName' | 'slots' | 'worker'> & {
  /** The environment every worker process is spawned with. */
  readonly env: NodeJS.ProcessEnv;
  /** The entry of what the target's engine prepared that the worker in `workerSlot` starts with; see `WorkerBootstrap.worker`. */
  readonly workerFor: (targetName: string, workerSlot: number) => unknown;
  /** Handles a worker's call to a service function. */
  readonly callService: ServiceCaller;
};

/** Creates the spawn factory the scheduler uses for child-process execution. */
export function childProcessSpawner(options: ChildProcessSpawnOptions): SpawnUnitRunner {
  const { env, workerFor, callService, ...bootstrap } = options;
  return (targetName, slots, events) => {
    const worker = workerFor(targetName, slots.workerSlot);
    return new ChildProcessRunner(
      { ...bootstrap, targetName, slots, ...(worker === undefined ? {} : { worker }) },
      { projectRoot: bootstrap.projectRoot, env, callService },
      events,
    );
  };
}

/** One live worker process bound to a single target. */
class ChildProcessRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private readonly child: ChildProcess;
  private exited = false;

  constructor(
    bootstrap: WorkerBootstrap,
    spawn: { projectRoot: string; env: NodeJS.ProcessEnv; callService: ServiceCaller },
    events: UnitRunnerEvents,
  ) {
    const entry = resolveEntry();
    this.child = fork(entry.path, [], {
      cwd: spawn.projectRoot,
      execArgv: entry.execArgv,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      // Collecting read the project's tsconfig.json files first; the worker warns only about ones it reaches on its own.
      env: {
        ...spawn.env,
        [WARNED_TSCONFIGS_ENV]: warnedTsconfigs(),
        TEST_WORKER_INDEX: String(bootstrap.slots.workerIndex),
        TEST_PARALLEL_INDEX: String(bootstrap.slots.parallelIndex),
      },
    });
    this.child.on('message', (message) => {
      const outbound = message as ChildProcessOutbound;

      if (outbound.type !== 'service-call') {
        events.onMessage(outbound);

        return;
      }

      // Handle service calls directly in the runner process so they don't reach the scheduler.
      void spawn
        .callService(outbound.call, outbound.args)
        .then((reply) => this.post({ type: 'service-reply', requestId: outbound.requestId, reply }));
    });
    this.exit = new Promise<void>((resolve) => {
      // 'close', not 'exit': it fires once the IPC channel has drained, so
      // every message the worker sent (its shutdown-done included) has been
      // delivered before the scheduler treats the worker as gone.
      this.child.once('close', (code, signal) => {
        this.exited = true;
        events.onExit(`code ${String(code)}, signal ${String(signal)}`, signal);
        resolve();
      });
    });
    // Spawn failures surface through the close event. A send the channel
    // could not take reports here too, on the next tick and once per send.
    this.child.on('error', () => undefined);
    this.post({ type: 'bootstrap', bootstrap });
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    this.post(message);
  }

  private post(message: ChildProcessInbound): void {
    // The channel closes ahead of the process: a send after `disconnect`
    // would not arrive, and would raise an error event instead.
    if (this.exited || !this.child.connected) return;
    try {
      this.child.send(message);
    } catch {
      // channel already closed; the exit event handles cleanup
    }
  }

  kill(): void {
    if (!this.exited) this.child.kill('SIGKILL');
  }
}
