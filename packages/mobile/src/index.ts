/**
 * `@e2e-dev/mobile` public surface: the `mobile()` engine factory, the
 * types of what it adds to `context`, and `test`, `describe`, and the hooks typed with
 * them. `expect`, `credentials`, and `secrets` still come from
 * `e2e`; the agent-side tool pack lives on the `@e2e-dev/mobile/tools`
 * subpath so this entry never loads the AI SDK. Without `e2e` installed,
 * `mobile()` still loads and `test` throws when used.
 */

import type { ContextFixtures } from 'e2e';
import type { MobileLaunchOptions } from './engine.ts';
import type { MobileContext } from './fixtures.ts';
import { runnerTest } from './runner-test.ts';

export type MobileFixtures = ContextFixtures<MobileContext, true, MobileLaunchOptions>;

export * from './engine-entry.ts';
/** The engine factory as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { default } from './engine-entry.ts';

/**
 * `test` typed with what this engine adds: device management flat on
 * `context` (`context.setLocale()`), and `screen` with its
 * `keyboard.dismiss`. The same runtime `test` as `e2e`'s; only the
 * fixture types differ.
 */
export const test = runnerTest().extend<MobileFixtures>();

/** `describe` and the hooks, the same functions as `test.describe` and `test.beforeEach`, typed with this engine's fixtures. */
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
