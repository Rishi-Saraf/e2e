/**
 * `scrollUntilVisible` in a real browser through the runner: a row of a
 * page that isn't windowed is in the tree and reads as visible below the
 * fold, so the first read finds it, and the search brings it into the
 * viewport without a wheel step.
 */

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject, resultByTitle, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const SUITE = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('brings a row below the fold into view on the first read', async ({ app, screen }) => {
  await app.open();
  const row = screen.getByRole('button', { name: 'Row 60', exact: true });
  await expect(row).not.toBeInViewport();
  await screen.scrollUntilVisible(row);
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect(screen.getByRole('status', 'Wheel events')).toHaveText('0');
});
`;

const ROWS = Array.from({ length: 80 }, (_, index) => `<button style="display: block; height: 40px">Row ${String(index + 1)}</button>`).join('');

const PAGE = `<!doctype html>
<title>Rows</title>
<body style="margin: 0">
  <p role="status" aria-label="Wheel events" style="position: fixed; top: 0; right: 0; margin: 0">0</p>
  ${ROWS}
  <script>
    let wheels = 0;
    addEventListener('wheel', () => {
      wheels += 1;
      document.querySelector('[role=status]').textContent = String(wheels);
    });
  </script>
</body>`;

describe('scrollUntilVisible on the web', () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    project = createProject({ 'tests/rows.e2e.ts': SUITE, 'site/index.html': PAGE });
    outcome = await runExisting(project, { appUrl: pathToFileURL(path.join(project.dir, 'site', 'index.html')).href });
  });

  afterAll(() => project?.cleanup());

  it('brings a row below the fold of a page that is not windowed into the viewport, with no wheel step', () => {
    const result = resultByTitle(outcome, 'brings a row below the fold into view on the first read');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
  });
});
