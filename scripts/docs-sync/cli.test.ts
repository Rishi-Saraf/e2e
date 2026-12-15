import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { conflictBranchName, failedCheckBranchName } from './plan.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface FixtureRepo {
  work: string;
  releaseSha: string;
  runGit: (...args: string[]) => string;
  commitFiles: (files: Record<string, string>, message: string) => string;
  commitFile: (relPath: string, content: string, message: string) => string;
}

/** Creates a bare origin and a clone with `main` and `docs-live` pointing at an initial release commit. */
function makeRepo(): FixtureRepo {
  const root = mkdtempSync(join(tmpdir(), 'e2e-docs-sync-'));
  roots.push(root);
  const remote = join(root, 'origin.git');
  const work = join(root, 'work');

  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', work], { stdio: 'ignore' });

  const runGit = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  const commitFiles = (files: Record<string, string>, message: string): string => {
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(work, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      runGit('add', relPath);
    }
    runGit('commit', '-m', message);
    return runGit('rev-parse', 'HEAD');
  };

  const commitFile = (relPath: string, content: string, message: string): string =>
    commitFiles({ [relPath]: content }, message);

  runGit('remote', 'add', 'origin', remote);
  runGit('config', 'core.quotePath', 'true');
  runGit('config', 'user.name', 'Test');
  runGit('config', 'user.email', 'test@example.com');
  runGit('config', 'commit.gpgsign', 'false');
  mkdirSync(join(work, '.changeset'), { recursive: true });
  writeFileSync(join(work, '.changeset/README.md'), '# Changesets\n');
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'docs/index.mdx'), '# Docs\n');
  mkdirSync(join(work, 'packages/core'), { recursive: true });
  writeFileSync(join(work, 'packages/core/index.ts'), 'export const v = 1;\n');
  runGit('add', '.');
  runGit('commit', '-m', 'chore: version packages');
  const releaseSha = runGit('rev-parse', 'HEAD');

  runGit('push', 'origin', 'main');
  runGit('push', 'origin', 'HEAD:refs/heads/docs-live');
  runGit('fetch', 'origin');

  return { work, releaseSha, runGit, commitFiles, commitFile };
}

/** Runs `cli.ts <command>` inside `cwd` and returns status, logs, and parsed GITHUB_OUTPUT. */
function runCli(
  cwd: string,
  command: 'plan' | 'select' | 'apply' | 'verify' | 'checkpoint',
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string; output: string } {
  const outputFile = join(mkdtempSync(join(tmpdir(), 'e2e-docs-sync-out-')), 'github_output');
  roots.push(dirname(outputFile));
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [CLI, command], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(outputFile, 'utf8'),
  };
}

describe('docs-sync cli', () => {
  it('plans unpicked docs commits, uses matching checkpoints, and rescans when a release moves docs-live', () => {
    const repo = makeRepo();

    const codeOnlySha = repo.commitFile('packages/core/index.ts', 'export const v = 2;\n', 'feat(core): bump');
    const docsSha1 = repo.commitFile('docs/index.mdx', '# Docs v1\n', 'docs: fix heading');
    const release2Sha = repo.commitFile('packages/core/index.ts', 'export const v = 3;\n', 'chore: version packages 2');
    const docsSha2 = repo.commitFile('docs/guide.mdx', '# Guide\n', 'docs: add guide');
    repo.commitFile('.changeset/bump.md', '---\n"@e2e-dev/core": patch\n---\n\nbump\n', 'chore: add changeset');
    const mainHead = repo.runGit('rev-parse', 'HEAD');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');

    // Switch to `docs-live` and cherry-pick only the first docs commit.
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');
    repo.runGit('cherry-pick', '-x', docsSha1);
    repo.runGit('push', 'origin', 'docs-live');
    repo.runGit('fetch', 'origin');

    // Without checkpoint: scans merge-base..mainHead, skips docsSha1 (already picked) and codeOnlySha (no docs).
    const fullPlan = runCli(repo.work, 'plan', { TARGET_SHA: mainHead });
    assert.equal(fullPlan.status, 0, fullPlan.stderr);
    assert.match(fullPlan.output, /^has-candidates=true$/m);
    assert.match(fullPlan.output, /^candidate-count=1$/m);
    assert.doesNotMatch(fullPlan.output, new RegExp(docsSha1));
    assert.doesNotMatch(fullPlan.output, new RegExp(codeOnlySha));
    assert.match(fullPlan.output, new RegExp(docsSha2));
    assert.match(fullPlan.output, /\.changeset\/bump\.md/);

    // Write checkpoint against the current docs-live baseline and mainHead.
    const checkpointFile = join(mkdtempSync(join(tmpdir(), 'e2e-docs-sync-cp-')), 'checkpoint.json');
    roots.push(dirname(checkpointFile));
    const cp = runCli(repo.work, 'checkpoint', { TARGET_SHA: mainHead, CHECKPOINT_OUT_FILE: checkpointFile });
    assert.equal(cp.status, 0, cp.stderr);

    // Same baseline + checkpoint at mainHead: nothing new to evaluate.
    const caughtUp = runCli(repo.work, 'plan', { TARGET_SHA: mainHead, CHECKPOINT_FILE: checkpointFile });
    assert.equal(caughtUp.status, 0, caughtUp.stderr);
    assert.match(caughtUp.output, /^has-candidates=false$/m);
    assert.match(caughtUp.output, /^candidate-count=0$/m);

    // A release advances origin/docs-live to release2Sha (an ancestor of mainHead):
    // checkpoint baseline no longer matches, so docsSha2 is re-evaluated.
    repo.runGit('push', '--force', 'origin', `${release2Sha}:refs/heads/docs-live`);
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const rescanned = runCli(repo.work, 'plan', { TARGET_SHA: mainHead, CHECKPOINT_FILE: checkpointFile });
    assert.equal(rescanned.status, 0, rescanned.stderr);
    assert.match(rescanned.output, /^has-candidates=true$/m);
    assert.match(rescanned.output, /^candidate-count=1$/m);
    assert.match(rescanned.output, new RegExp(docsSha2));
  });

  it('supports single-commit COMMIT_SHA planning and skips commits already on origin/docs-live', () => {
    const repo = makeRepo();
    const docsSha = repo.commitFile('docs/index.mdx', '# Updated\n', 'docs: update');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const single = runCli(repo.work, 'plan', { COMMIT_SHA: docsSha });
    assert.equal(single.status, 0, single.stderr);
    assert.match(single.output, /^has-candidates=true$/m);
    assert.match(single.output, new RegExp(docsSha));

    const alreadyReleased = runCli(repo.work, 'plan', { COMMIT_SHA: repo.releaseSha });
    assert.equal(alreadyReleased.status, 0, alreadyReleased.stderr);
    assert.match(alreadyReleased.output, /^has-candidates=false$/m);
  });

  it('caps candidates per run and resumes remaining backlog from the evaluated checkpoint', () => {
    const repo = makeRepo();
    const docs1 = repo.commitFile('docs/one.mdx', '# One\n', 'docs: add one');
    const docs2 = repo.commitFile('docs/two.mdx', '# Two\n', 'docs: add two');
    const docs3 = repo.commitFile('docs/three.mdx', '# Three\n', 'docs: add three');
    const mainHead = repo.runGit('rev-parse', 'HEAD');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const batch1 = runCli(repo.work, 'plan', { TARGET_SHA: mainHead, MAX_CANDIDATES: '2' });
    assert.equal(batch1.status, 0, batch1.stderr);
    assert.match(batch1.output, /^candidate-count=2$/m);
    assert.match(batch1.output, new RegExp(`^evaluated-sha=${docs2}$`, 'm'));
    assert.match(batch1.output, /^has-more=true$/m);
    assert.match(batch1.output, new RegExp(`- \`${docs1}\``));
    assert.match(batch1.output, new RegExp(`- \`${docs2}\``));
    assert.doesNotMatch(batch1.output, new RegExp(`- \`${docs3}\``));

    const checkpointFile = join(mkdtempSync(join(tmpdir(), 'e2e-docs-sync-batch-cp-')), 'checkpoint.json');
    roots.push(dirname(checkpointFile));
    const cp = runCli(repo.work, 'checkpoint', {
      EVALUATED_SHA: docs2,
      TARGET_SHA: mainHead,
      CHECKPOINT_OUT_FILE: checkpointFile,
    });
    assert.equal(cp.status, 0, cp.stderr);

    const batch2 = runCli(repo.work, 'plan', {
      TARGET_SHA: mainHead,
      MAX_CANDIDATES: '2',
      CHECKPOINT_FILE: checkpointFile,
    });
    assert.equal(batch2.status, 0, batch2.stderr);
    assert.match(batch2.output, /^candidate-count=1$/m);
    assert.match(batch2.output, new RegExp(`^evaluated-sha=${mainHead}$`, 'm'));
    assert.match(batch2.output, /^has-more=false$/m);
    assert.doesNotMatch(batch2.output, new RegExp(docs1));
    assert.doesNotMatch(batch2.output, new RegExp(docs2));
    assert.match(batch2.output, new RegExp(docs3));
  });

  it('deterministically applies selected commits, strips non-docs paths, and routes conflicts to a branch', () => {
    const repo = makeRepo();
    // Unreleased commit modifies docs/index.mdx line 1.
    repo.commitFile('docs/index.mdx', '# Unreleased API\n', 'feat: unreleased docs change');
    // Later commit modifies the same line -> conflicts when cherry-picked onto docs-live.
    const conflictSha = repo.commitFile('docs/index.mdx', '# Unreleased API v2\n', 'docs: edit conflicted heading');
    // Mixed commit touches both an allowed non-ASCII docs file and a disallowed skill file.
    const mixedSha = repo.commitFiles(
      {
        'docs/日本語.mdx': '# 日本語\n',
        'skills/e2e/SKILL.md': 'skill change\n',
      },
      'docs: add Japanese guide alongside skill update',
    );
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    // `select` validates structured decisions against planned candidates.
    const sel = runCli(repo.work, 'select', {
      CANDIDATE_SHAS: JSON.stringify([conflictSha, mixedSha]),
      DECISIONS_JSON: JSON.stringify({
        decisions: [
          { sha: conflictSha, action: 'pick', reason: 'wording fix' },
          { sha: mixedSha, action: 'pick', reason: 'new guide for released API' },
        ],
      }),
    });
    assert.equal(sel.status, 0, sel.stderr);
    assert.match(sel.output, /^has-selected=true$/m);

    // `apply` routes conflictSha to its conflict branch and applies only the allowed file from mixedSha.
    const applied = runCli(repo.work, 'apply', {
      SELECTED_SHAS: JSON.stringify([conflictSha, mixedSha]),
      SKIP_CHECKS: '1',
    });
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.output, /^applied-count=1$/m);
    assert.ok(applied.output.includes(`applied-shas=${JSON.stringify([mixedSha])}\n`));
    assert.ok(applied.output.includes(`conflicted-shas=${JSON.stringify([conflictSha])}\n`));

    // Conflict branch exists with provenance trailer so merging it prevents re-opening a duplicate PR.
    const branch = conflictBranchName(conflictSha);
    assert.equal(repo.runGit('rev-parse', '--verify', `refs/heads/${branch}`).length, 40);
    assert.match(
      repo.runGit('show', '-s', '--format=%B', branch),
      new RegExp(`\\(cherry picked from commit ${conflictSha}\\)`),
    );
    assert.equal(repo.runGit('branch', '--show-current'), 'docs-live');
    assert.equal(readFileSync(join(repo.work, 'docs/日本語.mdx'), 'utf8'), '# 日本語\n');
    assert.equal(
      repo.runGit('status', '--porcelain'),
      '',
    );

    // `verify` passes with provenance matching EXPECTED_SHAS.
    const ok = runCli(repo.work, 'verify', { EXPECTED_SHAS: JSON.stringify([conflictSha, mixedSha]) });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.output, /^has-commits=true$/m);
    assert.match(ok.output, /^commit-count=1$/m);

    // After a maintainer resolves and merges the conflict branch into docs-live,
    // `plan` skips conflictSha instead of opening another duplicate conflict PR.
    const conflictMsg = repo.runGit('show', '-s', '--format=%B', branch);
    repo.commitFile('docs/index.mdx', '# Resolved docs-live\n', conflictMsg);
    repo.runGit('push', 'origin', 'docs-live');
    repo.runGit('fetch', 'origin');
    const replan = runCli(repo.work, 'plan');
    assert.equal(replan.status, 0, replan.stderr);
    assert.doesNotMatch(replan.output, new RegExp(conflictSha));
  });

  it('handles deletions alongside conflicts, modify/delete conflicts, and inherited cherry-pick trailers', () => {
    const repo = makeRepo();
    const pageToDelete = repo.commitFile('docs/old.mdx', '# Old v1\n', 'docs: add old page');
    const modifyDeleteTarget = repo.commitFile('docs/stale.mdx', '# Stale v1\n', 'docs: add stale page');
    // Seed docs-live with both pages so we can exercise deletions and modify/delete conflicts.
    repo.runGit('push', 'origin', 'main');
    repo.runGit('push', '--force', 'origin', 'HEAD:refs/heads/docs-live');
    repo.runGit('fetch', 'origin');

    // Diverge docs-live on docs/stale.mdx so deleting it on main triggers a modify/delete conflict.
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');
    repo.commitFile('docs/stale.mdx', '# Stale edited on docs-live\n', 'docs: tweak stale on docs-live');
    repo.runGit('push', 'origin', 'docs-live');
    repo.runGit('checkout', 'main');

    // Unreleased edit on docs/index.mdx to cause a conflict on the mixed delete+conflict commit.
    repo.commitFile('docs/index.mdx', '# Main unreleased\n', 'feat: unreleased index edit');

    // 1. Mixed commit that deletes docs/old.mdx, conflicts on docs/index.mdx, and touches skills/.
    rmSync(join(repo.work, 'docs/old.mdx'));
    repo.runGit('rm', 'docs/old.mdx');
    const deleteAndConflictSha = repo.commitFiles(
      {
        'docs/index.mdx': '# Main edit v2\n',
        'skills/e2e/SKILL.md': 'skill change\n',
      },
      'docs: remove old page and update index',
    );

    // 2. Pure deletion of docs/stale.mdx on main -> modify/delete conflict on docs-live.
    repo.runGit('rm', 'docs/stale.mdx');
    repo.runGit('commit', '-m', 'docs: delete stale page');
    const modifyDeleteSha = repo.runGit('rev-parse', 'HEAD');

    // 3. Pure docs commit that already carries an inherited cherry-pick trailer.
    const inheritedTrailerSha = repo.commitFile(
      'docs/inherited.mdx',
      '# Inherited\n',
      `docs: backport note\n\n(cherry picked from commit ${pageToDelete})`,
    );

    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const selected = [deleteAndConflictSha, modifyDeleteSha, inheritedTrailerSha];
    const applied = runCli(repo.work, 'apply', {
      SELECTED_SHAS: JSON.stringify(selected),
      SKIP_CHECKS: '1',
    });
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.output, /^applied-count=1$/m);
    assert.ok(applied.output.includes(`applied-shas=${JSON.stringify([inheritedTrailerSha])}\n`));
    assert.ok(
      applied.output.includes(`conflicted-shas=${JSON.stringify([deleteAndConflictSha, modifyDeleteSha])}\n`),
    );

    // Modify/delete conflict branch preserves the requested deletion of docs/stale.mdx.
    const mdBranch = conflictBranchName(modifyDeleteSha);
    assert.match(
      repo.runGit('diff-tree', '--no-commit-id', '--name-status', '-r', mdBranch),
      /^D\tdocs\/stale\.mdx$/m,
    );
    // Mixed delete+conflict branch exists and leaves docs/old.mdx deleted without skills/.
    const dcBranch = conflictBranchName(deleteAndConflictSha);
    const dcFiles = repo.runGit('diff-tree', '--no-commit-id', '--name-only', '-r', dcBranch);
    assert.match(dcFiles, /docs\/old\.mdx/);
    assert.doesNotMatch(dcFiles, /skills\//);

    // Verification accepts the inherited-trailer commit because its final trailer matches EXPECTED_SHAS.
    const verified = runCli(repo.work, 'verify', { EXPECTED_SHAS: JSON.stringify(selected) });
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.output, /^commit-count=1$/m);
    assert.ok(modifyDeleteTarget.length === 40);
  });

  it('rejects arbitrary unreviewed edits, missing provenance, disallowed paths, and dirty trees', () => {
    const repo = makeRepo();
    const goodSha = repo.commitFile('docs/typo.mdx', 'fixed\n', 'docs: fix typo');
    const badSha = repo.commitFile('packages/core/index.ts', 'export const v = 99;\n', 'feat: bad');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    // No commits yet -> has-commits=false.
    const empty = runCli(repo.work, 'verify');
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.output, /^has-commits=false$/m);

    // Arbitrary hand-edited commit on an allowed docs path without provenance -> rejected.
    repo.commitFile('docs/arbitrary.mdx', 'injected by model\n', 'docs: arbitrary edit');
    const noProvenance = runCli(repo.work, 'verify');
    assert.notEqual(noProvenance.status, 0);
    assert.match(noProvenance.stderr, /provenance trailer/);
    repo.runGit('reset', '--hard', 'origin/docs-live');

    // Fake trailer citing goodSha while touching an unrelated allowed docs file -> rejected.
    repo.commitFile(
      'docs/unrelated.mdx',
      'injected\n',
      `docs: forged trailer\n\n(cherry picked from commit ${goodSha})`,
    );
    const forgedFile = runCli(repo.work, 'verify', { EXPECTED_SHAS: JSON.stringify([goodSha]) });
    assert.notEqual(forgedFile.status, 0);
    assert.match(forgedFile.stderr, /paths not changed in source commit/);
    repo.runGit('reset', '--hard', 'origin/docs-live');

    // Valid cherry-pick of goodSha fails when goodSha is not in EXPECTED_SHAS.
    repo.runGit('cherry-pick', '-x', goodSha);
    const unexpected = runCli(repo.work, 'verify', { EXPECTED_SHAS: '[]' });
    assert.notEqual(unexpected.status, 0);
    assert.match(unexpected.stderr, /not in EXPECTED_SHAS/);

    // Dirty working tree -> fails.
    writeFileSync(join(repo.work, 'docs/untracked.mdx'), 'dirty\n');
    const dirty = runCli(repo.work, 'verify');
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /working tree is not clean/);
    rmSync(join(repo.work, 'docs/untracked.mdx'));

    // Touching a disallowed path in one commit and reverting it in a later commit still fails.
    repo.runGit('cherry-pick', '-x', badSha);
    repo.commitFile(
      'packages/core/index.ts',
      'export const v = 1;\n',
      `revert: restore package file\n\n(cherry picked from commit ${badSha})`,
    );
    const revertedDisallowed = runCli(repo.work, 'verify');
    assert.notEqual(revertedDisallowed.status, 0);
    assert.match(revertedDisallowed.stderr, /disallowed paths/);
    assert.match(revertedDisallowed.stderr, /packages\/core\/index\.ts/);
  });

  it('distinguishes genuine empty cherry-picks from git errors and surfaces failed docs checks', () => {
    const repo = makeRepo();
    const alreadyThereSha = repo.commitFile('docs/already.mdx', '# Same\n', 'docs: add already');
    const checkFailSha = repo.commitFile('docs/broken.mdx', '# Broken\n', 'docs: add broken');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    // Apply the same file content directly on docs-live so cherry-picking alreadyThereSha is empty.
    repo.commitFile('docs/already.mdx', '# Same\n', 'docs: already present on docs-live');
    const emptyPick = runCli(repo.work, 'apply', {
      SELECTED_SHAS: JSON.stringify([alreadyThereSha]),
      SKIP_CHECKS: '1',
    });
    assert.equal(emptyPick.status, 0, emptyPick.stderr);
    assert.match(emptyPick.output, /^applied-count=0$/m);
    assert.match(emptyPick.stdout, /empty cherry-pick/);

    // A non-conflict cherry-pick failure (index.lock held) throws instead of being treated as empty.
    const lockFile = join(repo.work, '.git', 'index.lock');
    writeFileSync(lockFile, 'locked\n');
    try {
      const locked = runCli(repo.work, 'apply', {
        SELECTED_SHAS: JSON.stringify([checkFailSha]),
        SKIP_CHECKS: '1',
      });
      assert.notEqual(locked.status, 0);
      assert.match(locked.stderr, /git cherry-pick failed/);
      assert.match(locked.stderr, /index\.lock/);
    } finally {
      rmSync(lockFile, { force: true });
    }

    // Failing pnpm check saves a failed-check branch with provenance and rolls back docs-live.
    const fakeBin = mkdtempSync(join(tmpdir(), 'e2e-docs-sync-bin-'));
    roots.push(fakeBin);
    const fakePnpm = join(fakeBin, 'pnpm');
    writeFileSync(fakePnpm, '#!/bin/sh\nexit 1\n');
    chmodSync(fakePnpm, 0o755);
    const failedCheck = runCli(repo.work, 'apply', {
      SELECTED_SHAS: JSON.stringify([checkFailSha]),
      PATH: `${fakeBin}${delimiter}${process.env['PATH'] ?? ''}`,
    });
    assert.equal(failedCheck.status, 0, failedCheck.stderr);
    assert.match(failedCheck.output, /^applied-count=0$/m);
    assert.ok(failedCheck.output.includes(`failed-check-shas=${JSON.stringify([checkFailSha])}\n`));
    const failBranch = failedCheckBranchName(checkFailSha);
    assert.equal(repo.runGit('rev-parse', '--verify', `refs/heads/${failBranch}`).length, 40);
    assert.match(
      repo.runGit('show', '-s', '--format=%B', failBranch),
      new RegExp(`\\(cherry picked from commit ${checkFailSha}\\)`),
    );
    assert.equal(repo.runGit('status', '--porcelain'), '');

    // Missing pnpm binary (spawn error) throws and rolls back the unchecked commit.
    const headBeforeSpawnFail = repo.runGit('rev-parse', 'HEAD');
    const noPnpmBin = mkdtempSync(join(tmpdir(), 'e2e-docs-sync-nopnpm-'));
    roots.push(noPnpmBin);
    const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    symlinkSync(gitPath, join(noPnpmBin, 'git'));
    const spawnFail = runCli(repo.work, 'apply', {
      SELECTED_SHAS: JSON.stringify([checkFailSha]),
      PATH: noPnpmBin,
    });
    assert.notEqual(spawnFail.status, 0);
    assert.match(spawnFail.stderr, /failed to spawn pnpm run/);
    assert.equal(repo.runGit('rev-parse', 'HEAD'), headBeforeSpawnFail);

    // Dirty worktree is rejected before apply modifies anything.
    const dirtyFile = join(repo.work, 'docs/local-untracked.mdx');
    writeFileSync(dirtyFile, 'untracked\n');
    try {
      const dirtyApply = runCli(repo.work, 'apply', {
        SELECTED_SHAS: JSON.stringify([checkFailSha]),
        SKIP_CHECKS: '1',
      });
      assert.notEqual(dirtyApply.status, 0);
      assert.match(dirtyApply.stderr, /clean worktree/);
      assert.equal(readFileSync(dirtyFile, 'utf8'), 'untracked\n');
    } finally {
      rmSync(dirtyFile, { force: true });
    }
  });
});
