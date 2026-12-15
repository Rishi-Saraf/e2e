/**
 * Helpers an engine's `extend` builds its members with: none needs a handle
 * or an attempt, since each reads what it needs off the screen it is given.
 */

import { TestError } from '../internal/errors.ts';
import { createLocator, createScopedScreen, joinedLocator, screenInternals } from '../locator/screen.ts';
import type { Locator, ScreenQueries } from '../types.ts';
import type { CustomLocatorExpression, LocatorExpression } from './contract.ts';

/** The internals of a screen or locator core made; `INVALID_LOCATOR` naming `api` for anything else. */
function owned(api: string, screen: ScreenQueries): NonNullable<ReturnType<typeof screenInternals>> {
  const internals = screenInternals(screen);
  if (internals === undefined) throw new TestError('INVALID_LOCATOR', `${api} requires a screen or locator e2e made`);
  return internals;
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
export function customLocator(screen: ScreenQueries, expression: CustomLocatorExpression, options: CustomLocatorOptions = {}): Locator {
  const api = options.api ?? 'customLocator';
  const internals = owned(api, screen);
  if (options.within === undefined) return createLocator(internals.context, internals.build(within(expression, internals.scope)));
  const scope = joinedLocator(internals.context, options.within, api);
  return createLocator(scope.context, within(expression, scope.expression));
}

/**
 * The queries of `screen` with each wrapped by `wrap`, such as a query inside
 * a nested document or a WebView, on top of whatever scope `screen` has.
 * Queries only: nothing on the result acts on the screen around the scope.
 */
export function scopeScreen(screen: ScreenQueries, wrap: (expression: LocatorExpression) => CustomLocatorExpression): ScreenQueries {
  const internals = owned('scopeScreen', screen);
  return createScopedScreen(internals.context, (expression) => internals.build(within(wrap(expression), internals.scope)));
}
