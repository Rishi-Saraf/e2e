/** Output and cleanup shared by standalone and test launches. */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EError, type SerializedError } from '../internal/errors.ts';

/** One failure closing found, as an `AggregateError` of them is thrown from. */
export type ClosingFailure = Pick<SerializedError, 'category' | 'code' | 'message'>;

/** A launch keeps its output until all artifact writes finish. */
export interface LaunchOutput {
  readonly dir: string;
  /** Removes the directory when it is a temporary one; never rejects. */
  remove(): Promise<void>;
}

/** A user-provided directory always survives cleanup. */
export async function createOutput(given: string | undefined, prefix: string): Promise<LaunchOutput> {
  const dir = given ?? await mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    remove: () => (given === undefined ? rm(dir, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve()),
  };
}

/**
 * Throws what closing found as one `AggregateError`, `what` naming the
 * close and `prefix` going before each failure; nothing when it found nothing.
 */
export function throwClosingErrors(errors: readonly ClosingFailure[], what: string, prefix = ''): void {
  if (errors.length === 0) return;
  const thrown = errors.map((error) => new E2EError(error.category, error.code, `${prefix}${error.message}`));
  throw new AggregateError(thrown, `${what} failed: ${thrown.map((error) => error.message).join('; ')}`);
}
