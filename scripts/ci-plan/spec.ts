/**
 * Plans a run of `.github/workflows/spec.yml` (its `changes` job): a pull
 * request runs the jobs its files reach (`plan.ts`), anything else runs
 * every job. Writes the plan to `GITHUB_OUTPUT` and the job summary, or
 * prints it when run outside Actions.
 *
 * Usage: `node scripts/ci-plan/spec.ts [--event <name>] [--base <rev>]`.
 * The event defaults to `GITHUB_EVENT_NAME`; the workflow passes
 * `compatibility` for a nightly run, whatever event called it. A pull
 * request's files are its merge commit's diff against the base branch,
 * `HEAD^1`, which the checkout fetches with `fetch-depth: 2`; a `HEAD` that
 * is no merge commit runs every job. `--base` diffs `<rev>...HEAD` instead,
 * to try a branch locally.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { packagesNeedBrowser, planEverything, planPullRequest, type Plan } from './plan.ts';
import { readWorkspace } from './workspace.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const { values } = parseArgs({ options: { event: { type: 'string' }, base: { type: 'string' } } });
const event = values.event ?? process.env['GITHUB_EVENT_NAME'];
if (event === undefined) throw new Error('pass --event or set GITHUB_EVENT_NAME');

const workspace = readWorkspace(ROOT);
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function isMergeCommit(): boolean {
  try {
    git('rev-parse', '--verify', '--quiet', 'HEAD^2');
    return true;
  } catch {
    return false;
  }
}

let plan: Plan;
if (event !== 'pull_request') {
  plan = planEverything(`a ${event} run tests everything`, workspace);
} else if (values.base === undefined && !isMergeCommit()) {
  plan = planEverything('HEAD is no merge commit, so its diff is not what the pull request changes', workspace);
} else {
  const range = values.base === undefined ? ['HEAD^1', 'HEAD'] : [`${values.base}...HEAD`];
  const diff = git('diff', '--name-only', '--no-renames', '-z', ...range);
  plan = planPullRequest(diff.split('\0').filter((file) => file !== ''), workspace);
}

const outputs: Record<string, string> = {
  suites: JSON.stringify(plan.suites),
  packages: plan.packages === 'all' ? 'all' : plan.packages.join(' '),
  'packages-browser': String(packagesNeedBrowser(plan.packages)),
  testbed: String(plan.testbed),
  'bidi-testbed': String(plan.bidiTestbed),
  bun: String(plan.bun),
  install: String(plan.install),
  crates: String(plan.crates),
  native: String(plan.native),
  'native-windows': String(plan.nativeWindows),
  electron: String(plan.electron),
};

const yes = (run: boolean): string => (run ? 'runs' : 'skipped');
const summary = [
  '### spec plan',
  '',
  plan.full === undefined ? `Tests reached: ${plan.affected.join(', ') || 'none'}` : `Every job: ${plan.full}.`,
  '',
  '| Job | Plan |',
  '| --- | --- |',
  `| test | ${plan.suites.join(', ') || 'skipped'} |`,
  `| test (packages) | ${plan.packages === 'all' ? 'all' : plan.packages.join(', ') || 'skipped'} |`,
  `| testbed | ${yes(plan.testbed)} |`,
  `| bidi-testbed | ${yes(plan.bidiTestbed)} |`,
  `| bun | ${yes(plan.bun)} |`,
  `| install | ${yes(plan.install)} |`,
  `| crates | ${yes(plan.crates)} |`,
  `| native | ${yes(plan.native)} |`,
  `| native-windows | ${yes(plan.nativeWindows)} |`,
  `| electron, electron-windows | ${yes(plan.electron)} |`,
  '',
].join('\n');

const outputFile = process.env['GITHUB_OUTPUT'];
if (outputFile === undefined) {
  process.stdout.write(`${JSON.stringify(outputs, null, 2)}\n${summary}`);
} else {
  appendFileSync(outputFile, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined) appendFileSync(summaryFile, summary);
  process.stdout.write(summary);
}
