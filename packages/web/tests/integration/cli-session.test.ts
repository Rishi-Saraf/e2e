/** The installed web command must forward the complete Playwright CLI argv, including its own global flags. */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { closeRemoteChrome, launchRemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const BIN = path.resolve(import.meta.dirname, '../../dist/bin.js');

/** Even the installer's dry run reads the session registry. Never consult a developer's daemons. */
function privateEnv(dir: string): NodeJS.ProcessEnv {
  return { ...process.env, PWTEST_DAEMON_SESSION_DIR: path.join(dir, 'sessions'), PWTEST_CLI_GLOBAL_CONFIG: dir };
}

/** Use the public bin so the session prefix, option ordering and process exit are observable. */
function session(...args: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'web-cli-'));
  try {
    return spawnSync(process.execPath, [BIN, 'session', ...args], { cwd: dir, env: privateEnv(dir), encoding: 'utf8', timeout: 20_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Only the processes in this test can discover its daemon and config. */
function client(dir: string) {
  const env = privateEnv(dir);
  return async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [BIN, 'session', '-s=checkout', '--json', ...args], {
      cwd: dir, env, timeout: 45_000,
    });
    const reply = JSON.parse(stdout);
    expect(reply.isError, stdout).not.toBe(true);
    return reply;
  };
}

describe('e2e-web session', () => {
  it('pins every command, argument and flag type to the published @playwright/cli 0.1.26 contract', () => {
    // SHA-256 of JSON.stringify(require('./lib/tools/cli-client/help.json')) from
    // playwright-core@1.66.0-alpha-2026-12-10, pinned by @playwright/cli 0.1.26.
    // The isolated 1.66.0 runtime must expose that same contract.
    const root = path.dirname(createRequire(import.meta.url).resolve('playwright-session-core/package.json'));
    const spec = JSON.parse(readFileSync(path.join(root, 'lib/tools/cli-client/help.json'), 'utf8'));
    expect(createHash('sha256').update(JSON.stringify(spec)).digest('hex')).toBe('3a5fe5653d174e40dac6135f33efdce7904f13ca6837f5fb4671e6b28ab88cb8');
    expect(session('--version').stdout.trim()).toBe('0.1.26');
    expect(JSON.parse(session('--json', '--help').stdout).help.endsWith(spec.global)).toBe(true);
    for (const [command, entry] of Object.entries<{ help: string }>(spec.commands)) {
      const result = session('--json', command, '--help');
      expect(result.status, command + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).help, command).toBe(entry.help);
    }
  }, 180_000);

  it.each([
    ['attach', '--profile-dir-name', '--session-color', '--no-tab-group'],
    ['detach', '--close-tabs'],
    ['eval', '--format'],
    ['screenshot', '--omit-background'],
    ['route', '--resource-type', '--abort', '--body-file', '--allow-origin', '--upstream'],
  ])('supports the Playwright CLI 0.1.26 flags on %s', (command, ...flags) => {
    const result = session('-s=check-help', command, '--help');
    expect(result.status, result.stderr).toBe(0);
    for (const flag of flags) expect(result.stdout).toContain(flag);
  });

  it('returns a machine-readable failure and nonzero status for invalid flags', () => {
    const result = session('--json', 'snapshot', '--no-such-flag');
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ isError: true });
  });

  it('lets the browser installer parse its own arguments', () => {
    const result = session('install-browser', 'chromium', '--dry-run');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/chromium/i);
  });

  it('keeps the browser, route, page state and artifacts across new processes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'web-cli-'));
    const app = await startFixtureApp();
    const run = client(dir);
    mkdirSync(path.join(dir, '.playwright'));
    // Use the browser installed by the web suite, independently of the CLI's own browser revision.
    writeFileSync(path.join(dir, '.playwright/cli.config.json'), JSON.stringify({
      browser: { browserName: 'chromium', launchOptions: { executablePath: chromium.executablePath() } },
    }));
    writeFileSync(path.join(dir, 'reply.txt'), 'from fixture');

    let live = false;

    try {
      const opened = await run('open', `${app.url}/form`, '--idle-timeout=90000');
      live = true;
      expect(opened.session).toBe('checkout');
      const snapshot = readFileSync(path.join(dir, opened.result.snapshot.file), 'utf8');
      const ref = /textbox "First" \[ref=(\w+)\]/u.exec(snapshot)?.[1];
      expect(ref, snapshot).toBeDefined();
      await run('fill', ref!, 'across calls');
      expect(await run('eval', '() => document.querySelector("input").value', '--format=string')).toMatchObject({ result: 'across calls' });
      await run('route', '**/test-data', '--resource-type=fetch', '--body-file=reply.txt');
      expect(await run('eval', '() => fetch("/test-data").then(r => r.text())', '--format=string')).toMatchObject({ result: 'from fixture' });
      await run('screenshot', '--filename=screen.png', '--omit-background');
      expect(readFileSync(path.join(dir, 'screen.png')).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    } finally {
      try {
        if (live) expect(await run('close')).toMatchObject({ status: 'closed' });
      } finally {
        await app.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 120_000);

  it('attaches to an independent browser and leaves it running after detach', async () => {
    const chrome = await launchRemoteChrome();
    const dir = mkdtempSync(path.join(tmpdir(), 'web-attach-'));
    const run = client(dir);
    let attached = false;
    try {
      const opened = await run('attach', '--cdp=' + chrome.endpoint, '--idle-timeout=90000');
      attached = true;
      expect(opened.session).toBe('checkout');
      expect(await run('eval', '() => location.href', '--format=string')).toMatchObject({ result: 'about:blank' });
      await expect(run('detach', '--close-tabs')).rejects.toMatchObject({
        code: 1, stdout: expect.stringContaining('--close-tabs works only for a session attached with --extension'),
      });
      const detached = await run('detach');
      attached = false;
      expect(detached.status).toBe('detached');
      expect(chrome.proc.exitCode).toBeNull();
    } finally {
      try {
        if (attached) await run('detach');
      } finally {
        await closeRemoteChrome(chrome);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
