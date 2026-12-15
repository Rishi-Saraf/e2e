/** Keys that may be `undefined` become optional with `undefined` removed from their type. */
type WithoutUndefined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/**
 * Shallow copy of a plain data object with every `undefined`-valued key
 * removed, typed so the result satisfies `exactOptionalPropertyTypes`.
 */
export function obj<T extends object>(value: T extends readonly unknown[] ? never : T): WithoutUndefined<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as WithoutUndefined<T>;
}
