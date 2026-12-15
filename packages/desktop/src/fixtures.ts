/** What a `desktop()` target adds to a test, as types only. */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtensionOf, ContextBase, WindowScreens } from '@e2e-dev/core/engine';
import type { DesktopPlatform } from './options.ts';

/** What `context.metadata` reads on a desktop target. */
export interface DesktopMetadata {
  /** The version of the package the native driver came from. */
  readonly driverVersion: string;
}

/** A desktop target adds driver metadata to core's window context. */
export type DesktopExtension = EngineExtensionOf<DesktopContext, false>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, launched with `app.open()` and quit with `app.close()`.
 * The desktop runtime serves one context at a time.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends ContextBase<Platform, DesktopMetadata>, WindowScreens<WindowScreen> {
  readonly screen: WindowScreen;
  readonly app: App;
}
