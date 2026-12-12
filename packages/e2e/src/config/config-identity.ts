/**
 * Tracks which config file produced a loaded config object, so
 * `createTest(config)` can reject mismatched `--config` runs during
 * collection without evaluating the config file twice.
 */

import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';

/** Active config paths passed into module collection for `createTest(config)` checks. */
export interface ActiveConfigContext {
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

/** Source file each loaded config object came from, shared across copies of `e2e` in one process. */
const configSourcesSlot = realmSlot<WeakMap<object, string>>('e2e.config-sources.v1');
const configSources = configSourcesSlot.get(globalThis) ?? new WeakMap<object, string>();
configSourcesSlot.set(globalThis, configSources);

/** Records the absolute file path that produced `config`. */
export function recordConfigSource(config: object, filePath: string): void {
  configSources.set(config, filePath);
}

/** Returns the recorded source file of `config`, if known. */
export function configSourceOf(config: object): string | undefined {
  return configSources.get(config);
}
