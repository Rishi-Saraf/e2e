/** The `tests` globs and title patterns of a config and of its targets, checked when the config resolves. */

import { statSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { compileGlob, compileGlobList, literalPrefix } from '@e2e-dev/core/lib/internal/globs';
import { describeValue } from '@e2e-dev/core/lib/config/validate';

/**
 * The `tests` globs, checked and compiled when the config resolves: the
 * config's, under `label` "tests", or a target's own, under its label. A
 * wrong type used to be a raw TypeError reported as a test failure (at
 * config load for `tests: 5`, at collection for `tests: [1]`), and a
 * malformed glob was `INVALID_GLOB` only once a run or `e2e list`
 * collected, so `explore`, `mcp`, and `cache` accepted a config no run
 * could use.
 */
export function normalizeTests(tests: unknown, projectRoot: string, label = 'tests'): readonly string[] {
  const list = tests === undefined ? ['tests/**/*.e2e.ts'] : typeof tests === 'string' ? [tests] : tests;
  if (!Array.isArray(list)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a glob or a list of globs relative to the project root, got ${describeValue(list)}`,
    );
  }
  if (list.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must not be empty`);
  }
  for (const glob of list) {
    if (typeof glob !== 'string' || glob === '') {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${label} must be a glob or a list of globs relative to the project root, got ${describeValue(glob)} in the list`,
      );
    }
  }
  let compiled: ReturnType<typeof compileGlobList>;
  try {
    compiled = compileGlobList(list);
  } catch (cause) {
    // The compiler names the glob, not the setting; a target's own globs say which target, the config's read as they did.
    if (label === 'tests' || !(cause instanceof ConfigurationError)) throw cause;
    throw new ConfigurationError(cause.code, `${label}: ${cause.message}`);
  }
  if (compiled.include.length === 0) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} has only "!" exclusions, which select nothing; add a glob that selects files, such as ["tests/**/*.e2e.ts", ${list.map((glob) => JSON.stringify(glob)).join(', ')}]`,
    );
  }
  for (const entry of list as readonly string[]) rejectDirectoryEntry(entry, projectRoot, label);
  return [...new Set(list)];
}

/**
 * A target's `grep` or `grepInvert`: one RegExp or a non-empty list of them,
 * as a list; undefined when the target sets none.
 */
export function titlePatterns(value: unknown, label: string): readonly RegExp[] | undefined {
  if (value === undefined) return undefined;
  // A spread fills holes with undefined, which `every` would otherwise skip, so `new Array(1)` is refused.
  const list: unknown[] = Array.isArray(value) ? [...value] : [value];
  if (list.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be a RegExp or a non-empty list of RegExps, got an empty list`);
  }
  const invalid = list.find((pattern) => !(pattern instanceof RegExp));
  if (invalid !== undefined || list.some((pattern) => !(pattern instanceof RegExp))) {
    const got = Array.isArray(value) ? `${describeValue(invalid)} in the list` : describeValue(value);
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be a RegExp or a non-empty list of RegExps, got ${got}`);
  }
  return list as readonly RegExp[];
}

/**
 * Refuses a `tests` entry with no wildcard that names an existing directory,
 * with the `INVALID_GLOB` a trailing `/` gets. A glob names files, so `tests/wip` matches a file called `wip` and nothing
 * under the directory: as an exclusion it would take out nothing, and as an
 * inclusion select nothing, each without a word.
 */
function rejectDirectoryEntry(entry: string, projectRoot: string, label: string): void {
  const excluding = entry.startsWith('!');
  const glob = compileGlob(excluding ? entry.slice(1) : entry);
  const names = literalPrefix(glob);
  if (names.length !== glob.segments.length) return;
  if (statSync(path.join(projectRoot, ...names), { throwIfNoEntry: false })?.isDirectory() !== true) return;
  const dir = names.join('/');
  throw new ConfigurationError(
    'INVALID_GLOB',
    excluding
      ? `${label} entry ${JSON.stringify(entry)} names a directory, and a glob names files, so it excludes nothing; write "!${dir}/**" to exclude everything under it`
      : `${label} entry ${JSON.stringify(entry)} names a directory, and a glob names files, so it selects nothing; write "${dir}/**/*.e2e.ts" to select the test files under it`,
  );
}
