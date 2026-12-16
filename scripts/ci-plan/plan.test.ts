import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { INSTALL_SMOKE, OWN_LEGS, packagesNeedBrowser, RUNNER_UNIT, planEverything, planPullRequest, ruleFor, SUITES, type Plan, type WorkspacePackage } from './plan.ts';
import { readWorkspace, workspaceGlobs } from './workspace.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKSPACE = readWorkspace(ROOT);
const plan = (...files: string[]): Plan => planPullRequest(files, WORKSPACE);

const RUNNER = ['runner 1/4', 'runner 2/4', 'runner 3/4', 'runner 4/4'];
const NOTHING = { sessions: false, testbed: false, bun: false, install: false, crates: false, native: false, nativeWindows: false, electron: false };

/** The plan's jobs, without the packages it reached. */
function jobs(planned: Plan): Omit<Plan, 'affected'> {
  const { affected: _affected, ...rest } = planned;
  return rest;
}

function assertFull(planned: Plan): void {
  assert.deepEqual(planned.suites, SUITES);
  assert.ok(!planned.suites.includes(RUNNER_UNIT));
  assert.equal(planned.packages, 'all');
  for (const job of Object.keys(NOTHING)) assert.equal(planned[job as keyof typeof NOTHING], true, job);
  assert.notEqual(planned.full, undefined);
}

test('runs only check for a change to the contributor docs and templates (#2967)', () => {
  assert.deepEqual(
    jobs(
      plan(
        '.dev/skills/pr-review/SKILL.md',
        '.dev/skills/ship-pr/SKILL.md',
        '.dev/skills/ship-pr/references/review-prompt.md',
        '.dev/skills/writing-pr/SKILL.md',
        '.github/PULL_REQUEST_TEMPLATE.md',
        'AGENTS.md',
        'CONTRIBUTING.md',
      ),
    ),
    { suites: [], packages: [], ...NOTHING },
  );
});

test('runs only check for changesets, plugins, other workflows, and the scripts check runs', () => {
  assert.deepEqual(
    jobs(plan('.changeset/brave-cats.md', 'plugins/e2e/plugin.json', '.github/workflows/mobile.yml', '.github/filters.yml', 'scripts/pr-size/size.ts', 'LICENSE')),
    { suites: [], packages: [], ...NOTHING },
  );
});

test('runs nothing but check for an empty diff', () => {
  assert.deepEqual(jobs(plan()), { suites: [], packages: [], ...NOTHING });
});

test("runs e2e's unit tests alone for the docs, a translation, a skill but e2e's, and an example, which only they read", () => {
  for (const file of ['docs/guides/ci.mdx', 'docs/ja/guides/ci.mdx', 'docs/zh/index.mdx', 'skills/migrate-to-e2e/SKILL.md', 'examples/with-expo/e2e/e2e.config.ts']) {
    assert.deepEqual(jobs(plan(file)), { suites: [RUNNER_UNIT], packages: [], ...NOTHING }, file);
  }
});

test("runs e2e's whole suite for the e2e skill and the README, which its integration tests read through the built CLI", () => {
  for (const file of ['skills/e2e/SKILL.md', 'skills/e2e/references/writing-tests.md', 'README.md']) {
    assert.deepEqual(jobs(plan(file)), { suites: RUNNER, packages: [], ...NOTHING }, file);
  }
});

test("adds core's tests for the provider snippet and mobile's for the docs examples", () => {
  assert.deepEqual(jobs(plan('docs/snippets/model-provider.jsx')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/core'], ...NOTHING });
  assert.deepEqual(jobs(plan('docs/examples/mobile/device-cloud-provider.ts')), { suites: [RUNNER_UNIT, 'desktop and mobile'], packages: [], ...NOTHING });
});

test("never plans e2e's unit leg beside its shards, which run the unit tests too", () => {
  assert.deepEqual(jobs(plan('docs/guides/ci.mdx', 'README.md')), { suites: RUNNER, packages: [], ...NOTHING });
  assert.deepEqual(jobs(plan('packages/kernel/package.json', 'packages/mobile/src/engine.ts')).suites, [...RUNNER, 'desktop and mobile', 'packages']);
  assert.deepEqual(plan('docs/guides/ci.mdx', 'packages/e2e/src/run/runner.ts').suites, SUITES);
});

test('runs one leaf package in the packages leg', () => {
  assert.deepEqual(jobs(plan('packages/kernel/src/kernel.ts')), { suites: ['packages'], packages: ['@e2e-dev/kernel'], ...NOTHING });
});

test('runs the testbed for a leaf package the testbed installs', () => {
  assert.deepEqual(jobs(plan('packages/moli/src/index.ts')), { suites: ['packages'], packages: ['@e2e-dev/moli'], ...NOTHING, testbed: true });
});

test("runs e2e's unit tests for a package only they read by path", () => {
  assert.deepEqual(jobs(plan('packages/acp/src/presets.ts')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/acp'], ...NOTHING });
  assert.deepEqual(jobs(plan('packages/github/src/reporter.ts')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/github'], ...NOTHING });
});

test('runs the ACP package, whose CLI tests run the web engine, for the web engine and the DOM package', () => {
  for (const file of ['packages/web/src/locator.ts', 'packages/dom/src/aria.ts']) {
    const planned = plan(file);
    assert.ok(planned.packages !== 'all' && planned.packages.includes('@e2e-dev/acp'), file);
  }
});

test("runs e2e's unit tests for limrun and argent, whose sources e2e's package-imports test reads", () => {
  assert.deepEqual(jobs(plan('packages/limrun/src/index.ts')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/limrun'], ...NOTHING });
  assert.deepEqual(jobs(plan('packages/argent-cloud/src/index.ts')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/argent-cloud'], ...NOTHING });
});

test('installs a browser for the packages leg only when it tests a package that launches one', () => {
  assert.equal(packagesNeedBrowser('all'), true);
  assert.equal(packagesNeedBrowser(['@e2e-dev/acp']), true);
  assert.equal(packagesNeedBrowser(['@e2e-dev/kernel', '@e2e-dev/decision']), true);
  assert.equal(packagesNeedBrowser(['@e2e-dev/kernel']), false);
  assert.equal(packagesNeedBrowser([]), false);
});

test("runs e2e's unit tests for any package manifest, whose engines field they check", () => {
  assert.deepEqual(jobs(plan('packages/kernel/package.json')), { suites: [RUNNER_UNIT, 'packages'], packages: ['@e2e-dev/kernel'], ...NOTHING });
});

test("runs the web engine's legs, the testbed, and the packages built on it for the web engine", () => {
  assert.deepEqual(jobs(plan('packages/web/src/locator.ts')), {
    suites: [...RUNNER, 'web', 'packages'],
    packages: ['@e2e-dev/acp', '@e2e-dev/browser-run', '@e2e-dev/decision', '@e2e-dev/e2b', '@e2e-dev/kernel', '@e2e-dev/lightpanda', '@e2e-dev/moli', '@e2e-dev/notte', '@e2e-dev/revyl', '@e2e-dev/smol', '@e2e-dev/testmu'],
    ...NOTHING,
    testbed: true,
    install: true,
  });
});

test('runs the extra session platforms for either command, the shared host and their tests', () => {
  for (const file of [
    'packages/e2e/src/cli/session.ts', 'packages/e2e/src/cli/session-client.ts', 'packages/e2e/src/mcp/session.ts',
    'packages/e2e/src/internal/local-socket.ts', 'packages/e2e/src/config/load.ts', 'packages/web/src/bin.ts', 'packages/web/package.json',
    'packages/e2e/tests/helpers/session-peer.ts', 'packages/e2e/tests/unit/cli-session.test.ts', 'packages/web/tests/integration/cli-session.test.ts',
    'packages/e2e/src/cli/shell-argument.ts', 'packages/e2e/src/run/standalone-test.ts',
    'packages/e2e/src/run/app-processes.ts', 'packages/e2e/src/run/process-pool.ts',
    'packages/e2e/tests/integration/mcp-session-host.test.ts', 'packages/e2e/schema/terminal-session-v1.schema.json',
  ]) {
    const planned = plan(file);
    assert.equal(planned.sessions, true, file);
    assert.equal(planned.full, undefined, file);
    assert.ok(planned.suites.includes('runner 1/4'), file);
  }
  assert.equal(plan('packages/web/src/locator.ts').sessions, false);
});

test('runs the DOM package and every runner job when the DOM matchers change', () => {
  const runner = jobs(plan('packages/e2e/src/run/runner.ts'));
  assert.ok(runner.packages !== 'all');
  assert.deepEqual(jobs(plan('packages/dom/src/testing.ts')), {
    ...runner,
    packages: [...runner.packages, '@e2e-dev/dom'].toSorted(),
  });
});

test('runs the desktop legs and the native jobs for the desktop engine, and no Rust-only job', () => {
  assert.deepEqual(jobs(plan('packages/desktop/src/surface.ts')), {
    suites: ['desktop and mobile'],
    packages: [],
    ...NOTHING,
    install: true,
    native: true,
    nativeWindows: true,
  });
});

test("runs the desktop engine and Electron for a platform package of the desktop driver", () => {
  const planned = plan('packages/desktop/npm/darwin-arm64/THIRD_PARTY_NOTICES.md');
  assert.deepEqual(planned.suites, ['web', 'desktop and mobile', 'packages']);
  assert.deepEqual(planned.packages, ['@e2e-dev/electron']);
  assert.deepEqual({ ...jobs(planned), suites: [], packages: [] }, { suites: [], packages: [], ...NOTHING, install: true, native: true, nativeWindows: true, electron: true });
});

test('runs the mobile leg, its providers, and the runner tests that read its source for the mobile engine', () => {
  assert.deepEqual(jobs(plan('packages/mobile/src/engine.ts')), {
    suites: [...RUNNER, 'desktop and mobile', 'packages'],
    packages: ['@e2e-dev/argent-cloud', '@e2e-dev/browserstack', '@e2e-dev/e2b', '@e2e-dev/eas', '@e2e-dev/limrun', '@e2e-dev/revyl', '@e2e-dev/testmu'],
    ...NOTHING,
    install: true,
  });
});

test('runs the Electron jobs and the DOM conformance for the Electron engine and its testbed', () => {
  assert.deepEqual(jobs(plan('packages/electron/src/page.ts')), { suites: ['web', 'packages'], packages: ['@e2e-dev/electron'], ...NOTHING, electron: true });
  assert.deepEqual(jobs(plan('apps/electron-testbed/tests/window.e2e.ts')), { suites: [], packages: [], ...NOTHING, electron: true });
});

test('runs the web leg alone for the DOM conformance app and the testbed job alone for the testbed', () => {
  assert.deepEqual(jobs(plan('apps/dom-conformance/src/compare.ts')), { suites: ['web'], packages: [], ...NOTHING });
  assert.deepEqual(jobs(plan('apps/testbed/tests/login.e2e.ts')), { suites: [], packages: [], ...NOTHING, testbed: true });
});

test('runs no spec job for the apps only other workflows run', () => {
  for (const file of ['apps/web-benchmark/tests/forms.e2e.ts', 'apps/mobile-benchmark/tests/list.e2e.ts']) {
    assert.deepEqual(jobs(plan(file)), { suites: [], packages: [], ...NOTHING }, file);
  }
});

test('runs the Windows desktop job for the desktop testbed', () => {
  assert.deepEqual(jobs(plan('apps/desktop-testbed/tests/windows.e2e.ts')), { suites: [], packages: [], ...NOTHING, nativeWindows: true });
});

test('runs everything but the Rust and native jobs for the runner', () => {
  const planned = plan('packages/e2e/src/run/runner.ts');
  assert.deepEqual(planned.suites, SUITES);
  assert.ok(planned.packages !== 'all');
  assert.ok(!planned.packages.includes('@e2e-dev/core') && !planned.packages.includes('@e2e-dev/dom'));
  assert.ok(planned.packages.includes('@e2e-dev/github') && planned.packages.includes('@e2e-dev/electron'));
  assert.deepEqual({ ...jobs(planned), suites: [], packages: [] }, {
    suites: [],
    packages: [],
    testbed: true,
    bun: true,
    install: true,
    crates: false,
    native: false,
    nativeWindows: true,
    electron: true,
    sessions: false,
  });
});

test('runs everything but the Rust-only job for core', () => {
  assert.deepEqual(jobs(plan('packages/core/src/engine.ts')), {
    suites: SUITES,
    packages: 'all',
    testbed: true,
    bun: true,
    install: true,
    crates: false,
    native: true,
    nativeWindows: true,
    electron: true,
    sessions: false,
  });
});

test('runs the Rust and native jobs for the crates and the toolchain', () => {
  for (const file of ['crates/e2e-desktop-napi/src/lib.rs', 'Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml']) {
    assert.deepEqual(jobs(plan(file)), { suites: [], packages: [], ...NOTHING, crates: true, native: true, nativeWindows: true }, file);
  }
});

test('runs the native jobs for the native build scripts, and the install job for the install check', () => {
  assert.deepEqual(jobs(plan('scripts/native/build-native.ts')), { suites: [], packages: [], ...NOTHING, native: true, nativeWindows: true });
  assert.deepEqual(jobs(plan('scripts/install-smoke.ts')), { suites: [], packages: [], ...NOTHING, install: true });
  assert.deepEqual(jobs(plan('scripts/public-packages.ts')), { suites: [], packages: [], ...NOTHING, install: true });
});

test('runs every job for the lockfile, root config, the workflow, its actions, the dist stamp, and this plan', () => {
  for (const file of [
    'pnpm-lock.yaml',
    'package.json',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'turbo.json',
    '.npmrc',
    '.github/workflows/spec.yml',
    '.github/actions/chromium/action.yml',
    '.github/scripts/agent-device.cjs',
    'scripts/stamp-dist.ts',
    'scripts/compact-in-page.ts',
    'scripts/ci-plan/plan.ts',
  ]) {
    assertFull(plan('AGENTS.md', file));
  }
});

test('runs every job for a path in no known area, or in no workspace package', () => {
  for (const file of ['new-root-file.json', '.gitattributes', 'tools/thing.ts', 'packages/README.md', 'packages/removed/src/index.ts']) {
    const planned = plan(file);
    assertFull(planned);
    assert.match(planned.full ?? '', new RegExp(file.replace('.', '\\.')));
  }
});

test('runs every job on every other event', () => {
  assertFull(planEverything('a push run tests everything', WORKSPACE));
});

test('reads the workspace globs pnpm reads', () => {
  assert.deepEqual(workspaceGlobs(readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8')), ['packages/*', 'packages/*/npm/*', 'apps/*', 'docs']);
  assert.deepEqual(workspaceGlobs("packages:\n  - 'a/*'\n  # note\n  - \"b\" # why\n\nother: 1\n"), ['a/*', 'b']);
});

test('leaves to legs of their own the packages test:packages leaves out', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const excluded = [...(scripts['test:packages'] ?? '').matchAll(/--filter "!([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(excluded.toSorted(), [...OWN_LEGS].toSorted());
});

test('names the packages install-smoke.ts packs', () => {
  const source = readFileSync(join(ROOT, 'scripts/install-smoke.ts'), 'utf8');
  const dirs = /const PACKAGES = \[([^\]]*)\]/u.exec(source)?.[1]?.match(/'[^']+'/gu)?.map((quoted) => `packages/${quoted.slice(1, -1)}`) ?? [];
  const byDir = new Map(WORKSPACE.map((pkg) => [pkg.dir, pkg.name]));
  assert.deepEqual(dirs.map((dir) => byDir.get(dir)).toSorted(), [...INSTALL_SMOKE].toSorted());
});

test('refuses a plan that names a package the workspace lacks', () => {
  const renamed: WorkspacePackage[] = WORKSPACE.map((pkg) => (pkg.name === 'e2e' ? { ...pkg, name: 'e2e-cli' } : pkg));
  assert.throws(() => planPullRequest([], renamed), /names e2e, which is no workspace package/u);
});

test('runs every job for no tracked file but the root config that every job builds on', () => {
  // An unplaced file is safe, it runs everything, but a new one is a rule to consider.
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((file) => file !== '');
  const unplaced = tracked.filter((file) => ruleFor(file) === undefined);
  assert.deepEqual(unplaced.toSorted(), ['.gitattributes', '.gitignore', '.mcp.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'turbo.json']);
});
