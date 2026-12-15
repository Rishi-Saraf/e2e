/**
 * Helpers an engine's `extend` builds its members with: none needs a handle
 * or an attempt, since each reads what it needs off the screen it is given.
 */

import { expectationBrand } from '../internal/brands.ts';
import { TestError } from '../internal/errors.ts';
import { createLocator, createScopedScreen, joinedLocator, ownedLocator, screenInternals } from '../locator/screen.ts';
import type { Expectable, Locator, ScreenScope } from '../types.ts';
import type { CustomLocatorExpression, LocatorExpression } from './contract.ts';

/**
 * Attaches an expectation surface to an extension member, so
 * `expect(member)` returns it. `matchers` runs on the first `expect`, once;
 * build each matcher with the `step` builder (`kind: 'assertion'`) so every
 * call is recorded as an assertion step.
 */
export function expectable<T extends object, E extends object>(target: T, matchers: () => E): T & Expectable<E> {
  let surface: E | undefined;
  Object.defineProperty(target, expectationBrand, {
    enumerable: false,
    configurable: true,
    get: () => {
      surface ??= matchers();
      return surface;
    },
  });
  return target as T & Expectable<E>;
}

/** The internals of a screen or locator core made; `INVALID_LOCATOR` naming `api` for anything else. */
function owned(api: string, screen: ScreenScope): NonNullable<ReturnType<typeof screenInternals>> {
  const internals = screenInternals(screen);
  if (internals === undefined) throw new TestError('INVALID_LOCATOR', `${api} requires a screen or locator e2e made`);
  return internals;
}

/** Checks that a matcher reads a locator of its own screen and session. */
export function assertScreenLocator(screen: ScreenScope, locator: Locator, api: string): void {
  ownedLocator(owned(api, screen).context, locator, api);
}

/** Runs `expression` within `scope` when it names no scope of its own. */
function within(expression: CustomLocatorExpression, scope: LocatorExpression | undefined): CustomLocatorExpression {
  return scope === undefined || expression.scope !== undefined ? expression : { ...expression, scope };
}

/** What `customLocator` takes beside the screen and the query. */
export interface CustomLocatorOptions {
  /**
   * A test's locator to run the query from each node of, as a platform
   * chains one selector after another. The new locator reads the screen
   * `within` reads. One from another engine session, or from another screen
   * than `screen` when both name one, is `INVALID_LOCATOR` naming `api`.
   */
  readonly within?: Locator | undefined;
  /** The member named in an `INVALID_LOCATOR`, such as `screen.locator({ within })`; `customLocator` when absent. */
  readonly api?: string | undefined;
}

/**
 * A locator for an engine's own query (`{ kind: 'custom' }`), on `screen`:
 * within the locator when `screen` is one, and through the screen's scope
 * when it is a scoped one (`scopeScreen`). With `options.within`, within
 * that locator instead, checked as a locator passed to `screen` is.
 */
export function customLocator(screen: ScreenScope, expression: CustomLocatorExpression, options: CustomLocatorOptions = {}): Locator {
  const api = options.api ?? 'customLocator';
  const internals = owned(api, screen);
  if (options.within === undefined) return createLocator(internals.context, internals.build(within(expression, internals.scope)));
  const scope = joinedLocator(internals.context, options.within, api);
  return createLocator(scope.context, within(expression, scope.expression));
}

/**
 * A screen whose every query is wrapped by `wrap`, such as a query inside a
 * nested document or a WebView, on top of whatever scope `screen` has.
 */
export function scopeScreen(screen: ScreenScope, wrap: (expression: LocatorExpression) => CustomLocatorExpression): ScreenScope {
  const internals = owned('scopeScreen', screen);
  return createScopedScreen(internals.context, (expression) => internals.build(within(wrap(expression), internals.scope)));
}
