/** Option resolution and test-target selection. */

import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { ConfigurationError, CollectionError, recordedText, truncateUtf8 } from '@e2e-dev/core/lib/internal/errors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { expectedFailureOption } from '@e2e-dev/core/lib/internal/expected-failure';
import { didYouMean, suggestionNote } from '@e2e-dev/core/lib/internal/suggest';
import { sameTests } from '@e2e-dev/core/lib/config/targets';
import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { attemptKeep, attemptVideo, pairRecording, type AttemptRecordings } from '@e2e-dev/core/lib/internal/recording-modes';
import type { RecordingMode } from '@e2e-dev/core/lib/types';
import type { TestOptions } from '../types/test.ts';
import { excludingEntry, targetGlobLists, targetsOfFiles, type Collection, type CollectedTest, type UncollectedFile } from './collect.ts';
import { assertFixtureUse } from './fixture-use.ts';
import { describeOffTarget, describeTargetTests, exampleTestFile, grepText, javascriptGlobs, letsOnto, nameFiles, optionKeepingOff, runnableOn, takesOwn, testsTargetRuns, withSerialBringers } from './target-tests.ts';
import { groupChain, type ModuleRegistration } from './registry.ts';
import { isOffTarget, type SkipInfo } from '@e2e-dev/core/lib/run/records';

export interface ResolvedTestOptions {
  readonly timeout: number;
  readonly retries: number;
  readonly platforms: readonly string[] | undefined;
  /** The config's targets the test names (its or a group's `targets` option); undefined runs it on every target. */
  readonly targets: readonly string[] | undefined;
  readonly session: string | undefined;
  /** The saved sessions the test starts more contexts from (`context.create({ session })`), innermost layer's list; `[]` when it names none. */
  readonly sessions: readonly string[];
  readonly agentContext: string | undefined;
  /**
   * The configured agents the test runs as, one pair (and one result) each,
   * in order: its pin narrowed to the names `--agent` also names, the whole
   * pin when the flag names none of them, or the run's agents when it has no
   * pin. Never empty; a setup test has exactly one.
   */
  readonly agents: readonly string[];
  readonly skipReason: string | undefined;
  /** Why the test is expected to fail (its or a group's `fail` option), or undefined when it is not. */
  readonly expectedFailure: string | undefined;
  readonly serial: boolean;
  /**
   * The test's own `trace`, innermost layer first; undefined leaves it to
   * the target (`pairRecording`). A serial group records one trace per group
   * attempt, so its members share the group's value.
   */
  readonly trace: RecordingMode | undefined;
  /** The test's own `video`, on the same terms as `trace`. */
  readonly video: RecordingMode | undefined;
}

export interface TestTargetPair {
  readonly test: CollectedTest;
  readonly target: ResolvedTarget;
  /** The configured agent this pair runs as: one of `options.agents`. */
  readonly agent: string;
  /**
   * Which run of the test this is under `--repeat-each`: 0 for the one every
   * run has, then 1 through `n - 1`. Part of the pair's identity with the
   * test, the target, and the agent.
   */
  readonly repeat: number;
  readonly options: ResolvedTestOptions;
  /** run: execute; skip: report skipped; filtered: report as unselected. */
  readonly disposition: 'run' | 'skip' | 'filtered';
  readonly skip: SkipInfo | undefined;
}

/** All pairs for one selected target, in report order. */
export interface TargetSelection {
  readonly target: ResolvedTarget;
  readonly pairs: readonly TestTargetPair[];
}

export interface Selection {
  /** Every pair across all selected targets, in report order. */
  readonly pairs: readonly TestTargetPair[];
  /** Selected targets with their pairs, in config order. */
  readonly perTarget: readonly TargetSelection[];
}

/** Why a test filter left a test out: the filter's name and its reason. */
export interface TestExclusion {
  readonly filter: string;
  readonly reason: string;
}

/** How several `--tag` values combine: a test carries any of them, or every one. */
export type TagMode = 'any' | 'all';

/** One shard of a run split `total` ways, `index` counted from 1 (`--shard 2/3`). */
export interface Shard {
  readonly index: number;
  readonly total: number;
}

export interface SelectionFilters {
  readonly tags?: readonly string[];
  readonly tagMode?: TagMode;
  /** Tags that leave a test out whatever else selects it (`--exclude-tag`). */
  readonly excludeTags?: readonly string[];
  /** Patterns a test's title must match, any of them (`--grep`); see `grepText`. */
  readonly grep?: readonly RegExp[];
  /** Patterns that leave a test out when its title matches any of them (`--grep-invert`). */
  readonly grepInvert?: readonly RegExp[];
  /**
   * The result ids (`resultId(testId, target, agent)`) of the tests the
   * previous run did not pass (`--last-failed`): only those run, and the
   * consumers of a setup among them. Empty means nothing failed, so nothing
   * is selected.
   */
  readonly lastFailed?: ReadonlySet<string>;
  /** The one shard of the selection to run, cut once every flag applied and before the test filters (`--shard`). */
  readonly shard?: Shard;
  /**
   * Tests the `filters` left out, by test id. Only the pairs the shard
   * would run are left out, and a serial group with a kept member stays
   * whole.
   */
  readonly excluded?: ReadonlyMap<string, TestExclusion>;
  readonly targetIds?: readonly string[];
}

/**
 * The reasons a `filtered` pair carries. `classifyPair` writes them and
 * `describeNoTests` reads them back, so they are shared constants; the
 * strings also reach the report on unselected results, which is why they
 * are prose rather than codes.
 */
const FILTERED_REASON = {
  file: 'file not selected by a positional argument',
  line: 'not declared at a line a positional named',
  focus: 'not focused by .only',
  tags: 'tag filter did not match',
  excludedTag: 'carries an excluded tag',
  grep: 'title does not match --grep',
  grepInvert: 'title matches --grep-invert',
  lastFailed: 'did not fail in the last run',
  shard: 'outside the shard',
} as const;

/** Resolves effective options: test > nearest group > outer groups > config > default. */
export function resolveOptions(test: CollectedTest, config: ResolvedConfig): ResolvedTestOptions {
  const chain = groupChain(test.group);
  const layers = [...chain.map((group) => group.options), test.options];

  let timeout = config.timeout;
  let retries = config.retries;
  let platforms: readonly string[] | undefined;
  let targets: readonly string[] | undefined;
  let session: string | undefined;
  let sessions: readonly string[] = [];
  let pin: readonly string[] | undefined;
  let skipReason: string | undefined;
  let fail: TestOptions['fail'];
  let trace: TestOptions['trace'];
  let video: TestOptions['video'];
  const agentContextParts: string[] = [];

  for (const layer of layers) {
    if (layer.timeout !== undefined) timeout = layer.timeout;
    if (layer.retries !== undefined) retries = layer.retries;
    if (layer.trace !== undefined) trace = layer.trace;
    if (layer.video !== undefined) video = layer.video;
    if (layer.platforms !== undefined) platforms = layer.platforms;
    if (layer.targets !== undefined) targets = layer.targets;
    if (layer.session !== undefined) session = layer.session;
    if (layer.sessions !== undefined) sessions = layer.sessions;
    if (layer.agent !== undefined) pin = typeof layer.agent === 'string' ? [layer.agent] : layer.agent;
    if (layer.agentContext !== undefined) agentContextParts.push(layer.agentContext);
    if (layer.skip !== undefined && layer.skip !== false) {
      skipReason = typeof layer.skip === 'string' ? layer.skip : 'skipped';
    }
    // A mark without a reason (`true` or a blank string) keeps an outer layer's reason.
    if (typeof layer.fail === 'string' && layer.fail.trim() !== '') fail = layer.fail;
    else if (expectedFailureOption(layer.fail) !== undefined && fail === undefined) fail = true;
  }

  // Retries and recordings belong to the serial unit: one retry loop and one
  // shared session, so one trace and one video, per group attempt.
  const serialRoot = test.serialRoot;
  if (serialRoot !== undefined) {
    let serialRetries = config.retries;
    let serialTrace: TestOptions['trace'];
    let serialVideo: TestOptions['video'];
    for (const group of chain) {
      if (group.options.retries !== undefined) serialRetries = group.options.retries;
      if (group.options.trace !== undefined) serialTrace = group.options.trace;
      if (group.options.video !== undefined) serialVideo = group.options.video;
      if (group === serialRoot) break;
    }
    retries = serialRetries;
    trace = serialTrace;
    video = serialVideo;
  }

  // A pin names configured agents, or the test never runs: the error lands
  // at selection, before any process starts, like every other config fact.
  for (const name of pin ?? []) {
    if (config.agents.has(name)) continue;
    throw new CollectionError(
      `test "${test.titlePath.join(' > ')}" in ${test.file} names agent "${name}", which agents does not define; configured: ${[...config.agents.keys()].join(', ')}${didYouMean(name, [...config.agents.keys()])}`,
    );
  }

  // Checked against every target the config declares, not the ones `--target`
  // kept: a test scoped to a target this run left out is valid, and unselected.
  const targetNames = config.targets.map((target) => target.name);
  for (const name of targets ?? []) {
    if (targetNames.includes(name)) continue;
    throw new CollectionError(
      `test "${test.titlePath.join(' > ')}" in ${test.file} names target "${name}", which targets does not define; configured: ${targetNames.join(', ')}${didYouMean(name, targetNames)}`,
    );
  }

  return {
    timeout,
    retries,
    platforms,
    targets,
    session,
    sessions,
    agents: effectiveAgents(test, pin, config.agentNames),
    agentContext: agentContextParts.length === 0 ? undefined : agentContextParts.join('\n'),
    skipReason: skipReason === undefined ? undefined : recordedText(skipReason, staticSecretLedger(config.allSecrets).redact, 8192),
    expectedFailure: expectedFailureOption(fail),
    serial: serialRoot !== undefined,
    trace,
    video,
  };
}

/** Every saved session a test starts a context from: its own (`session`), then the ones it makes more contexts from (`sessions`), each once. */
export function consumedSessions(options: Pick<ResolvedTestOptions, 'session' | 'sessions'>): readonly string[] {
  return [...new Set([...(options.session === undefined ? [] : [options.session]), ...options.sessions])];
}

/** Whether a test of the registration consumes a session a setup test produces, by its own options or the ones a group around it gives it. */
export function consumesSession(registration: Pick<ModuleRegistration, 'tests'>): boolean {
  return registration.tests.some((test) => {
    const layers = [...groupChain(test.group).map((group) => group.options), test.options];
    // The nearest layer that sets an option wins, as `resolveOptions` resolves it.
    const session = layers.findLast((layer) => layer.session !== undefined)?.session;
    const sessions = layers.findLast((layer) => layer.sessions !== undefined)?.sessions ?? [];
    return session !== undefined || sessions.length > 0;
  });
}

/** What an attempt of a pair at `attemptIndex` captures: one keep decision for the trace and the video alike. */
export function pairRecordings(pair: Pick<TestTargetPair, 'options' | 'target'>, attemptIndex: number): AttemptRecordings {
  return {
    trace: attemptKeep(pairRecording(pair, 'trace').mode, attemptIndex),
    video: attemptVideo(pairRecording(pair, 'video'), attemptIndex),
  };
}

/**
 * The agents one test runs as. `--agent` selects among what a pin allows
 * and never adds to it: a pin naming none of the run's agents stands whole,
 * which is the old "a pin is never overridden" rule with a pin of one. A
 * setup test produces its sessions once per target, so it runs as one agent:
 * its pin, else the first the run names.
 */
function effectiveAgents(
  test: CollectedTest,
  pin: readonly string[] | undefined,
  runAgents: readonly string[],
): readonly string[] {
  if (test.kind === 'setup') return [pin?.[0] ?? runAgents[0]!];
  if (pin === undefined) return runAgents;
  const narrowed = pin.filter((name) => runAgents.includes(name));
  return narrowed.length === 0 ? pin : narrowed;
}

/**
 * A serial group runs as one unit per agent, so every member must run as
 * the same agents; a member pinned elsewhere would leave its variant of the
 * flow with a hole. The fix is the pin on the serial describe, with a call's
 * own `agent` option for a step under another brain.
 */
function assertSerialAgentsAgree(
  tests: readonly CollectedTest[],
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
): void {
  const agentsByGroup = new Map<string, readonly string[]>();
  for (const test of tests) {
    if (test.serialId === undefined) continue;
    const agents = optionsByTest.get(test.id)!.agents;
    const groupAgents = agentsByGroup.get(test.serialId);
    if (groupAgents === undefined) {
      agentsByGroup.set(test.serialId, agents);
      continue;
    }
    if (groupAgents.length === agents.length && groupAgents.every((name, i) => name === agents[i])) continue;
    throw new CollectionError(
      `serial group "${test.serialRoot?.title ?? test.serialId}" in ${test.file} runs as agents [${groupAgents.join(', ')}] but its member "${test.title}" pins [${agents.join(', ')}]; pin the agent on the serial describe and name another per call with { agent }`,
    );
  }
}

/** Whether a test's declared tags satisfy the filter: any of the filter's tags, or every one under `all`. */
function matchesTags(declared: readonly string[], tags: readonly string[] | undefined, tagMode: TagMode): boolean {
  if (tags === undefined || tags.length === 0) return true;
  const has = (tag: string): boolean => declared.includes(tag);
  return tagMode === 'all' ? tags.every(has) : tags.some(has);
}

/** Whether any of the patterns matches the text; none given matches nothing, so callers guard for the filter being absent. */
function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  // A global or sticky pattern remembers where its last match ended; every test is matched from the start.
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/** The pattern-shaped filters, present only when they hold at least one pattern. */
function patternFilters(filters: SelectionFilters): { grep: readonly RegExp[] | undefined; grepInvert: readonly RegExp[] | undefined } {
  const present = (patterns: readonly RegExp[] | undefined): readonly RegExp[] | undefined =>
    patterns !== undefined && patterns.length > 0 ? patterns : undefined;
  return { grep: present(filters.grep), grepInvert: present(filters.grepInvert) };
}

/** Validates target IDs and selects targets once each, in config order. */
export function selectTargets(
  targets: readonly ResolvedTarget[],
  targetIds: readonly string[] | undefined,
): readonly ResolvedTarget[] {
  if (targetIds === undefined || targetIds.length === 0) return targets;
  const names = targets.map((target) => target.name);
  const known = new Set(names);
  for (const id of targetIds) {
    if (!known.has(id)) {
      throw new ConfigurationError(
        'UNKNOWN_TARGET',
        `unknown target ID "${id}"; the config declares ${names.map((name) => `"${name}"`).join(', ')}${didYouMean(id, names)}`,
      );
    }
  }
  const selected = new Set(targetIds);
  return targets.filter((target) => selected.has(target.name));
}

/**
 * Expands the collection into test-target pairs and applies focus, tag,
 * platform, target, session, and serial-closure rules, then checks the
 * fixtures each pair that runs names against its target.
 */
export function select(
  collection: Collection,
  config: ResolvedConfig,
  filters: SelectionFilters = {},
  flags: { passWithNoTests?: boolean; noTestsHint?: string } = {},
): Selection {
  const tagMode = filters.tagMode ?? 'any';
  const targets = selectTargets(config.targets, filters.targetIds);

  // Focus is decided among the tests positionals selected that a selected
  // target runs: a `.only` left in a file the run did not name, or on a test
  // only another target runs (its globs, grep, `targets`, or `platforms`),
  // neither runs nor silences the rest.
  const targetsOfFile = targetsOfFiles(collection);
  const optionsByTest = new Map<string, ResolvedTestOptions>();
  for (const test of collection.tests) {
    optionsByTest.set(test.id, resolveOptions(test, config));
  }
  const runsOn = new Map(
    targets.map((target) => [target.name, testsTargetRuns(target, collection.tests, targetsOfFile, (test) => runnableOn(target, optionsByTest.get(test.id)!))] as const),
  );
  const takenBySelected = (test: CollectedTest): boolean =>
    targets.some((target) => takesOwn(target, test, targetsOfFile) && letsOnto(target, optionsByTest.get(test.id)!));
  const focused = focusedTests(collection.tests, (test) => test.selected && takenBySelected(test));
  if (focused.size > 0 && config.ci) {
    throw new ConfigurationError(
      'ONLY_IN_CI',
      `.only is rejected in CI: ${[...focused].map((test) => test.id).join(', ')}`,
    );
  }

  const selectedFiles = new Set(collection.files.filter((file) => file.selected).map((file) => file.file));

  assertSerialAgentsAgree(collection.tests, optionsByTest);
  const sessionProducers = collectSessionProducers(collection.tests);
  const pairFilters =
    filters.lastFailed === undefined
      ? filters
      : {
          ...filters,
          lastFailed: withSerialBringers(
            withSetupConsumers(filters.lastFailed, collection.tests, targets, optionsByTest, sessionProducers),
            collection.tests,
            targets,
            (target, test) => runsOn.get(target.name)!.has(test.id) && !takesOwn(target, test, targetsOfFile) && runnableOn(target, optionsByTest.get(test.id)!),
            (target, test) => takesOwn(target, test, targetsOfFile) && runnableOn(target, optionsByTest.get(test.id)!),
            optionsByTest,
          ),
        };

  // One pair per target, test, and agent the test runs as, in that order,
  // so a persona sweep reports its variants side by side. A test whose file
  // the target's `tests` globs did not find, or whose title its `grep` or
  // `grepInvert` keeps off it, has no pair on it.
  const pairs: TestTargetPair[] = [];
  // A serial sibling only the group brings onto a target never selects the group itself: like one
  // --grep leaves out, it runs when a member the target takes runs, and has no pair otherwise.
  const siblingsOnly = new Set<string>();
  for (const target of targets) {
    for (const test of collection.tests) {
      if (!runsOn.get(target.name)!.has(test.id)) continue;
      const options = optionsByTest.get(test.id)!;
      const own = takesOwn(target, test, targetsOfFile);
      for (const agent of options.agents) {
        const pair = classifyPair(test, target, agent, options, focused, selectedFiles, pairFilters, tagMode);
        if (own) {
          pairs.push(pair);
          continue;
        }
        siblingsOnly.add(pairKey(pair));
        pairs.push(pair.disposition === 'run' ? { ...pair, disposition: 'filtered', skip: { cause: 'filtered', reason: FILTERED_REASON.grep } } : pair);
      }
    }
  }

  const withClosure = applySerialClosure(pairs);
  const withShard = filters.shard === undefined ? withClosure : applyShard(withClosure, filters.shard);
  // The test filters judged the pairs this shard runs, serial groups already
  // whole, so what they left out is taken from those, and a group with a
  // kept member comes back whole. The shard is cut before they decide, so
  // shard machines agree on the cut whatever a filter answers.
  const withExclusions =
    filters.excluded === undefined ? withShard : applySerialClosure(applyExclusions(withShard, filters.excluded));
  const withSiblings = applySessionSelection(withExclusions, sessionProducers, collection.uncollected);
  // Read before the shard cut, so every shard keeps or drops the same siblings and their reports merge.
  const runningUnits = new Set(withClosure.filter((pair) => pair.disposition === 'run' && pair.test.serialId !== undefined).map(serialUnitKey));
  const withSessions = withSiblings.filter((pair) => !siblingsOnly.has(pairKey(pair)) || runningUnits.has(serialUnitKey(pair)));
  assertFixtureUse(withSessions, collection, config.projectRoot);

  const runnableOrdinary = withSessions.filter(
    (pair) => pair.disposition === 'run' && pair.test.kind === 'test',
  );
  if (runnableOrdinary.length === 0 && flags.passWithNoTests !== true) {
    throw new ConfigurationError(
      'NO_TESTS',
      `${describeNoTests(collection, config, targets, filters, withSessions, (target, test) => runsOn.get(target.name)!.has(test.id) && takesOwn(target, test, targetsOfFile))}; ${flags.noTestsHint ?? 'pass --pass-with-no-tests to allow this'}`,
    );
  }

  return {
    pairs: withSessions,
    perTarget: targets.map((target) => ({
      target,
      pairs: withSessions.filter((pair) => pair.target.name === target.name),
    })),
  };
}

/**
 * The selection with every runnable ordinary pair run `times` times: the
 * pair itself, then a copy per further repeat right after it, so a test's
 * runs are adjacent in report order. Setup tests run once whatever the
 * count, and a filtered or skipped pair is reported once.
 */
export function repeatEach(selection: Selection, times: number): Selection {
  if (times <= 1) return selection;
  const expand = (pairs: readonly TestTargetPair[]): TestTargetPair[] =>
    pairs.flatMap((pair) => {
      if (pair.disposition !== 'run' || pair.test.kind !== 'test') return [pair];
      return Array.from({ length: times }, (_, repeat) => ({ ...pair, repeat }));
    });
  return {
    pairs: expand(selection.pairs),
    perTarget: selection.perTarget.map(({ target, pairs }) => ({ target, pairs: expand(pairs) })),
  };
}

/**
 * Why nothing is runnable, told from the most upstream cause: a `!` entry
 * excluding the file a positional names, the globs matched no file (naming
 * look-alike files when there are any), a positional
 * selected none, the files registered no tests, or every collected test was
 * filtered or skipped. Each ends where the author's next edit goes.
 */
function describeNoTests(
  collection: Collection,
  config: ResolvedConfig,
  targets: readonly ResolvedTarget[],
  filters: SelectionFilters,
  pairs: readonly TestTargetPair[],
  takes: (target: ResolvedTarget, test: CollectedTest) => boolean,
): string {
  const { files, nearMisses, unmatchedPositionals, tests } = collection;
  const discovered = files.map((file) => file.file);
  // Discovery walks every target's globs, whichever targets the run selects.
  const lists = targetGlobLists(config.targets);
  const configGlobs = lists.length === 1 && sameTests(lists[0]!.tests, config.tests) ? 'the config globs' : "the targets' tests globs";
  const exclusions = new Map(
    unmatchedPositionals.map((positional) => [
      positional,
      lists.map((list) => excludingEntry(config.projectRoot, list.tests, positional)).find((entry) => entry !== undefined),
    ]),
  );
  const excludedNote = (positional: string): string => {
    const entry = exclusions.get(positional);
    return entry === undefined ? '' : ` (excluded by the tests entry ${JSON.stringify(entry)})`;
  };
  const excluded = unmatchedPositionals.filter((positional) => exclusions.get(positional) !== undefined);
  if (discovered.length === 0 && excluded.length > 0) {
    return `no test file matched ${excluded.map((positional) => `${positional}${excludedNote(positional)}`).join(', ')}; ${configGlobs} discovered no file`;
  }
  if (discovered.length === 0) {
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
  if (!files.some((file) => file.selected) && unmatchedPositionals.length > 0) {
    // A positional may be a whole path or just a file name, so a near miss is looked for as either.
    const baseNames = discovered.map((file) => file.slice(file.lastIndexOf('/') + 1));
    const named = unmatchedPositionals
      .map((positional) => `${positional}${excludedNote(positional) || suggestionNote(positional, discovered) || suggestionNote(positional, baseNames)}`)
      .join(', ');
    return `no test file matched ${named}; ${configGlobs} discovered ${nameFiles(discovered)}`;
  }
  const offTarget = describeOffTarget(collection, config.projectRoot, targets) ?? describeTargetTests(collection, targets, takes);
  if (offTarget !== undefined) return offTarget;
  if (tests.length === 0) {
    const named = nameFiles(discovered);
    return `${named} registered no tests; import { test } from 'e2e' (or from the engine package) and call test() at the top level of the module`;
  }
  const reasons = new Map<string, Set<string>>();
  const count = (reason: string, test: CollectedTest): void => {
    const ids = reasons.get(reason) ?? new Set<string>();
    ids.add(test.id);
    reasons.set(reason, ids);
  };
  // Told once for the run, against every tag the suite declares, and applied
  // only to the pairs the tag filter itself left out: a test a positional or
  // a `.only` excluded is not a tag mismatch.
  const declaredTags = [...new Set(pairs.flatMap((pair) => pair.test.tags))];
  const tagFilter =
    filters.tags === undefined || filters.tags.length === 0
      ? undefined
      : describeTagFilter(filters.tags, filters.tagMode ?? 'any', declaredTags);
  const { grep, grepInvert } = patternFilters(filters);
  const filterNames = new Map<string, string | undefined>([
    [FILTERED_REASON.line, describeLines(collection)],
    [FILTERED_REASON.tags, tagFilter],
    [FILTERED_REASON.excludedTag, filters.excludeTags === undefined ? undefined : `carry one of the excluded tags ${nameTags(filters.excludeTags, declaredTags)}`],
    [FILTERED_REASON.grep, grep === undefined ? undefined : `have titles matching none of ${grep.join(', ')}`],
    [FILTERED_REASON.grepInvert, grepInvert === undefined ? undefined : `have titles matching ${grepInvert.join(', ')}`],
    [
      FILTERED_REASON.lastFailed,
      filters.lastFailed === undefined ? undefined : `${FILTERED_REASON.lastFailed}${filters.lastFailed.size === 0 ? ', which had no failures' : ''}`,
    ],
    [FILTERED_REASON.shard, filters.shard === undefined ? undefined : describeShard(filters.shard, pairs)],
  ]);
  for (const pair of pairs) {
    if (pair.disposition === 'run' && pair.test.kind === 'test') continue;
    if (pair.test.kind === 'setup') {
      count('setup tests, which run only for the sessions selected tests need', pair.test);
      continue;
    }
    switch (pair.skip?.cause) {
      case 'explicit':
        count('skipped explicitly', pair.test);
        break;
      case 'fixme':
        count('marked fixme', pair.test);
        break;
      case 'todo':
        count('marked todo', pair.test);
        break;
      case 'platform-unavailable':
        count(`declare platforms other than ${pair.target.platform}`, pair.test);
        break;
      case 'target-unavailable':
        count(`declare targets other than ${pair.target.name}`, pair.test);
        break;
      case 'filtered':
        count(filterNames.get(pair.skip.reason) ?? pair.skip.reason, pair.test);
        break;
      default:
        count('unselected', pair.test);
    }
  }
  // A test no selected target runs has no pair to count above: say which setting of the targets leaves it out.
  const paired = new Set(pairs.map((pair) => pair.test.id));
  const which = `target${targets.length === 1 ? '' : 's'} ${targets.map((target) => `"${target.name}"`).join(', ')}`;
  const targetsOfFile = targetsOfFiles(collection);
  for (const test of tests) {
    if (paired.has(test.id)) continue;
    const onFile = targets.some((target) => targetsOfFile.get(test.file)?.has(target.name) !== false);
    count(onFile ? `left out by the grep or grepInvert of ${which}` : `in files outside the tests globs of ${which}`, test);
  }
  const summary = [...reasons].map(([reason, ids]) => `${ids.size} ${reason}`).join(', ');
  return `${tests.length} tests were collected but none is runnable: ${summary}`;
}

/**
 * The shard that left nothing runnable, with what it was cut from: `fall
 * outside shard 4/4 (3 tests split across 4 shards)`.
 */
function describeShard(shard: Shard, pairs: readonly TestTargetPair[]): string {
  // Told after the cut, so the items are the running pairs and the ones the shard itself left out.
  const items = shardItems(pairs, (pair) => pair.disposition === 'run' || (pair.skip?.cause === 'filtered' && pair.skip.otherShard === true)).length;
  return `fall outside shard ${shard.index}/${shard.total} (${items} ${items === 1 ? 'test' : 'tests'} split across ${shard.total} shards)`;
}

/**
 * The `file:line` positionals that named no test, each with the lines its
 * file declares tests at, so the next edit is a line number away:
 * `tests/a.e2e.ts:9 names no test (declared at lines 3, 7)`. Undefined when
 * every named line found its test.
 */
function describeLines(collection: Collection): string | undefined {
  const missed = collection.files.flatMap((file) => {
    if (file.lines === undefined) return [];
    const declared = file.declaredLines ?? [];
    const misses = file.lines.filter((line) => !declared.includes(line));
    if (misses.length === 0) return [];
    const where =
      declared.length === 0 ? 'the file declares no test itself' : `declared at ${declared.length === 1 ? 'line' : 'lines'} ${declared.join(', ')}`;
    return [`${misses.map((line) => `${file.file}:${line}`).join(', ')} ${misses.length === 1 ? 'names' : 'name'} no test (${where})`];
  });
  return missed.length === 0 ? undefined : `${FILTERED_REASON.line}: ${missed.join('; ')}`;
}

/**
 * The tag filter that left nothing runnable, told against the tags the suite
 * declares: `carry none of the tags a, b`, or under `all` mode `do not carry
 * all of the tags a, b`. A filter tag no test declares is marked, with the
 * nearest declared tag when one is close: `smok (did you mean smoke?)`.
 */
function describeTagFilter(tags: readonly string[], tagMode: TagMode, declared: readonly string[]): string {
  const named = nameTags(tags, declared);
  return tagMode === 'all' ? `do not carry all of the tags ${named}` : `carry none of the tags ${named}`;
}

/** Filter tags as a list, each one no test declares marked, with the nearest declared tag when one is close. */
function nameTags(tags: readonly string[], declared: readonly string[]): string {
  return tags
    .map((tag) => (declared.includes(tag) ? tag : `${tag}${suggestionNote(tag, declared) || ' (no test declares it)'}`))
    .join(', ');
}

/** Maps each session name to its unique producer setup test. */
function collectSessionProducers(
  tests: readonly CollectedTest[],
): ReadonlyMap<string, CollectedTest> {
  const producers = new Map<string, CollectedTest>();
  for (const test of tests) {
    if (test.kind !== 'setup') continue;
    for (const session of test.sessions) {
      const existing = producers.get(session);
      if (existing !== undefined) {
        throw new CollectionError(
          `session "${session}" has duplicate producers: ${existing.id} and ${test.id}; a session name is one setup test's in the whole config, also across targets with their own tests, so name the two apart`,
        );
      }
      producers.set(session, test);
    }
  }
  return producers;
}

/**
 * `--last-failed` widened to the consumers of every setup it names. A setup
 * runs only for a selected test that needs its session, so a setup whose
 * `afterAll` failed while its consumers passed comes back through them.
 */
function withSetupConsumers(
  lastFailed: ReadonlySet<string>,
  tests: readonly CollectedTest[],
  targets: readonly ResolvedTarget[],
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
  sessionProducers: ReadonlyMap<string, CollectedTest>,
): ReadonlySet<string> {
  const widened = new Set(lastFailed);
  for (const target of targets) {
    for (const test of tests) {
      const options = optionsByTest.get(test.id)!;
      const rerun = consumedSessions(options).some((session) => {
        const producer = sessionProducers.get(session);
        return producer !== undefined && optionsByTest.get(producer.id)!.agents.some((agent) => lastFailed.has(resultId(producer.id, target.name, agent)));
      });
      if (rerun) for (const agent of options.agents) widened.add(resultId(test.id, target.name, agent));
    }
  }
  return widened;
}

/**
 * The tests `.only` focuses, by Playwright's rule: a test marked `only` is
 * focused, and so is a test inside a focused group unless something inside
 * that group (its innermost focused one) is marked `only` too, which narrows
 * the focus to it. A skipped test stays focused, so it reports its own skip
 * and CI still rejects the `.only`. Focus is decided among the tests
 * `eligible` keeps, the ones the positionals' files and lines select that a
 * selected target runs: like a test `--grep` or the lines leave out in
 * Playwright, one it leaves out neither is focused nor narrows a group
 * around it.
 */
function focusedTests(tests: readonly CollectedTest[], eligible: (test: CollectedTest) => boolean): ReadonlySet<CollectedTest> {
  const markers = tests.map((test) => eligible(test) ? [
    ...groupChain(test.group).filter((group) => group.options.only === true),
    ...(test.options.only === true ? [test] : []),
  ] : []);
  // A focused group with a marker below it on some test's path keeps only that marker's tests.
  const narrowed = new Set(markers.flatMap((onPath) => onPath.slice(0, -1)));
  return new Set(tests.filter((test, index) => {
    const innermost = markers[index]!.at(-1);
    return innermost === test || (innermost !== undefined && !narrowed.has(innermost));
  }));
}

/** Why a `platforms` or `targets` list keeps a test off a target, inside the report's limit on a skip reason. */
function offTargetReason(option: 'platforms' | 'targets', names: readonly string[]): string {
  return truncateUtf8(`test declares ${option} [${names.join(', ')}]`, 8192);
}

function classifyPair(
  test: CollectedTest,
  target: ResolvedTarget,
  agent: string,
  options: ResolvedTestOptions,
  focused: ReadonlySet<CollectedTest>,
  selectedFiles: ReadonlySet<string>,
  filters: SelectionFilters,
  tagMode: TagMode,
): TestTargetPair {
  const base = { test, target, agent, repeat: 0, options };

  if (test.kind === 'test') {
    // A file no positional named is collected for its setup tests only; its
    // ordinary tests are unselected, exactly as a tag filter leaves them. In
    // a file named as `file:line`, so are the tests at other lines.
    if (!test.selected) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: selectedFiles.has(test.file) ? FILTERED_REASON.line : FILTERED_REASON.file },
      };
    }
    if (focused.size > 0 && !focused.has(test)) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.focus },
      };
    }
    if (!matchesTags(test.tags, filters.tags, tagMode)) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.tags },
      };
    }
    if (filters.excludeTags?.some((tag) => test.tags.includes(tag)) === true) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.excludedTag },
      };
    }
    const { grep, grepInvert } = patternFilters(filters);
    if (grep !== undefined && !matchesAny(grep, grepText(test))) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.grep },
      };
    }
    if (grepInvert !== undefined && matchesAny(grepInvert, grepText(test))) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.grepInvert },
      };
    }
    if (filters.lastFailed !== undefined && !filters.lastFailed.has(resultId(test.id, target.name, agent))) {
      return {
        ...base,
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: FILTERED_REASON.lastFailed },
      };
    }
  }

  const keptOffBy = optionKeepingOff(target, options);
  if (keptOffBy !== undefined) {
    return {
      ...base,
      disposition: 'filtered',
      skip: {
        cause: keptOffBy === 'platforms' ? 'platform-unavailable' : 'target-unavailable',
        reason: offTargetReason(keptOffBy, options[keptOffBy]!),
      },
    };
  }

  if (options.skipReason !== undefined) {
    return {
      ...base,
      disposition: 'skip',
      skip: { cause: test.mode === 'fixme' || test.mode === 'todo' ? test.mode : 'explicit', reason: options.skipReason },
    };
  }

  if (test.kind === 'setup') {
    return { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason: 'setup test not required by selection' } };
  }

  return { ...base, disposition: 'run', skip: undefined };
}

/**
 * Every pair the selection would run of a test the `filters` left out,
 * reported as left out by the filter that named it. Skipped and
 * filtered pairs keep their own reason: a filter only takes away what runs.
 */
function applyExclusions(pairs: readonly TestTargetPair[], excluded: ReadonlyMap<string, TestExclusion>): TestTargetPair[] {
  return pairs.map((pair) => {
    const left = pair.disposition === 'run' && pair.test.kind === 'test' ? excluded.get(pair.test.id) : undefined;
    if (left === undefined) return pair;
    return { ...pair, disposition: 'filtered' as const, skip: { cause: 'filtered' as const, reason: left.reason, filter: left.filter } };
  });
}

/** A pair's identity in one selection: its target, agent, and test. */
function pairKey(pair: TestTargetPair): string {
  return `${pair.target.name}::${pair.agent}::${pair.test.id}`;
}

/** The serial unit of a pair, one per target and agent; a pair outside a serial group is its own unit. */
function serialUnitKey(pair: TestTargetPair): string {
  return `${pair.target.name}::${pair.agent}::${pair.test.serialId ?? pair.test.id}`;
}

function applySerialClosure(pairs: readonly TestTargetPair[]): TestTargetPair[] {
  // A serial group is one unit per target and agent; members of one variant
  // are selected together and never pull another variant in.
  const selectedSerialUnits = new Set<string>();
  for (const pair of pairs) {
    if (pair.disposition === 'run' && pair.test.serialId !== undefined) {
      selectedSerialUnits.add(serialUnitKey(pair));
    }
  }
  return pairs.map((pair) => {
    if (pair.test.serialId === undefined) return pair;
    if (!selectedSerialUnits.has(serialUnitKey(pair))) return pair;
    if (pair.disposition === 'run') return pair;
    if (pair.disposition === 'filtered' && pair.skip?.cause === 'filtered') {
      return { ...pair, disposition: 'run' as const, skip: undefined };
    }
    return pair;
  });
}

/**
 * What a shard is cut from: the ordinary pairs `included` (the runnable
 * ones, at the cut), a serial group counting once per target and agent so it
 * is never split, in report order. The key doubles as the pair's item id.
 */
function shardItems(
  pairs: readonly TestTargetPair[],
  included: (pair: TestTargetPair) => boolean = (pair) => pair.disposition === 'run',
): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (pair.test.kind !== 'test' || !included(pair)) continue;
    const item = shardItem(pair);
    if (seen.has(item)) continue;
    seen.add(item);
    items.push(item);
  }
  return items;
}

function shardItem(pair: TestTargetPair): string {
  return `${pair.target.name}::${pair.agent}::${pair.test.serialId ?? pair.test.id}`;
}

/**
 * Keeps the shard's contiguous slice of the items and leaves the rest
 * unselected. Contiguous rather than dealt round-robin so a shard's tests
 * come from as few files as possible; the slices differ in size by at most
 * one item, the first shards taking the remainder. Applied after every flag
 * and the serial closure, before the test filters' exclusions and before the
 * setup tests are chosen, so the cut never depends on what a filter answers
 * and each shard brings only the setups it needs. A skipped test is not an
 * item: the shard holding the item before it in report order reports it, the
 * first shard when none comes before, so the shards together report it once.
 * Every row the cut gives another shard carries `otherShard`, so a reader
 * knows without parsing the reason. The cut is this run's: with
 * `--last-failed`, it slices the tests the last run did not pass.
 */
function applyShard(pairs: readonly TestTargetPair[], shard: Shard): TestTargetPair[] {
  const items = shardItems(pairs);
  const size = Math.floor(items.length / shard.total);
  const remainder = items.length % shard.total;
  const from = (shard.index - 1) * size + Math.min(shard.index - 1, remainder);
  const to = from + size + (shard.index - 1 < remainder ? 1 : 0);
  const kept = new Set(items.slice(from, to));
  let previousKept = shard.index === 1;
  return pairs.map((pair) => {
    if (pair.test.kind !== 'test') return pair;
    if (pair.disposition === 'filtered') return pair;
    if (pair.disposition === 'skip') {
      if (previousKept) return pair;
      return { ...pair, disposition: 'filtered' as const, ...(pair.skip === undefined ? {} : { skip: { ...pair.skip, otherShard: true as const } }) };
    }
    previousKept = kept.has(shardItem(pair));
    if (previousKept) return pair;
    return { ...pair, disposition: 'filtered' as const, skip: { cause: 'filtered' as const, reason: FILTERED_REASON.shard, otherShard: true as const } };
  });
}

function applySessionSelection(
  pairs: readonly TestTargetPair[],
  sessionProducers: ReadonlyMap<string, CollectedTest>,
  uncollected: readonly UncollectedFile[],
): TestTargetPair[] {
  /** Each setup a selected test consumes a session from, keyed by target and producer. */
  const neededSetups = new Set<string>();
  const setupPairs = new Set(pairs.filter((pair) => pair.test.kind === 'setup').map((pair) => `${pair.target.name}::${pair.test.id}`));
  for (const pair of pairs) {
    if (pair.disposition !== 'run') continue;
    for (const session of consumedSessions(pair.options)) needs(pair, session);
  }
  function needs(pair: TestTargetPair, session: string): void {
    const producer = sessionProducers.get(session);
    if (producer === undefined) {
      // The setup may be in a file a narrowed run could not collect; its error is then the cause.
      const cause =
        uncollected.length === 0
          ? ''
          : `; it may be declared in a file that failed to collect: ${nameFiles(uncollected.map((entry) => `${entry.file} (${entry.reason})`))}`;
      const declared = [...sessionProducers.keys()];
      const known =
        declared.length === 0
          ? '; no collected setup test declares a session'
          : `; setup tests declare ${declared.map((name) => `"${name}"`).join(', ')}${didYouMean(session, declared)}`;
      // A target with its own globs collects a setup only from a file they match.
      const own = !pair.target.ownTests
        ? ''
        : `; target "${pair.target.name}" runs its own tests globs (${pair.target.tests.map((glob) => JSON.stringify(glob)).join(', ')}), so a setup test is collected for it only from a file they match`;
      throw new CollectionError(
        `test "${pair.test.titlePath.join(' > ')}" in ${pair.test.file} consumes session "${session}" but no setup test produces it${known}${cause}${own}`,
      );
    }
    const key = `${pair.target.name}::${producer.id}`;
    // A setup in a file the target's own `tests` globs leave out has no pair
    // on the target to promote; the consumer would start without its session.
    if (!setupPairs.has(key)) {
      throw new CollectionError(
        `test "${pair.test.titlePath.join(' > ')}" in ${pair.test.file} consumes session "${session}" on target "${pair.target.name}", but its setup test "${producer.titlePath.join(' > ')}" is in ${producer.file}, which the target's tests globs do not match; add ${producer.file} to target "${pair.target.name}" tests`,
      );
    }
    neededSetups.add(key);
  }
  return pairs.map((pair) => {
    if (pair.test.kind !== 'setup') return pair;
    if (!neededSetups.has(`${pair.target.name}::${pair.test.id}`)) return pair;
    // A producer its own platform or target list filters out of the target
    // cannot be promoted; a consumer that needs it is a configuration error,
    // not a silent run elsewhere.
    if (isOffTarget(pair.skip?.cause)) {
      throw new CollectionError(
        `setup test ${pair.test.id} is required by a session consumer but cannot run on target "${pair.target.name}": ${pair.skip?.reason ?? ''}`,
      );
    }
    // Whether the target can save a session is its handle's to say: the
    // setup's save fails if the handle it opens declares no storage.
    return { ...pair, disposition: 'run' as const, skip: undefined };
  });
}
