import { createRequire } from 'node:module';
import type * as VitestExpect from '@vitest/expect';

const ownRequire = createRequire(import.meta.url);
let cached: typeof VitestExpect | undefined;

/** Preloads `@vitest/expect` through an ESM import when Node disables synchronous `require(esm)`. */
export async function preloadVitestExpectIfNeeded(): Promise<void> {
  if (cached === undefined && process.features.require_module === false) {
    cached = await import('@vitest/expect');
  }
}

/** Loads `@vitest/expect` (and its `chai` / `@vitest/utils` graph) on first use so collection and locator-only tests skip it. */
export function vitestExpect(): typeof VitestExpect {
  cached ??= ownRequire('@vitest/expect') as typeof VitestExpect;
  return cached;
}
