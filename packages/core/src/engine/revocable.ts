import { EngineError } from './contract.ts';
import type { EngineDisposeOptions } from './index.ts';

/**
 * A value a handle drives until the handle is disposed: `value` throws
 * `INVALID_STATE` from the first dispose on, so a stale handle never
 * reaches a surface the worker hands to the next one.
 */
export interface RevocableHandle<T> {
  /** The value, until the handle is disposed. */
  readonly value: T;
  /** The value while the handle is open, else undefined: for a step label, which must not throw. */
  readonly current: T | undefined;
  /** Revokes the value and runs `close` once; every later call shares that first disposal. */
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/** Wraps `value` so a handle stops reaching it once disposed; `close` releases it once and must not await `handle.dispose()`. */
export function revocableHandle<T>(value: T, close: (options: EngineDisposeOptions) => Promise<void>, what = 'handle'): RevocableHandle<T> {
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
        // Published before calling `close` so a reentrant dispose or synchronous throw still shares this one disposal.
        let resolve!: (value: void | PromiseLike<void>) => void;
        let reject!: (cause: unknown) => void;
        disposal = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        try {
          // Resolve directly so returning `handle.dispose(options)` triggers Promise self-resolution rejection instead of deadlocking.
          resolve(close(options));
        } catch (cause) {
          reject(cause);
        }
      }
      return disposal;
    },
  };
}
