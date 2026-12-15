/**
 * `@e2e-dev/desktop` public surface: the `desktop()` engine factory, the
 * types of what it adds to `context`, and `test`, `describe`, and the hooks typed
 * with it. `expect`, `credentials`, and `secrets` still come from
 * `e2e`. Without `e2e` installed, `desktop()` still loads and `test` throws
 * when used.
 */

import type { ContextFixtures } from 'e2e';
import type { DesktopContext } from './fixtures.ts';
import { runnerTest } from './runner-test.ts';

export type DesktopFixtures = ContextFixtures<DesktopContext, false>;

export * from './engine-entry.ts';
/** The engine factory as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { default } from './engine-entry.ts';

/** The runner's `test` with this engine's `app`, `context`, and `screen`. */
export const test = runnerTest().extend<DesktopFixtures>();

/** `describe` and the hooks, the same functions as `test.describe` and `test.beforeEach`, typed with this engine's `context`. */
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
