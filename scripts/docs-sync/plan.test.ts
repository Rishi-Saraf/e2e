import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowedPathsForCommit,
  conflictBranchName,
  disallowedPaths,
  extractSingleCherryPickSource,
  failedCheckBranchName,
  formatGithubOutput,
  formatPrompt,
  isAllowedDocsPath,
  parseCheckpoint,
  parseCherryPickedCommits,
  parseDecisions,
  resolveBaseSha,
  selectApprovedShas,
  selectCandidates,
  sliceCandidateBatch,
  type CandidateCommit,
} from './plan.ts';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';

test('parseCherryPickedCommits extracts all 40-char cherry-pick trailers', () => {
  const log = [
    'docs: fix typo (#123)',
    '',
    `(cherry picked from commit ${SHA_A})`,
    '',
    'docs(pl): translate CI pages (#124)',
    '',
    `(cherry picked from commit ${SHA_B})`,
    '(cherry picked from commit shortsha)',
  ].join('\n');

  assert.deepEqual(parseCherryPickedCommits(log), new Set([SHA_A, SHA_B]));
  assert.equal(extractSingleCherryPickSource(`docs: fix\n\n(cherry picked from commit ${SHA_A})`), SHA_A);
  assert.equal(extractSingleCherryPickSource('docs: hand-edited without trailer'), undefined);
  // Uses the last trailer (the direct source appended by `git cherry-pick -x`)
  // when the source commit on `main` inherited an earlier cherry-pick trailer.
  assert.equal(
    extractSingleCherryPickSource(`(cherry picked from commit ${SHA_A})\n(cherry picked from commit ${SHA_B})`),
    SHA_B,
  );
});

test('selectCandidates skips already-picked commits while keeping order', () => {
  const commits: CandidateCommit[] = [
    { sha: SHA_A, subject: 'first', docFiles: ['docs/index.mdx'], otherFiles: [] },
    { sha: SHA_B, subject: 'second', docFiles: ['docs/web.mdx'], otherFiles: [] },
    { sha: SHA_C, subject: 'third', docFiles: ['examples/examples.json'], otherFiles: [] },
  ];

  const selected = selectCandidates(commits, new Set([SHA_B]));
  assert.deepEqual(
    selected.map((commit) => commit.sha),
    [SHA_A, SHA_C],
  );
});

test('isAllowedDocsPath permits docs, examples registry, icons, and the examples check map only', () => {
  for (const path of [
    'docs/quickstart.mdx',
    'docs/ja/index.mdx',
    'docs/examples/espresso/e2e.config.ts',
    'examples/examples.json',
    'examples/icons/vercel.svg',
    'scripts/check-docs-examples.ts',
  ]) {
    assert.equal(isAllowedDocsPath(path), true, path);
  }

  for (const path of [
    'docs/package.json',
    'packages/core/src/index.ts',
    '.changeset/new-feature.md',
    '.github/workflows/site.yml',
    'examples/next-app/package.json',
    'scripts/check-docs-versions.ts',
    'skills/e2e/SKILL.md',
    'package.json',
  ]) {
    assert.equal(isAllowedDocsPath(path), false, path);
  }
});

test('allowedPathsForCommit keeps check-docs-examples.ts only when docs/examples/ also changed', () => {
  assert.deepEqual(
    allowedPathsForCommit(['docs/quickstart.mdx', 'scripts/check-docs-examples.ts']),
    ['docs/quickstart.mdx'],
  );
  assert.deepEqual(
    allowedPathsForCommit([
      'docs/migrate/espresso.mdx',
      'docs/examples/espresso/e2e.config.ts',
      'scripts/check-docs-examples.ts',
      'skills/migrate-to-e2e/SKILL.md',
    ]),
    [
      'docs/migrate/espresso.mdx',
      'docs/examples/espresso/e2e.config.ts',
      'scripts/check-docs-examples.ts',
    ],
  );
});

test('disallowedPaths returns only forbidden paths', () => {
  assert.deepEqual(
    disallowedPaths([
      'docs/index.mdx',
      'packages/e2e/src/cli.ts',
      'examples/examples.json',
      '.changeset/foo.md',
    ]),
    ['packages/e2e/src/cli.ts', '.changeset/foo.md'],
  );
});

test('formatGithubOutput wraps multiline values with the nonce delimiter', () => {
  assert.equal(
    formatGithubOutput('prompt', 'line 1\nline 2', 'deadbeef'),
    'prompt<<__DOCS_SYNC_deadbeef__\nline 1\nline 2\n__DOCS_SYNC_deadbeef__\n',
  );
});

test('formatPrompt describes read-only classification with candidates and unreleased context', () => {
  const prompt = formatPrompt({
    candidates: [
      {
        sha: SHA_A,
        subject: 'docs: clarify quickstart (#3000)',
        docFiles: ['docs/quickstart.mdx'],
        otherFiles: [],
      },
      {
        sha: SHA_B,
        subject: 'docs(migrate): add Espresso guide (#2959)',
        docFiles: ['docs/migrate/espresso.mdx', 'scripts/check-docs-examples.ts'],
        otherFiles: ['skills/migrate-to-e2e/SKILL.md'],
      },
    ],
    mergeBase: SHA_C,
    targetSha: SHA_B,
    pendingChangesets: ['.changeset/unify-app-context.md'],
    unreleasedCodeCommits: ['cd3ecba88 feat(core)!: unify app, context, and screen'],
  });

  assert.match(prompt, new RegExp(SHA_A));
  assert.match(prompt, new RegExp(SHA_B));
  assert.match(prompt, /\.changeset\/unify-app-context\.md/);
  assert.match(prompt, /unify app, context, and screen/);
  assert.match(prompt, /Do NOT edit any files/);
  assert.match(prompt, /read-only classifier/);
});

test('parseDecisions and selectApprovedShas enforce schema and candidate membership', () => {
  const raw = JSON.stringify({
    decisions: [
      { sha: SHA_C, action: 'pick', reason: 'typo fix' },
      { sha: SHA_B, action: 'skip', reason: 'documents unreleased API' },
      { sha: SHA_A, action: 'pick', reason: 'broken link fix' },
    ],
  });
  const decisions = parseDecisions(raw);
  // Preserves planned chronological order [SHA_A, SHA_B, SHA_C].
  assert.deepEqual(selectApprovedShas([SHA_A, SHA_B, SHA_C], decisions), [SHA_A, SHA_C]);

  // Rejects an unrequested SHA (pick or skip), missing candidates, or duplicate decisions.
  assert.throws(
    () => selectApprovedShas([SHA_A], [{ sha: SHA_B, action: 'pick', reason: 'injected' }]),
    /not in the planned candidate batch/,
  );
  assert.throws(
    () => selectApprovedShas([SHA_A, SHA_B], [{ sha: SHA_A, action: 'pick', reason: 'only one' }]),
    /missing decision\(s\)/,
  );
  assert.throws(
    () =>
      selectApprovedShas(
        [SHA_A],
        [
          { sha: SHA_A, action: 'pick', reason: 'first' },
          { sha: SHA_A, action: 'skip', reason: 'duplicate' },
        ],
      ),
    /duplicate decision/,
  );

  // Rejects malformed JSON or invalid actions.
  assert.throws(() => parseDecisions('not-json'), /not valid JSON/);
  assert.throws(
    () => parseDecisions(JSON.stringify({ decisions: [{ sha: SHA_A, action: 'merge', reason: 'bad' }] })),
    /must be "pick" or "skip"/,
  );
});

test('conflictBranchName and failedCheckBranchName format stable per-commit branch names', () => {
  assert.equal(conflictBranchName(SHA_A), 'docs-sync/conflict-aaaaaaaaaaaa');
  assert.equal(failedCheckBranchName(SHA_A), 'docs-sync/check-failed-aaaaaaaaaaaa');
});

test('parseCheckpoint accepts valid 40-char SHAs and rejects malformed payloads', () => {
  const valid = JSON.stringify({ mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C });
  assert.deepEqual(parseCheckpoint(valid), { mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C });
  assert.equal(parseCheckpoint('not-json'), undefined);
  assert.equal(parseCheckpoint(JSON.stringify({ mergeBase: 'short', docsHead: SHA_B, targetSha: SHA_C })), undefined);
  assert.equal(parseCheckpoint(JSON.stringify({ mergeBase: SHA_A, docsHead: SHA_B })), undefined);
});

test('resolveBaseSha advances only when the docs-live baseline matches', () => {
  const checkpoint = { mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C };

  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_B, checkpoint, canAdvanceTo: () => true }),
    SHA_C,
  );
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_B, docsHead: SHA_B, checkpoint, canAdvanceTo: () => true }),
    SHA_B,
  );
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_C, checkpoint, canAdvanceTo: () => true }),
    SHA_A,
  );
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_B, checkpoint, canAdvanceTo: () => false }),
    SHA_A,
  );
});

test('sliceCandidateBatch caps oversized backlogs and checkpoints at the last evaluated commit', () => {
  const commits: CandidateCommit[] = [
    { sha: SHA_A, subject: 'first', docFiles: ['docs/a.mdx'], otherFiles: [] },
    { sha: SHA_B, subject: 'second', docFiles: ['docs/b.mdx'], otherFiles: [] },
    { sha: SHA_C, subject: 'third', docFiles: ['docs/c.mdx'], otherFiles: [] },
  ];

  const capped = sliceCandidateBatch(commits, SHA_C, 2);
  assert.deepEqual(
    capped.candidates.map((c) => c.sha),
    [SHA_A, SHA_B],
  );
  assert.equal(capped.evaluatedSha, SHA_B);
  assert.equal(capped.hasMore, true);

  const complete = sliceCandidateBatch(commits, SHA_C, 3);
  assert.equal(complete.candidates.length, 3);
  assert.equal(complete.evaluatedSha, SHA_C);
  assert.equal(complete.hasMore, false);
});
