/**
 * CLI for `.github/workflows/docs-cherry-pick.yml`.
 *
 *   node scripts/docs-sync/cli.ts plan
 *   node scripts/docs-sync/cli.ts select
 *   node scripts/docs-sync/cli.ts apply
 *   node scripts/docs-sync/cli.ts verify
 *   node scripts/docs-sync/cli.ts checkpoint
 *
 * `plan` inspects `origin/docs-live` and `origin/main` to find a bounded batch
 * of candidate commits on `main` that touch `docs/`, `examples/examples.json`,
 * or `examples/icons/` and have not been cherry-picked to `docs-live` yet.
 *
 * `select` validates the read-only classifier's structured JSON decisions
 * against the planned candidate SHAs and emits the approved `selected-shas`.
 *
 * `apply` deterministically cherry-picks each approved candidate SHA verbatim
 * from `origin/main` (keeping only allowed docs paths), runs `docs:check` and
 * `check:examples` per commit (rolling back failures), and creates a local
 * conflict branch for any commit that conflicts so the workflow can open a
 * draft review PR targeting `docs-live`.
 *
 * `verify` checks the local `docs-live` checkout before pushing: clean working
 * tree, fast-forward linear history from `origin/docs-live`, every outgoing
 * commit touching only allowed docs paths, and verified provenance tying every
 * commit and its touched files back to an approved commit on `origin/main`.
 *
 * `checkpoint` records the evaluated `main` SHA together with the `docs-live`
 * baseline (`mergeBase` and `docsHead`).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DOCS_BRANCH,
  MAX_CANDIDATES_PER_RUN,
  allowedPathsForCommit,
  conflictBranchName,
  disallowedPaths,
  extractSingleCherryPickSource,
  failedCheckBranchName,
  formatGithubOutput,
  formatPrompt,
  parseCheckpoint,
  parseCherryPickedCommits,
  parseDecisions,
  resolveBaseSha,
  selectApprovedShas,
  selectCandidates,
  sliceCandidateBatch,
  type CandidateCommit,
  type SyncCheckpoint,
} from './plan.ts';

const DOCS_REMOTE_REF = `origin/${DOCS_BRANCH}`;
const DOCS_PATHSPECS = ['docs', 'examples/examples.json', 'examples/icons'];

/** Runs a git command and returns trimmed stdout. */
function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

/** Runs a git command and returns exit status plus stdout/stderr without throwing. */
function gitStatus(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Whether `ancestor` is an ancestor of `descendant`. */
function isAncestor(ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Whether `ref` resolves to a commit object in the local repository. */
function commitExists(ref: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Whether a commit has more than one parent (a merge commit). */
function isMergeCommit(sha: string): boolean {
  const parents = git('rev-list', '--parents', '-n', '1', sha).split(/\s+/);
  return parents.length > 2;
}

/** Appends a single-line or multiline output to `GITHUB_OUTPUT` when set. */
function writeOutput(name: string, value: string): void {
  const outputFile = process.env['GITHUB_OUTPUT'];
  if (!outputFile) return;
  if (value.includes('\n')) {
    appendFileSync(outputFile, formatGithubOutput(name, value, randomBytes(8).toString('hex')));
  } else {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
}

/** Splits non-empty lines from git command output. */
function lines(output: string): string[] {
  return output ? output.split('\n').filter((line) => line.length > 0) : [];
}

/** Runs a git command producing `-z` NUL-delimited records and returns raw unquoted paths. */
function gitNullRecords(...args: string[]): string[] {
  const raw = execFileSync('git', args, { encoding: 'utf8' });
  return raw ? raw.split('\0').filter((entry) => entry.length > 0) : [];
}

/** Parses a JSON array of 40-character commit SHAs from an env variable or file. */
function parseShaArray(raw: string, label: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string' && /^[0-9a-f]{40}$/.test(item))) {
    throw new Error(`${label} must be a JSON array of 40-character commit SHAs`);
  }
  return parsed;
}

/** Collects file metadata for each candidate commit SHA. */
function describeCommit(sha: string): CandidateCommit {
  const subject = git('show', '-s', '--format=%s', sha);
  const files = gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha);
  const allowed = new Set(allowedPathsForCommit(files));
  const docFiles = files.filter((file) => allowed.has(file));
  const otherFiles = files.filter((file) => !allowed.has(file));
  return { sha, subject, docFiles, otherFiles };
}

/** Loads the previous run's checkpoint from `CHECKPOINT_FILE` when present. */
function loadCheckpoint(): SyncCheckpoint | undefined {
  const file = process.env['CHECKPOINT_FILE']?.trim();
  if (!file || !existsSync(file)) return undefined;
  return parseCheckpoint(readFileSync(file, 'utf8'));
}

/** Computes a bounded batch of candidate commits and builds the read-only classifier prompt. */
function runPlan(): void {
  const targetRef = process.env['TARGET_SHA'] || 'origin/main';
  const targetSha = git('rev-parse', '--verify', `${targetRef}^{commit}`);
  const docsHead = git('rev-parse', '--verify', `${DOCS_REMOTE_REF}^{commit}`);
  const mergeBase = git('merge-base', DOCS_REMOTE_REF, targetSha);
  const singleCommitInput = process.env['COMMIT_SHA']?.trim() ?? '';

  let candidateShas: string[];
  if (singleCommitInput) {
    const resolved = git('rev-parse', '--verify', `${singleCommitInput}^{commit}`);
    if (!isAncestor(resolved, 'origin/main')) {
      throw new Error(`commit ${resolved} is not on origin/main`);
    }
    if (isAncestor(resolved, DOCS_REMOTE_REF)) {
      console.log(`Commit ${resolved} is already in ${DOCS_REMOTE_REF} history; nothing to cherry-pick.`);
      writeOutput('docs-head', docsHead);
      writeOutput('has-candidates', 'false');
      writeOutput('candidate-count', '0');
      writeOutput('candidate-shas', '[]');
      writeOutput('evaluated-sha', targetSha);
      writeOutput('has-more', 'false');
      return;
    }
    const touched = gitNullRecords(
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-z',
      '-r',
      '--root',
      resolved,
      '--',
      ...DOCS_PATHSPECS,
    );
    candidateShas = allowedPathsForCommit(touched).length > 0 ? [resolved] : [];
  } else {
    const checkpoint = loadCheckpoint();
    const baseSha = resolveBaseSha({
      mergeBase,
      docsHead,
      checkpoint,
      canAdvanceTo: (sha) => commitExists(sha) && isAncestor(mergeBase, sha) && isAncestor(sha, targetSha),
    });
    console.log(`Scanning ${baseSha.slice(0, 12)}..${targetSha.slice(0, 12)} (merge-base ${mergeBase.slice(0, 12)})`);
    candidateShas = lines(
      git('log', '--first-parent', '--no-merges', '--reverse', '--format=%H', `${baseSha}..${targetSha}`, '--', ...DOCS_PATHSPECS),
    );
  }

  const docsLog = git('log', '--format=%B', `${mergeBase}..${DOCS_REMOTE_REF}`);
  const alreadyPicked = parseCherryPickedCommits(docsLog);
  const allCandidates = selectCandidates(
    candidateShas.map(describeCommit).filter((commit) => commit.docFiles.length > 0),
    alreadyPicked,
  );
  const parsedMax = Number(process.env['MAX_CANDIDATES']);
  const maxCandidates =
    Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : MAX_CANDIDATES_PER_RUN;
  const batch = sliceCandidateBatch(allCandidates, targetSha, maxCandidates);
  const batchShas = batch.candidates.map((commit) => commit.sha);
  const candidatesFile = process.env['CANDIDATES_FILE']?.trim();
  if (candidatesFile) {
    mkdirSync(dirname(candidatesFile), { recursive: true });
    writeFileSync(candidatesFile, `${JSON.stringify(batchShas, null, 2)}\n`);
  }

  writeOutput('docs-head', docsHead);
  writeOutput('candidate-count', String(batch.candidates.length));
  writeOutput('candidate-shas', JSON.stringify(batchShas));
  writeOutput('evaluated-sha', batch.evaluatedSha);
  writeOutput('has-more', batch.hasMore ? 'true' : 'false');
  if (batch.candidates.length === 0) {
    console.log('No unpicked docs commits to evaluate.');
    writeOutput('has-candidates', 'false');
    return;
  }

  const pendingChangesets = gitNullRecords('ls-tree', '--name-only', '-z', `${targetSha}:.changeset`)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .map((name) => `.changeset/${name}`);

  const unreleasedCodeCommits = lines(
    git('log', '--first-parent', '--no-merges', '--oneline', `${mergeBase}..${targetSha}`, '--', 'packages'),
  );

  const prompt = formatPrompt({
    candidates: batch.candidates,
    mergeBase,
    targetSha,
    pendingChangesets,
    unreleasedCodeCommits,
  });

  const moreNote = batch.hasMore
    ? ` (${allCandidates.length - batch.candidates.length} more deferred after ${batch.evaluatedSha.slice(0, 9)})`
    : '';
  console.log(
    `Found ${batch.candidates.length} candidate commit(s)${moreNote}: ${batch.candidates.map((c) => c.sha.slice(0, 9)).join(', ')}`,
  );
  writeOutput('has-candidates', 'true');
  writeOutput('prompt', prompt);
}

/** Validates structured classifier decisions against the planned candidate SHAs. */
function runSelect(): void {
  const candidatesFile = process.env['CANDIDATES_FILE']?.trim();
  const candidatesRaw = candidatesFile
    ? readFileSync(candidatesFile, 'utf8')
    : (process.env['CANDIDATE_SHAS'] ?? '[]');
  const candidateShas = parseShaArray(candidatesRaw, 'CANDIDATE_SHAS');
  const decisionsRaw = process.env['DECISIONS_JSON']?.trim() ?? '';
  if (!decisionsRaw) {
    throw new Error('DECISIONS_JSON is empty; classifier did not return structured output');
  }
  const decisions = parseDecisions(decisionsRaw);
  const approved = selectApprovedShas(candidateShas, decisions);

  for (const decision of decisions) {
    console.log(`[${decision.action}] ${decision.sha.slice(0, 9)} - ${decision.reason}`);
  }
  console.log(`Selected ${approved.length} of ${candidateShas.length} candidate commit(s) for deterministic apply.`);
  writeOutput('selected-shas', JSON.stringify(approved));
  writeOutput('has-selected', approved.length > 0 ? 'true' : 'false');
}

/** Restores and removes any working-tree or index modifications outside `allowed`. */
function keepOnlyAllowedPaths(prevHead: string, allowed: ReadonlySet<string>): void {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z'], { encoding: 'utf8' });
  const records = raw.split('\0').filter((entry) => entry.length > 0);
  const pathsToDrop = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]!;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (!allowed.has(file)) pathsToDrop.add(file);
    // Renamed/copied entries carry the original path in the next NUL record.
    if (/[RC]/.test(status)) {
      const orig = records[++i];
      if (orig && !allowed.has(orig)) pathsToDrop.add(orig);
    }
  }
  for (const file of pathsToDrop) {
    const existsAtBase = gitStatus('cat-file', '-e', `${prevHead}:${file}`).status === 0;
    if (existsAtBase) {
      gitStatus('checkout', prevHead, '--', file);
    } else {
      gitStatus('rm', '-rf', '--ignore-unmatch', '--', file);
      rmSync(file, { recursive: true, force: true });
    }
  }
}

/**
 * Stages every allowed path cleanly, handling deletions (absent from disk) and
 * modify/delete conflicts (`UD` = deleted by the cherry-picked commit on `main`)
 * without failing on already-deleted paths or silently dropping deletions.
 */
function stageAllowedPaths(allowedList: readonly string[]): void {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z'], { encoding: 'utf8' });
  const records = raw.split('\0').filter((entry) => entry.length > 0);
  const deletedByTheirs = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]!;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (status === 'UD') deletedByTheirs.add(file);
    if (/[RC]/.test(status)) i++;
  }

  for (const file of allowedList) {
    if (deletedByTheirs.has(file) || !existsSync(file)) {
      git('rm', '-f', '--ignore-unmatch', '--', file);
      rmSync(file, { recursive: true, force: true });
    } else {
      git('add', '--', file);
    }
  }
}

/** Removes any leftover cherry-pick sequencer state in `.git`. */
function clearCherryPickState(gitDir: string): void {
  for (const name of ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
    rmSync(join(gitDir, name), { force: true });
  }
}

/** Runs `pnpm run docs:check` and `pnpm run check:examples` unless skipped for unit tests. */
function runDocsChecks(): boolean {
  if (process.env['SKIP_CHECKS'] === '1') return true;
  for (const script of ['docs:check', 'check:examples']) {
    const result = spawnSync('pnpm', ['run', script], { stdio: 'inherit' });
    if (result.error) {
      throw new Error(`failed to spawn pnpm run ${script}: ${result.error.message}`, {
        cause: result.error,
      });
    }
    if (result.status === null) {
      throw new Error(`pnpm run ${script} terminated by signal ${result.signal ?? 'unknown'}`);
    }
    if (result.status !== 0) return false;
  }
  return true;
}

/**
 * Deterministically cherry-picks approved `main` commits onto the local `docs-live`
 * branch, keeping only allowed docs paths, verifying each commit with docs checks,
 * and isolating merge conflicts onto dedicated branches for review PRs.
 */
function runApply(): void {
  if (execFileSync('git', ['status', '--porcelain=v1'], { encoding: 'utf8' }) !== '') {
    throw new Error('apply requires a clean worktree and index; commit or stash local changes first.');
  }
  const selectedShas = parseShaArray(process.env['SELECTED_SHAS'] ?? '[]', 'SELECTED_SHAS');
  const gitDir = git('rev-parse', '--git-dir');
  const appliedShas: string[] = [];
  const conflictedShas: string[] = [];
  const failedCheckShas: string[] = [];

  for (const sha of selectedShas) {
    if (!isAncestor(sha, 'origin/main')) {
      throw new Error(`selected commit ${sha} is not on origin/main`);
    }
    if (isMergeCommit(sha)) {
      throw new Error(`selected commit ${sha} is a merge commit`);
    }
    if (isAncestor(sha, 'HEAD')) {
      console.log(`Skipping ${sha.slice(0, 9)}: already in ${DOCS_BRANCH} history.`);
      continue;
    }

    const commitFiles = gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha);
    const allowedList = allowedPathsForCommit(commitFiles);
    if (allowedList.length === 0) {
      console.log(`Skipping ${sha.slice(0, 9)}: no allowed docs paths.`);
      continue;
    }
    const allowedSet = new Set(allowedList);
    const pureDocs = allowedList.length === commitFiles.length;
    const prevHead = git('rev-parse', 'HEAD');
    const subject = git('show', '-s', '--format=%s', sha);

    const pick = pureDocs
      ? gitStatus('cherry-pick', '-x', sha)
      : gitStatus('cherry-pick', '-x', '--no-commit', sha);

    if (pick.status !== 0) {
      const unmerged = gitNullRecords('ls-files', '-u', '-z');
      if (unmerged.length === 0) {
        const cherryPickHead = existsSync(join(gitDir, 'CHERRY_PICK_HEAD'));
        const stagedEmpty = gitStatus('diff', '--cached', '--quiet').status === 0;
        if (cherryPickHead && stagedEmpty) {
          // Genuine empty cherry-pick (changes already present on docs-live).
          gitStatus('cherry-pick', '--abort');
          git('reset', '--hard', prevHead);
          clearCherryPickState(gitDir);
          console.log(`Skipping ${sha.slice(0, 9)}: empty cherry-pick.`);
          continue;
        }
        gitStatus('cherry-pick', '--abort');
        gitStatus('reset', '--hard', prevHead);
        clearCherryPickState(gitDir);
        const detail = (pick.stderr || pick.stdout).trim();
        throw new Error(
          `git cherry-pick failed for ${sha} (exit ${String(pick.status)})${detail ? `: ${detail}` : ''}`,
        );
      }

      // Real conflict: stage allowed files (preserving conflict markers and
      // modify/delete deletions) so the index has no unmerged entries, then move
      // onto a dedicated branch for a draft review PR and restore docs-live.
      const branch = conflictBranchName(sha);
      keepOnlyAllowedPaths(prevHead, allowedSet);
      stageAllowedPaths(allowedList);
      clearCherryPickState(gitDir);
      const hasChanges = gitStatus('diff', '--cached', '--quiet').status !== 0;
      git('checkout', '-B', branch, prevHead);
      git(
        'commit',
        '--no-verify',
        ...(hasChanges ? [] : ['--allow-empty']),
        '-m',
        `docs(sync): conflict cherry-picking ${sha.slice(0, 12)}\n\n${subject}\n\nResolve conflict markers from commit ${sha} on main.\n\n(cherry picked from commit ${sha})`,
      );
      conflictedShas.push(sha);
      console.log(`Conflict cherry-picking ${sha.slice(0, 9)}: saved branch ${branch} for review PR.`);
      git('checkout', '-B', DOCS_BRANCH, prevHead);
      git('reset', '--hard', prevHead);
      clearCherryPickState(gitDir);
      continue;
    }

    if (!pureDocs) {
      keepOnlyAllowedPaths(prevHead, allowedSet);
      stageAllowedPaths(allowedList);
      const hasStaged = gitStatus('diff', '--cached', '--quiet').status !== 0;
      if (!hasStaged) {
        git('reset', '--hard', prevHead);
        clearCherryPickState(gitDir);
        console.log(`Skipping ${sha.slice(0, 9)}: allowed docs paths produced no diff.`);
        continue;
      }
      clearCherryPickState(gitDir);
      git('commit', '-m', `${subject}\n\n(cherry picked from commit ${sha})`);
    }

    let checksPassed: boolean;
    try {
      checksPassed = runDocsChecks();
    } catch (error) {
      gitStatus('reset', '--hard', prevHead);
      clearCherryPickState(gitDir);
      throw error;
    }

    if (!checksPassed) {
      const branch = failedCheckBranchName(sha);
      git('branch', '-f', branch, 'HEAD');
      console.log(
        `Rolling back ${sha.slice(0, 9)}: docs checks failed on ${DOCS_BRANCH} (saved branch ${branch} for review PR).`,
      );
      git('reset', '--hard', prevHead);
      clearCherryPickState(gitDir);
      failedCheckShas.push(sha);
      continue;
    }

    appliedShas.push(sha);
    console.log(`Applied ${sha.slice(0, 9)} (${subject}).`);
  }

  writeOutput('applied-count', String(appliedShas.length));
  writeOutput('applied-shas', JSON.stringify(appliedShas));
  writeOutput('conflicted-shas', JSON.stringify(conflictedShas));
  writeOutput('failed-check-shas', JSON.stringify(failedCheckShas));
  writeOutput('has-commits', appliedShas.length > 0 ? 'true' : 'false');
}

/** Verifies the local `docs-live` branch state and commit provenance before pushing. */
function runVerify(): void {
  const gitDir = git('rev-parse', '--git-dir');
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    throw new Error('cherry-pick is still in progress (CHERRY_PICK_HEAD exists)');
  }

  const dirty = git('status', '--porcelain');
  if (dirty.length > 0) {
    throw new Error(`working tree is not clean after apply:\n${dirty}`);
  }

  if (!isAncestor(DOCS_REMOTE_REF, 'HEAD')) {
    throw new Error(`HEAD is not a fast-forward descendant of ${DOCS_REMOTE_REF}`);
  }

  const merges = lines(git('rev-list', '--merges', `${DOCS_REMOTE_REF}..HEAD`));
  if (merges.length > 0) {
    throw new Error(`merge commits are not allowed on ${DOCS_BRANCH}: ${merges.join(', ')}`);
  }

  const outgoing = lines(git('rev-list', '--reverse', `${DOCS_REMOTE_REF}..HEAD`));
  writeOutput('commit-count', String(outgoing.length));
  if (outgoing.length === 0) {
    console.log(`No commits were cherry-picked onto ${DOCS_BRANCH}.`);
    writeOutput('has-commits', 'false');
    return;
  }

  const expectedRaw = process.env['EXPECTED_SHAS']?.trim();
  const expectedSet = expectedRaw ? new Set(parseShaArray(expectedRaw, 'EXPECTED_SHAS')) : undefined;

  const allTouched = new Set<string>();
  for (const sha of outgoing) {
    const message = git('show', '-s', '--format=%B', sha);
    const sourceSha = extractSingleCherryPickSource(message);
    if (!sourceSha) {
      throw new Error(`commit ${sha} is missing a single "(cherry picked from commit <sha>)" provenance trailer`);
    }
    if (!commitExists(sourceSha) || !isAncestor(sourceSha, 'origin/main') || isMergeCommit(sourceSha)) {
      throw new Error(`commit ${sha} cites ${sourceSha}, which is not a non-merge commit on origin/main`);
    }
    if (expectedSet && !expectedSet.has(sourceSha)) {
      throw new Error(`commit ${sha} cites ${sourceSha}, which was not in EXPECTED_SHAS`);
    }

    const commitFiles = gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha);
    const bad = disallowedPaths(commitFiles);
    if (bad.length > 0) {
      throw new Error(
        `commit ${sha} modified disallowed paths outside docs/examples:\n${bad.map((p) => `- ${p}`).join('\n')}`,
      );
    }

    const sourceFiles = new Set(
      allowedPathsForCommit(gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sourceSha)),
    );
    const unexpectedFiles = commitFiles.filter((file) => !sourceFiles.has(file));
    if (unexpectedFiles.length > 0) {
      throw new Error(
        `commit ${sha} touched paths not changed in source commit ${sourceSha}:\n${unexpectedFiles.map((p) => `- ${p}`).join('\n')}`,
      );
    }

    for (const file of commitFiles) allTouched.add(file);
  }

  console.log(`Verified ${outgoing.length} cherry-picked commit(s) touching ${allTouched.size} allowed file(s).`);
  writeOutput('has-commits', 'true');
}

/** Writes the checkpoint JSON for the current `docs-live` HEAD and last evaluated `main` SHA. */
function runCheckpoint(): void {
  const outFile = process.env['CHECKPOINT_OUT_FILE']?.trim();
  if (!outFile) {
    throw new Error('CHECKPOINT_OUT_FILE must be set for checkpoint');
  }
  const targetRef = process.env['EVALUATED_SHA']?.trim() || process.env['TARGET_SHA'] || 'origin/main';
  const targetSha = git('rev-parse', '--verify', `${targetRef}^{commit}`);
  const docsHead = git('rev-parse', '--verify', 'HEAD^{commit}');
  const mergeBase = git('merge-base', docsHead, targetSha);
  const checkpoint: SyncCheckpoint = { mergeBase, docsHead, targetSha };
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(checkpoint, null, 2)}\n`);
  console.log(
    `Wrote checkpoint (mergeBase=${mergeBase.slice(0, 12)}, docsHead=${docsHead.slice(0, 12)}, target=${targetSha.slice(0, 12)})`,
  );
}

const command = process.argv[2];
switch (command) {
  case 'plan':
    runPlan();
    break;
  case 'select':
    runSelect();
    break;
  case 'apply':
    runApply();
    break;
  case 'verify':
    runVerify();
    break;
  case 'checkpoint':
    runCheckpoint();
    break;
  default:
    process.stderr.write('usage: node scripts/docs-sync/cli.ts <plan|select|apply|verify|checkpoint>\n');
    process.exit(2);
}
