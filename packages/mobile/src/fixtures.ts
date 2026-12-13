/** What a `mobile()` target adds to a test's fixtures, as types only. */

import type { ActionOptions, Keyboard, Screen } from '@e2e-dev/core';
import type { TestContext } from '@e2e-dev/core/engine';
import type { Device, MobileMetadata } from './device.ts';
import type { MobilePlatform } from './options.ts';

/** The keyboard of a phone's screen: the on-screen one can be put away. */
export interface MobileKeyboard extends Keyboard {
  /** Hides the on-screen keyboard. Does nothing when none is shown. */
  dismiss(options?: ActionOptions): Promise<void>;
}

/** `screen` on a mobile target: the app on the device. */
export interface MobileScreen extends Screen {
  readonly keyboard: MobileKeyboard;
}

/**
 * `context` on a mobile target: the app on one device, with its one screen
 * and deterministic device management on that device flat on it:
 * `context.setLocale()`, `context.installApp()`. `metadata` names the
 * device. `create()` makes another context on another free device of the
 * target's pool.
 */
export interface MobileContext<Platform extends MobilePlatform = MobilePlatform> extends TestContext<Platform, MobileMetadata>, Device {
  readonly metadata: MobileMetadata;
  readonly screen: MobileScreen;
}

/** The fixtures a test on a `mobile()` target reads with mobile types: its `context` and `screen`. */
export interface MobileFixtures {
  readonly context: MobileContext;
  readonly screen: MobileScreen;
  /**
   * Deterministic device management on the context's device.
   * @deprecated Use `context.<method>()` directly, such as `context.setLocale()`.
   */
  readonly device: Device;
}
