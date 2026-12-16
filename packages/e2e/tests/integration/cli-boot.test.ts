/**
 * The CLI starts without its optional peers. `e2e init` runs before a
 * project has dependencies. A resolve hook hides each peer from the built
 * CLI so an eager import fails the test before argv is parsed.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createProject, workerFakeConfigSource } from '../helpers/run-project.ts';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Hide an optional peer and its subpaths from the built CLI. */
function withoutPeer(peer: string): string[] {
  const hook = `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '${peer}' || specifier.startsWith('${peer}/')) {
      const error = new Error("Cannot find package '${peer}' imported from " + context.parentURL);
      error.code = 'ERR_MODULE_NOT_FOUND';
      throw error;
    }
    return next(specifier, context);
  },
});`;
  return ['--import', `data:text/javascript,${encodeURIComponent(hook)}`];
}

const WITHOUT_AI = withoutPeer('ai');

describe('the CLI without the ai package', () => {
  it('answers --version and --help', async () => {
    const script = "await import('ai').then(() => process.stdout.write('resolved'), (error) => process.stdout.write(error.code));";
    const { stdout } = await execFileAsync(process.execPath, [...WITHOUT_AI, '--input-type=module', '-e', script]);
    expect(stdout).toBe('ERR_MODULE_NOT_FOUND');
    const version = await execFileAsync(process.execPath, [...WITHOUT_AI, CLI, '--version']);
    expect(version.stdout.trim()).toBe(VERSION);
    const help = await execFileAsync(process.execPath, [...WITHOUT_AI, CLI, '--help']);
    expect(help.stdout).toContain('init');
  });
});

it('loads the recorder without resolving a second copy of core', async () => {
  await execFileAsync(process.execPath, [
    ...withoutPeer('@e2e-dev/core'), '--input-type=module', '-e', "await import('@e2e-dev/otel')",
  ]);
});

it('runs without @e2e-dev/otel and explains how to install it when tracing is requested', async () => {
  const project = createProject({
    'e2e.config.ts': workerFakeConfigSource(1),
    'tests/ok.e2e.ts': "import { test } from 'e2e'; test('ok', async () => {});",
  });
  try {
    const args = [...withoutPeer('@e2e-dev/otel'), CLI, 'run'];
    const options = { cwd: project.dir, env: { ...process.env, CI: '', NO_COLOR: '1' } };
    await execFileAsync(process.execPath, args, options);
    for (const peers of [[], WITHOUT_AI]) {
      await expect(execFileAsync(process.execPath, [...peers, ...args, '--ai-trace'], options)).rejects.toMatchObject({
        stdout: expect.stringContaining('npm install -D @e2e-dev/otel ai@^7.1.4'),
      });
    }
  } finally {
    project.cleanup();
  }
});

it.each([['--version'], ['--help'], ['list', '--help']])('boots %j without the runner', async (...args) => {
  const hook = [
    "import { registerHooks } from 'node:module';",
    'registerHooks({',
    '  load(url, context, next) {',
    "    if (url.endsWith('/dist/run/runner.js')) throw new Error('runner loaded during CLI startup');",
    '    return next(url, context);',
    '  },',
    '});',
  ].join('\n');
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, CLI, ...args]);
  expect(stdout).not.toBe('');
  expect(stderr).toBe('');
});
