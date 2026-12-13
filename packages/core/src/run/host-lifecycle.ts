/**
 * The output directory and the end of a host with a session on it, as a
 * `launch()` worker (`core/launch.ts`) and a context `context.create()` makes
 * (`made-contexts.ts`) share them, so the order of the cleanup lives once.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyError, E2EError, serializeError, type SerializedError } from '../internal/errors.ts';
import type { SessionVideo } from './records.ts';
import { processSecrets } from './secrecy.ts';
import type { StandaloneHost } from './standalone.ts';
import type { StandaloneAttempt } from './standalone-attempt.ts';

/** One failure closing found, as an `AggregateError` of them is thrown from. */
export type ClosingFailure = Pick<SerializedError, 'category' | 'code' | 'message'>;

/** A host's output directory, and what removes it when the host made it. */
export interface HostOutput {
  readonly dir: string;
  /** Removes the directory when it is a temporary one; never rejects. */
  remove(): Promise<void>;
}

function cleanupFailure(cause: unknown): ClosingFailure {
  return serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact });
}

/**
 * Runs `open` with the host's output directory: `given`, else a fresh
 * temporary one named after `prefix`, which is removed when `open` fails.
 */
export async function openWithOutput<Opened>(given: string | undefined, prefix: string, open: (output: HostOutput) => Promise<Opened>): Promise<{ readonly opened: Opened; readonly output: HostOutput }> {
  const dir = given ?? await mkdtemp(path.join(os.tmpdir(), prefix));
  const output: HostOutput = {
    dir,
    remove: () => (given === undefined ? rm(dir, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve()),
  };
  try {
    return { opened: await open(output), output };
  } catch (cause) {
    // The opening's failure is what the caller meets, not a cleanup's after it.
    await output.remove();
    throw cause;
  }
}

/** Ends a `launch()` context's session: `closers` in order, then its attempt. Returns what it found. */
export async function closeSession(attempt: Pick<StandaloneAttempt, 'close'>, closers: readonly (() => Promise<void>)[]): Promise<ClosingFailure[]> {
  const errors: ClosingFailure[] = [];
  for (const closer of closers) {
    try { await closer(); } catch (cause) { errors.push(cleanupFailure(cause)); }
  }
  errors.push(...await attempt.close());
  return errors;
}

/** What the session of a context a test made hands the test as it closes. */
export interface ClosingHandoff {
  /** Waits for the screenshots, recordings, and downloads still being handed on. */
  settleScreenshots(): Promise<void>;
  /** Hands on the videos the session recorded. */
  videos(recordings: readonly SessionVideo[]): Promise<void>;
}

/**
 * Ends the session of a context a test made: its attempt, then the
 * screenshots and the videos it hands the test, which must hold its copies
 * before the host removes the originals. Returns what it found.
 */
export async function closeGuestSession(attempt: Pick<StandaloneAttempt, 'close' | 'videos'>, guest: ClosingHandoff): Promise<ClosingFailure[]> {
  const errors: ClosingFailure[] = [...await attempt.close()];
  try { await guest.settleScreenshots(); } catch (cause) { errors.push(cleanupFailure(cause)); }
  try { await guest.videos(attempt.videos()); } catch (cause) { errors.push(cleanupFailure(cause)); }
  return errors;
}

/** Ends a host: its open session first, then the engine, then its output directory. Returns what it found, in that order. */
export async function closeHost(parts: {
  /** Closes the open session, when there is one, and returns what that found. */
  session(): Promise<readonly ClosingFailure[]>;
  readonly host: Pick<StandaloneHost, 'close'>;
  readonly output: HostOutput;
}): Promise<ClosingFailure[]> {
  const errors = [...await parts.session()];
  errors.push(...await parts.host.close());
  await parts.output.remove();
  return errors;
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
