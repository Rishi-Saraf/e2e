/**
 * A target's own `tests` globs: the files a target runs in place of the
 * config's `tests`, the way a Playwright project's `testMatch` and
 * `testIgnore` pick its specs. `e2e list` and `e2e run` agree on the pairs,
 * a test outside a target's globs has no pair on it, and a target without
 * `tests` keeps the config's.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { contentsUnder, createProject, listExisting, runExistingWithConfigFile, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const projects: FixtureProject[] = [];

afterEach(() => {
  for (const created of projects.splice(0)) created.cleanup();
});

const test = (title: string, options = ''): string =>
  `import { test } from 'e2e';\ntest(${JSON.stringify(title)}, ${options === '' ? '' : `${options}, `}async () => {});\n`;

const FILES = {
  'tests/api/users.e2e.ts': test('api users'),
  'tests/ui/home.e2e.ts': test('ui home'),
  'api-only/health.e2e.ts': test('api health'),
};

/** A fake target with `extra` keys spliced in, as config source. */
const fakeTarget = (name: string, extra = ''): string =>
  `{ name: '${name}', engine: createFakeEngine({ storage: true }).engine, app: FAKE_APP${extra} }`;

/** A file-backed config on the fake engine with `targets` as source. */
const configSource = (targets: readonly string[], extra = ''): string => `import type { E2EConfig } from 'e2e';
import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [${targets.join(', ')}],
  workers: 1,
  cache: 'off',${extra}
} satisfies E2EConfig;
`;

const SETUP = "import { test } from 'e2e';\ntest.setup('sign in', { sessions: ['member'] }, async ({ session }) => { await session.save('member'); });\n";

const SPLIT = [
  fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'api-only/**/*.e2e.ts']"),
  fakeTarget('ui', ", tests: ['tests/**/*.e2e.ts', '!tests/api/**']"),
  fakeTarget('all'),
];

/** `[target, title]` for every pair that runs, sorted. */
function runPairs(pairs: readonly { readonly target: string; readonly title: string; readonly disposition: string }[]): string[][] {
  return pairs.filter((pair) => pair.disposition === 'run').map((pair) => [pair.target, pair.title]).toSorted((a, b) => a.join().localeCompare(b.join()));
}

/**
 * The run environment the cases control: the caller's, without CI, APP_URL,
 * or any E2E_ variable, so the developer's shell cannot decide a case.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('E2E_') && !['CI', 'GITHUB_ACTIONS', 'APP_URL'].includes(name)));
  return { ...env, CI: '' };
}

/** `e2e <args>` through the built CLI in `dir`, in the clean environment. */
function cli(dir: string, args: readonly string[], overrides: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...cleanEnv(), ...overrides }, encoding: 'utf8' });
}

/** A run of the project's own config in the clean environment. */
function runIt(created: FixtureProject, runOptions: Parameters<typeof runExistingWithConfigFile>[1]['runOptions'] = {}) {
  return runExistingWithConfigFile(created, { runOptions: { env: cleanEnv(), ...runOptions } });
}

/** A test that fails until `marker` exists beside it. */
const failsUntil = (title: string, marker: string): string =>
  `import { existsSync } from 'node:fs';\nimport { test } from 'e2e';\ntest(${JSON.stringify(title)}, async () => { if (!existsSync(new URL('./${marker}', import.meta.url))) throw new Error('not yet'); });\n`;

function project(files: Readonly<Record<string, string>>): FixtureProject {
  const created = createProject(files);
  projects.push(created);
  return created;
}

describe('a target with its own tests', () => {
  it('lists each test only on the targets whose globs match its file, and a target without tests on the config globs', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const { pairs } = await listExisting(created, { env: cleanEnv() });
    expect(pairs.map((pair) => [pair.target, pair.title, pair.disposition]).toSorted((a, b) => a.join().localeCompare(b.join()))).toEqual([
      ['all', 'api users', 'run'],
      ['all', 'ui home', 'run'],
      ['api', 'api health', 'run'],
      ['api', 'api users', 'run'],
      ['ui', 'ui home', 'run'],
    ]);
  });

  it('keeps pairing every test with each target on the config globs (guard: as on main)', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('one'), fakeTarget('two')]) });
    const { pairs } = await listExisting(created, { env: cleanEnv() });
    expect(runPairs(pairs)).toEqual([
      ['one', 'api users'],
      ['one', 'ui home'],
      ['two', 'api users'],
      ['two', 'ui home'],
    ]);
  });

  it('runs exactly the pairs list shows, in the report too', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.results.map((result) => [result.target.name, result.test.title, result.status]).toSorted((a, b) => a.join().localeCompare(b.join()))).toEqual([
      ['all', 'api users', 'passed'],
      ['all', 'ui home', 'passed'],
      ['api', 'api health', 'passed'],
      ['api', 'api users', 'passed'],
      ['ui', 'ui home', 'passed'],
    ]);
  });

  it('narrows a positional to the targets that match the file it names', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource(SPLIT) });
    const { pairs } = await listExisting(created, { env: cleanEnv(), files: ['tests/api/users.e2e.ts'] });
    expect(runPairs(pairs)).toEqual([['all', 'api users'], ['api', 'api users']]);
  });

  it('keeps the failures of the targets --target left out for the next --last-failed', async () => {
    const created = project({
      'tests/api/a.e2e.ts': failsUntil('api a', 'fixed'),
      'tests/ui/u.e2e.ts': failsUntil('ui u', 'never'),
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'tests/api/fixed'), '');
    const narrowed = await runIt(created, { lastFailed: true, targetIds: ['api'] });
    expect(narrowed.exitCode).toBe(0);
    expect(narrowed.report.run.carried?.results.map((result) => [result.targetId, result.titlePath.join(' > '), result.status])).toEqual([['ui', 'ui u', 'failed']]);
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.report.run.errors).toEqual([]);
    expect(rerun.results.filter((result) => result.selected !== false).map((result) => [result.target.name, result.test.title, result.status])).toEqual([['ui', 'ui u', 'failed']]);
  });

  it('carries no failure for a target whose globs no longer find the file', async () => {
    const created = project({
      'tests/api/a.e2e.ts': failsUntil('api a', 'never'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui')]),
    });
    expect((await runIt(created)).results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed'], ['ui', 'failed']]);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: ['tests/**/*.e2e.ts', '!tests/api/**']")]));
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed']]);
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
  });

  it('refuses a session consumer whose setup file no selected target matches, naming its own globs', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'")]),
    });
    const outcome = await runIt(created);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.report.run.errors.map((error) => error.message).join('\n')).toContain(
      'no setup test produces it; no collected setup test declares a session; target "api" runs its own tests globs ("tests/api/**/*.e2e.ts"), so a setup test is collected for it only from a file they match',
    );
    // The note is for a target that declares tests, the config's globs written again included; a target on the config's says nothing of globs.
    const errorsOf = async (extra: string): Promise<string> => {
      const lone = project({ 'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"), 'e2e.config.ts': configSource([fakeTarget('api', extra)]) });
      return (await runIt(lone)).report.run.errors.map((error) => error.message).join('\n');
    };
    expect(await errorsOf(", tests: 'tests/**/*.e2e.ts'")).toContain('; target "api" runs its own tests globs ("tests/**/*.e2e.ts")');
    const inherited = await errorsOf('');
    expect(inherited).toContain('no setup test produces it; no collected setup test declares a session');
    expect(inherited).not.toContain('runs its own tests globs');
  });

  it('refuses a session consumer whose setup file only another target matches', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/setup/*.e2e.ts'")]),
    });
    const outcome = await runIt(created);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.report.run.errors.map((error) => error.message).join('\n')).toContain(
      'test "api users" in tests/api/users.e2e.ts consumes session "member" on target "api", but its setup test "sign in" is in tests/setup/auth.e2e.ts, which the target\'s tests globs do not match; add tests/setup/auth.e2e.ts to target "api" tests',
    );
  });

  it('names the session a second context starts from when its setup file is the one the target leaves out', async () => {
    const errorsOf = async (files: Readonly<Record<string, string>>, targets: readonly string[]): Promise<string> =>
      (await runIt(project({ ...files, 'e2e.config.ts': configSource(targets) }))).report.run.errors.map((error) => error.message).join('\n');
    const consumer = test('api users', "{ session: 'member', sessions: ['reviewer'] }");
    const reviewer = SETUP.replaceAll('member', 'reviewer').replace('sign in', 'reviewer signs in');
    expect(
      await errorsOf(
        { 'tests/setup/auth.e2e.ts': SETUP, 'tests/setup/reviewer.e2e.ts': reviewer, 'tests/api/users.e2e.ts': consumer },
        [fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'tests/setup/auth.e2e.ts']"), fakeTarget('ui', ", tests: 'tests/setup/*.e2e.ts'")],
      ),
    ).toContain('consumes session "reviewer" on target "api", but its setup test "reviewer signs in" is in tests/setup/reviewer.e2e.ts, which the target\'s tests globs do not match');
    expect(
      await errorsOf({ 'tests/setup/auth.e2e.ts': SETUP, 'tests/api/users.e2e.ts': consumer }, [fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'tests/setup/auth.e2e.ts']")]),
    ).toContain('consumes session "reviewer" but no setup test produces it; setup tests declare "member"; target "api" runs its own tests globs');
  });

  it('runs the setup when the target matches its file', async () => {
    const created = project({
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/api/users.e2e.ts': test('api users', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['tests/api/**/*.e2e.ts', 'tests/setup/*.e2e.ts']")]),
    });
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.filter((result) => result.status === 'passed').map((result) => result.test.title).toSorted()).toEqual(['api users', 'sign in']);
  });

  it('runs the busy target beside one whose globs find no file, with a notice naming that target', async () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('idle', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const notices: string[] = [];
    const outcome = await runIt(created, { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(notices).toContain('target "idle" runs no test: its tests globs ("nowhere/**/*.e2e.ts") pair with none of the collected tests');
    expect(notices.filter((message) => message.includes('runs no test'))).toHaveLength(1);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report.run.targets.map((target) => target.id)).toEqual(['api', 'idle']);
    expect(outcome.results.map((result) => [result.target.name, result.test.title, result.status])).toEqual([['api', 'api users', 'passed']]);
  });

  it('redacts a configured secret written into an idle target\'s glob, in the notice and everywhere the run writes', async () => {
    const value = 'zz-fake-glob-secret-1';
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('idle', `, tests: 'nowhere-${value}/**/*.e2e.ts'`)], `\n  secrets: { tok: '${value}' },`),
    });
    const notices: string[] = [];
    const outcome = await runIt(created, { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(outcome.exitCode).toBe(0);
    expect(notices).toContain('target "idle" runs no test: its tests globs ("nowhere-<secret:tok>/**/*.e2e.ts") pair with none of the collected tests');
    const terminal = cli(created.dir, ['run']);
    expect(terminal.status).toBe(0);
    expect(terminal.stdout + terminal.stderr).toContain('nowhere-<secret:tok>');
    expect(terminal.stdout + terminal.stderr).not.toContain(value);
    expect(contentsUnder(path.join(created.dir, '.e2e')).filter(([, text]) => text.includes(value)).map(([file]) => file)).toEqual([]);
  });

  it('redacts declared and overriding values together in config errors', () => {
    const values = ['fake-token-live-base', 'fake-token-live', 'fake-pass-base', 'fake-pass-live', 'fake-other'];
    const created = project({
      'e2e.config.ts': configSource([fakeTarget('api', `, tests: ['!${values.join('/')}/**']`)], `
  secrets: { token: 'fake-token-live-base', 'declared-secret-1': 'fake-other' },
  credentials: { login: { username: 'member', password: 'fake-pass-base' } },`),
    });
    const result = cli(created.dir, ['list'], { E2E_SECRET_TOKEN: 'fake-token-live', E2E_USER_LOGIN_PASSWORD: 'fake-pass-live' });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(2);
    expect(output).toContain('target "api" tests');
    expect(output).toContain('<secret:token>');
    expect(output).toContain('<secret:login.password>');
    expect(output).toContain('<secret:declared-secret-1>');
    expect(output).not.toContain('<secret:token>-base');
    for (const value of values) expect(output).not.toContain(value);
  });

  it('reports a short basic-auth password before quoting it in a root glob (guard: as on main)', () => {
    const target = "{ name: 'api', engine: createFakeEngine().engine, app: { ...FAKE_APP, basicAuth: { username: 'member', password: '12345' } } }";
    const created = project({ 'e2e.config.ts': configSource([target]).replace("tests: 'tests/**/*.e2e.ts'", "tests: ['!12345/**']") });
    const result = cli(created.dir, ['list']);
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).not.toContain('12345');
    expect(result.stderr).toContain('app.basicAuth.password must be at least 6 characters');
  });

  it('keeps the duplicate target error when each target declares a basic-auth password (guard: as on main)', () => {
    const target = "{ engine: createFakeEngine().engine, app: { ...FAKE_APP, basicAuth: { username: 'member', password: 'fake-pass' } } }";
    const created = project({ 'e2e.config.ts': configSource([target, target]) });
    const result = cli(created.dir, ['list']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('duplicate target name');
    expect(result.stderr).not.toContain('fake-pass');
  });

  it('redacts a basic-auth password even when its target has no name or engine', () => {
    const created = project({
      'e2e.config.ts': configSource([
        fakeTarget('api', ", tests: ['!fake-pass/**']"),
        "{ app: { ...FAKE_APP, basicAuth: { username: 'member', password: 'fake-pass' } } }",
      ]),
    });
    const result = cli(created.dir, ['list']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('target "api" tests');
    expect(result.stdout + result.stderr).not.toContain('fake-pass');
  });

  it('redacts a configured secret from every config error that quotes a glob, a directory, or the output', () => {
    const value = 'zz-fake-glob-secret-2';
    const secrets = `\n  secrets: { tok: '${value}' },`;
    const cases: [string, Record<string, string>, string][] = [
      [configSource([fakeTarget('api', `, tests: ['!${value}/**']`)], secrets), {}, 'target "api" tests'],
      [configSource([fakeTarget('api', `, tests: ['tests/{${value},b}/**/*.e2e.ts']`)], secrets), {}, 'target "api" tests'],
      [configSource([fakeTarget('api', `, tests: './${value}'`)], secrets), { [`${value}/x.e2e.ts`]: test('x') }, 'target "api" tests entry'],
      [configSource([fakeTarget('api', `, tests: 'out/${value}/**/*.e2e.ts'`)], `${secrets}\n  output: 'out',`), {}, 'output "out"'],
      // The config's own globs had the same leak on main.
      [configSource([fakeTarget('api')], `${secrets}\n  output: 'out',`).replace("tests: 'tests/**/*.e2e.ts'", `tests: 'out/${value}/**/*.e2e.ts'`), {}, 'output "out"'],
    ];
    for (const [config, extra, label] of cases) {
      const created = project({ ...FILES, ...extra, 'e2e.config.ts': config });
      for (const args of [['list'], ['run', '--reporter', 'json']]) {
        const result = cli(created.dir, args);
        expect(result.status).toBe(2);
        expect(result.stdout + result.stderr).toContain(label);
        expect(result.stdout + result.stderr).toContain('<secret:tok>');
        expect(result.stdout + result.stderr).not.toContain(value);
      }
      // A config that fails to resolve writes no .e2e; search everything the runs left beside the config.
      expect(contentsUnder(created.dir).filter(([file, text]) => !file.endsWith('e2e.config.ts') && !file.endsWith(`${value}/x.e2e.ts`) && text.includes(value)).map(([file]) => file)).toEqual([]);
    }
    // With a second, invalid declaration the secrets cannot be read, so the error about them stands in.
    const broken = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', `, tests: ['!${value}/**']`)], `\n  secrets: { tok: '${value}', bad: 'x' },`) });
    for (const args of [['list'], ['run', '--reporter', 'json']]) {
      const result = cli(broken.dir, args);
      expect(result.status).toBe(2);
      expect(result.stdout + result.stderr).toMatch(/secrets\.bad|"bad"/);
      expect(result.stdout + result.stderr).not.toContain(value);
    }
  });

  it('refuses one session name produced by two targets\' own setup files, naming the rule', async () => {
    const created = project({
      'tests/admin/setup.e2e.ts': SETUP,
      'tests/shop/setup.e2e.ts': SETUP,
      'e2e.config.ts': configSource([fakeTarget('admin', ", tests: 'tests/admin/**/*.e2e.ts'"), fakeTarget('shop', ", tests: 'tests/shop/**/*.e2e.ts'")]),
    });
    await expect(listExisting(created, { env: cleanEnv() })).rejects.toThrow(
      'session "member" has duplicate producers: setup::tests/admin/setup.e2e.ts::sign%20in and setup::tests/shop/setup.e2e.ts::sign%20in; a session name is one setup test\'s in the whole config, also across targets with their own tests, so name the two apart',
    );
  });

  it('refuses a target tests entry that is not a glob, naming the target', async () => {
    const number = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', tests: 5')]) });
    await expect(listExisting(number, { env: cleanEnv() })).rejects.toThrow(/target "api" tests must be a glob or a list of globs/);
    const exclusions = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['!tests/ui/**']")]) });
    await expect(listExisting(exclusions, { env: cleanEnv() })).rejects.toThrow(/target "api" tests has only "!" exclusions/);
  });

  it('takes a .only on a test only an unselected target runs as one the run did not name; a broken import fails the run, as on main', async () => {
    const focused = project({
      ...FILES,
      'tests/ui/focus.e2e.ts': "import { test } from 'e2e';\ntest.only('ui focused', async () => {});\n",
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    await expect(listExisting(focused, { env: cleanEnv(), targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'api health'], ['api', 'api users']]);
    await expect(listExisting(focused, { env: { ...cleanEnv(), CI: 'true' }, targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'api health'], ['api', 'api users']]);
    const broken = project({
      ...FILES,
      'tests/ui/broken.e2e.ts': "import { test } from 'e2e';\nthrow new Error('half-written ui spec');\n",
      'e2e.config.ts': configSource(SPLIT.slice(0, 2)),
    });
    const api = await runIt(broken, { targetIds: ['api'] });
    expect(api.report.run.errors.map((error) => [error.code, error.message.includes('tests/ui/broken.e2e.ts')])).toEqual([['COLLECTION_ERROR', true]]);
  });

  it('runs on a target only the tests its grep takes and its grepInvert leaves, setups kept, with --grep filtering further', async () => {
    const created = project({
      ...FILES,
      'tests/setup/auth.e2e.ts': SETUP,
      'tests/ui/account.e2e.ts': test('ui account', "{ session: 'member' }"),
      'e2e.config.ts': configSource([fakeTarget('smoke', ', grep: [/home/, /account/, /users/], grepInvert: /users/'), fakeTarget('all')]),
    });
    const listing = listExisting(created, { env: cleanEnv() });
    // The setup runs on smoke for ui account's session, though its title matches no grep.
    await expect(listing.then(({ pairs }) => runPairs(pairs).filter(([target]) => target === 'smoke'))).resolves.toEqual([['smoke', 'sign in'], ['smoke', 'ui account'], ['smoke', 'ui home']]);
    const { pairs } = await listing;
    expect(runPairs(pairs).filter(([target]) => target === 'all')).toEqual([['all', 'api users'], ['all', 'sign in'], ['all', 'ui account'], ['all', 'ui home']]);
    const narrowed = await listExisting(created, { env: cleanEnv(), grep: [/home/], targets: ['smoke'] });
    expect(runPairs(narrowed.pairs)).toEqual([['smoke', 'ui home']]);
    const outcome = await runIt(created, { targetIds: ['smoke'] });
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.filter((result) => result.status === 'passed').map((result) => result.test.title).toSorted()).toEqual(['sign in', 'ui account', 'ui home']);
  });

  it('keeps a serial group whole on a target whose grep takes one member, as --grep does', async () => {
    const created = project({
      'tests/flow.e2e.ts': `import { test } from 'e2e';
let initialized = false;
test.describe('flow', { serial: true }, () => {
  test('step a', async () => { initialized = true; });
  test('step b', async () => { if (!initialized) throw new Error('step a did not run'); });
});
test('other', async () => {});
`,
      'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step b/')]),
    });
    await expect(listExisting(created, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'step a'], ['g', 'step b']]);
    const outcome = await runIt(created);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results.map((result) => [result.test.title, result.status])).toEqual([['step a', 'passed'], ['step b', 'passed']]);
  });

  it('keeps a serial group only for a member that can run, as --grep does: a skipped match pulls no sibling in', async () => {
    const flow = (skip: boolean): string => `import { test } from 'e2e';
test.describe('flow', { serial: true }, () => {
  test('cleanup', async () => {});
  test.describe('checks', ${skip ? '{ skip: true }, ' : ''}() => {
    test('smoke', async () => {});
  });
});
test('smoke elsewhere', async () => {});
`;
    const skipped = project({ 'tests/flow.e2e.ts': flow(true), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /smoke/')]) });
    await expect(listExisting(skipped, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'smoke elsewhere']]);
    const viaCli = await listExisting(skipped, { env: cleanEnv(), grep: [/smoke/], config: undefined });
    expect(runPairs(viaCli.pairs).filter(([, title]) => title === 'cleanup')).toEqual([]);
    const runnable = project({ 'tests/flow.e2e.ts': flow(false), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /smoke/')]) });
    await expect(listExisting(runnable, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'cleanup'], ['g', 'smoke'], ['g', 'smoke elsewhere']]);
  });

  it('takes a .only on a test the target\'s grep keeps off as one the run did not name', async () => {
    const created = project({
      'tests/a.e2e.ts': "import { test } from 'e2e';\ntest('smoke login', async () => {});\ntest.only('slow export', async () => {});\n",
      'e2e.config.ts': configSource([fakeTarget('smoke', ', grep: /smoke/'), fakeTarget('all')]),
    });
    await expect(listExisting(created, { env: cleanEnv(), targets: ['smoke'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['smoke', 'smoke login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['smoke'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['smoke', 'smoke login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['all'] })).rejects.toThrow(/\.only is rejected in CI/);
  });

  it('takes a .only on a test its targets option keeps off the selected target as one the run did not name', async () => {
    const created = project({
      'tests/a.e2e.ts': "import { test } from 'e2e';\ntest('login', async () => {});\ntest('export', { only: true, targets: ['ui'] }, async () => {});\n",
      'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]),
    });
    await expect(listExisting(created, { env: cleanEnv(), targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['ui'] })).rejects.toThrow(/\.only is rejected in CI/);
  });

  it('takes a .only on a test its platforms option keeps off the selected target as one the run did not name', async () => {
    const created = project({
      'tests/a.e2e.ts': "import { test } from 'e2e';\ntest('login', async () => {});\ntest('export', { only: true, platforms: ['ios'] }, async () => {});\n",
      'e2e.config.ts': configSource([fakeTarget('api'), "{ name: 'phone', engine: createFakeEngine({ storage: true, platform: 'ios' }).engine, app: FAKE_APP }"]),
    });
    await expect(listExisting(created, { env: cleanEnv(), targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['api'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['api', 'login']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['phone'] })).rejects.toThrow(/\.only is rejected in CI/);
  });

  it('focuses a describe.only on a target whose grep keeps its inner test.only off, as a test the lines leave out', async () => {
    const created = project({
      'tests/a.e2e.ts': "import { test } from 'e2e';\ntest.describe.only('checkout', () => {\n  test('smoke pays', async () => {});\n  test.only('slow export', async () => {});\n});\ntest('smoke outside', async () => {});\n",
      'e2e.config.ts': configSource([fakeTarget('smoke', ', grep: /smoke/'), fakeTarget('all')]),
    });
    await expect(listExisting(created, { env: cleanEnv(), targets: ['smoke'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['smoke', 'smoke pays']]);
    await expect(listExisting(created, { env: { ...cleanEnv(), CI: 'true' }, targets: ['smoke'] })).rejects.toThrow('.only is rejected in CI: tests/a.e2e.ts::checkout::smoke%20pays');
    // Control: a target that runs the inner .only is narrowed to it, as before.
    await expect(listExisting(created, { env: cleanEnv(), targets: ['all'] }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['all', 'slow export']]);
  });

  it('counts the tests no selected target runs when none is runnable, by the setting that leaves them out', async () => {
    const created = project({
      'tests/api/a.e2e.ts': test('api a'),
      'tests/api/x.e2e.ts': test('other x'),
      'tests/ui/u.e2e.ts': failsUntil('ui u', 'never'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts', grep: /api/"), fakeTarget('ui', ", tests: ['tests/**/*.e2e.ts', '!tests/api/**']")]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    const narrowed = cli(created.dir, ['list', '--last-failed', '--target', 'api']);
    expect(narrowed.status).toBe(2);
    expect(narrowed.stderr).toContain(
      'NO_TESTS: 3 tests were collected but none is runnable: 1 did not fail in the last run, 1 left out by the grep or grepInvert of target "api", 1 in files outside the tests globs of target "api"',
    );
  });

  it('names a credential given as a string by its type, never its value, also beside another config error', () => {
    const value = 'zz-fake-credential-5';
    for (const target of [fakeTarget('api'), fakeTarget('api', ", tests: ['!x/**']")]) {
      const created = project({ ...FILES, 'e2e.config.ts': configSource([target], `\n  credentials: { admin: '${value}' } as never,`) });
      for (const args of [['list'], ['run', '--reporter', 'json']]) {
        const result = cli(created.dir, args);
        expect(result.status).toBe(2);
        expect(result.stdout + result.stderr).toContain('credential "admin" must be an object of { username, password }, got a string');
        expect(result.stdout + result.stderr).not.toContain(value);
      }
    }
  });

  it('lets a serial member the target grep keeps off run only beside one it takes, so the CLI filters still leave the group out', async () => {
    const created = project({
      'tests/flow.e2e.ts': "import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('step a', async () => {});\n  test('step b', { tags: ['slow'] }, async () => {});\n});\n",
      'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step b/')]),
    });
    // Control: the member the grep takes brings its sibling, as --grep does.
    await expect(listExisting(created, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([['g', 'step a'], ['g', 'step b']]);
    for (const args of [['list', '--exclude-tag', 'slow'], ['list', '--grep-invert', 'step b']]) {
      const result = cli(created.dir, args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('NO_TESTS');
    }
    // The sibling has no pair at all then, not a filtered row.
    const left = await listExisting(created, { env: cleanEnv(), excludeTags: ['slow'], passWithNoTests: true });
    expect(left.pairs.map((pair) => [pair.title, pair.disposition])).toEqual([['step b', 'filtered']]);
  });

  it('names only the targets whose globs found the file when their grep leaves no title, and asks what selection asked', async () => {
    const created = project({
      'tests/api/a.e2e.ts': test('api a'),
      'tests/ui/home.e2e.ts': test('home'),
      'tests/flow.e2e.ts': "import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('cleanup', async () => {});\n  test.describe('checks', { skip: true }, () => {\n    test('smoke', async () => {});\n  });\n});\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/ui/**/*.e2e.ts', grep: /checkout/"), fakeTarget('g', ", tests: 'tests/flow.e2e.ts', grep: /smoke/")]),
    });
    const home = cli(created.dir, ['list', 'tests/ui/home.e2e.ts']);
    expect(home.status).toBe(2);
    expect(home.stderr).toContain('NO_TESTS: target "ui" pairs with none of the selected tests: grep /checkout/ (target "ui") leaves none of their titles');
    // A skipped match does not bring its serial sibling onto g, in selection and in the message alike.
    const cleanup = cli(created.dir, ['list', '--target', 'g', 'tests/flow.e2e.ts:3']);
    expect(cleanup.status).toBe(2);
    expect(cleanup.stderr).toContain('NO_TESTS: target "g" pairs with none of the selected tests: grep /smoke/ (target "g") leaves none of their titles');
  });

  it('notes a target whose globs find only setup files as one that runs no test', async () => {
    const created = project({
      ...FILES,
      'tests/setup/auth.e2e.ts': SETUP,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('auth', ", tests: 'tests/setup/*.e2e.ts'")]),
    });
    const notices: string[] = [];
    const outcome = await runIt(created, { onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(outcome.exitCode).toBe(0);
    expect(notices).toContain('target "auth" runs no test: its tests globs ("tests/setup/*.e2e.ts") pair with none of the collected tests');
  });

  it('redacts a secret in the globs and paths a NO_TESTS or a setup COLLECTION_ERROR quotes at selection', () => {
    const value = 'zz-fake-glob-secret-6';
    const created = project({
      'tests/ui/home.e2e.ts': test('ui home'),
      [`${value}/a.e2e.ts`]: test('api a', "{ session: 'member' }"),
      'tests/setup/auth.e2e.ts': SETUP,
      'e2e.config.ts': configSource(
        [fakeTarget('api', `, tests: '${value}/**/*.e2e.ts'`), fakeTarget('ui', `, tests: ['tests/**/*.e2e.ts', '!${value}/**']`)],
        `\n  secrets: { tok: '${value}' },`,
      ),
    });
    for (const [args, code] of [[['list', '--target', 'ui', `${value}/a.e2e.ts`], 'NO_TESTS'], [['list', '--target', 'api'], 'COLLECTION_ERROR']] as const) {
      const result = cli(created.dir, args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(code);
      expect(result.stderr).toContain('<secret:tok>');
      expect(result.stdout + result.stderr).not.toContain(value);
    }
  });

  it('notes nothing for targets without tests or grep when the config globs find no test, as on main', async () => {
    const created = project({ 'e2e.config.ts': configSource([fakeTarget('a'), fakeTarget('b')]) });
    const notices: string[] = [];
    const outcome = await runIt(created, { passWithNoTests: true, onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(outcome.exitCode).toBe(0);
    expect(notices.filter((message) => message.includes('runs no test'))).toEqual([]);
  });

  it('matches a frozen or a global RegExp in grep the same on every test', async () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('frozen', ', grep: Object.freeze(/users|home/)'), fakeTarget('global', ', grep: /users|home/g')]),
    });
    await expect(listExisting(created, { env: cleanEnv() }).then(({ pairs }) => runPairs(pairs))).resolves.toEqual([
      ['frozen', 'api users'],
      ['frozen', 'ui home'],
      ['global', 'api users'],
      ['global', 'ui home'],
    ]);
  });

  it('keeps main\'s reason for a file with setup tests only, and says a grepInvert leaves no title', () => {
    const setupOnly = project({ 'tests/setup-only.e2e.ts': SETUP, 'e2e.config.ts': configSource([fakeTarget('api')]) });
    const listed = cli(setupOnly.dir, ['list']);
    expect(listed.stderr).toContain('1 setup tests, which run only for the sessions selected tests need');
    expect(listed.stderr).not.toContain('registered no tests');
    const inverted = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', grepInvert: /./')]) });
    expect(cli(inverted.dir, ['list']).stderr).toContain('NO_TESTS: target "api" pairs with none of the selected tests: grepInvert /./ (target "api") leaves none of their titles');
  });

  it('refuses a target grep that is not a RegExp, naming the target and not the value', async () => {
    const created = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ", grep: 'users'")]) });
    await expect(listExisting(created, { env: cleanEnv() })).rejects.toThrow('target "api" grep must be a RegExp or a non-empty list of RegExps, got a string');
    const empty = project({ ...FILES, 'e2e.config.ts': configSource([fakeTarget('api', ', grepInvert: []')]) });
    await expect(listExisting(empty, { env: cleanEnv() })).rejects.toThrow('target "api" grepInvert must be a RegExp or a non-empty list of RegExps');
  });

  it('says a target\'s grep matches nothing, notes it in a run, and stops carrying a failure its grep now keeps off', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('api a', 'never'),
      'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api'), fakeTarget('ui', ', grep: /nothing/')]));
    const listed = cli(created.dir, ['list', '--target', 'ui']);
    expect(listed.stderr).toContain('NO_TESTS: target "ui" pairs with none of the selected tests: grep /nothing/ (target "ui") leaves none of their titles; change the target\'s grep or grepInvert');
    const notices: string[] = [];
    const rerun = await runIt(created, { lastFailed: true, onEvent: (event) => { if (event.type === 'notice') notices.push(event.message); } });
    expect(notices).toContain('target "ui" runs no test: its tests globs ("tests/**/*.e2e.ts") and grep /nothing/ pair with none of the collected tests');
    expect(rerun.results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed']]);
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
  });

  it('stops carrying a serial sibling\'s failure once the member its target takes is skipped', async () => {
    const flow = (skip: boolean): string => `import { test } from 'e2e';
test.describe('flow', { serial: true }, () => {
  test('prepare', async () => { throw new Error('boom'); });
  test.describe('checks', ${skip ? '{ skip: true }, ' : ''}() => {
    test('smoke', async () => {});
  });
});
`;
    const created = project({ 'tests/flow.e2e.ts': flow(false), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /smoke/')]) });
    expect((await runIt(created)).results.map((result) => [result.test.title, result.status])).toContainEqual(['prepare', 'failed']);
    writeFileSync(path.join(created.dir, 'tests/flow.e2e.ts'), flow(true));
    const rerun = await runIt(created, { lastFailed: true, passWithNoTests: true });
    expect(rerun.report.run.carried?.results.map((result) => result.titlePath.join(' > ')) ?? []).toEqual([]);
  });

  it('reruns a failed serial member the target grep keeps off with --last-failed, beside the member that brings it', async () => {
    const created = project({
      'tests/flow.e2e.ts': "import { existsSync } from 'node:fs';\nimport { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('step a', async () => {});\n  test('step b', async () => { if (!existsSync(new URL('./fixed', import.meta.url))) throw new Error('not yet'); });\n});\n",
      'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step a/')]),
    });
    expect((await runIt(created)).results.map((result) => [result.test.title, result.status])).toEqual([['step a', 'passed'], ['step b', 'failed']]);
    writeFileSync(path.join(created.dir, 'tests/fixed'), '');
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.results.map((result) => [result.test.title, result.status])).toEqual([['step a', 'passed'], ['step b', 'passed']]);
    expect(rerun.report.run.carried?.results ?? []).toEqual([]);
  });

  it('cuts a serial group the target grep takes one member of alike on every shard, so the shards merge', () => {
    const created = project({
      'tests/flow.e2e.ts': "import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('step a', async () => {});\n  test('step b', async () => {});\n});\n",
      'tests/other.e2e.ts': test('step b other'),
      'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step b/')]),
    });
    for (const shard of ['1', '2']) expect(cli(created.dir, ['run', '--shard', `${shard}/2`, '--output', `s${shard}`]).status).toBe(0);
    const merged = cli(created.dir, ['merge-reports', 's1', 's2', '--output', 'merged']);
    expect(merged.stderr).not.toContain('incompatible shard selection');
    expect(merged.status).toBe(0);
    const report = JSON.parse(readFileSync(path.join(created.dir, 'merged', 'report.json'), 'utf8')) as { run: { results: { titlePath: string[]; status: string }[] } };
    expect(report.run.results.map((result) => [result.titlePath.at(-1) ?? '', result.status]).toSorted((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([
      ['step a', 'passed'],
      ['step b', 'passed'],
      ['step b other', 'passed'],
    ]);
  });

  it('names only the targets whose files hold a selected test when their grep leaves no title, not one whose files hold only setups', () => {
    const created = project({
      'tests/api/setup.e2e.ts': SETUP,
      'tests/ui/home.e2e.ts': test('home'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/ui/**/*.e2e.ts', grep: /checkout/")]),
    });
    const listed = cli(created.dir, ['list']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: target "ui" pairs with none of the selected tests: grep /checkout/ (target "ui") leaves none of their titles');
    expect(listed.stderr).not.toContain('no grep');
  });

  it('says which files of the selected target register no test', () => {
    const created = project({
      'tests/api/users.e2e.ts': test('api users'),
      'tests/ui/empty.e2e.ts': "import 'e2e';\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'tests/ui/**/*.e2e.ts'")]),
    });
    const listed = cli(created.dir, ['list', '--target', 'ui']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: tests/ui/empty.e2e.ts registered no tests');
  });

  it('points the no-file hint at where tests are set, and a JavaScript near miss at its own directory', () => {
    const declared = project({
      'tests/a.test.ts': "export {};\n",
      'e2e.config.ts': configSource([fakeTarget('one', ", tests: 'tests/**/*.e2e.ts'"), fakeTarget('two', ", tests: 'tests/**/*.e2e.ts'")]),
    });
    const listed = cli(declared.dir, ['list']);
    expect(listed.stderr).toContain('rename to *.e2e.ts, or set tests on targets "one", "two" to a glob that matches');
    expect(listed.stderr).not.toContain('tests in the config');
    const javascript = project({ 'api/a.e2e.js': "export {};\n", 'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'api/**/*.e2e.ts'")]) });
    expect(cli(javascript.dir, ['list']).stderr).toContain('set tests on target "api" to a glob such as "api/**/*.e2e.js"');
    const both = project({
      'api/a.e2e.js': "export {};\n",
      'ui/b.e2e.js': "export {};\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'api/**/*.e2e.ts'"), fakeTarget('ui', ", tests: 'ui/**/*.e2e.ts'")]),
    });
    expect(cli(both.dir, ['list']).stderr).toContain('set the tests globs to ones such as "api/**/*.e2e.js" (target "api"); "ui/**/*.e2e.js" (target "ui")');
  });

  it('suggests a JavaScript glob that finds the near miss when the swapped glob would not', () => {
    const hint = (tests: string, file: string): string =>
      cli(project({ [file]: "export {};\n", 'e2e.config.ts': configSource([fakeTarget('api', `, tests: '${tests}'`)]) }).dir, ['list']).stderr;
    expect(hint('api/login.e2e.ts', 'api/other.e2e.js')).toContain('set tests on target "api" to a glob such as "api/**/*.e2e.js"');
    expect(hint('api/*.e2e.ts', 'api/sub/a.e2e.js')).toContain('set tests on target "api" to a glob such as "api/**/*.e2e.js"');
    expect(hint('api/login.e2e.ts', 'api/login.e2e.js')).toContain('set tests on target "api" to a glob such as "api/login.e2e.js"');
  });

  it("keeps a list's ! entries in the JavaScript globs it suggests", () => {
    const hint = (files: readonly string[], targets: readonly string[]): string =>
      cli(project({ ...Object.fromEntries(files.map((file) => [file, "export {};\n"])), 'e2e.config.ts': configSource(targets) }).dir, ['list']).stderr;
    const api = fakeTarget('api', ", tests: ['api/login.e2e.ts', '!api/legacy/**']");
    // The directory the scan read is suggested with the entry, so following the hint runs no file the entry leaves out.
    expect(hint(['api/other.e2e.js', 'api/legacy/old.e2e.js'], [api])).toContain('set tests on target "api" to globs such as "api/**/*.e2e.js", "!api/legacy/**"');
    // A file only another target's scan found, which the entry leaves out, does not widen this list's globs.
    expect(hint(['api/login.e2e.js', 'api/legacy/old.e2e.js'], [api, fakeTarget('legacy', ", tests: 'api/legacy/**/*.e2e.ts'")])).toContain(
      '"api/login.e2e.js", "!api/legacy/**" (target "api"); "api/legacy/**/*.e2e.js" (target "legacy")',
    );
  });

  it('names an example test file the target globs match when no file is found', () => {
    const hint = (tests: string): string => cli(project({ 'e2e.config.ts': configSource([fakeTarget('api', `, tests: '${tests}'`)]) }).dir, ['list']).stderr;
    expect(hint('api/**/*.e2e.ts')).toContain('create a test file such as api/example.e2e.ts, or set tests on target "api"');
    expect(hint('api/login.e2e.ts')).toContain('create a test file such as api/login.e2e.ts, or set tests on target "api"');
  });

  it("carries no failure for a target the test's targets option now keeps it off", async () => {
    const created = project({ 'tests/a.e2e.ts': failsUntil('a', 'never'), 'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]) });
    expect((await runIt(created)).results.map((result) => [result.target.name, result.status])).toEqual([['api', 'failed'], ['ui', 'failed']]);
    writeFileSync(path.join(created.dir, 'tests/a.e2e.ts'), failsUntil('a', 'never').replace('test("a", ', "test(\"a\", { targets: ['api'] }, "));
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.results.filter((result) => result.selected !== false).map((result) => [result.target.name, result.status])).toEqual([['api', 'failed']]);
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
  });

  it('carries no failure of a serial sibling a grep target no longer brings, when the member its grep takes is off its platform', async () => {
    const flow = "import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test.describe('inner', { platforms: ['ios'] }, () => {\n    test('step a', async () => {});\n  });\n  test('step b', async () => { throw new Error('not yet'); });\n});\n";
    const created = project({ 'tests/flow.e2e.ts': flow, 'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]) });
    expect((await runIt(created)).results.filter((result) => result.status === 'failed').map((result) => result.target.name)).toEqual(['api', 'ui']);
    // api's grep takes only step a, which its platforms keep off api, so nothing brings step b there any more.
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api', ', grep: /step a/'), fakeTarget('ui')]));
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.results.filter((result) => result.target.name === 'ui').map((result) => result.status)).toContain('failed');
    expect(rerun.report.run.carried?.results.map((result) => result.targetId) ?? []).toEqual([]);
    expect(rerun.results.filter((result) => result.target.name === 'api' && result.selected !== false).map((result) => result.status)).toEqual([]);
  });

  it.each([
    ['its platforms now keep off the target', ", { platforms: ['ios'] }"],
    ['now skipped', ', { skip: true }'],
  ])('reruns no passed serial member for a failed sibling %s', async (_, options) => {
    const flow = (inner: string): string =>
      `import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('step a', async () => {});\n  test.describe('inner'${inner}, () => {\n    test('step b', async () => { throw new Error('not yet'); });\n  });\n});\n`;
    const created = project({ 'tests/flow.e2e.ts': flow(''), 'e2e.config.ts': configSource([fakeTarget('g', ', grep: /step a/')]) });
    expect((await runIt(created)).results.map((result) => [result.test.title, result.status])).toEqual([['step a', 'passed'], ['step b', 'failed']]);
    writeFileSync(path.join(created.dir, 'tests/flow.e2e.ts'), flow(options));
    const listed = cli(created.dir, ['list', '--last-failed']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS');
  });

  it('keeps a failure only on the targets that still find a file that no longer collects', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('a', 'never'),
      'tests/b.e2e.ts': test('b'),
      'e2e.config.ts': configSource([fakeTarget('api'), fakeTarget('ui')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('api', ", tests: ['tests/**/*.e2e.ts', '!tests/a.e2e.ts']"), fakeTarget('ui')]));
    writeFileSync(path.join(created.dir, 'tests/a.e2e.ts'), "import { test } from 'e2e';\nthrow new Error('now broken');\n");
    const rerun = await runIt(created, { lastFailed: true, passWithNoTests: true, files: ['tests/b.e2e.ts'] });
    expect(rerun.report.run.carried?.results.map((result) => [result.targetId, result.file])).toEqual([['ui', 'tests/a.e2e.ts']]);
  });

  it('drops from the folded report a failure on a target the config no longer declares', async () => {
    const created = project({
      'tests/a.e2e.ts': failsUntil('a', 'fixed'),
      'e2e.config.ts': configSource([fakeTarget('one'), fakeTarget('two')]),
    });
    expect((await runIt(created)).exitCode).toBe(1);
    writeFileSync(path.join(created.dir, 'e2e.config.ts'), configSource([fakeTarget('one')]));
    writeFileSync(path.join(created.dir, 'tests/fixed'), '');
    const rerun = await runIt(created, { lastFailed: true });
    expect(rerun.exitCode).toBe(0);
    const folded = JSON.parse(readFileSync(path.join(created.dir, '.e2e', 'report-with-reruns.json'), 'utf8')) as { run: { status: string; results: { targetId: string }[] } };
    expect(folded.run.results.map((result) => result.targetId)).toEqual(['one']);
    expect(folded.run.status).toBe('passed');
  });

  it('names every list and where to set it when no glob finds a file, and a near miss under a target\'s own glob', () => {
    const empty = project({
      'api/login.test.ts': "export {};\n",
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'api/**/*.e2e.ts'"), fakeTarget('web')]),
    });
    const listed = cli(empty.dir, ['list']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: no test file matched "api/**/*.e2e.ts" (target "api"); "tests/**/*.e2e.ts" (target "web")');
    expect(listed.stderr).toContain('found api/login.test.ts, which the pattern does not match: rename to *.e2e.ts, or set tests on target "api" and tests in the config to a glob that matches');
  });

  it('names a target\'s own ! entry for a positional no target finds', () => {
    const created = project({
      'tests/wip/draft.e2e.ts': test('draft'),
      'tests/api/users.e2e.ts': test('api users'),
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: ['tests/**/*.e2e.ts', '!tests/wip/**']")]),
    });
    const listed = cli(created.dir, ['list', 'tests/wip/draft.e2e.ts']);
    expect(listed.status).toBe(2);
    expect(listed.stderr).toContain('NO_TESTS: no test file matched tests/wip/draft.e2e.ts (excluded by the tests entry "!tests/wip/**"); the targets\' tests globs discovered tests/api/users.e2e.ts');
  });

  it('lists through the built CLI, a target matching no file left with no pairs', () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('empty', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const listed = cli(created.dir, ['list', '--reporter', 'json']);
    expect(listed.stderr).toBe('');
    expect(listed.status).toBe(0);
    const output = JSON.parse(listed.stdout) as { pairs: { target: string; title: string }[] };
    expect(output.pairs.map((pair) => [pair.target, pair.title])).toEqual([['api', 'api users']]);
  });

  it('says which target runs nothing in NO_TESTS: a target whose globs match no file, a file only another target runs', () => {
    const created = project({
      ...FILES,
      'e2e.config.ts': configSource([...SPLIT.slice(0, 2), fakeTarget('empty', ", tests: 'nowhere/**/*.e2e.ts'")]),
    });
    const empty = cli(created.dir, ['list', '--target', 'empty']);
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain('NO_TESTS: target "empty" runs no test file: "nowhere/**/*.e2e.ts" matches none of the files the other targets run; set tests on target "empty"');
    // A target on the config's globs is told where those are set too: its own tests would fix it, and so would the config's.
    const inherited = project({
      ...FILES,
      'e2e.config.ts': configSource([fakeTarget('api', ", tests: 'tests/api/**/*.e2e.ts'"), fakeTarget('ui')]).replace("tests: 'tests/**/*.e2e.ts'", "tests: 'nowhere/**/*.e2e.ts'"),
    });
    const onConfig = cli(inherited.dir, ['list', '--target', 'ui']);
    expect(onConfig.status).toBe(2);
    expect(onConfig.stderr).toContain(
      'NO_TESTS: target "ui" runs no test file: "nowhere/**/*.e2e.ts" matches none of the files the other targets run; set tests on target "ui", or change tests in the config, which target "ui" runs',
    );
    const elsewhere = cli(created.dir, ['list', '--target', 'ui', 'tests/api/users.e2e.ts']);
    expect(elsewhere.status).toBe(2);
    expect(elsewhere.stderr).toContain(
      'NO_TESTS: tests/api/users.e2e.ts (run by target "api"; excluded by the tests entry "!tests/api/**") is not in the tests globs of target "ui"; run it on the target that runs it, or add it to the tests of target "ui"',
    );
    // A positional that names the project's only file still gets the file's own reason.
    const only = project({ 'tests/api/users.e2e.ts': test('api users'), 'e2e.config.ts': configSource(SPLIT.slice(0, 2)) });
    expect(cli(only.dir, ['list', '--target', 'ui', 'tests/api/users.e2e.ts']).stderr).toContain('tests/api/users.e2e.ts (run by target "api"; excluded by the tests entry "!tests/api/**") is not in the tests globs of target "ui"');
  });
});
