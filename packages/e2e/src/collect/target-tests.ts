/**
 * A target's own `tests` globs and `grep` patterns: which collected tests it
 * runs, and what a run says when a selected target pairs with none.
 */

import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { compileGlobList, literalPrefix, matchesGlob } from '@e2e-dev/core/lib/internal/globs';
import { excludingEntry, nearMissPrefixes, targetGlobLists, targetsOfFiles, type Collection, type CollectedTest, type TargetGlobList } from './collect.ts';

/** What of a test's resolved options says whether it can run on a target. */
interface Runnability {
  readonly skipReason: string | undefined;
  readonly platforms: readonly string[] | undefined;
  readonly targets: readonly string[] | undefined;
}

/**
 * The text `--grep`, `--grep-invert`, and a target's `grep` and
 * `grepInvert` match: the describe titles and the test title joined by one
 * space (`checkout pays`). The file is not part of it, positionals select
 * files; nor are tags, `--tag` selects those.
 */
export function grepText(test: Pick<CollectedTest, 'titlePath'>): string {
  return test.titlePath.join(' ');
}

/**
 * The tests `target` runs among `tests`, by id. A test is run when the
 * target's `tests` globs found its file, and, for an ordinary test in a
 * discovered file, its title path matches one of the target's `grep`
 * patterns and none of its `grepInvert` ones. A file with no entry in
 * `targetsOfFile` (the in-memory goal of `e2e explore`) is found by every
 * target and never title-filtered. Setup tests are kept for the sessions
 * their consumers need, and a serial group the target keeps one member of
 * that is `runnable` (not skipped, and on the target's platform) is kept
 * whole, as `--grep` keeps it: its members run in order.
 */
export function testsTargetRuns(
  target: ResolvedTarget,
  tests: readonly CollectedTest[],
  targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>,
  runnable: (test: CollectedTest) => boolean,
): ReadonlySet<string> {
  const kept = new Set<string>();
  const keptGroups = new Set<string>();
  for (const test of tests) {
    if (!takesOwn(target, test, targetsOfFile)) continue;
    kept.add(test.id);
    // Only a member that can run keeps its group, as for --grep: a skipped match does not pull its siblings in.
    if (test.serialId !== undefined && runnable(test)) keptGroups.add(test.serialId);
  }
  for (const test of tests) {
    // A serial group lives in one file, which the target's globs found when they kept a member.
    if (test.serialId !== undefined && keptGroups.has(test.serialId)) kept.add(test.id);
  }
  return kept;
}

/**
 * Whether `target` takes `test` by its own settings, not only as a sibling
 * in a serial group it keeps: its `tests` globs found the file and, for an
 * ordinary test in a discovered file, its `grep` and `grepInvert` keep the
 * title.
 */
export function takesOwn(target: ResolvedTarget, test: CollectedTest, targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  if (targetsOfFile.get(test.file)?.has(target.name) === false) return false;
  return test.kind !== 'test' || !targetsOfFile.has(test.file) || titleKept(target, test);
}

/** Whether a test with these options can run on the target at all: not skipped, and on the target by its `platforms` and `targets`. */
export function runnableOn(target: Pick<ResolvedTarget, 'name' | 'platform'>, options: Runnability): boolean {
  return options.skipReason === undefined && letsOnto(target, options);
}

/** Whether a test's `platforms` and `targets` let it onto the target, which no run of a target they keep it off changes. */
export function letsOnto(target: Pick<ResolvedTarget, 'name' | 'platform'>, options: Runnability): boolean {
  return optionKeepingOff(target, options) === undefined;
}

/**
 * The test option that keeps a test off `target`: `platforms` when the
 * target's platform is not among them, else `targets` when its name is not
 * among them, else undefined. The one place a scoping option is checked, for
 * both selection and the reason a skipped pair reports.
 */
export function optionKeepingOff(
  target: Pick<ResolvedTarget, 'name' | 'platform'>,
  options: Pick<Runnability, 'platforms' | 'targets'>,
): 'platforms' | 'targets' | undefined {
  if (options.platforms !== undefined && !options.platforms.includes(target.platform)) return 'platforms';
  if (options.targets !== undefined && !options.targets.includes(target.name)) return 'targets';
  return undefined;
}

/**
 * Whether a test's title path passes a target's `grep` and `grepInvert`.
 * The patterns are matched through compiled copies, so a frozen RegExp or
 * a global one's `lastIndex` is never touched.
 */
function titleKept(target: Pick<ResolvedTarget, 'grep' | 'grepInvert'>, test: CollectedTest): boolean {
  const text = grepText(test);
  const any = (patterns: readonly RegExp[]): boolean => patterns.some((pattern) => testPattern(pattern.source, pattern.flags, text));
  if (target.grep !== undefined && !any(target.grep)) return false;
  return target.grepInvert === undefined || !any(target.grepInvert);
}

/**
 * Every test and target pair `targets` can run: what `--last-failed` history
 * keeps a collected test's result on. `optionsOf` resolves a test's options,
 * once per test. A test its `platforms` or `targets` keep off a target never
 * runs there. A target the config no longer declares is not among
 * `targets`, so it runs nothing.
 */
export function runsOnPairs(
  targets: readonly ResolvedTarget[],
  collection: Collection,
  optionsOf: (test: CollectedTest) => Runnability,
): readonly { readonly testId: string; readonly target: string }[] {
  const targetsOf = targetsOfFiles(collection);
  const options = new Map(collection.tests.map((test) => [test.id, optionsOf(test)] as const));
  return targets.flatMap((target) =>
    [...testsTargetRuns(target, collection.tests, targetsOf, (test) => runnableOn(target, options.get(test.id)!))]
      .filter((testId) => letsOnto(target, options.get(testId)!))
      .map((testId) => ({ testId, target: target.name })),
  );
}

/**
 * `lastFailed` widened by the members that bring a failed serial sibling onto
 * its target: a member the target's `grep` keeps off runs only beside one the
 * target takes, so rerunning it reruns those members of its group. A sibling
 * that is now skipped, or whose `platforms` or `targets` now keep it off the
 * target, does not run there, so `isSibling` must refuse it, or its stale
 * failure reruns passed members.
 */
export function withSerialBringers(
  lastFailed: ReadonlySet<string>,
  tests: readonly CollectedTest[],
  targets: readonly ResolvedTarget[],
  isSibling: (target: ResolvedTarget, test: CollectedTest) => boolean,
  brings: (target: ResolvedTarget, test: CollectedTest) => boolean,
  optionsByTest: ReadonlyMap<string, { readonly agents: readonly string[] }>,
): ReadonlySet<string> {
  const widened = new Set(lastFailed);
  const groups = new Map<string, CollectedTest[]>();
  for (const test of tests) {
    if (test.serialId === undefined) continue;
    const members = groups.get(test.serialId);
    if (members === undefined) groups.set(test.serialId, [test]);
    else members.push(test);
  }
  for (const target of targets) {
    for (const test of tests) {
      if (test.serialId === undefined || !isSibling(target, test)) continue;
      for (const agent of optionsByTest.get(test.id)!.agents) {
        if (!lastFailed.has(resultId(test.id, target.name, agent))) continue;
        for (const member of groups.get(test.serialId)!) {
          if (brings(target, member)) widened.add(resultId(member.id, target.name, agent));
        }
      }
    }
  }
  return widened;
}

/** At most this many file names are spelled out in a `NO_TESTS` message. */
const MAX_NAMED_FILES = 3;

/** The first few of `files`, and how many more there are. */
export function nameFiles(files: readonly string[]): string {
  const shown = files.slice(0, MAX_NAMED_FILES).join(', ');
  const rest = files.length - MAX_NAMED_FILES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** Explain which globs found no files and suggest a matching file or JavaScript pattern. */
export function describeUnmatchedGlobs(config: ResolvedConfig, lists: readonly TargetGlobList[], nearMisses: readonly string[]): string {
  const quoted = (globs: readonly string[]): string => globs.map((glob) => `"${glob}"`).join(', ');
  // One list is the common case: every target runs the config's globs.
  const globs =
    lists.length === 1
      ? quoted(lists[0]!.tests)
      : lists.map((list) => `${quoted(list.tests)} (target${list.targets.length === 1 ? '' : 's'} ${list.targets.map((name) => `"${name}"`).join(', ')})`).join('; ');
  const where = `no test file matched ${globs} under ${config.projectRoot}`;
  // Where the globs that matched nothing are set: on a target that declares
  // its own (even the config's globs again), or in the config.
  const ownGlobs = config.targets.filter((target) => target.ownTests).map((target) => target.name);
  const onConfig = config.targets.some((target) => !target.ownTests);
  const setting = [
    ...(ownGlobs.length === 0 ? [] : [`tests on target${ownGlobs.length === 1 ? '' : 's'} ${ownGlobs.map((name) => `"${name}"`).join(', ')}`]),
    ...(onConfig ? ['tests in the config'] : []),
  ].join(' and ');
  const javascript = ['.e2e.js', '.e2e.mjs'].find((suffix) => nearMisses.length > 0 && nearMisses.every((file) => file.endsWith(suffix)));
  if (javascript !== undefined) {
    // Each list keeps its own directories, so targets on different globs are not all pointed at one.
    const swapped = lists.map((list) => javascriptGlobs(list.tests, nearMisses, javascript));
    const suggestion =
      lists.length === 1
        ? `${setting} to ${swapped[0]!.length === 1 ? 'a glob' : 'globs'} such as ${quoted(swapped[0]!)}`
        : `the tests globs to ones such as ${swapped.map((list, index) => `${quoted(list)} (target${lists[index]!.targets.length === 1 ? '' : 's'} ${lists[index]!.targets.map((name) => `"${name}"`).join(', ')})`).join('; ')}`;
    return `${where}; found ${nameFiles(nearMisses)}, which the pattern does not match: set ${suggestion}`;
  }
  if (nearMisses.length > 0) {
    return `${where}; found ${nameFiles(nearMisses)}, which the pattern does not match: rename to *.e2e.ts, or set ${setting} to a glob that matches`;
  }
  const example = exampleTestFile(lists.map((list) => list.tests));
  return `${where}; create a test file ${example === undefined ? 'that matches' : `such as ${example}`}, or set ${setting}`;
}

/**
 * The globs to suggest for one `tests` list when every near miss ends in
 * `suffix`: the list with its `.e2e.ts` endings swapped for `suffix` when that
 * selects each near miss this list's scan found, else `<dir>/**\/*<suffix>`
 * for each directory the scan read, which selects them all. Either list keeps
 * the `!` entries as written, so it takes in no file they leave out.
 */
function javascriptGlobs(tests: readonly string[], nearMisses: readonly string[], suffix: string): string[] {
  const selecting = (globs: readonly string[]): ((file: string) => boolean) => {
    const { include, exclude } = compileGlobList(globs);
    return (file) => include.some((glob) => matchesGlob(glob, file)) && !exclude.some((glob) => matchesGlob(glob, file));
  };
  const scanned = [...nearMissPrefixes(tests).map((prefix) => `${prefix === '' ? '' : `${prefix}/`}**/*${suffix}`), ...tests.filter((glob) => glob.startsWith('!'))];
  // `nearMisses` holds every list's; a file this list's `!` entries leave out is another list's.
  const own = nearMisses.filter(selecting(scanned));
  const swapped = tests.map((glob) => (glob.startsWith('!') ? glob : glob.endsWith('.e2e.ts') ? `${glob.slice(0, -'.e2e.ts'.length)}${suffix}` : undefined));
  if (!swapped.every((glob) => glob !== undefined)) return scanned;
  return own.every(selecting(swapped)) ? swapped : scanned;
}

/**
 * A test file the `NO_TESTS` hint can tell the user to create, one that the
 * lists' globs select: the file a glob with no wildcard names, else
 * `example.e2e.ts` in a directory the globs read. Undefined when neither fits.
 */
function exampleTestFile(lists: readonly (readonly string[])[]): string | undefined {
  for (const tests of lists) {
    const { include, exclude } = compileGlobList(tests);
    const selects = (file: string): boolean => include.some((glob) => matchesGlob(glob, file)) && !exclude.some((glob) => matchesGlob(glob, file));
    const named = include.find((glob) => literalPrefix(glob).length === glob.segments.length);
    const candidates = [...(named === undefined ? [] : [literalPrefix(named).join('/')]), ...nearMissPrefixes(tests).map((prefix) => `${prefix === '' ? '' : `${prefix}/`}example.e2e.ts`)];
    const file = candidates.find(selects);
    if (file !== undefined) return file;
  }
  return undefined;
}

/**
 * Why no selected file runs on the selected targets, when that is why: each
 * selected file is found only by other targets' `tests` globs. Names the
 * target that runs each file, and the `!` entry that leaves it out of a
 * selected target's globs when one does. Undefined when a selected file
 * pairs with a selected target, or nothing is selected.
 */
export function describeOffTarget(collection: Collection, projectRoot: string, targets: readonly ResolvedTarget[]): string | undefined {
  const selected = collection.files.filter((file) => file.selected);
  const onTarget = (file: Collection['files'][number]): boolean => file.targets === undefined || targets.some((target) => file.targets!.has(target.name));
  if (selected.length === 0 || selected.some(onTarget)) return undefined;
  const names = targets.map((target) => `"${target.name}"`).join(', ');
  const which = `target${targets.length === 1 ? '' : 's'} ${names}`;
  if (collection.narrowed !== true) {
    const globs = targetGlobLists(targets).map((list) => list.tests.map((glob) => JSON.stringify(glob)).join(', ')).join('; ');
    // A target on the config's globs has two places to fix: its own tests, or the config's.
    const inherit = targets.filter((target) => !target.ownTests).map((target) => `"${target.name}"`);
    const config = inherit.length === 0 ? '' : `, or change tests in the config, which target${inherit.length === 1 ? '' : 's'} ${inherit.join(', ')} run${inherit.length === 1 ? 's' : ''}`;
    return `${which} run${targets.length === 1 ? 's' : ''} no test file: ${globs} match${targets.length === 1 ? 'es' : ''} none of the files the other targets run; set tests on ${which}${config}`;
  }
  const explained = selected.map((file) => {
    const runners = [...(file.targets ?? [])].map((name) => `"${name}"`).join(', ');
    const entry = targetGlobLists(targets)
      .map((list) => excludingEntry(projectRoot, list.tests, file.file))
      .find((found) => found !== undefined);
    return `${file.file} (run by target${file.targets?.size === 1 ? '' : 's'} ${runners}${entry === undefined ? '' : `; excluded by the tests entry ${JSON.stringify(entry)}`})`;
  });
  return `${nameFiles(explained)} ${selected.length === 1 ? 'is' : 'are'} not in the tests globs of ${which}; run it on the target that runs it, or add it to the tests of ${which}`;
}

/**
 * Why no selected test runs on the selected targets when their files do:
 * the files the targets run register no ordinary test, or the targets'
 * `grep` and `grepInvert` keep every one of them off. `takes` is what
 * selection asked: whether a target takes a test by its own settings.
 * Names only the targets whose globs found a selected file. Undefined when
 * a selected test pairs with a selected target.
 */
export function describeTargetTests(
  collection: Collection,
  targets: readonly ResolvedTarget[],
  takes: (target: ResolvedTarget, test: CollectedTest) => boolean,
): string | undefined {
  const runsFile = (target: ResolvedTarget, file: Collection['files'][number]): boolean => file.targets === undefined || file.targets.has(target.name);
  const files = collection.files.filter((file) => file.selected && targets.some((target) => runsFile(target, file)));
  if (files.length === 0) return undefined;
  if (files.every((file) => file.tests.length === 0)) {
    return `${nameFiles(files.map((file) => file.file))} registered no tests; import { test } from 'e2e' (or from the engine package) and call test() at the top level of the module`;
  }
  // Setup tests alone, and a test a file:line positional left out, are told by the summary below.
  const tests = files.flatMap((file) => file.tests).filter((test) => test.kind === 'test' && test.selected);
  if (tests.length === 0) return undefined;
  if (tests.some((test) => targets.some((target) => takes(target, test)))) return undefined;
  // A target whose files hold only setups or skipped lines left no title out.
  const testFiles = new Set(tests.map((test) => test.file));
  const blamed = targets.filter((target) => files.some((file) => testFiles.has(file.file) && runsFile(target, file)));
  const which = `target${blamed.length === 1 ? '' : 's'} ${blamed.map((target) => `"${target.name}"`).join(', ')}`;
  const patterns = blamed.map((target) => `${titlePatternsOf(target)} (target "${target.name}")`).join('; ');
  return `${which} pair${blamed.length === 1 ? 's' : ''} with none of the selected tests: ${patterns} leave${blamed.length === 1 ? 's' : ''} none of their titles; change the target's grep or grepInvert`;
}

/** A target's title patterns as a message names them: `grep /a/, grepInvert /b/`, or `no grep` when it sets none. */
function titlePatternsOf(target: Pick<ResolvedTarget, 'grep' | 'grepInvert'>): string {
  const parts = [
    ...(target.grep === undefined ? [] : [`grep ${target.grep.map(String).join(', ')}`]),
    ...(target.grepInvert === undefined ? [] : [`grepInvert ${target.grepInvert.map(String).join(', ')}`]),
  ];
  return parts.length === 0 ? 'no grep' : parts.join(', ');
}

/**
 * One notice per selected target that pairs with no collected test: its own
 * `tests` globs found none of the files, which a mistyped glob does too, the
 * files they found register none, or its `grep` keeps every test off it. The run goes on with the other
 * targets. A glob is config text, so the caller redacts the message.
 */
export function emptyTargetNotices(selection: {
  readonly perTarget: readonly { readonly target: ResolvedTarget; readonly pairs: readonly { readonly test: Pick<CollectedTest, 'kind'> }[] }[];
}): string[] {
  return selection.perTarget
    // Only a target with its own tests or grep can pair with nothing while the config's globs find tests;
    // a setup test is no test of its own, so a target whose globs find only setup files runs none.
    .filter(({ target }) => target.ownTests || target.grep !== undefined || target.grepInvert !== undefined)
    .filter(({ pairs }) => !pairs.some((pair) => pair.test.kind === 'test'))
    .map(({ target }) => {
      const grep = target.grep === undefined && target.grepInvert === undefined ? '' : ` and ${titlePatternsOf(target)}`;
      return `target "${target.name}" runs no test: its tests globs (${target.tests.map((glob) => JSON.stringify(glob)).join(', ')})${grep} pair with none of the collected tests`;
    });
}
