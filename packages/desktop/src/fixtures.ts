/** What a `desktop()` target adds to a test, as types only. */

import type { App, WindowScreen } from '@e2e-dev/core';
import type { TestLaunchOptions, TestContext, EngineExtension, TestWindowContext } from '@e2e-dev/core/engine';
import type { DesktopPlatform } from './options.ts';

/** What `context.metadata` reads on a desktop target. */
export interface DesktopMetadata {
  /** The version of the package the native driver came from. */
  readonly driverVersion: string;
}

/** A desktop target adds driver metadata to core's window context. */
export type DesktopExtension = EngineExtension<{}, DesktopMetadata, {}, {}, true, App, false>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, launched with `app.open()` and quit with `app.close()`.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends TestWindowContext<WindowScreen, Platform, DesktopMetadata> {
  readonly metadata: DesktopMetadata;
  readonly app: App;
}

/** What a session on a `desktop()` target holds: `context` and `screen` typed with the window members. */
export interface DesktopFixtures {
  launch(options: TestLaunchOptions & { target: string }): Promise<TestContext>;
  readonly app: App;
  readonly context: DesktopContext;
  /** The app's first window, for the whole test. */
  readonly screen: WindowScreen;
}
