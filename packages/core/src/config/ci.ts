import { envFlag } from '../internal/env.ts';

/** True when CI mode is active. */
export function isCiMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, 'CI');
}
