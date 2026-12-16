import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import {
  createProject,
  listProject,
  runExisting,
  runExistingWithConfigFile,
  runProject,
} from '../helpers/run-project.ts';

function mobileTargets() {
  return [
    { name: 'ios-sim', engine: createFakeEngine({ platform: 'ios', storage: true }).engine, app: FAKE_APP },
    { name: 'android-emu', engine: createFakeEngine({ platform: 'android', storage: true }).engine, app: FAKE_APP },
  ];
}

function workerMobileConfigSource(workers: number): string {
  return `import type { E2EConfig } from 'e2e';
import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';

export default {
  targets: [
    { name: 'ios-sim', engine: createFakeEngine({ platform: 'ios', storage: true }).engine, app: FAKE_APP },
    { name: 'android-emu', engine: createFakeEngine({ platform: 'android', storage: true }).engine, app: FAKE_APP },
  ],
  workers: ${workers},
} satisfies E2EConfig;
`;
}

describe('disjoint platform and target duplicate titles', () => {
  it(
    'runs only each target\'s matching body for same-titled tests with disjoint platforms, and supports list, grep, and file:line',
    async () => {
      const testFile = `import { appendFileSync } from 'node:fs';
import { describe, test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.DISJOINT_LOG!, entry + '\\n');

describe('Legacy native module', () => {
  test('returns the expected value from each method', { platforms: ['ios'] }, async ({ platform }) => {
    log('inline-ios:' + platform);
  });
  test('returns the expected value from each method', { platforms: ['android'] }, async ({ platform }) => {
    log('inline-android:' + platform);
  });
});

describe('Scoped by group', { platforms: ['ios'] }, () => {
  test('reads native setting', async ({ platform }) => {
    log('group-ios:' + platform);
  });
});

describe('Scoped by group', { platforms: ['android'] }, () => {
  test('reads native setting', async ({ platform }) => {
    log('group-android:' + platform);
  });
});
`;
      const project = createProject({ 'tests/native.e2e.ts': testFile });
      const logPath = path.join(project.dir, 'run.log');
      const previousLog = process.env['DISJOINT_LOG'];
      process.env['DISJOINT_LOG'] = logPath;
      try {
        const outcome = await runExisting(project, {
          config: { targets: mobileTargets(), reporters: ['junit'] },
        });
        expect(outcome.exitCode).toBe(0);
        assertValidReport(outcome.report);

        const entries = readFileSync(logPath, 'utf8').trim().split('\n').toSorted();
        expect(entries).toEqual([
          'group-android:android',
          'group-ios:ios',
          'inline-android:android',
          'inline-ios:ios',
        ]);

        const selected = outcome.report.run.results.filter((result) => result.selected);
        expect(selected.map((result) => [result.targetId, result.titlePath.join(' > '), result.status])).toEqual([
          ['ios-sim', 'Legacy native module > returns the expected value from each method', 'passed'],
          ['android-emu', 'Legacy native module > returns the expected value from each method', 'passed'],
          ['ios-sim', 'Scoped by group > reads native setting', 'passed'],
          ['android-emu', 'Scoped by group > reads native setting', 'passed'],
        ]);
        expect(new Set(outcome.report.run.results.map((result) => result.id)).size).toBe(outcome.report.run.results.length);
        expect(new Set(selected.map((result) => result.testId)).size).toBe(4);

        const xml = readFileSync(path.join(project.dir, '.e2e', 'junit.xml'), 'utf8');
        expect(xml).toContain('Legacy native module &gt; returns the expected value from each method [ios-sim]');
        expect(xml).toContain('Legacy native module &gt; returns the expected value from each method [android-emu]');

        // `list` reports all pairs cleanly with distinct result IDs.
        const listed = await listProject({ 'tests/native.e2e.ts': testFile }, { config: { targets: mobileTargets() } });
        try {
          const runnable = listed.pairs.filter((pair) => pair.disposition === 'run');
          expect(runnable.map((pair) => [pair.target, pair.titlePath.join(' > ')])).toEqual([
            ['ios-sim', 'Legacy native module > returns the expected value from each method'],
            ['ios-sim', 'Scoped by group > reads native setting'],
            ['android-emu', 'Legacy native module > returns the expected value from each method'],
            ['android-emu', 'Scoped by group > reads native setting'],
          ]);
          expect(new Set(listed.pairs.map((pair) => pair.id)).size).toBe(listed.pairs.length);
        } finally {
          listed.project.cleanup();
        }

        // `--grep` selects both platform variants of the matched title.
        const grepped = await listProject(
          { 'tests/native.e2e.ts': testFile },
          { config: { targets: mobileTargets() }, listOptions: { grep: [/reads native setting/] } },
        );
        try {
          expect(
            grepped.pairs
              .filter((pair) => pair.disposition === 'run')
              .map((pair) => [pair.target, pair.title]),
          ).toEqual([
            ['ios-sim', 'reads native setting'],
            ['android-emu', 'reads native setting'],
          ]);
        } finally {
          grepped.project.cleanup();
        }

        // `file:line` selects only the variant declared on that line.
        const androidInlineResult = selected.find(
          (result) => result.targetId === 'android-emu' && result.titlePath[0] === 'Legacy native module',
        );
        expect(androidInlineResult?.source.line).toBeGreaterThan(0);
        const byLine = await listProject(
          { 'tests/native.e2e.ts': testFile },
          {
            config: { targets: mobileTargets() },
            listOptions: { files: [`tests/native.e2e.ts:${androidInlineResult!.source.line}`] },
          },
        );
        try {
          expect(
            byLine.pairs
              .filter((pair) => pair.disposition === 'run')
              .map((pair) => [pair.target, pair.title]),
          ).toEqual([['android-emu', 'returns the expected value from each method']]);
        } finally {
          byLine.project.cleanup();
        }
      } finally {
        if (previousLog === undefined) delete process.env['DISJOINT_LOG'];
        else process.env['DISJOINT_LOG'] = previousLog;
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'runs disjoint-platform tests across child-process workers and reruns only the failed variant on --last-failed',
    async () => {
      const project = createProject({
        'e2e.config.ts': workerMobileConfigSource(2),
        'tests/native.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

const fixed = new URL('./android-fixed', import.meta.url);

test('fetches device token', { platforms: ['ios'] }, async ({ platform }) => {
  if (platform !== 'ios') throw new Error('expected ios, got ' + platform);
});

test('fetches device token', { platforms: ['android'] }, async ({ platform }) => {
  if (platform !== 'android') throw new Error('expected android, got ' + platform);
  if (!existsSync(fixed)) throw new Error('android token failed');
});
`,
      });
      try {
        const first = await runExistingWithConfigFile(project, {});
        expect(first.exitCode).toBe(1);
        assertValidReport(first.report);

        const firstSelected = first.report.run.results.filter((result) => result.selected);
        expect(firstSelected.map((result) => [result.targetId, result.status])).toEqual([
          ['ios-sim', 'passed'],
          ['android-emu', 'failed'],
        ]);

        // Fix Android and rerun with --last-failed: only the Android variant runs.
        writeFileSync(path.join(project.dir, 'tests', 'android-fixed'), 'ok');
        const rerun = await runExistingWithConfigFile(project, { runOptions: { lastFailed: true } });
        expect(rerun.exitCode).toBe(0);
        assertValidReport(rerun.report);

        const rerunSelected = rerun.report.run.results.filter((result) => result.selected);
        expect(rerunSelected.map((result) => [result.targetId, result.titlePath[0], result.status])).toEqual([
          ['android-emu', 'fetches device token', 'passed'],
        ]);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'runs same-titled tests with disjoint targets on their own targets',
    async () => {
      const targets = [
        { name: 'alpha', engine: createFakeEngine({ platform: 'web' }).engine, app: FAKE_APP },
        { name: 'beta', engine: createFakeEngine({ platform: 'web' }).engine, app: FAKE_APP },
      ];
      const project = createProject({
        'tests/targets.e2e.ts': `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.TARGETS_LOG!, entry + '\\n');

test('loads tenant banner', { targets: ['alpha'] }, async () => {
  log('alpha-body');
});

test('loads tenant banner', { targets: ['beta'] }, async () => {
  log('beta-body');
});
`,
      });
      const logPath = path.join(project.dir, 'targets.log');
      const previous = process.env['TARGETS_LOG'];
      process.env['TARGETS_LOG'] = logPath;
      try {
        const outcome = await runExisting(project, { config: { targets } });
        expect(outcome.exitCode).toBe(0);
        assertValidReport(outcome.report);
        expect(readFileSync(logPath, 'utf8').trim().split('\n').toSorted()).toEqual(['alpha-body', 'beta-body']);
        const selected = outcome.report.run.results.filter((result) => result.selected);
        expect(selected.map((result) => [result.targetId, result.titlePath[0], result.status])).toEqual([
          ['alpha', 'loads tenant banner', 'passed'],
          ['beta', 'loads tenant banner', 'passed'],
        ]);
      } finally {
        if (previous === undefined) delete process.env['TARGETS_LOG'];
        else process.env['TARGETS_LOG'] = previous;
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'runs same-titled serial groups with disjoint platforms as separate serial units per target',
    async () => {
      const project = createProject({
        'tests/serial.e2e.ts': `import { appendFileSync } from 'node:fs';
import { describe, test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.SERIAL_LOG!, entry + '\\n');

describe('Checkout', { serial: true, platforms: ['ios'] }, () => {
  let state = '';
  test('step 1', async ({ platform }) => {
    state = 'ios-1:' + platform;
    log(state);
  });
  test('step 2', async ({ platform }) => {
    if (state !== 'ios-1:ios') throw new Error('lost ios state: ' + state);
    log('ios-2:' + platform);
  });
});

describe('Checkout', { serial: true, platforms: ['android'] }, () => {
  let state = '';
  test('step 1', async ({ platform }) => {
    state = 'android-1:' + platform;
    log(state);
  });
  test('step 2', async ({ platform }) => {
    if (state !== 'android-1:android') throw new Error('lost android state: ' + state);
    log('android-2:' + platform);
  });
});
`,
      });
      const logPath = path.join(project.dir, 'serial.log');
      const previous = process.env['SERIAL_LOG'];
      process.env['SERIAL_LOG'] = logPath;
      try {
        const outcome = await runExisting(project, { config: { targets: mobileTargets() } });
        expect(outcome.exitCode).toBe(0);
        assertValidReport(outcome.report);
        expect(existsSync(logPath)).toBe(true);
        const entries = readFileSync(logPath, 'utf8').trim().split('\n');
        expect(entries.filter((line) => line.startsWith('ios-'))).toEqual(['ios-1:ios', 'ios-2:ios']);
        expect(entries.filter((line) => line.startsWith('android-'))).toEqual(['android-1:android', 'android-2:android']);
        expect(outcome.report.run.serialGroups).toHaveLength(2);
        expect(outcome.report.run.serialGroups.map((group) => [group.targetId, group.status])).toEqual([
          ['ios-sim', 'passed'],
          ['android-emu', 'passed'],
        ]);
        expect(new Set(outcome.report.run.serialGroups.map((group) => group.serialId)).size).toBe(2);
      } finally {
        if (previous === undefined) delete process.env['SERIAL_LOG'];
        else process.env['SERIAL_LOG'] = previous;
        project.cleanup();
      }
    },
    120_000,
  );

  it(
    'still fails collection with COLLECTION_ERROR when duplicate titles have overlapping or unconstrained platforms',
    async () => {
      const overlap = await runProject(
        {
          'tests/overlap.e2e.ts': `import { test } from 'e2e';
test('same', { platforms: ['ios', 'web'] }, async () => {});
test('same', { platforms: ['web', 'android'] }, async () => {});
`,
        },
        { config: { targets: mobileTargets() } },
      );
      try {
        expect(overlap.outcome.exitCode).toBe(2);
        expect(overlap.outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
        expect(overlap.outcome.report.run.errors[0]?.message).toContain('duplicate title path same in tests/overlap.e2e.ts');
      } finally {
        overlap.project.cleanup();
      }

      const unconstrained = await runProject(
        {
          'tests/unconstrained.e2e.ts': `import { test } from 'e2e';
test('same', { platforms: ['ios'] }, async () => {});
test('same', async () => {});
`,
        },
        { config: { targets: mobileTargets() } },
      );
      try {
        expect(unconstrained.outcome.exitCode).toBe(2);
        expect(unconstrained.outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
        expect(unconstrained.outcome.report.run.errors[0]?.message).toContain(
          'duplicate title path same in tests/unconstrained.e2e.ts',
        );
      } finally {
        unconstrained.project.cleanup();
      }
    },
    120_000,
  );

  it(
    'does not promote an off-platform member inside a serial group when file:line selects an eligible sibling',
    async () => {
      const { outcome, project } = await runProject(
        {
          'tests/serial-nested.e2e.ts': `import { describe, test } from 'e2e';
describe('flow', { serial: true }, () => {
  describe('variant', { platforms: ['ios'] }, () => {
    test('checks value', async () => {});
  });
  describe('variant', { platforms: ['android'] }, () => {
    test('checks value', async () => {
      throw new Error('android-only test must not run on ios');
    });
  });
});
`,
        },
        {
          config: { targets: mobileTargets() },
          runOptions: { targetIds: ['ios-sim'], files: ['tests/serial-nested.e2e.ts:4'] },
        },
      );
      try {
        assertValidReport(outcome.report);
        expect(outcome.exitCode).toBe(0);
        const passed = outcome.report.run.results.filter((result) => result.selected && result.status === 'passed');
        const unselected = outcome.report.run.results.filter((result) => !result.selected);
        expect(passed).toHaveLength(1);
        expect(passed[0]!.targetId).toBe('ios-sim');
        expect(unselected).toHaveLength(1);
      } finally {
        project.cleanup();
      }
    },
    120_000,
  );
});
