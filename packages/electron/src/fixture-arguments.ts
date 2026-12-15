/** Argument checks shared by Electron app, context, and screen operations. */

import { customLocator, isSecret, TestError, type Locator, type ScreenScope } from '@e2e-dev/core/engine';
import { selectorExpression } from './locate.ts';

/** A locator for a CSS selector, in the window `screen` reads. */
export function selectorLocator(screen: ScreenScope, selector: string): Locator {
  if (typeof selector !== 'string' || selector.trim() === '') throw new TestError('INVALID_ARGUMENT', 'screen.locator() takes a CSS selector string');
  return customLocator(screen, selectorExpression(selector));
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
export function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
