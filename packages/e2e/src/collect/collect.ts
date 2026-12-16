/** Collection realm: imports test modules and derives stable identities. */

import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { compareCodePoints, compileGlob, compileGlobList, discoverFiles, GLOB_SYNTAX, literalPrefix, matchesGlob } from '@e2e-dev/core/lib/internal/globs';
import { CollectionError, ConfigurationError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { isVersionSkewError } from '@e2e-dev/core/lib/internal/realm-slot';
import { canonicalDigest, setupTestId, testId } from '@e2e-dev/core/lib/internal/ids';
import { explainModuleError } from '../config/diagnose.ts';
import { collectFile } from './collect-file.ts';
import { realPath } from './real-path.ts';
import type { ResolvedConfig } from '../config/project.ts';
import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { declarationSite } from './fixture-errors.ts';
import {
  groupChain,
  groupTitles,
  outermostSerialGroup,
  type GroupNode,
  type ModuleRegistration,
  type RegisteredTest,
} from './registry.ts';
import { parallelPlacements, type ParallelPlacement } from './parallel.ts';
import type { SourceLocation } from '@e2e-dev/core/lib/internal/source';
import type { TestIdentity } from '../run/records.ts';
import type { TestOptions } from '../types/test.ts';

export interface CollectedTest extends RegisteredTest, TestIdentity {
  /** Outermost serial group, when the test is a serial-group member. */
  readonly serialRoot: GroupNode | undefined;
  /** Where the test sits among its file's parallel scopes; the planner reads it and no record carries it. */
  readonly parallel: ParallelPlacement;
  /**
   * Whether the positionals selected this test (always, with none): its
   * file, and its declaration line when the file was named as `file:line`.
   * An unselected ordinary test is reported as unselected; an unselected
   * setup test still runs when a selected test consumes its session, which
   * is why the file was collected at all.
   */
  readonly selected: boolean;
  /** Whether `.only` focuses this test (`focusedTests`); a focused test in the run filters every unfocused one. */
  readonly focused: boolean;
}

/** Narrows a collected test to its reportable, serializable identity. */
export function testIdentity(test: CollectedTest): TestIdentity {
  return {
    kind: test.kind,
    title: test.title,
    titlePath: test.titlePath,
    declarationIndex: test.declarationIndex,
    sessions: test.sessions,
    tags: test.tags,
    source: test.source,
    file: test.file,
    id: test.id,
    serialId: test.serialId,
  };
}

export interface CollectedFile {
  readonly file: string;
  readonly absolutePath: string;
  readonly registration: ModuleRegistration;
  readonly tests: readonly CollectedTest[];
  /** Whether the positionals selected this file; a test in it is selected too unless `lines` leaves it out. */
  readonly selected: boolean;
  /**
   * The declaration lines `file:line` positionals named, when every
   * positional that selected the file named one: only the tests declared at
   * those lines are selected. Absent when the file was selected whole.
   */
  readonly lines?: readonly number[];
  /**
   * With `lines`, the lines at which this file itself declares tests, for the
   * `NO_TESTS` message. A test the file registers from a module it imports
   * is declared there, not here, and no line of this file names it.
   */
  readonly declaredLines?: readonly number[];
}

export interface Collection {
  /**
   * Every file the config globs discovered, collected. Positionals mark
   * files `selected` rather than dropping the rest: a setup test that
   * produces a session a selected test consumes runs wherever it lives, so
   * `e2e run login.e2e.ts` works without also naming `auth.setup.e2e.ts`.
   */
  readonly files: readonly CollectedFile[];
  readonly tests: readonly CollectedTest[];
  /**
   * Files that look like tests but match no config glob, gathered only when
   * the globs matched nothing: a `login.test.ts` beside an empty `tests/**`
   * is almost always the file the author meant.
   */
  readonly nearMisses: readonly string[];
  /**
   * Positional arguments, as written, that selected no discovered file. They
   * are not an error on their own: a positional narrows the selection, and
   * the `NO_TESTS` message names them when nothing is left to run.
   */
  readonly unmatchedPositionals: readonly string[];
  /**
   * Files positionals left unselected that failed to collect. Only a narrowed
   * run keeps going past one. A selected test whose session has no setup test
   * gets these files named in its error, since the setup may be in one.
   */
  readonly uncollected: readonly UncollectedFile[];
}

/** A discovered file a narrowed run could not collect, and why. */
export interface UncollectedFile {
  readonly file: string;
  readonly reason: string;
}

/** Suffixes other runners use, and ours with the wrong extension. */
const NEAR_MISS_SUFFIXES = [
  '*.test.ts',
  '*.spec.ts',
  '*.test.js',
  '*.spec.js',
  '*.e2e.js',
  '*.e2e.mjs',
  '*.e2e.mts',
  '*.e2e.cts',
  '*.e2e.tsx',
  '*.e2e-spec.ts',
  '*.e2e.test.ts',
  '*.e2e.spec.ts',
];

/**
 * Test-looking files under the directories the config globs name that no
 * glob matches. The scan stays inside each including glob's literal prefix
 * (`tests/` for `tests/**\/*.e2e.ts`), so a repository's unit tests elsewhere
 * are not offered as candidates, and a file a `!` exclusion names is left out
 * on purpose, so it is never offered either.
 */
function findNearMissTestFiles(projectRoot: string, patterns: readonly string[]): string[] {
  const { include, exclude } = compileGlobList(patterns);
  const prefixes = new Set(
    include.map((glob) => {
      const literal = literalPrefix(glob);
      // A glob with no wildcard names one file; look beside it.
      if (literal.length === glob.segments.length) literal.pop();
      return literal.join('/');
    }),
  );
  const candidates = [...prefixes].flatMap((prefix) =>
    NEAR_MISS_SUFFIXES.map((suffix) => (prefix === '' ? `**/${suffix}` : `${prefix}/**/${suffix}`)),
  );
  return discoverFiles(projectRoot, candidates).filter(
    (file) => ![...include, ...exclude].some((glob) => matchesGlob(glob, file)),
  );
}

/** A test or serial group's effective `platforms` and `targets` filters. */
interface TargetScope {
  readonly platforms: readonly string[] | undefined;
  readonly targets: readonly string[] | undefined;
}

/**
 * Resolves effective `platforms` and `targets` across option layers, outermost
 * first, using the same nearest-layer-wins rule as `resolveOptions`.
 */
function resolveTargetScope(layers: readonly Pick<TestOptions, 'platforms' | 'targets'>[]): TargetScope {
  let platforms: readonly string[] | undefined;
  let targets: readonly string[] | undefined;
  for (const layer of layers) {
    if (layer.platforms !== undefined) platforms = layer.platforms;
    if (layer.targets !== undefined) targets = layer.targets;
  }
  return { platforms, targets };
}

/** Whether two non-empty lists share no entry. */
function disjointLists(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined || a.length === 0 || b.length === 0) return false;
  return !a.some((entry) => b.includes(entry));
}

/** Whether two scopes can never match the same target. */
function scopesDisjoint(a: TargetScope, b: TargetScope): boolean {
  return disjointLists(a.platforms, b.platforms) || disjointLists(a.targets, b.targets);
}

/** Canonical, order-independent representation of a target scope with exact string preservation. */
function canonicalScope(scope: TargetScope): {
  readonly platforms?: readonly string[];
  readonly targets?: readonly string[];
} {
  return {
    ...(scope.platforms === undefined ? {} : { platforms: [...new Set(scope.platforms)].toSorted(compareCodePoints) }),
    ...(scope.targets === undefined ? {} : { targets: [...new Set(scope.targets)].toSorted(compareCodePoints) }),
  };
}

/**
 * Canonical, opaque, order-independent digest for one target scope or a
 * connected component of overlapping scopes. Hashing avoids Unicode
 * normalization collisions and keeps raw scope strings out of reported IDs.
 */
function scopeDisambiguator(scopes: readonly TargetScope[]): string {
  const unique = [...new Set(scopes.map((scope) => canonicalDigest(canonicalScope(scope))))].toSorted(compareCodePoints);
  const digest = unique.length === 1 ? unique[0]! : canonicalDigest(unique);
  return digest.slice(0, 12);
}

/** Derives the serial unit source ID. */
function serialSourceId(file: string, group: GroupNode): string {
  return `serial::${testId(file, groupTitles(group))}`;
}

/**
 * Derives each registered test's stable ID in `file` and rejects duplicate
 * title paths whose effective `platforms` and `targets` can overlap on a target.
 * A unique title path keeps its plain ID unchanged; pairwise-disjoint tests
 * sharing a title path get deterministic scope-suffixed IDs.
 */
export function deriveTestIds(file: string, tests: readonly RegisteredTest[]): string[] {
  const entries = tests.map((registered) => {
    const layers = [...groupChain(registered.group).map((group) => group.options), registered.options];
    return {
      registered,
      baseId: testId(file, registered.titlePath),
      scope: resolveTargetScope(layers),
    };
  });

  const groups = new Map<string, (typeof entries)[number][]>();
  for (const entry of entries) {
    const bucket = groups.get(entry.baseId);
    if (bucket === undefined) {
      groups.set(entry.baseId, [entry]);
      continue;
    }
    for (const existing of bucket) {
      if (!scopesDisjoint(existing.scope, entry.scope)) {
        throw new CollectionError(
          `duplicate title path ${entry.registered.titlePath.join(' > ')} in ${file}; tests sharing a title path must declare disjoint platforms or disjoint targets`,
        );
      }
    }
    bucket.push(entry);
  }

  return entries.map((entry) => {
    const rawId = entry.registered.kind === 'setup'
      ? setupTestId(file, entry.registered.titlePath)
      : entry.baseId;
    return groups.get(entry.baseId)!.length === 1 ? rawId : `${rawId}::#${scopeDisambiguator([entry.scope])}`;
  });
}

/**
 * Derives each outermost serial group's stable source ID in `file`. A serial
 * title path used by a single group — or by sibling groups whose member tests
 * have overlapping effective scopes, which share one serial unit — keeps its
 * plain ID. Distinct outermost serial groups with the same title path whose
 * member tests all have disjoint `platforms` or `targets` get deterministic
 * scope-suffixed serial IDs.
 */
function deriveSerialIds(
  file: string,
  tests: readonly RegisteredTest[],
  serialRoots: readonly (GroupNode | undefined)[],
): ReadonlyMap<GroupNode, string> {
  const scopesByRoot = new Map<GroupNode, TargetScope[]>();
  for (let index = 0; index < serialRoots.length; index += 1) {
    const root = serialRoots[index];
    if (root === undefined) continue;
    const registered = tests[index]!;
    const scope = resolveTargetScope([
      ...groupChain(registered.group).map((group) => group.options),
      registered.options,
    ]);
    const list = scopesByRoot.get(root);
    if (list === undefined) scopesByRoot.set(root, [scope]);
    else list.push(scope);
  }

  const byBaseId = new Map<string, { readonly group: GroupNode; readonly scopes: readonly TargetScope[] }[]>();
  for (const [root, scopes] of scopesByRoot) {
    const baseId = serialSourceId(file, root);
    const bucket = byBaseId.get(baseId);
    if (bucket === undefined) byBaseId.set(baseId, [{ group: root, scopes }]);
    else bucket.push({ group: root, scopes });
  }

  const rootScopesDisjoint = (a: readonly TargetScope[], b: readonly TargetScope[]): boolean =>
    a.every((scopeA) => b.every((scopeB) => scopesDisjoint(scopeA, scopeB)));

  const resolved = new Map<GroupNode, string>();
  for (const [baseId, bucket] of byBaseId) {
    if (bucket.length === 1) {
      resolved.set(bucket[0]!.group, baseId);
      continue;
    }
    // Partition sibling serial groups by overlap-connected components so any
    // transitively overlapping groups keep one shared serial unit while fully
    // disjoint components get distinct, deterministic serial IDs.
    const visited = new Set<number>();
    const components: (typeof bucket)[] = [];
    for (let start = 0; start < bucket.length; start += 1) {
      if (visited.has(start)) continue;
      const component: typeof bucket = [];
      const queue = [start];
      visited.add(start);
      while (queue.length > 0) {
        const current = queue.shift()!;
        const entry = bucket[current]!;
        component.push(entry);
        for (let other = 0; other < bucket.length; other += 1) {
          if (visited.has(other)) continue;
          if (!rootScopesDisjoint(entry.scopes, bucket[other]!.scopes)) {
            visited.add(other);
            queue.push(other);
          }
        }
      }
      components.push(component);
    }
    if (components.length === 1) {
      for (const entry of bucket) resolved.set(entry.group, baseId);
      continue;
    }
    for (const component of components) {
      const id = `${baseId}::#${scopeDisambiguator(component.flatMap((entry) => entry.scopes))}`;
      for (const entry of component) resolved.set(entry.group, id);
    }
  }
  return resolved;
}

/**
 * Whether a test's recorded declaration is in the collected module itself,
 * rather than in a module it imports. `captureSource` records the module's
 * own frame when there is one, so the paths agree except for symlinks.
 */
function declaredIn(absolutePath: string, source: SourceLocation | undefined): boolean {
  if (source === undefined) return false;
  return source.file === absolutePath || realPath(source.file) === realPath(absolutePath);
}

function toCollectedTests(
  file: string,
  absolutePath: string,
  registration: ModuleRegistration,
  selected: boolean,
  lines: readonly number[] | undefined,
): CollectedTest[] {
  const ids = deriveTestIds(file, registration.tests);
  const serialRoots = registration.tests.map((registered) => outermostSerialGroup(registered.group));
  const serialIds = deriveSerialIds(file, registration.tests, serialRoots);
  const placementOf = parallelPlacements(registration, (group) => serialIds.get(group) ?? serialSourceId(file, group));
  const isSelected = registration.tests.map(
    (registered) =>
      selected &&
      (lines === undefined || (declaredIn(absolutePath, registered.source) && lines.includes(registered.source!.line))),
  );
  const focused = focusedTests(registration.tests, isSelected);
  return registration.tests.map((registered, index) => {
    const serialRoot = serialRoots[index];
    return {
      ...registered,
      file,
      id: ids[index]!,
      serialRoot,
      parallel: placementOf(groupChain(registered.group)),
      serialId: serialRoot === undefined ? undefined : serialIds.get(serialRoot),
      selected: isSelected[index]!,
      focused: focused[index]!,
    };
  });
}

/**
 * Which of a file's tests `.only` focuses, by Playwright's rule: a test
 * marked `only` is focused, and so is a test inside a focused group unless
 * something inside that group (its innermost focused one) is marked `only`
 * too, which narrows the focus to it. A skipped test stays focused, so it
 * reports its own skip and CI still rejects the `.only`. Like Playwright,
 * focus is decided after line selection: a test the lines left out neither
 * is focused nor narrows a group around it.
 */
function focusedTests(tests: readonly RegisteredTest[], isSelected: readonly boolean[]): boolean[] {
  const markers = tests.map((test, index) => isSelected[index] ? [
    ...groupChain(test.group).filter((group) => group.options.only === true),
    ...(test.options.only === true ? [test] : []),
  ] : []);
  // A focused group with a marker below it on some test's path keeps only that marker's tests.
  const narrowed = new Set(markers.flatMap((onPath) => onPath.slice(0, -1)));
  return tests.map((test, index) => {
    const innermost = markers[index]!.at(-1);
    return innermost === test || (innermost !== undefined && !narrowed.has(innermost));
  });
}

/**
 * Normalizes an absolute or relative path to the project-root-relative wire
 * form: `/` separators, no `./` prefix or trailing `/`. The project root
 * itself normalizes to `.`. `platformPath` is the host's `path` module; tests
 * pass `path.win32` to exercise drive and UNC semantics on any host.
 */
export function relativeToRoot(
  projectRoot: string,
  filePath: string,
  platformPath: typeof path = path,
): string {
  const relative = platformPath.isAbsolute(filePath)
    ? platformPath.relative(projectRoot, filePath)
    : filePath;
  // On Windows `path.relative` returns the target unchanged when it sits on
  // another drive or UNC share; a result that is still absolute is outside.
  if (platformPath.isAbsolute(relative)) {
    throw new CollectionError(`test file is outside the project root: ${filePath}`);
  }
  const normalized = path.posix.normalize(relative.split(platformPath.sep).join('/'));
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new CollectionError(`test file is outside the project root: ${filePath}`);
  }
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/**
 * The root-relative path of an existing entry as the filesystem spells it.
 * Discovery reports directory-listing casing, so on a case-insensitive
 * filesystem (Windows, default macOS) a positional typed in another case
 * must be compared in on-disk casing or it silently matches nothing.
 * Returns undefined when the real path leaves the root (a symlink out of the
 * project), which discovery does not follow either.
 */
function onDiskRelativePath(projectRoot: string, absolutePath: string): string | undefined {
  try {
    const real = realpathSync.native(absolutePath);
    const realRoot = realpathSync.native(projectRoot);
    return relativeToRoot(realRoot, real);
  } catch {
    return undefined;
  }
}

/** Discovered files narrowed by positional arguments, plus the positionals that selected none. */
export interface PositionalSelection {
  readonly files: readonly string[];
  readonly unmatched: readonly string[];
  /**
   * For each selected file that only `file:line` positionals named, the
   * lines they named, in the order given. A file one positional named whole
   * is not here: its tests are all selected.
   */
  readonly lines: ReadonlyMap<string, readonly number[]>;
}

/** `path:line`, the line a positive integer; the path is any positional form. */
const LINE_SUFFIX = /^(.+):([1-9]\d*)$/u;

/**
 * Splits a `file:line` positional. A positional that exists on disk as
 * written is a path even when it ends like one, so a file named `a:1` is
 * still selectable by name.
 */
function splitLine(projectRoot: string, positional: string): { readonly path: string; readonly line: number | undefined } {
  const match = LINE_SUFFIX.exec(positional);
  if (match === null || statSync(path.resolve(projectRoot, positional), { throwIfNoEntry: false }) !== undefined) {
    return { path: positional, line: undefined };
  }
  return { path: match[1]!, line: Number(match[2]) };
}

/**
 * Narrows the files the config globs discovered by positional arguments. Each
 * positional resolves from the project root and is one of: an existing
 * directory selecting every discovered file beneath it, an existing file
 * matched exactly (whatever its name is spelled with), a glob (any wildcard
 * of the test glob grammar, or a form it rejects with a hint) matched against
 * the discovered files, or a name: a positional that exists nowhere selects
 * the discovered files whose root-relative path equals it or ends with it at a
 * segment boundary (`saved-tests.e2e.ts`, `regression/saved-tests.e2e.ts`),
 * and one with no `/` and no `.` selects the files whose base name up to the
 * first `.` equals it (`saved-tests`). Names are exact and case-sensitive,
 * like globs. Any form may end in `:line` (`tests/signup.e2e.ts:12`) to
 * select only the test declared at that line of each file it names.
 * Positionals only narrow: a file the config globs did not discover is never
 * selected. Discovery order is preserved.
 */
export function selectPositionals(
  projectRoot: string,
  discovered: readonly string[],
  positionals: readonly string[],
): PositionalSelection {
  if (positionals.length === 0) return { files: discovered, unmatched: [], lines: new Map() };
  const selected = new Set<string>();
  const whole = new Set<string>();
  const lines = new Map<string, number[]>();
  const unmatched: string[] = [];
  for (const positional of positionals) {
    const { path: named, line } = splitLine(projectRoot, positional);
    const matches = positionalMatcher(projectRoot, named);
    let matchedAny = false;
    for (const file of discovered) {
      if (!matches(file)) continue;
      selected.add(file);
      matchedAny = true;
      if (line === undefined) whole.add(file);
      else lines.set(file, [...(lines.get(file) ?? []), line]);
    }
    if (!matchedAny) unmatched.push(positional);
  }
  for (const file of whole) lines.delete(file);
  return { files: discovered.filter((file) => selected.has(file)), unmatched, lines };
}

/**
 * The `!` entry of `tests` that takes out a file the positional names: an
 * including glob matches the file and this exclusion does too. An existing
 * path is the file, in its on-disk casing as `positionalMatcher` compares
 * it; any other name is the path as written or a file it names the way
 * `nameMatcher` matches it, among those the including globs find with the
 * exclusions left out, a walk only a `NO_TESTS` message pays for. Undefined for a glob and for a
 * positional no exclusion explains, so the message says why the file is not
 * selected instead of offering a look-alike.
 */
export function excludingEntry(projectRoot: string, tests: readonly string[], positional: string): string | undefined {
  const typed = relativeToRoot(projectRoot, splitLine(projectRoot, positional).path);
  if (GLOB_SYNTAX.test(typed)) return undefined;
  const absolutePath = path.resolve(projectRoot, typed);
  const including = tests.filter((entry) => !entry.startsWith('!'));
  const excluding = tests.filter((entry) => entry.startsWith('!'));
  const { include } = compileGlobList(including);
  const named =
    statSync(absolutePath, { throwIfNoEntry: false }) === undefined
      ? [typed, ...discoverFiles(projectRoot, including).filter(nameMatcher(typed))]
      : [onDiskRelativePath(projectRoot, absolutePath) ?? typed];
  for (const file of named.filter((candidate) => include.some((glob) => matchesGlob(glob, candidate)))) {
    const entry = excluding.find((exclusion) => matchesGlob(compileGlob(exclusion.slice(1)), file));
    if (entry !== undefined) return entry;
  }
  return undefined;
}

function positionalMatcher(projectRoot: string, positional: string): (file: string) => boolean {
  const normalized = relativeToRoot(projectRoot, positional);
  if (normalized === '.') return () => true;
  // An existing entry is a path, whatever its name is spelled with, and
  // follows the filesystem's own case rules.
  const absolutePath = path.resolve(projectRoot, normalized);
  const stats = statSync(absolutePath, { throwIfNoEntry: false });
  if (stats !== undefined) {
    const onDisk = onDiskRelativePath(projectRoot, absolutePath) ?? normalized;
    if (stats.isDirectory()) {
      const prefix = `${onDisk}/`;
      return (file) => file.startsWith(prefix);
    }
    return (file) => file === onDisk;
  }
  if (GLOB_SYNTAX.test(normalized)) {
    // Globs keep the test glob grammar: case-sensitive on every OS.
    const glob = compileGlob(normalized);
    return (file) => matchesGlob(glob, file);
  }
  return nameMatcher(normalized);
}

/**
 * Matches a positional that names no existing entry the way people type file
 * names: the whole root-relative path, a trailing run of its segments, or the
 * base name with every extension dropped when the positional could be one.
 * Mid-segment substrings never match, so `ests/a.e2e.ts` selects nothing.
 */
function nameMatcher(name: string): (file: string) => boolean {
  const suffix = `/${name}`;
  const bareName = !name.includes('/') && !name.includes('.');
  return (file) => {
    if (file === name || file.endsWith(suffix)) return true;
    if (!bareName) return false;
    const base = file.slice(file.lastIndexOf('/') + 1);
    const dot = base.indexOf('.');
    return (dot === -1 ? base : base.slice(0, dot)) === name;
  };
}

/** Builds one CollectedFile from an already-produced registration. */
export function collectFromRegistration(
  projectRoot: string,
  filePath: string,
  registration: ModuleRegistration,
  selected = true,
  lines?: readonly number[],
): CollectedFile {
  const file = relativeToRoot(projectRoot, filePath);
  return {
    file,
    absolutePath: path.resolve(projectRoot, file),
    registration,
    tests: toCollectedTests(file, filePath, registration, selected, lines),
    selected,
    ...(lines === undefined
      ? {}
      : {
          lines,
          declaredLines: registration.tests.flatMap((test) => (declaredIn(filePath, test.source) ? [test.source!.line] : [])),
        }),
  };
}

/**
 * A collection made of one registration supplied in memory instead of
 * discovered files: what `e2e explore` runs, whose one test has no file. The
 * virtual file name is what the report and the reporters show for it. With
 * `setups` (from `collectSetups`), the project's files come first, none of
 * them selected, so the setup test producing a session the registration
 * consumes runs as it would for `e2e run`. No positional is involved, so no
 * near miss or unmatched positional can exist.
 */
export function collectInMemory(
  projectRoot: string,
  file: string,
  registration: ModuleRegistration,
  setups?: Collection,
): Collection {
  const collected = collectFromRegistration(projectRoot, path.join(projectRoot, file), registration);
  const files = [...(setups?.files ?? []), collected];
  return {
    files,
    tests: files.flatMap((entry) => entry.tests),
    nearMisses: [],
    unmatchedPositionals: [],
    uncollected: setups?.uncollected ?? [],
  };
}

/**
 * Collects every file the config globs discover for its setup tests alone:
 * no file is selected, so none of its ordinary tests runs, and a file that
 * fails to collect is kept in `uncollected` rather than failing the run, as
 * a file positionals left out is.
 */
export async function collectSetups(config: ResolvedConfig): Promise<Collection> {
  const discovered = discoverFiles(config.projectRoot, config.tests);
  const { files, uncollected } = await collectFiles(config, discovered, () => false, true, new Map(), undefined);
  return { files, tests: files.flatMap((entry) => entry.tests), nearMisses: [], unmatchedPositionals: [], uncollected };
}

/**
 * Runs collection: resolves globs, sorts matched files by code point, imports
 * each module once in the collection realm, and records which files any
 * positional arguments selected. Every discovered file is imported even when
 * positionals name a few, because selection needs the whole picture: the
 * setup test a selected test's session depends on may live in a file no
 * positional named. A collection error in a selected file, or anywhere in an
 * unnarrowed run, fails the run; one in a file positionals left out is kept
 * in `uncollected`, so a half-written file elsewhere in the suite does not
 * stop `e2e run tests/one.e2e.ts`.
 */
export async function collect(
  config: ResolvedConfig,
  positionals: readonly string[] = [],
  graph?: string,
): Promise<Collection> {
  const discovered = discoverFiles(config.projectRoot, config.tests);
  const { files: selectedFiles, unmatched, lines } = selectPositionals(config.projectRoot, discovered, positionals);
  const selected = new Set(selectedFiles);
  const { files, uncollected } = await collectFiles(config, discovered, (file) => selected.has(file), positionals.length > 0, lines, graph);
  return {
    files,
    tests: files.flatMap((file) => file.tests),
    nearMisses: discovered.length === 0 ? findNearMissTestFiles(config.projectRoot, config.tests) : [],
    unmatchedPositionals: unmatched,
    uncollected,
  };
}

/** A `CollectionError` from this module copy or the one a test file's imports loaded. */
function isCollectionError(cause: unknown): cause is Error {
  return isE2EError(cause) && cause.code === 'COLLECTION_ERROR';
}

/**
 * Imports each discovered file once in the collection realm, with the
 * project files it imports evaluated afresh in `graph` when one is named,
 * shared by every file of the run. A collection error in a selected file,
 * or in any file of a run nothing narrowed, throws; one in a file a
 * narrowed run left unselected is kept in `uncollected`.
 */
async function collectFiles(
  config: ResolvedConfig,
  discovered: readonly string[],
  isSelected: (file: string) => boolean,
  narrowed: boolean,
  lines: ReadonlyMap<string, readonly number[]>,
  graph: string | undefined,
): Promise<{ files: CollectedFile[]; uncollected: UncollectedFile[] }> {
  const files: CollectedFile[] = [];
  const uncollected: UncollectedFile[] = [];
  const { redact } = staticSecretLedger(config.allSecrets);
  for (const file of discovered) {
    const absolutePath = path.join(config.projectRoot, file);
    const skippable = narrowed && !isSelected(file);
    let registration: ModuleRegistration;
    try {
      registration = await collectFile(absolutePath, 'collect', redact, graph, config);
    } catch (cause) {
      if (isVersionSkewError(cause)) {
        throw cause instanceof ConfigurationError ? cause : new ConfigurationError(cause.code, cause.message, { cause });
      }
      if (skippable) {
        uncollected.push({ file, reason: isCollectionError(cause) ? cause.message : explainModuleError(cause, absolutePath) });
        continue;
      }
      // A test can be the first file to need the native parser, even after a TypeScript config loaded.
      if (isE2EError(cause) && cause.code === 'TYPESCRIPT_COMPILER_UNAVAILABLE') throw cause;
      // A registration error names the option but not the module it came from.
      if (isCollectionError(cause)) throw new CollectionError(`${declarationSite(cause, config.projectRoot, file)}: ${cause.message}`, { cause });
      throw new CollectionError(
        `failed to collect ${file}: ${explainModuleError(cause, absolutePath)}`,
        { cause },
      );
    }
    try {
      files.push(collectFromRegistration(config.projectRoot, absolutePath, registration, isSelected(file), lines.get(file)));
    } catch (cause) {
      if (!skippable || !isCollectionError(cause)) throw cause;
      uncollected.push({ file, reason: cause.message });
    }
  }
  return { files, uncollected };
}
