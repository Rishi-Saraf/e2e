/** What a `desktop()` target adds to a test, as types only. */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension, TestWindowContext } from '@e2e-dev/core/engine';
import type { Desktop, DesktopMembers, DesktopMetadata } from './desktop.ts';
import type { DesktopPlatform } from './options.ts';

/** What the engine's `extend` adds to a test's `context`, flat: the desktop itself rather than a control on screen, its windows, its keyboard, and quitting the app. */
export type DesktopContextMembers = DesktopMembers;

/** What a desktop handle's `extend` returns, as the `desktop()` engine's type carries it. */
export type DesktopExtension = EngineExtension<
  DesktopContextMembers,
  DesktopMetadata,
  {
    /** @deprecated Use `context.<method>()` instead, such as `context.closeApp()`. */
    readonly desktop: Desktop;
  },
  {},
  true,
  App,
  false
>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, and what the desktop does, flat on it: `context.closeApp()`,
 * `context.keyboard.press()`. Without `create()`: a desktop worker serves
 * one context at a time.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends Omit<TestWindowContext<WindowScreen, Platform, DesktopMetadata>, 'create'>, DesktopContextMembers {
  readonly metadata: DesktopMetadata;
}

/** What a session on a `desktop()` target holds: `context` and `screen` typed with the window members. */
export interface DesktopFixtures {
  readonly context: DesktopContext;
  /** The app's first window, for the whole test. */
  readonly screen: WindowScreen;
  /**
   * The desktop itself. `desktop.platform` is `context.platform`.
   * @deprecated Use `context.<method>()` directly, such as `context.closeApp()`.
   */
  readonly desktop: Desktop;
}
