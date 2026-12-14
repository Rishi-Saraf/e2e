import type { Page } from 'playwright-core';
import type { LocatorAction } from '@e2e-dev/core/engine';
import { classifyActionError, dispatchLocatorAction } from '../../src/actions.ts';
import { ElementList } from '../../src/element-list.ts';
import type { ActionTarget } from '../../src/support.ts';

export const KINDS = ['locator', 'element'] as const;

/**
 * The control as the engine would hold it: a locator, or the element handle
 * an observed ref resolves to, made on first use from the walk's in-page array.
 */
export async function targetOf(page: Page, kind: (typeof KINDS)[number], selector: string): Promise<ActionTarget> {
  const locator = page.locator(selector);
  if (kind === 'locator') return { kind, locator };
  const walk = new ElementList(await locator.evaluateHandle((node) => [node]));
  return { kind, element: await walk.at(0) };
}

/** A refusal waits out the whole deadline, so the cases that expect one take a short one. */
export const REFUSAL_TIMEOUT_MS = 300;

/** Performs one action and returns the contract error it failed with, classified as the engine reports it. */
export async function perform(target: ActionTarget, action: LocatorAction, timeoutMs = 2000): Promise<Error | undefined> {
  try {
    await dispatchLocatorAction(target, action, { timeoutMs, signal: new AbortController().signal }, () => {
      throw new Error('no second target');
    });
    return undefined;
  } catch (cause) {
    return classifyActionError(cause, action);
  }
}

/** Clicks the page saw, counted in the page. */
export function clicks(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { clicks: number }).clicks);
}

export const COUNT_CLICKS = '<script>window.clicks = 0; document.addEventListener("click", () => window.clicks++, true)</script>';
