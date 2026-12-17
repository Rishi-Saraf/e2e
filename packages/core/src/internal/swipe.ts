/** The swipe a test's options and core's own scrolls send to an engine. */

import type { ScrollDirection, SwipeAction } from '../engine/contract.ts';
import { asEngineError, TestError } from './errors.ts';
import { isInputBudgetTimeout, isOperationTimeout } from './time.ts';

/** The swipe used when a test doesn't set `distance` or `duration`: half the scroll container, each drag in Maestro's 400 ms. */
export const SWIPE = { distance: 0.5, durationMs: 400 } as const;

const DIRECTIONS: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right']);

/**
 * Builds the swipe action for `direction` from a test's `distance` and
 * `duration`, falling back to `defaults` for each one that's unset. It
 * throws INVALID_ARGUMENT naming `api` for an unknown `direction`, a
 * `distance` outside (0, 1], or a `duration` outside 16 through 10000 ms.
 */
export function swipeAction(
  api: string,
  direction: ScrollDirection,
  options: { readonly distance?: number; readonly duration?: number } | undefined,
  defaults: { readonly distance: number; readonly durationMs: number },
): SwipeAction {
  if (typeof direction !== 'string' || !DIRECTIONS.has(direction)) {
    throw new TestError('INVALID_ARGUMENT', `${api} direction must be 'up', 'down', 'left', or 'right', got ${String(direction)}`);
  }

  const distance = options?.distance === undefined ? defaults.distance : options.distance;
  if (typeof distance !== 'number' || !(distance > 0 && distance <= 1)) {
    throw new TestError('INVALID_ARGUMENT', `${api} distance must be a number above 0 and at most 1, got ${String(distance)}`);
  }

  return {
    kind: 'swipe',
    direction,
    distance,
    durationMs: validateSwipeDuration(api, options?.duration) ?? defaults.durationMs,
  };
}

/** A swipe's `duration`: an integer from 16 through 10000 ms, or undefined when unset. */
export function validateSwipeDuration(api: string, duration: number | undefined): number | undefined {
  if (duration === undefined) return undefined;
  if (!Number.isInteger(duration) || duration < 16 || duration > 10_000) {
    throw new TestError('INVALID_ARGUMENT', `${api} duration must be an integer from 16 through 10000, got ${String(duration)}`);
  }
  return duration;
}

/**
 * The longest the scroll into view at the end of a search runs. It is best
 * effort: within it a device waits out a transition, reads the screen until
 * it holds still, then drags once or twice for 800 ms each and settles.
 */
export const SCROLL_INTO_VIEW_LIMIT_MS = 10_000;

/**
 * Whether a scroll into view of a node already read as visible failed in a
 * way that leaves the search to read the node again: the time ran out, or the
 * engine refused it (`NOT_ACTIONABLE`), as it does for a node that keeps moving.
 */
export function scrollIntoViewGaveUp(cause: unknown): boolean {
  return isOperationTimeout(cause) || isInputBudgetTimeout(cause) || asEngineError(cause)?.code === 'NOT_ACTIONABLE';
}
