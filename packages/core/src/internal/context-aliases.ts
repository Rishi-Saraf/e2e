import type { DeprecatedContextAlias } from '../types/fixtures.ts';

/**
 * The deprecated top-level fixtures an engine may keep (`EngineExtension.aliases`),
 * read on every target: one the engine does not keep reads undefined.
 */
export const DEPRECATED_CONTEXT_ALIASES = ['browser', 'device'] as const satisfies readonly DeprecatedContextAlias[];
