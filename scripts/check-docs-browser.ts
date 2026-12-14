/** Keep the browser protocol out of public docs, agent instructions, and release notes. */
import { globSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseChangesetFile } from '@changesets/parse';
import { pages } from './docs-pages.ts';
import { REPO_ROOT } from './public-packages.ts';

const files = [
  ...pages(join(REPO_ROOT, 'docs')).map((path) => relative(REPO_ROOT, path)),
  ...globSync(['README.md', 'packages/*/README.md', 'docs/snippets/*.jsx', 'skills/e2e/**/*.md', '.changeset/*.md'], { cwd: REPO_ROOT, exclude: ['.changeset/README.md'] }),
];

for (const file of files) {
  const text = readFileSync(join(REPO_ROOT, file), 'utf8');
  // Changeset frontmatter names the workspace package, but only the summary reaches readers.
  const content = file.startsWith('.changeset') ? parseChangesetFile(text).summary : text;
  if (/\bbidi\b|\bE2E_BIDI_/i.test(content) || /\bBidi[A-Z]/.test(content)) {
    process.stderr.write(`${file}: document browser tests with @e2e-dev/web and web() instead of the internal browser protocol\n`);
    process.exitCode = 1;
  }
}
