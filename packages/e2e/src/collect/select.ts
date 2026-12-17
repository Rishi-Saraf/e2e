/** Option resolution and test-target selection. */

import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { ConfigurationError, CollectionError, recordedText, truncateUtf8 } from '@e2e-dev/core/lib/internal/errors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import { expectedFailureOption } from '../internal/expected-failure.ts';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { attemptKeep, attemptVideo, pairRecording, type AttemptRecordings } from '../run/recording-modes.ts';
import type { RecordingMode } from '../types/project.ts';
import type { TestOptions } from '../types/test.ts';
import type { Collection, CollectedTest, UncollectedFile } from './collect.ts';
import { assertFixtureUse } from './fixture-use.ts';
import { describeNoTests, FILTERED_REASON, nameFiles } from './no-tests.ts';
import { groupChain, type ModuleRegistration } from './registry.ts';
import { isOffTarget, type SkipInfo } from '../run/records.ts';

export interface ResolvedTestOptions {
  readonly timeout: number;
  readonly retries: number;
  readonly platforms: readonly string[] | undefined;
  /** The config's targets the test names (its or a group's `targets` option); undefined runs it on every target. */
  readonly targets: readonly string[] | undefined;
  readonly session: string | undefined;
  /** The saved sessions the test starts more contexts from (`launch({ session })`), innermost layer's list; `[]` when it names none. */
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
  /**
   * The test's own `failOnAppError`, the innermost layer that sets it wins;
   * undefined leaves it to the target. Unlike `trace`, a serial group member
   * keeps its own.
   */
  readonly failOnAppError: boolean | undefined;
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
  let failOnAppError: TestOptions['failOnAppError'];
  const agentContextParts: string[] = [];

  for (const layer of layers) {
    if (layer.timeout !== undefined) timeout = layer.timeout;
    if (layer.retries !== undefined) retries = layer.retries;
    if (layer.trace !== undefined) trace = layer.trace;
    if (layer.video !== undefined) video = layer.video;
    if (layer.failOnAppError !== undefined) failOnAppError = layer.failOnAppError;
    if (layer.platforms !== undefined) platforms = layer.platforms;
    if (layer.targets !== undefined) targets = layer.targets;
    if (layer.session !== undefined) session = layer.session;
    if (layer.sessions !== undefined) sessions = layer.sessions;
    if (layer.agent !== undefined) pin = typeof layer.agent === 'string' ? [layer.agent] : layer.agent;
    if (layer.agentContext !== undefined) agentContextParts.push(layer.agentContext);
    if (layer.skip) {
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
    failOnAppError,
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

/**
 * The text `--grep`, `--grep-invert`, and a target's `grep` and `grepInvert`
 * match: the describe titles and the test title joined by one space.
 */
function grepText(test: Pick<CollectedTest, 'titlePath'>): string {
  return test.titlePath.join(' ');
}

/** Whether a test's title path passes a target's `grep` and `grepInvert` without mutating any RegExp. */
function titleKept(target: Pick<ResolvedTarget, 'grep' | 'grepInvert'>, test: CollectedTest): boolean {
  const text = grepText(test);
  const any = (patterns: readonly RegExp[]): boolean => patterns.some((pattern) => testPattern(pattern.source, pattern.flags, text));
  if (target.grep !== undefined && !any(target.grep)) return false;
  return target.grepInvert === undefined || !any(target.grepInvert);
}

/**
 * How `target` relates to `test`:
 * - `'outside'`: the target's `tests` globs did not include the file (no pair).
 * - `'title'`: the file matched, but the target's `grep`/`grepInvert` excluded the title.
 * - `'in'`: the target includes the test (setups and in-memory files are never title-filtered).
 */
function membership(
  target: ResolvedTarget,
  test: CollectedTest,
  targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>,
): 'outside' | 'title' | 'in' {
  const fileTargets = targetsOfFile.get(test.file);
  if (fileTargets !== undefined && !fileTargets.has(target.name)) return 'outside';
  if (test.kind !== 'test' || fileTargets === undefined) return 'in';
  return titleKept(target, test) ? 'in' : 'title';
}

/** Maps each collected file that came from target globs to the target names that matched it. */
function fileTargetsMap(collection: Pick<Collection, 'files'>): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const file of collection.files) {
    if (file.targets !== undefined) map.set(file.file, file.targets);
  }
  return map;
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

  // Focus is decided among tests selected by positionals that at least one
  // selected target includes (by its `tests` globs and `grep`/`grepInvert`).
  // Test-level `platforms`/`targets`/`skip` options still participate in focus,
  // matching main.
  const targetsOfFile = fileTargetsMap(collection);
  const optionsByTest = new Map<string, ResolvedTestOptions>();
  for (const test of collection.tests) {
    optionsByTest.set(test.id, resolveOptions(test, config));
  }
  const focused = focusedTests(
    collection.tests,
    (test) => test.selected && targets.some((target) => membership(target, test, targetsOfFile) === 'in'),
  );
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
          lastFailed: withSerialUnits(
            withSetupConsumers(filters.lastFailed, collection.tests, targets, optionsByTest, sessionProducers),
            collection.tests,
            targets,
            targetsOfFile,
            optionsByTest,
          ),
        };

  // One pair per target, test, and agent the test runs as, in that order,
  // so a persona sweep reports its variants side by side. A test whose file
  // the target's `tests` globs did not find has no pair; one excluded only by
  // target `grep`/`grepInvert` stays as `targetGrep` until after serial closure
  // so a matched sibling can pull the group in, then drops if unused.
  const pairs: TestTargetPair[] = [];
  for (const target of targets) {
    for (const test of collection.tests) {
      const member = membership(target, test, targetsOfFile);
      if (member === 'outside') continue;
      const options = optionsByTest.get(test.id)!;
      for (const agent of options.agents) {
        pairs.push(classifyPair(test, target, agent, options, member, focused, selectedFiles, pairFilters, tagMode));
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
  const withSetups = applySessionSelection(withExclusions, sessionProducers, collection.uncollected);
  const withSessions = withSetups.filter((pair) => !isTargetGrepFiltered(pair));
  assertFixtureUse(withSessions, collection, config.projectRoot);

  const runnableOrdinary = withSessions.filter(
    (pair) => pair.disposition === 'run' && pair.test.kind === 'test',
  );
  if (runnableOrdinary.length === 0 && flags.passWithNoTests !== true) {
    const shardCount = (all: readonly TestTargetPair[]): number =>
      shardItems(all, (pair) => pair.disposition === 'run' || (pair.skip?.cause === 'filtered' && pair.skip.otherShard === true)).length;
    throw new ConfigurationError(
      'NO_TESTS',
      `${describeNoTests(collection, config, targets, filters, withSetups, shardCount)}; ${flags.noTestsHint ?? 'pass --pass-with-no-tests to allow this'}`,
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
 * What the config can report and run across every configured target with no
 * CLI narrowing: `reported` keys keep non-failing rows (such as off-platform
 * skips) in `--last-failed` history, and `runs` keys decide which failing or
 * owed rows can still run and stay carried.
 */
export function configPairs(
  collection: Collection,
  config: ResolvedConfig,
  keyOf: (testId: string, targetId: string) => string,
): { readonly reported: ReadonlySet<string>; readonly runs: ReadonlySet<string> } {
  const targetsOfFile = fileTargetsMap(collection);
  const optionsByTest = new Map<string, ResolvedTestOptions>();
  for (const test of collection.tests) {
    optionsByTest.set(test.id, resolveOptions(test, config));
  }
  const sessionProducers = collectSessionProducers(collection.tests);
  const initial: TestTargetPair[] = [];
  for (const target of config.targets) {
    for (const test of collection.tests) {
      const member = membership(target, test, targetsOfFile);
      if (member === 'outside') continue;
      const options = optionsByTest.get(test.id)!;
      for (const agent of options.agents) {
        const base = { test, target, agent, repeat: 0, options };
        initial.push(
          member === 'title'
            ? { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason: FILTERED_REASON.targetGrep } }
            : standing(base),
        );
      }
    }
  }
  const withClosure = applySerialClosure(initial);
  const withSetups = promoteNeededSetups(withClosure, sessionProducers, collection.uncollected);
  const pairs = withSetups.filter((pair) => !isTargetGrepFiltered(pair));
  const reported = new Set<string>();
  const runs = new Set<string>();
  for (const pair of pairs) {
    const key = keyOf(pair.test.id, pair.target.name);
    reported.add(key);
    if (pair.disposition === 'run') runs.add(key);
  }
  return { reported, runs };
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
 * `--last-failed` widened to the target-matched members of a serial group when
 * a failed sibling left out only by target `grep`/`grepInvert` can still run.
 */
function withSerialUnits(
  lastFailed: ReadonlySet<string>,
  tests: readonly CollectedTest[],
  targets: readonly ResolvedTarget[],
  targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>,
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
): ReadonlySet<string> {
  const widened = new Set(lastFailed);
  const groups = new Map<string, CollectedTest[]>();
  for (const test of tests) {
    if (test.serialId === undefined) continue;
    const members = groups.get(test.serialId) ?? [];
    members.push(test);
    groups.set(test.serialId, members);
  }
  for (const target of targets) {
    for (const members of groups.values()) {
      const failedAgents = new Set<string>();
      for (const test of members) {
        if (membership(target, test, targetsOfFile) !== 'title') continue;
        const options = optionsByTest.get(test.id)!;
        for (const agent of options.agents) {
          if (!lastFailed.has(resultId(test.id, target.name, agent))) continue;
          if (standing({ test, target, agent, repeat: 0, options }).disposition === 'run') failedAgents.add(agent);
        }
      }
      if (failedAgents.size === 0) continue;
      for (const member of members) {
        if (membership(target, member, targetsOfFile) !== 'in') continue;
        const options = optionsByTest.get(member.id)!;
        for (const agent of failedAgents) {
          if (standing({ test: member, target, agent, repeat: 0, options }).disposition === 'run') {
            widened.add(resultId(member.id, target.name, agent));
          }
        }
      }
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
 * `eligible` keeps: the ones the positionals' files and lines select that a
 * selected target includes.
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

/** A pair's non-filter disposition: off-target, explicit/fixme/todo skip, setup, or run. */
function standing(pair: Omit<TestTargetPair, 'disposition' | 'skip'>): TestTargetPair {
  const { test, target, options } = pair;
  if (options.platforms !== undefined && !options.platforms.includes(target.platform)) {
    return {
      ...pair,
      disposition: 'filtered',
      skip: { cause: 'platform-unavailable', reason: offTargetReason('platforms', options.platforms) },
    };
  }
  if (options.targets !== undefined && !options.targets.includes(target.name)) {
    return {
      ...pair,
      disposition: 'filtered',
      skip: { cause: 'target-unavailable', reason: offTargetReason('targets', options.targets) },
    };
  }
  if (options.skipReason !== undefined) {
    return {
      ...pair,
      disposition: 'skip',
      skip: { cause: test.mode === 'fixme' || test.mode === 'todo' ? test.mode : 'explicit', reason: options.skipReason },
    };
  }
  if (test.kind === 'setup') {
    return { ...pair, disposition: 'filtered', skip: { cause: 'filtered', reason: 'setup test not required by selection' } };
  }
  return { ...pair, disposition: 'run', skip: undefined };
}

/** Why CLI or focus filters leave an ordinary test out of `target`, or undefined when none do. */
function filterReason(
  test: CollectedTest,
  target: ResolvedTarget,
  agent: string,
  focused: ReadonlySet<CollectedTest>,
  selectedFiles: ReadonlySet<string>,
  filters: SelectionFilters,
  tagMode: TagMode,
): string | undefined {
  if (!test.selected) return selectedFiles.has(test.file) ? FILTERED_REASON.line : FILTERED_REASON.file;
  if (focused.size > 0 && !focused.has(test)) return FILTERED_REASON.focus;
  if (!matchesTags(test.tags, filters.tags, tagMode)) return FILTERED_REASON.tags;
  if (filters.excludeTags?.some((tag) => test.tags.includes(tag)) === true) return FILTERED_REASON.excludedTag;
  const { grep, grepInvert } = patternFilters(filters);
  if (grep !== undefined && !matchesAny(grep, grepText(test))) return FILTERED_REASON.grep;
  if (grepInvert !== undefined && matchesAny(grepInvert, grepText(test))) return FILTERED_REASON.grepInvert;
  if (filters.lastFailed !== undefined && !filters.lastFailed.has(resultId(test.id, target.name, agent))) return FILTERED_REASON.lastFailed;
  return undefined;
}

function classifyPair(
  test: CollectedTest,
  target: ResolvedTarget,
  agent: string,
  options: ResolvedTestOptions,
  member: 'title' | 'in',
  focused: ReadonlySet<CollectedTest>,
  selectedFiles: ReadonlySet<string>,
  filters: SelectionFilters,
  tagMode: TagMode,
): TestTargetPair {
  const base = { test, target, agent, repeat: 0, options };
  if (member === 'title') {
    return { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason: FILTERED_REASON.targetGrep } };
  }
  if (test.kind === 'test') {
    const reason = filterReason(test, target, agent, focused, selectedFiles, filters, tagMode);
    if (reason !== undefined) return { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason } };
  }
  return standing(base);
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

function applySerialClosure(pairs: readonly TestTargetPair[]): TestTargetPair[] {
  // A serial group is one unit per target and agent; members of one variant
  // are selected together and never pull another variant in.
  const selectedSerialUnits = new Set<string>();
  for (const pair of pairs) {
    if (pair.disposition === 'run' && pair.test.serialId !== undefined) {
      selectedSerialUnits.add(shardItem(pair));
    }
  }
  return pairs.map((pair) => {
    if (pair.test.serialId === undefined) return pair;
    if (!selectedSerialUnits.has(shardItem(pair))) return pair;
    if (pair.disposition === 'run') return pair;
    if (pair.disposition === 'filtered' && pair.skip?.cause === 'filtered') {
      // Restore the member's own standing so off-platform, off-target, or skipped members never run.
      return standing(pair);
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

/** Whether `pair` was filtered out solely by a target's `grep`/`grepInvert` (never an explicit skip or test filter). */
function isTargetGrepFiltered(pair: TestTargetPair): boolean {
  return (
    pair.disposition === 'filtered' &&
    pair.skip?.cause === 'filtered' &&
    pair.skip.filter === undefined &&
    pair.skip.reason === FILTERED_REASON.targetGrep
  );
}

/** Non-throwing setup promotion for `configPairs`: promotes setups needed by running consumers or potentially needed by uncollected files on the target. */
function promoteNeededSetups(
  pairs: readonly TestTargetPair[],
  sessionProducers: ReadonlyMap<string, CollectedTest>,
  uncollected: readonly UncollectedFile[],
): TestTargetPair[] {
  const needed = new Set<string>();
  for (const pair of pairs) {
    if (pair.disposition !== 'run') continue;
    for (const session of consumedSessions(pair.options)) {
      const producer = sessionProducers.get(session);
      if (producer !== undefined) needed.add(`${pair.target.name}::${producer.id}`);
    }
  }
  const hasUncollected = (targetName: string): boolean =>
    uncollected.some((entry) => entry.targets === undefined || entry.targets.has(targetName));
  return pairs.map((pair) => {
    if (pair.test.kind !== 'setup') return pair;
    if (!needed.has(`${pair.target.name}::${pair.test.id}`) && !hasUncollected(pair.target.name)) return pair;
    if (isOffTarget(pair.skip?.cause)) return pair;
    return { ...pair, disposition: 'run' as const, skip: undefined };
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
      throw new CollectionError(
        `test "${pair.test.titlePath.join(' > ')}" in ${pair.test.file} consumes session "${session}" but no setup test produces it${known}${cause}`,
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
