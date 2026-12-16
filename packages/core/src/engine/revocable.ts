import { EngineError } from './contract.ts';
import type { EngineDisposeOptions } from './index.ts';

/**
 * A value a handle drives until the handle is closed: `value` throws
 * `INVALID_STATE` once disposal starts, so a stale handle never
 * reaches a surface the worker hands to the next one.
 */
export interface RevocableHandle<T> {
  /** The value, until the handle is closed. */
  readonly value: T;
  /** The value while the handle is open, else undefined: for a step label, which must not throw. */
  readonly current: T | undefined;
  /** Revokes the value and runs `release` once; later calls return the same promise. */
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/** Wraps `value` so a handle stops reaching it once closed; `release` releases it once and must not await `handle.dispose()`. */
export function revocableHandle<T>(value: T, release: (options: EngineDisposeOptions) => Promise<void>, what = 'handle'): RevocableHandle<T> {
  let held: T | undefined = value;
  let disposal: Promise<void> | undefined;
  return {
    get value(): T {
      if (disposal !== undefined) throw new EngineError('INVALID_STATE', `this ${what} was disposed`, { retryable: false });
      return held as T;
    },
    get current(): T | undefined {
      return held;
    },
    dispose(options) {
      if (disposal === undefined) {
        held = undefined;
        // Published before calling `release` so a reentrant call or synchronous throw still shares this one disposal.
        let resolve!: (value: void | PromiseLike<void>) => void;
        let reject!: (cause: unknown) => void;
        disposal = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        try {
          // Resolve directly so returning `handle.dispose(options)` triggers Promise self-resolution rejection instead of deadlocking.
          resolve(release(options));
        } catch (cause) {
          reject(cause);
        }
      }
      return disposal;
    },
  };
}
