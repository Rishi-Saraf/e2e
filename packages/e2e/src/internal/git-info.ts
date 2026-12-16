/**
 * Where the code under test came from, for the report. A verdict without a
 * commit cannot be joined to the pull request that produced the code, and a
 * platform that shows trust per test over time needs that join. Best-effort
 * and quick: git is asked with a one-second budget, and a checkout without
 * git falls back to what CI tells the process. Nothing here fails a run.
 */

import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { COMMIT_HASH, GIT_MAX_BUFFER, git, runGit } from './git.ts';

export interface GitInfo {
  /** The commit the working tree is checked out at. */
  readonly commit: string;
  /** The branch name; absent on a detached HEAD or when only the commit is known. */
  readonly branch?: string;
  /** True when tracked files differ from the commit; absent when git could not say. */
  readonly dirty?: boolean;
}

/** True when `projectRoot` sits inside a directory tree containing `.git` (file or directory) or git env overrides are set. */
function maybeInGitRepo(projectRoot: string, env: NodeJS.ProcessEnv): boolean {
  if (
    env['GIT_DIR'] !== undefined ||
    env['GIT_WORK_TREE'] !== undefined ||
    process.env['GIT_DIR'] !== undefined ||
    process.env['GIT_WORK_TREE'] !== undefined
  ) return true;
  let dir = path.resolve(projectRoot);
  try {
    dir = realpathSync(dir);
  } catch {
    // Keep the lexical path when the directory cannot be resolved.
  }
  for (;;) {
    if (existsSync(path.join(dir, '.git')) || (existsSync(path.join(dir, 'HEAD')) && existsSync(path.join(dir, 'objects')))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Parses `git status --porcelain=v2 --branch --untracked-files=no` output into `GitInfo`. */
function parseStatusV2(output: string): GitInfo | undefined {
  let commit: string | undefined;
  let branch: string | undefined;
  let dirty = false;
  for (const rawLine of output.split(/\r?\n/u)) {
    if (rawLine === '') continue;
    if (rawLine.startsWith('# branch.oid ')) {
      commit = rawLine.slice('# branch.oid '.length);
    } else if (rawLine.startsWith('# branch.head ')) {
      branch = rawLine.slice('# branch.head '.length);
    } else if (!rawLine.startsWith('# ')) {
      dirty = true;
    }
  }
  if (commit === undefined || !COMMIT_HASH.test(commit)) return undefined;
  return {
    commit,
    ...(branch === undefined || branch === '' || branch === '(detached)' ? {} : { branch }),
    dirty,
  };
}

/**
 * The commit, branch, and cleanliness of `projectRoot`: from git when it
 * answers, else from the CI variables GitHub Actions sets, else undefined.
 */
export async function detectGit(projectRoot: string, env: NodeJS.ProcessEnv): Promise<GitInfo | undefined> {
  if (maybeInGitRepo(projectRoot, env)) {
    // One git process covers commit, branch, and tracked cleanliness together.
    // Use the large buffer so big modified working trees do not overflow 1 MiB and drop `dirty`.
    let statusV2: string | undefined;
    try {
      const result = await runGit(
        projectRoot,
        ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=no'],
        { signal: AbortSignal.timeout(1_000), maxBuffer: GIT_MAX_BUFFER },
      );
      statusV2 = result.exitCode === 0 ? result.stdout.trim() : undefined;
    } catch {
      statusV2 = undefined;
    }
    if (statusV2 !== undefined) {
      const info = parseStatusV2(statusV2);
      if (info !== undefined) return info;
    } else {
      // Keep commit and branch provenance when working-tree scanning times out or fails.
      const [commit, branch] = await Promise.all([
        git(projectRoot, ['rev-parse', 'HEAD']),
        git(projectRoot, ['symbolic-ref', '--short', 'HEAD']),
      ]);
      if (commit !== undefined && COMMIT_HASH.test(commit)) {
        return { commit, ...(branch === undefined || branch === '' ? {} : { branch }) };
      }
    }
  }
  const ciCommit = env['GITHUB_SHA'];
  if (ciCommit === undefined || !COMMIT_HASH.test(ciCommit)) return undefined;
  const ciBranch = env['GITHUB_HEAD_REF'] || env['GITHUB_REF_NAME'];
  return { commit: ciCommit, ...(ciBranch === undefined || ciBranch === '' ? {} : { branch: ciBranch }) };
}

/** `git` with `redact` applied to its branch name, which its author chose. */
export function redactGit(info: GitInfo | undefined, redact: (text: string) => string): GitInfo | undefined {
  if (info?.branch === undefined) return info;
  return { ...info, branch: redact(info.branch) };
}
