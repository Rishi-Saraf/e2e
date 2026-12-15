import { currentAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { onBun } from '../internal/runtime.ts';

/** Public runner copies in isolated realms share one suite owner per process. */
const suiteOwner = realmSlot<object>('e2e.public-runner.owners.v2');

/**
 * Refuses e2e/runner on Bun: a run there keeps its config's secret
 * references and output apart by async context, which Bun does not carry
 * into a module's top level (`config/bun-loader.ts`).
 */
export function refuseBun(): void {
  if (onBun) throw new InfrastructureError('NODE_UNSUPPORTED', 'e2e/runner needs Node.js: on Bun, run tests with the e2e CLI');
}

/** Reserves the process before a suite can change registries or claim output. */
export function reserveSuiteRun(): () => void {
  refuseBun();
  if (suiteOwner.get(globalThis) !== undefined) throw new ConfigurationError('RUNNER_BUSY', 'a public run is already in progress; await it before starting another');
  if (currentAttempt() !== undefined) throw new ConfigurationError('RUNNER_BUSY', 'an attempt is still running; await it before starting a suite');
  const owner = {};
  suiteOwner.set(globalThis, owner);
  return () => { if (suiteOwner.get(globalThis) === owner) suiteOwner.delete(globalThis); };
}
