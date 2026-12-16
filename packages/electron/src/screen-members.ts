/**
 * What this engine adds to each `screen` of a `context`: a wait for the
 * window's URL, a CSS locator in it, code run in its page, its
 * reload, and its mouse.
 * Its keys are `extend().keyboard`'s. The harness makes one set per screen,
 * with a step builder whose calls name that window, and copies them onto
 * the core screen.
 */

import type { ActionOptions } from '@e2e-dev/core';
import { rejectUnknownOptions, timeoutOption, ConfigurationError, type EngineStepFactory, type ScreenScope } from '@e2e-dev/core/engine';
import { waitForURL } from './page-reads.ts';
import { holdsSecret, selectorLocator } from './fixture-arguments.ts';
import type { ElectronScreen } from './fixtures.ts';
import { createMouse } from './input-members.ts';
import type { ElectronSurface } from './surface.ts';

/** What `ElectronScreen` has beside the core screen. */
export type ElectronScreenMembers = Pick<ElectronScreen, 'waitForURL' | 'locator' | 'evaluate' | 'reload' | 'keyboard' | 'mouse'>;

/** Each member reads or acts on the screen's own window, which needs the app running: `app.open()` it first. */
export function createScreenMembers(surface: ElectronSurface, screen: ScreenScope, step: EngineStepFactory): Omit<ElectronScreenMembers, 'keyboard'> {
  // Read per call, by the screen the call names: the first window is another one after a relaunch.
  const evaluate = step({ name: 'screen.evaluate' }, async (call, fn: (arg: unknown) => unknown, arg: unknown) => {
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'screen.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
    return await surface.evaluateInWindow(surface.screenWindow(call.screenId), fn, arg, call);
  });
  return {
    mouse: createMouse(surface, step),
    waitForURL: step(
      { name: 'screen.waitForURL', verifies: true, label: (url: string | RegExp) => String(url), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'test' },
      (call, url: string | RegExp, options?: { readonly timeout?: number }) => waitForURL(surface, url, options, call),
    ),
    locator: (selector) => selectorLocator(screen, selector),
    evaluate: <R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (arg: unknown) => unknown, arg) as Promise<R>,
    reload: step<[options?: ActionOptions], void>({ name: 'screen.reload', timeout: (options) => timeoutOption(options) ?? 'navigation' }, async (call, options) => {
      rejectUnknownOptions('screen.reload', options, ['timeout']);
      await surface.reloadWindow(surface.screenWindow(call.screenId), call);
    }),
  };
}
