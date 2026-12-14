/** Options shared by launched contexts and test fixtures. */
import { TestError } from '../internal/errors.ts';

export const DEFAULT_CONTEXT = 'default';

/** 1 through 64 characters of the filename alphabet, and never only dots: the name is a video's file name. */
const CONTEXT_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]{1,64}$/;
/**
 * The names a context may not take, each with why: a context's files are
 * named after it beside the test's own, on a disk that may not tell case
 * apart. A later part of a video needs none: it is `<key>~part<n>`, and `~`
 * is in no name.
 */
const TAKEN_NAMES: readonly (readonly [RegExp, string])[] = [
  [new RegExp(`^${DEFAULT_CONTEXT}$`, 'i'), "that is the test's own"],
  [/^video$/i, "the test's own video is called that"],
];

/** Rejects invalid file names and names reserved by the report. */
export function checkContextName(name: unknown, api: string): asserts name is string {
  if (typeof name !== 'string' || !CONTEXT_NAME_PATTERN.test(name)) {
    const got = typeof name === 'string' ? JSON.stringify(name) : name === null ? 'null' : typeof name;
    throw new TestError('INVALID_ARGUMENT', `${api} needs a name of 1 through 64 ASCII letters, numbers, "_", "-", or ".", got ${got}: it names the context's steps, video, and recordings`);
  }
  const taken = TAKEN_NAMES.find(([pattern]) => pattern.test(name));
  if (taken !== undefined) throw new TestError('INVALID_ARGUMENT', `${api} cannot name a context "${name}": ${taken[1]}`);
}

/** Validates cancellation before reserving a context or starting an engine. */
export function checkSignal(api: string, signal: unknown): asserts signal is AbortSignal | undefined {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TestError('INVALID_ARGUMENT', `${api} signal must be an AbortSignal`);
}

/** Accepts only storage Blobs at the public API boundary. */
export function checkStorage(api: string, storage: unknown): Blob | undefined {
  if (storage === undefined || storage instanceof Blob) return storage;
  throw new TestError('INVALID_ARGUMENT', `${api} storage must be the Blob context.storage.get() returned`);
}
