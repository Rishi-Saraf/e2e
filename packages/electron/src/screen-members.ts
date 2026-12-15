/**
 * What this engine adds to each `screen` of a `context`: the window's own
 * URL and a wait for it, a CSS locator in it, code run in its page, its
 * reload, and its mouse.
 * Its keys are `extend().keyboard`'s. The harness makes one set per screen,
 * with a step builder whose calls name that window, and copies them onto
 * the core screen.
 */

import type { ActionOptions } from '@e2e-dev/core';
import { rejectUnknownOptions, timeoutOption, ConfigurationError, expectable, type EngineStepFactory, type Expectable, type ScreenScope } from '@e2e-dev/core/engine';
import { WindowConditions } from './expectation.ts';
import { holdsSecret, selectorLocator } from './fixture-arguments.ts';
import type { ElectronExpectation, ElectronScreen } from './fixtures.ts';
import { createMouse } from './input-members.ts';
import type { ElectronSurface } from './surface.ts';

/** What `ElectronScreen` has beside the core screen. */
export type ElectronScreenMembers = Pick<ElectronScreen, 'url' | 'waitForURL' | 'locator' | 'evaluate' | 'reload' | 'keyboard' | 'mouse' | keyof Expectable<ElectronExpectation>>;

/** Each member reads or acts on the screen's own window, which needs the app running: `app.open()` it first. */
export function createScreenMembers(surface: ElectronSurface, screen: ScreenScope, step: EngineStepFactory): Omit<ElectronScreenMembers, 'keyboard'> {
  const conditions = new WindowConditions(surface);
  // Read per call, by the screen the call names: the first window is another one after a relaunch.
  const evaluate = step({ name: 'screen.evaluate' }, async (call, fn: (arg: unknown) => unknown, arg: unknown) => {
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'screen.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
    return await surface.evaluateInWindow(surface.screenWindow(call.screenId), fn, arg, call);
  });
  const members: Omit<ElectronScreenMembers, 'keyboard' | keyof Expectable<ElectronExpectation>> = {
    mouse: createMouse(surface, step),
    url: step({ name: 'screen.url' }, async (call) => surface.screenWindow(call.screenId).page.url()),
    waitForURL: step(
      { name: 'screen.waitForURL', verifies: true, label: (url: string | RegExp) => String(url), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'test' },
      (call, url: string | RegExp, options?: { readonly timeout?: number }) => conditions.waitForURL(url, options, call),
    ),
    locator: (selector) => selectorLocator(screen, selector),
    evaluate: <R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (arg: unknown) => unknown, arg) as Promise<R>,
    reload: step<[options?: ActionOptions], void>({ name: 'screen.reload', timeout: (options) => timeoutOption(options) ?? 'navigation' }, async (call, options) => {
      rejectUnknownOptions('screen.reload', options, ['timeout']);
      await surface.reloadWindow(surface.screenWindow(call.screenId), call);
    }),
  };
  // The matchers' steps name this screen, so they read its own window.
  return expectable<typeof members, ElectronExpectation>(members, () => conditions.expectation(step, screen));
}
