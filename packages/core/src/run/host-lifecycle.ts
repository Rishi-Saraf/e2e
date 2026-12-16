/** Shared output and cleanup for standalone sessions. */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyError, E2EError, serializeError, type SerializedError } from '../internal/errors.ts';
import { processSecrets } from './secrecy.ts';

/** One failure closing found, as an `AggregateError` of them is thrown from. */
export type ClosingFailure = Pick<SerializedError, 'category' | 'code' | 'message'>;

/** A host's output directory, and what removes it when the host made it. */
export interface HostOutput {
  readonly dir: string;
  /** Removes the directory when it is a temporary one; never rejects. */
  remove(): Promise<void>;
}

export function cleanupFailure(cause: unknown): ClosingFailure {
  return serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact });
}

export async function hostOutput(given?: string): Promise<HostOutput> {
  const dir = given ?? await mkdtemp(path.join(os.tmpdir(), 'e2e-core-'));
  return {
    dir,
    remove: async () => {
      if (given === undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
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
