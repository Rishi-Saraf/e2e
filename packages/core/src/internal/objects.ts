/** Object helpers shared by core and the runner. */

/** Keys that may be `undefined` become optional with `undefined` removed from their type. */
export type WithoutUndefined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** True for an object that is not an array: the shape options, commands, and parsed JSON documents take. Not exported to engines. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Name an invalid input's type without including its potentially sensitive contents. */
export function describeType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'an array' : typeof value;
}

/** Rejects arrays at the type level: the copy is a plain object, so an array-typed result would lie. */
type PlainObject<T> = T extends readonly unknown[] ? never : T;

/**
 * Shallow copy of `value` with every `undefined`-valued key removed, typed so
 * the result satisfies `exactOptionalPropertyTypes`: an optional property is
 * absent, never present as `undefined`. Replaces the conditional-spread idiom
 * (`...(x === undefined ? {} : { x })`) with one readable literal. For plain
 * data objects only: own enumerable string keys are copied, nothing else.
 *
 * @example obj({ a: 1, b: undefined, c: 3 }) // { a: 1, c: 3 }
 */
export function obj<T extends object>(value: PlainObject<T>): WithoutUndefined<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as WithoutUndefined<T>;
}
