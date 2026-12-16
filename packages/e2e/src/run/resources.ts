import { EngineError } from '@e2e-dev/core/lib/engine/contract';
import { errorMessage, translateProvisioningError } from '@e2e-dev/core/lib/internal/errors';
import { validateJsonEntries } from '@e2e-dev/core/lib/internal/json-value';
import type { EngineResources, ProvisionScope } from '@e2e-dev/core/lib/run/provision';
import type { ResolvedTarget } from '../config/project.ts';

export interface TargetAllocation {
  readonly resources: readonly unknown[] | undefined;
  readonly workers: number;
  readonly limit: number | undefined;
}

/** Only the runner sends resource descriptors across process boundaries. */
export async function provisionResources(engines: EngineResources, target: ResolvedTarget, slots: number, scope: ProvisionScope): Promise<TargetAllocation> {
  const { engine } = target;
  const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
  const invalid = (message: string) => translateProvisioningError(new EngineError('ENGINE_FAILURE', message, { retryable: false }), label);
  const { resources, limit } = await engines.provision(target, slots, scope);
  if (limit === 0 && slots > 0) throw invalid('no capacity available for this target. Release a resource or select a different target');
  const demand = Math.min(slots, limit ?? slots);
  if (resources === undefined) return { workers: demand, limit, resources };
  try {
    validateJsonEntries(resources, (index) => `provision() resource ${index}`);
  } catch (cause) {
    throw invalid(errorMessage(cause));
  }
  if (resources.length > demand && demand > 0) {
    scope.notice(target.name, `engine ${engine.name} provisioned ${resources.length} resources for a demand of ${demand}. Using the first ${demand}`);
  }
  const workers = Math.min(demand, resources.length);
  return { workers, limit, resources: resources.slice(0, workers) };
}
