/**
 * The runner samples machine load around its tests and records it on the
 * report and the `run-finished` event alike.
 */

import { expect, it } from 'vitest';
import type { RunEvent } from '../../src/run/events.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { runProject, runProjectWithConfigFile, workerFakeConfigSource } from '../helpers/run-project.ts';

const SLEEPS = `import { test } from 'e2e';

test('takes a moment', async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 350));
});
`;

it('records the load of a run on the report and the run-finished event', async () => {
  const events: RunEvent[] = [];
  const { outcome, project } = await runProject(
    { 'tests/load.e2e.ts': SLEEPS },
    { config: { cache: 'off' }, runOptions: { onEvent: (event) => void events.push(event) } },
  );
  try {
    expect(outcome.exitCode).toBe(0);
    assertValidReport(outcome.report);
    const load = outcome.report.run.systemLoad;
    expect(load).toBeDefined();
    expect(load!.workers).toBe(1);
    expect(load!.samples).toBeGreaterThanOrEqual(1);
    expect(load!.cpus).toBeGreaterThanOrEqual(1);
    const finished = events.find((event) => event.type === 'run-finished');
    expect(finished?.type === 'run-finished' ? finished.systemLoad : undefined).toEqual(load);
  } finally {
    project.cleanup();
  }
});

it('records observed peak concurrency, not the configured cap or sequential setup plus file units', async () => {
  const quick = (title: string) => `import { test } from 'e2e';\n\ntest('${title}', async () => {\n  await new Promise((resolve) => setTimeout(resolve, 300));\n});\n`;
  const setup = `import { test } from 'e2e';\n\ntest.setup('auth', { sessions: ['auth'] }, async ({ session }) => {\n  await new Promise((resolve) => setTimeout(resolve, 150));\n  await session.save('auth');\n});\n`;
  const dependent = `import { test } from 'e2e';\n\ntest('needs auth', { session: 'auth' }, async () => {\n  await new Promise((resolve) => setTimeout(resolve, 300));\n});\n`;
  // Both files synchronize on disk so the two workers are guaranteed to overlap even if one boots slowly.
  const barrier = (mine: string, other: string) => `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

test('${mine}', async () => {
  writeFileSync(new URL('../${mine}.ready', import.meta.url), '');
  const peer = new URL('../${other}.ready', import.meta.url);
  const deadline = Date.now() + 10_000;
  while (!existsSync(peer) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!existsSync(peer)) throw new Error('peer worker did not start before deadline');
  await new Promise((resolve) => setTimeout(resolve, 300));
});
`;
  for (const [files, workers] of [
    [{ 'tests/one.e2e.ts': quick('one') }, 1],
    [{ 'tests/auth.setup.e2e.ts': setup, 'tests/dependent.e2e.ts': dependent }, 1],
    [{ 'tests/one.e2e.ts': barrier('one', 'two'), 'tests/two.e2e.ts': barrier('two', 'one') }, 2],
  ] as const) {
    const { outcome, project } = await runProjectWithConfigFile(files, { configSource: workerFakeConfigSource(8, "\n  cache: 'off',") });
    try {
      expect(outcome.exitCode).toBe(0);
      expect(outcome.report.run.systemLoad?.workers).toBe(workers);
    } finally {
      project.cleanup();
    }
  }
});
