/** Public expect() dispatcher (spec api/e2e.d.ts). */

import { Any, Anything, ArrayContaining, ObjectContaining, StringContaining, StringMatching } from '@vitest/expect';
import type { Expectable, Locator, Screen } from '@e2e-dev/core/lib/types';
import type { AsymmetricMatcher, AsyncExpectation, Class, Expect, PassExpectation, ScreenExpectation, SoftValueExpectation, ValueExpectation } from '../types/expect.ts';
import { expectationBrand } from '@e2e-dev/core/lib/internal/brands';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { locatorInternals, screenInternals } from '@e2e-dev/core/lib/locator/screen';
import { classifyError, E2EError } from '@e2e-dev/core/lib/internal/errors';
import { withMessage } from './heading.ts';
import { createAsyncExpectation } from './async.ts';
import { CloseTo } from './close-to.ts';
import { createPollExpectation } from './poll.ts';
import { createScreenExpectation } from './screenshot.ts';
import { soften } from '@e2e-dev/core/lib/expect/soft';
import { createValueExpectation } from './values.ts';

/**
 * A fixture's attached expectation surface hangs off the fixture object under
 * a global symbol (`EngineFixtureContext.expectable`), so an expect()
 * imported in an isolated test-module realm can still reach it. Core routes
 * to the surface and never knows which matchers a platform contributed.
 */
const expectationSlot = realmSlot<object>(expectationBrand);

function dispatch(actual: Locator, message?: string): AsyncExpectation;
function dispatch<E extends object>(actual: Screen & Expectable<E>, message?: string): ScreenExpectation & E;
function dispatch(actual: Screen, message?: string): ScreenExpectation;
function dispatch<E extends object>(actual: Expectable<E>): E;
function dispatch<F extends () => unknown>(actual: F, message?: string): PassExpectation<F>;
function dispatch<T>(actual: T, message?: string): ValueExpectation<T>;
function dispatch(actual: unknown, message?: string): AsyncExpectation | ScreenExpectation | object | ValueExpectation<unknown> {
  const internals = locatorInternals(actual);
  if (internals !== undefined) return createAsyncExpectation(internals, message);
  const attached = expectationSlot.get(actual);
  const screen = screenInternals(actual);
  if (screen !== undefined) {
    const own = createScreenExpectation(screen.context, screen.scoped, message);
    // A screen an engine attached matchers to, as a browser tab's `toHaveURL`, has both.
    return attached === undefined ? own : joined(own, attached, message);
  }
  if (attached !== undefined) return attached;
  return createValueExpectation(actual, message);
}

/** The matchers of `first` and of `second` on one object, `not` of both included; a name both have is `first`'s. */
function joined(first: object, second: object, message: string | undefined): object {
  const from = (key: PropertyKey): object | undefined => (Reflect.has(first, key) ? first : Reflect.has(second, key) ? second : undefined);
  return new Proxy(first, {
    get(_target, key) {
      if (key === 'not') return joined(Reflect.get(first, 'not') as object, Reflect.get(second, 'not') as object, message);
      const source = from(key);
      if (source === undefined) return undefined;
      const value: unknown = Reflect.get(source, key, source);
      if (typeof value !== 'function') return value;
      const matcher = (value as (...args: unknown[]) => unknown).bind(source);
      if (source === first || message === undefined) return matcher;
      return async (...args: unknown[]) => {
        try {
          return await matcher(...args);
        } catch (cause) {
          const error = classifyError(cause);
          throw new E2EError(error.category, error.code, withMessage(message, error.message), {
            retryable: error.retryable,
            ...(error.details === undefined ? {} : { details: error.details }),
            cause,
          });
        }
      };
    },
    has: (_target, key) => from(key) !== undefined,
  });
}

function soft(actual: Locator, message?: string): AsyncExpectation;
function soft<E extends object>(actual: Screen & Expectable<E>, message?: string): ScreenExpectation & E;
function soft(actual: Screen, message?: string): ScreenExpectation;
function soft<E extends object>(actual: Expectable<E>): E;
function soft<F extends () => unknown>(actual: F, message?: string): PassExpectation<F, SoftValueExpectation<F>>;
function soft<T>(actual: T, message?: string): SoftValueExpectation<T>;
function soft(actual: unknown, message?: string): AsyncExpectation | ScreenExpectation | object | SoftValueExpectation<unknown> {
  return soften(dispatch(actual, message));
}

class ReusableStringMatching extends StringMatching {
  /** A global or sticky pattern otherwise resumes where the previous field or poll read matched. */
  override asymmetricMatch(other: string): boolean {
    this.sample.lastIndex = 0;
    return super.asymmetricMatch(other);
  }
}

/**
 * Creates deterministic or async e2e expectations. `expect.poll(read)` is the
 * asynchronous form of the value matchers, for state the app writes after a
 * step has already returned; `expect.soft(actual)` keeps a failure for the
 * end of the body instead of throwing it.
 */
export const expect: Expect = Object.assign(dispatch, {
  poll: createPollExpectation,
  soft,
  // Jest's asymmetric matchers as `@vitest/expect` implements them; its `equals` recognizes one by `asymmetricMatch`.
  any: (sample: Class | typeof BigInt | typeof Symbol): AsymmetricMatcher => new Any(sample),
  anything: (): AsymmetricMatcher => new Anything(),
  objectContaining: (sample: object): AsymmetricMatcher => new ObjectContaining(sample as Record<string, unknown>),
  arrayContaining: (sample: readonly unknown[]): AsymmetricMatcher => new ArrayContaining([...sample]),
  stringContaining: (sample: string): AsymmetricMatcher => new StringContaining(sample),
  stringMatching: (sample: string | RegExp): AsymmetricMatcher => new ReusableStringMatching(sample),
  closeTo: (expected: number, digits?: number): AsymmetricMatcher => new CloseTo(expected, digits),
});
