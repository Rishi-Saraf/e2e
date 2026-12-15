/** Separate CLI invocations share an app, never a test-side client or an MCP connection. */
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const CONFIG = `import { web } from '@e2e-dev/web';
export default {
  targets: [{ name: 'web', engine: web(), app: { url: new URL('./page.html', import.meta.url).href } }],
  secrets: { seed: () => 'private-session-value' },
};`;
const KIOSK = `import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';
console.log('config loaded');
export default {
  targets: [{ name: 'desk', app: FAKE_APP, engine: createFakeEngine({
    platform: 'kiosk',
    scene: () => {
      const status = { id: 'k-2', role: 'status', name: 'Order', text: 'Waiting' };
      return [{ id: 'k-1', role: 'button', name: 'Start order', on: () => { status.text = 'Started'; } }, status];
    },
  }).engine }],
};`;
const PAGE = `<!doctype html><title>CLI form</title>
<label>Task <input id="task" onkeydown="if(event.key==='Enter')document.querySelector('output').textContent='Submitted: '+this.value"></label>
<button onclick="document.querySelector('output').textContent = document.querySelector('input').value">Save</button>
<output></output>`;

/** Match a node as a terminal user would, from the last snapshot. */
function nodeId(text: string, label: string): string {
  const line = text.split('\n').find((item) => item.includes(label));
  expect(line, text).toBeDefined();
  return line!.trim().split(' ')[0]!.replace(/^#/u, '');
}

/** Use a fresh process even to read what the previous action changed. */
function command(dir: string, args: string[], status = 0): string {
  const result = spawnSync(process.execPath, [CLI, 'session', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 45_000,
    env: { ...process.env, CI: '' },
  });
  expect(result.error).toBeUndefined();
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(status);
  expect(output).not.toContain('private-session-value');
  return status !== 0 && !args.includes('--json') ? result.stderr : result.stdout;
}

describe('e2e session', { timeout: 120_000 }, () => {
  it('drives one page across processes, saves a screenshot, prints test lines and closes', async () => {
    const project = createProject({ 'e2e.config.ts': CONFIG, 'page.html': PAGE });
    const run = (...args: string[]): string => command(project.dir, args);
    let live = false;
    try {
      const response = run('open', '--target', 'web', '--json');
      live = true;
      const opened = JSON.parse(response);
      expect(opened).toMatchObject({ ok: true, target: 'web', sessionId: expect.any(String) });
      expect(opened.text).toContain('e2e session snapshot');
      expect(opened.text).not.toContain('close_session');
      expect(opened.text).not.toContain('call {tool:');
      expect(run('list')).toContain(opened.sessionId);
      expect(run('tools', 'tap')).toContain('target');
      const before = run('snapshot');
      const input = nodeId(before, 'textbox "Task"');
      const save = nodeId(before, 'button "Save"');
      run('fill', input, 'Separate processes');
      run('click', save);
      expect(run('call', 'observe')).toContain('status "Separate processes"');
      expect(run('fill', input, 'A second task', '--submit')).toContain('press(');
      expect(run('snapshot')).toContain('Submitted: A second task');
      expect(run('lines')).toContain('getByRole("button", "Save").tap()');
      expect(run('screenshot', 'result.png')).toContain('result.png');
      expect(readFileSync(path.join(project.dir, 'result.png')).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const generated = /screenshot-[a-f0-9-]+\.png/u.exec(run('call', 'screenshot'))?.[0];
      expect(generated).toBeDefined();
      expect(existsSync(path.join(project.dir, generated!))).toBe(true);
      expect(run('call', 'screenshot', '--out', 'explicit.png')).toContain('explicit.png');
      expect(existsSync(path.join(project.dir, 'explicit.png'))).toBe(true);
      expect(run('call', 'type_secret', JSON.stringify({ target: input, name: 'seed' }))).toContain('Filled secret');
      expect(run('snapshot')).toContain('Task');
      expect(run('lines')).toContain('seed');
      const denied = JSON.parse(command(project.dir, ['screenshot', '.hidden.png', '--json'], 2));
      expect(denied).toMatchObject({ ok: false, code: 'POLICY_DENIED', exitCode: 2 });
      expect(existsSync(path.join(project.dir, '.hidden.png'))).toBe(false);
      expect(run('close', '--session', opened.sessionId)).toContain('closed');
      live = false;
      expect(run('list')).toContain('No sessions open');
      const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
      expect(existsSync(projectAddress(path.join(project.dir, 'e2e.config.ts')).file)).toBe(false);
      expect(command(project.dir, ['snapshot'], 2)).toContain('NO_SESSION');
    } finally {
      try { if (live) run('close', '--all'); } finally { project.cleanup(); }
    }
  });

  it('continues from a test selected in an explicit config and runs its teardown on close', () => {
    const project = createProject({
      'browser.config.ts': CONFIG, 'page.html': PAGE,
      'tests/form.e2e.ts': `import { test } from 'e2e';
import { writeFileSync } from 'node:fs';
test.afterEach(() => writeFileSync(new URL('../closed.txt', import.meta.url), 'closed'));
test('draft', async ({ screen }) => {
  await screen.navigate('./page.html');
  await screen.getByRole('textbox', 'Task').fill('Draft');
});`,
    });
    const run = (...args: string[]): string => command(project.dir, ['--config', 'browser.config.ts', ...args]);
    const marker = path.join(project.dir, 'closed.txt');
    try {
      const opened = run('open', '--test', 'tests/form.e2e.ts:4');
      expect(opened).toContain('passed after');
      expect(opened).not.toContain('close_session');
      expect(run('snapshot')).toContain('Draft');
      expect(existsSync(marker)).toBe(false);
      expect(run('close')).toContain('closed');
      expect(readFileSync(marker, 'utf8')).toBe('closed');
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); }
    }
  });

  it('names two custom-engine sessions, refuses ambiguity and keeps control local to the project', () => {
    const project = createProject({ 'e2e.config.ts': KIOSK, 'scripts/query.js': 'return 42;' });
    const other = createProject({ 'e2e.config.ts': KIOSK });
    const run = (...args: string[]): string => command(project.dir, args);
    try {
      const first = JSON.parse(run('-s=alice', 'open', '--json', '--max-sessions', '2'));
      expect(first).toMatchObject({ name: 'alice', platform: 'kiosk', kind: 'standalone' });
      const second = JSON.parse(run('open', '--session', 'bob', '--json'));
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(command(project.dir, ['open', '-s', 'alice'], 2)).toContain('SESSION_OPEN');
      expect(command(project.dir, ['open', '-s', 'charlie'], 2)).toContain('e2e session close -s');
      expect(command(project.dir, ['snapshot'], 2)).toContain('SESSION_REQUIRED');
      expect(command(project.dir, ['close'], 2)).toContain('SESSION_REQUIRED');
      const before = command(path.join(project.dir, 'scripts'), ['snapshot', '-s', 'bob']);
      expect(before).toContain('Start order');
      expect(run('click', nodeId(before, 'Start order'), '-s', 'bob')).toContain('tap()');
      expect(run('snapshot', '-s', 'bob')).toContain('Started');
      expect(run('snapshot', '-s', 'alice')).toContain('Waiting');
      expect(run('lines', '-s', 'alice')).not.toContain('tap()');
      expect(run('call', 'run_code', '--file', 'code=scripts/query.js', '-s', 'alice')).toContain('42');
      expect(run('run-code', '--filename', 'scripts/query.js', '-s', 'bob')).toContain('42');
      expect(command(other.dir, ['list'])).not.toContain(first.sessionId);
      expect(command(other.dir, ['list', '--all'])).toContain(first.sessionId);
      expect(command(other.dir, ['close', '--all'])).toContain('No sessions open');
      expect(command(other.dir, ['snapshot', '-s', 'bob'], 2)).toContain('NO_SESSION');
      expect(command(other.dir, ['snapshot', '-s', first.sessionId])).toContain('Start order');
      expect(run('close-all')).toContain(second.sessionId);
      expect(JSON.parse(run('list', '--json')).sessions).toEqual([]);
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); other.cleanup(); }
    }
  });

  it('requires an explicit engine without a config and passes through the declared device app', () => {
    const project = createProject({
      'node_modules/kiosk-engine/package.json': JSON.stringify({ name: 'kiosk-engine', version: '0.0.0', type: 'module', exports: './index.js' }),
      'node_modules/kiosk-engine/index.js': `import { writeFileSync } from 'node:fs';
import { createFakeEngine } from ${JSON.stringify(new URL('../helpers/fake-engine.ts', import.meta.url).href)};
export default () => createFakeEngine({
  device: true, platform: 'kiosk',
  onStart: ({ app }) => writeFileSync(new URL('./init.json', import.meta.url), JSON.stringify(app.declared)),
}).engine;`,
    });
    const run = (...args: string[]): string => command(project.dir, args);
    try {
      expect(command(project.dir, ['open'], 2)).toContain('e2e session open --engine');
      const opened = run('open', '--engine', 'kiosk-engine', '--bundle-id', 'org.example.till', '--app', '{"launchArguments":["--profile","a b"]}', '--json');
      expect(JSON.parse(opened)).toMatchObject({ ok: true, platform: 'kiosk' });
      expect(JSON.parse(readFileSync(path.join(project.dir, 'node_modules/kiosk-engine/init.json'), 'utf8')))
        .toMatchObject({ bundleId: 'org.example.till', launchArguments: ['--profile', 'a b'] });
      expect(run('tools')).toContain('observe');
      expect(command(project.dir, ['call', 'unknown_tool'], 2)).toContain('UNKNOWN_TOOL');
      expect(JSON.parse(command(project.dir, ['--json', 'call', 'tap', '{"target":42}'], 2))).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
      expect(run('close')).toContain('closed');
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); }
    }
  });

  it('refuses an exposed record and distinguishes a broken host from an absent one', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { newEndpoint, projectAddress, publish } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const endpoint = newEndpoint(address, 'old');
    const server = createServer((socket) => { socket.resume(); socket.end(); });
    try {
      publish(address, endpoint);
      if (process.platform !== 'win32') {
        chmodSync(address.file, 0o644);
        expect(command(project.dir, ['list'], 2)).toContain('POLICY_DENIED');
        chmodSync(address.file, 0o600);
      }
      server.listen(endpoint.socket);
      await once(server, 'listening');
      await expect(promisify(execFile)(process.execPath, [CLI, 'session', 'list', '--json'], { cwd: project.dir, timeout: 20_000 }))
        .rejects.toMatchObject({ code: 3, stdout: expect.stringContaining('SESSION_CLOSED') });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // A crashed older version must not keep the project locked forever.
      expect(command(project.dir, ['open'])).toContain('desk');
      expect(command(project.dir, ['close'])).toContain('closed');
    } finally {
      if (server.listening) server.close();
      rmSync(address.file, { force: true });
      project.cleanup();
    }
  });

  it('never stores session credentials under a relative temporary directory', () => {
    const project = createProject({ 'package.json': '{}' });
    try {
      const key = process.platform === 'win32' ? 'LOCALAPPDATA' : 'TMPDIR';
      const result = spawnSync(process.execPath, [CLI, 'session', 'list', '--json'], {
        cwd: project.dir, env: { ...process.env, [key]: 'null' }, encoding: 'utf8', timeout: 20_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: 'POLICY_DENIED' });
      expect(existsSync(path.join(project.dir, 'null'))).toBe(false);
    } finally {
      project.cleanup();
    }
  });

  it('rejects malformed requests without starting project code or echoing JSON input', () => {
    const project = createProject({ 'e2e.config.ts': "throw new Error('unexpected evaluation')" });
    try {
      for (const args of [
        ['open', '--app', '{"private-session-value"'],
        ['call', 'tap', '[1]'],
        ['call', 'tap', '--file', '__proto__=data'],
        ['close', '--all', '--session', 'alice'],
        ['run-code'],
        ['snapshot', '--private-session-value'],
        ['call'],
        ['open', '--max-sessions=0'],
      ]) {
        const result = JSON.parse(command(project.dir, [...args, '--json'], 2));
        expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
        expect(result.text).not.toContain('unexpected evaluation');
      }
      expect(command(project.dir, ['snapshot', '--invalid'], 2)).toContain('unknown option');
      expect(command(project.dir, ['list'])).toContain('No sessions open');
    } finally {
      project.cleanup();
    }
  });
});
