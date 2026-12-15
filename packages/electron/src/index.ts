/**
 * `@e2e-dev/electron` public surface: the `electron()` engine factory, the
 * types of its `context` members, and `test`, `describe`, and the hooks typed
 * with them. `expect`, `credentials`, and `secrets` still come from
 * `e2e`. Without `e2e` installed, `electron()` still loads and `test` throws
 * when used.
 */

import type { ContextFixtures } from 'e2e';
import type { ElectronContext } from './fixtures.ts';
import { runnerTest } from './runner-test.ts';

export type ElectronFixtures = ContextFixtures<ElectronContext>;

export * from './engine-entry.ts';
/** The engine factory as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { default } from './engine-entry.ts';

/** The runner's `test` with this engine's `app`, `context`, and `screen`. */
export const test = runnerTest().extend<ElectronFixtures>();

/** `describe` and the hooks, the same functions as `test.describe` and `test.beforeEach`, typed with this engine's fixtures. */
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
