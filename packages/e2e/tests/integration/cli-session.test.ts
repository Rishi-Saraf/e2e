/** Separate CLI invocations share an app, never a test-side client or an MCP connection. */
import { execFile, fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProject } from '../helpers/run-project.ts';
import { beginList } from '../helpers/session-peer.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const SCHEMA = new URL('../../schema/terminal-session-v1.schema.json', import.meta.url);
let validate: ValidateFunction | undefined;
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
  if (args.includes('--json')) {
    validate ??= new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(SCHEMA, 'utf8')) as object);
    const valid = validate(JSON.parse(result.stdout));
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    expect(result.stderr).toBe('');
  }
  return status !== 0 && !args.includes('--json') ? result.stderr : result.stdout;
}

describe('e2e session', { timeout: 120_000 }, () => {
  beforeEach(() => {
    // A scan must never contact an existing user's hosts or another test's peer.
    const temp = mkdtempSync(path.join(tmpdir(), 's-'));
    // On Windows Playwright also uses LOCALAPPDATA. Keep the previously installed browsers visible.
    if (process.platform === 'win32' && !process.env['PLAYWRIGHT_BROWSERS_PATH']) {
      const data = process.env['LOCALAPPDATA'] ?? path.join(homedir(), 'AppData', 'Local');
      vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', path.join(data, 'ms-playwright'));
    }
    vi.stubEnv(process.platform === 'win32' ? 'LOCALAPPDATA' : 'TMPDIR', temp);
    return () => {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    };
  });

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
      expect(command(project.dir, ['fill', save, 'Wrong target'], 1)).toContain('ACTION_FAILED');
      expect(run('snapshot')).not.toContain('status "Separate processes"');
      run('click', save);
      expect(run('call', 'observe')).toContain('status "Separate processes"');
      expect(run('fill', input, 'A second task', '--submit')).toContain('press(');
      expect(run('snapshot')).toContain('Submitted: A second task');
      run('fill', input, 'Keyboard');
      run('type', ' input');
      run('press', 'Enter');
      expect(run('snapshot')).toContain('Submitted: Keyboard input');
      run('type', ' submitted', '--submit');
      expect(run('snapshot')).toContain('Submitted: Keyboard input submitted');
      expect(run('lines')).toContain('getByRole("button", "Save").tap()');
      expect(run('screenshot', 'result.png')).toContain('result.png');
      // A file app can save a masked artifact but never exposes pixels to point tools.
      expect(command(project.dir, ['call', 'tap_at', '{"x":0,"y":0}'], 2)).toContain('no point image');
      expect(readFileSync(path.join(project.dir, 'result.png')).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const generated = /screenshot-[a-f0-9-]+\.png/u.exec(run('call', 'screenshot'))?.[0];
      expect(generated).toBeDefined();
      expect(existsSync(path.join(project.dir, generated!))).toBe(true);
      expect(run('call', 'screenshot', '--out', 'explicit.png')).toContain('explicit.png');
      expect(existsSync(path.join(project.dir, 'explicit.png'))).toBe(true);
      expect(run('call', 'type_secret', JSON.stringify({ target: input, name: 'seed' }))).toContain('Filled secret');
      expect(run('snapshot')).toContain('Task');
      expect(run('lines')).toContain('seed');
      expect(run('run-code', 'return ["private", "session", "value"].join("-")')).toContain('<secret:seed>');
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

  it('rejects failed initial navigation without retaining a session or its name', async () => {
    const server = createHttpServer((request, response) => {
      if (request.url === '/fail') request.socket.destroy();
      else response.end('Ready');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected a listening TCP server');
    const url = `http://127.0.0.1:${address.port}/fail`;
    const project = createProject({
      'e2e.config.ts': CONFIG.replace("new URL('./page.html', import.meta.url).href", JSON.stringify(url)),
    });
    const open = (...args: string[]) => promisify(execFile)(process.execPath, [CLI, 'session', 'open', '-s', 'shop', '--json', ...args], {
      cwd: project.dir, timeout: 45_000,
    });
    try {
      for (const args of [[], ['--path', '/fail']]) {
        await expect(open(...args)).rejects.toMatchObject({ stdout: expect.stringContaining('"ok":false'), stderr: '' });
        expect(JSON.parse(command(project.dir, ['list', '--json'])).sessions).toEqual([]);
      }
      expect(JSON.parse((await open('--path', '/ready')).stdout)).toMatchObject({ ok: true, name: 'shop' });
    } finally {
      try { command(project.dir, ['close-all']); } finally {
        server.close();
        project.cleanup();
      }
    }
  });

  it('saves the same image that point actions use and records the resulting viewport coordinates', async () => {
    const server = createHttpServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<!doctype html><style>button{position:absolute;width:64px;height:32px}</style>
<button style="left:568px;top:284px" onclick="this.textContent='Selected'">First</button>
<button style="left:968px;top:484px" onclick="this.textContent='Wrong target'">Second</button>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected a listening TCP server');
    const url = `http://127.0.0.1:${address.port}`;
    const project = createProject({
      'e2e.config.ts': CONFIG.replace("new URL('./page.html', import.meta.url).href", JSON.stringify(url)),
    });
    const run = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, 'session', ...args], {
      cwd: project.dir, timeout: 45_000,
    })).stdout;
    try {
      await run('open');
      await run('resize', '1280', '720');
      const lines = await run('lines');
      mkdirSync(path.join(project.dir, 'folder.png'));
      for (const invalid of ['.hidden.png', 'folder.png', 'bad.jpg']) {
        expect(await run('screenshot', 'previous.png')).toContain('pixels)');
        await expect(run('screenshot', invalid)).rejects.toThrow();
        await expect(run('call', 'tap_at', '{"x":360,"y":180}')).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('no point image') });
        expect(await run('snapshot')).toContain('button "First"');
        expect(await run('lines')).toBe(lines);
      }
      const saved = await run('screenshot', 'screen.png');
      const png = readFileSync(path.join(project.dir, 'screen.png'));
      expect(saved).toContain(`${String(png.readUInt32BE(16))} by ${String(png.readUInt32BE(20))} pixels`);
      expect(saved).toContain('screen.png');
      const x = 600 * png.readUInt32BE(16) / 1280;
      const y = 300 * png.readUInt32BE(20) / 720;
      const tapped = await run('call', 'tap_at', JSON.stringify({ x, y }));
      const selected = await run('snapshot');
      expect(selected).toContain('button "Selected"');
      await expect(run('call', 'tap_at', JSON.stringify({ x, y }))).rejects.toMatchObject({ code: 2 });
      const clicked = await run('click', nodeId(selected, 'button "Selected"'));
      expect(await run('lines')).toContain('tapAt({ x: 600, y: 300 })');
      expect(await run('tools', 'screenshot')).not.toContain('full-resolution');
      await run('screenshot', 'before-resize.png');
      const changed = await run('resize', '768', '540');
      for (const reply of [saved, tapped, clicked, changed]) {
        expect(reply).not.toContain('Screenshot attached');
        expect(reply).not.toContain('omitted image');
      }
      await expect(run('call', 'tap_at', JSON.stringify({ x, y }))).rejects.toMatchObject({ code: 2 });
      await run('screenshot', 'resized.png');
      await run('run-code', 'await context.setViewport({ width: 1280, height: 720 })');
      const resized = await run('lines');
      await expect(run('call', 'tap_at', '{"x":600,"y":300}')).rejects.toMatchObject({ code: 2 });
      expect(await run('lines')).toBe(resized);
      await run('screenshot', 'restored.png');
      await run('call', 'tap_at', JSON.stringify({ x, y }));
      expect(await run('lines')).not.toBe(resized);
    } finally {
      try { await run('close-all'); } finally {
        server.close();
        project.cleanup();
      }
    }
  });

  it('drives pointer actions, uploads, tabs, history and a recording from a nested directory', () => {
    const project = createProject({
      'e2e.config.ts': CONFIG,
      'page.html': `<!doctype html><title>Actions</title>
<button draggable="true" ondragstart="event.dataTransfer.setData('text/plain','Dropped')"
  onmouseenter="out.textContent='Hovered'" onclick="out.textContent='Clicked'" oncontextmenu="out.textContent='Right';return false"
  ondblclick="out.textContent='Double'">First</button>
<button ondragover="event.preventDefault()" ondrop="out.textContent=event.dataTransfer.getData('text/plain')">Last</button>
<label>Check <input type="checkbox" onchange="out.textContent=this.checked?'Enabled':'Disabled'"></label>
<label>File <input type="file" multiple onchange="out.textContent=Array.from(this.files,f=>f.name+' '+f.size).join(', ')"></label>
<a href="./next.html" target="_blank">Another</a>
<output id="out">Ready</output>`,
      'next.html': '<p>Other page</p>',
      'a.txt': 'root',
      'b.txt': 'file',
      'sub/a.txt': 'other',
      'sub/code.js': 'return 42',
    });
    const cwd = path.join(project.dir, 'sub');
    const run = (...args: string[]) => command(cwd, args);
    try {
      run('open');
      const screen = run('snapshot');
      const first = nodeId(screen, '"First"');
      const check = nodeId(screen, '"Check"');
      const act = (expected: string, ...args: string[]): void => {
        run(...args);
        expect(run('snapshot')).toContain(expected);
      };
      act('Hovered', 'hover', first);
      act('Clicked', 'click', first);
      act('Right', 'click', first, 'right');
      act('Double', 'dblclick', first);
      act('Dropped', 'drag', first, nodeId(screen, '"Last"'));
      act('Enabled', 'check', check);
      act('Disabled', 'uncheck', check);
      act('a.txt 4, b.txt 4', 'upload', nodeId(screen, '"File"'), 'a.txt', 'b.txt');
      expect(run('run-code', '--filename', 'code.js')).toContain('42');
      expect(run('call', 'run_code', '--file', 'code=code.js')).toContain('42');
      run('screenshot', '--filename', 'root.png');
      expect(existsSync(path.join(project.dir, 'root.png'))).toBe(true);
      run('click', nodeId(screen, '"Another"'));
      act('Other page', 'tab-select', '2');
      act('First', 'tab-close', '2');
      expect(run('video-start', 'history')).toContain('video-stop');
      expect(run('video-start')).toContain('video-stop');
      act('Other page', 'goto', './next.html');
      act('First', 'go-back');
      const recording = run('video-stop');
      expect(recording).toContain('Recording 1 "history" stopped');
      const file = recording.split('\n').find((line) => line.startsWith('- '));
      expect(file, recording).toBeDefined();
      expect(readFileSync(file!.slice(2)).byteLength).toBeGreaterThan(0);
    } finally {
      try { run('close-all'); } finally { project.cleanup(); }
    }
  });

  it.each([true, false])('checks Enter support before filling a field (keyboard: %s)', (keyboard) => {
    const project = createProject({
      'e2e.config.ts': `import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';
const { engine } = createFakeEngine({
  keyboard: ${keyboard}, actions: ['fill'],
  scene: () => [
    { id: 'entry', role: 'textbox', name: 'Order' },
    { id: 'other', role: 'textbox', name: 'Other', states: { focused: true } },
  ],
});
export default { targets: [{ name: 'desk', engine, app: FAKE_APP }] };`,
    });
    try {
      command(project.dir, ['open']);
      const fill = command(project.dir, ['fill', 'entry', 'draft', '--submit'], 2);
      expect(fill).toContain('UNSUPPORTED_CAPABILITY');
      expect(command(project.dir, ['snapshot'])).not.toContain('draft');
      expect(command(project.dir, ['lines'])).not.toContain('Enter');
      if (keyboard) {
        expect(command(project.dir, ['type', 'keyboard input', '--submit'])).toContain('Pressed Enter');
        expect(command(project.dir, ['snapshot'])).toContain('keyboard input');
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('reports image-only tool results and keeps captions in text and JSON output', () => {
    const project = createProject({
      'e2e.config.ts': `import { defineTool } from 'e2e/agent';
import { z } from 'zod';
const image = { type: 'file', data: { type: 'data', data: 'QUJD' }, mediaType: 'image/png' };
const preview = defineTool({
  description: 'Preview the order.',
  inputSchema: z.object({ caption: z.boolean() }),
  execute: async () => true,
  toModelOutput: ({ input }) => ({ type: 'content', value: input.caption ? [{ type: 'text', text: 'Order ready' }, image] : [image] }),
}, { mutates: false });
${KIOSK.replace('targets:', 'agents: { default: { tools: { preview } } }, targets:')}`,
    });
    try {
      command(project.dir, ['open']);
      for (const json of [false, true]) {
        const call = (caption: boolean) => command(project.dir, ['call', 'preview', JSON.stringify({ caption }), ...(json ? ['--json'] : [])], caption ? 0 : 2);
        const only = call(false);
        expect(only).toContain('UNSUPPORTED_CAPABILITY');
        expect(only).toContain('image');
        if (json) expect(JSON.parse(only)).toMatchObject({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
        const mixed = call(true);
        expect(mixed).toContain('Order ready');
        expect(mixed).toContain('image');
        expect(mixed).not.toContain('QUJD');
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('reports a failed multiline selection without recording it as a test step', () => {
    const project = createProject({
      'e2e.config.ts': CONFIG.replace('targets:', 'actionTimeout: 2000, targets:'),
      'page.html': '<select aria-label="Choice"><option>Start</option><option>End</option></select>',
    });
    const run = (...args: string[]) => command(project.dir, args);
    try {
      run('open');
      const choice = nodeId(run('snapshot'), '"Choice"');
      const before = run('lines');
      const error = command(project.dir, ['select', choice, 'missing\noption', '--json'], 1);
      expect(JSON.parse(error)).toMatchObject({ ok: false, code: 'ACTION_FAILED', exitCode: 1 });
      expect(run('snapshot')).toContain('Start');
      expect(run('lines')).toBe(before);
      run('select', choice, 'End');
      expect(run('lines')).toContain('selectOption("End")');
    } finally {
      try { run('close-all'); } finally { project.cleanup(); }
    }
  });

  it('never saves an artifact when the engine withholds pixels because masking is unproven', () => {
    const project = createProject({
      // The artifact capability would otherwise produce a PNG even after the observation denied pixels.
      'e2e.config.ts': KIOSK.replace("platform: 'kiosk',", "platform: 'kiosk', artifacts: true, pixels: () => ({ maskedRegionCount: 0 }),"),
    });
    try {
      command(project.dir, ['open']);
      for (const args of [['screenshot', 'screen.png'], ['call', 'screenshot', '--out', 'screen.png']]) {
        const result = JSON.parse(command(project.dir, [...args, '--json'], 2));
        expect(result).toMatchObject({ ok: false, code: 'POLICY_DENIED', text: expect.stringContaining('masked') });
        expect(existsSync(path.join(project.dir, 'screen.png'))).toBe(false);
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('reports teardown failures during a cancelled open and still releases the session', async () => {
    const project = createProject({
      'e2e.config.ts': `import { writeFileSync } from 'node:fs';
process.once('exit', (code) => writeFileSync('host-exit', String(code)));
${KIOSK.replace("platform: 'kiosk',", "platform: 'kiosk', onDispose: () => { throw Error('open disposal failed'); },")}`,
      'tests/cancel.e2e.ts': `import { test } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
test.afterEach(() => { throw Error('cancelled hook failed'); });
test('opening', async ({ screen }) => {
  await screen.navigate('/');
  writeFileSync('active', '');
  while (!existsSync('release')) {
    await wait(25);
    await screen.navigate('/');
  }
});`,
    });
    const child = spawn(process.execPath, [CLI, 'session', 'open', '--test', 'tests/cancel.e2e.ts', '--json'], { cwd: project.dir, timeout: 45_000 });
    const exited = once(child, 'close');
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await expect.poll(() => existsSync(path.join(project.dir, 'active')), { timeout: 15_000 }).toBe(true);
      const closed = JSON.parse(command(project.dir, ['close-all', '--json'], 3));
      expect(closed).toMatchObject({ ok: false, code: 'ENGINE_FAILURE', exitCode: 3 });
      expect(closed.text).toContain('open disposal failed');
      expect(closed.text).toContain('cancelled hook failed');
      expect((await exited)[0]).toBe(3);
      expect(JSON.parse(output)).toMatchObject({ ok: false, code: 'CANCELLED' });
      // The user already received the failed cleanup. Host shutdown must not run it again.
      const exit = path.join(project.dir, 'host-exit');
      await expect.poll(() => existsSync(exit), { timeout: 15_000 }).toBe(true);
      expect(readFileSync(exit, 'utf8')).toBe('0');
      expect(JSON.parse(command(project.dir, ['list', '--json'])).sessions).toEqual([]);
    } finally {
      writeFileSync(path.join(project.dir, 'release'), '');
      await exited;
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('reports failed cleanup after releasing every session and keeps the highest exit code', () => {
    const suite = (failure: string) => `import { test } from 'e2e';
import { appendFileSync } from 'node:fs';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
test.afterEach(() => {
  appendFileSync(new URL('../closed.txt', import.meta.url), 'closed\\n');
  throw new ${failure};
});
test('draft', async () => {});`;
    const project = createProject({
      'e2e.config.ts': KIOSK,
      'tests/cleanup.e2e.ts': suite("Error('hook failed')"),
      'tests/infra.e2e.ts': suite("InfrastructureError('ENVIRONMENT_UNAVAILABLE', 'fixture offline')"),
    });
    const run = (...args: string[]) => command(project.dir, args);
    try {
      run('open', '--test', 'tests/cleanup.e2e.ts:8');
      const closed = JSON.parse(command(project.dir, ['close', '--json'], 1));
      expect(closed).toMatchObject({ ok: false, code: 'ERROR', exitCode: 1 });
      expect(closed.text).toContain('Cleanup (afterEach): ERROR: hook failed');
      expect(JSON.parse(run('list', '--json')).sessions).toEqual([]);

      run('open', '--test', 'tests/infra.e2e.ts:8', '-s', 'first');
      run('open', '--test', 'tests/cleanup.e2e.ts:8', '-s', 'second');
      const all = JSON.parse(command(project.dir, ['close-all', '--json'], 3));
      expect(all).toMatchObject({ ok: false, code: 'ENVIRONMENT_UNAVAILABLE', exitCode: 3 });
      expect(all.text).toContain('fixture offline');
      expect(all.text).toContain('hook failed');
      expect(readFileSync(path.join(project.dir, 'closed.txt'), 'utf8')).toBe('closed\n'.repeat(3));
      expect(JSON.parse(run('list', '--json')).sessions).toEqual([]);
    } finally {
      try { run('close-all'); } finally { project.cleanup(); }
    }
  });

  it('includes a failed close already in progress in the close-all exit status', async () => {
    const project = createProject({
      'e2e.config.ts': KIOSK,
      'tests/early.e2e.ts': `import { test } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
test.afterEach(async () => {
  writeFileSync('closing', '');
  while (!existsSync('released')) await wait(20);
  throw Error('early cleanup failed');
});
test('early', () => {});`,
    });
    try {
      const { sessionId } = JSON.parse(command(project.dir, ['open', '-s', 'early', '--test', 'tests/early.e2e.ts', '--json']));
      command(project.dir, ['open', '-s', 'peer']);
      const first = spawn(process.execPath, [CLI, 'session', 'close', '-s', 'early'], { cwd: project.dir, timeout: 45_000 });
      const exited = once(first, 'close');
      await expect.poll(() => existsSync(path.join(project.dir, 'closing')), { timeout: 15_000 }).toBe(true);
      const count = (): number => JSON.parse(command(project.dir, ['list', '--json'])).sessions.length;
      expect(count()).toBe(1);
      // A closing session is hidden from list but can still be addressed by name or id.
      for (const selector of ['early', sessionId]) {
        expect(command(project.dir, ['snapshot', '-s', selector], 2)).toContain('is closing');
      }
      expect(command(project.dir, ['open', '-s', 'early'], 2)).toContain('already exists');
      const all = spawn(process.execPath, [CLI, 'session', 'close-all', '--json'], { cwd: project.dir, timeout: 45_000 });
      const finished = once(all, 'close');
      let output = '';
      all.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      // The peer leaves the live list when close-all starts, while the original close is still blocked.
      await expect.poll(count, { timeout: 15_000 }).toBe(0);
      writeFileSync(path.join(project.dir, 'released'), '');
      expect((await finished)[0]).toBe(1);
      expect(JSON.parse(output)).toMatchObject({ ok: false, exitCode: 1, text: expect.stringContaining('early cleanup failed') });
      expect((await exited)[0]).toBe(1);
      expect(count()).toBe(0);
    } finally {
      writeFileSync(path.join(project.dir, 'released'), '');
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it.each(['close-all', 'automatic'])('keeps idle cleanup reachable after list until %s shutdown', async (mode) => {
    const project = createProject({
      'e2e.config.ts': `import { createFakeEngine, FAKE_APP } from '../../helpers/fake-engine.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
// Shorten only the session's idle timer. No client remains connected to keep the host alive.
const later = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => later(fn, ms === 30 * 60 * 1000 ? 100 : ms, ...args);
const engine = createFakeEngine({
  platform: 'kiosk',
  onDispose: async () => {
    writeFileSync('closing', '');
    while (!existsSync('released')) await wait(25);
    throw Error('idle disposal failed');
  },
}).engine;
export default { cleanupTimeout: 45000, targets: [{ name: 'desk', engine, app: FAKE_APP }] };`,
    });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const { file } = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const release = (): void => writeFileSync(path.join(project.dir, 'released'), '');
    try {
      command(project.dir, ['open', '--max-sessions', '1']);
      await expect.poll(() => existsSync(path.join(project.dir, 'closing')), { timeout: 15_000 }).toBe(true);
      expect(JSON.parse(command(project.dir, ['list', '--json'])).sessions).toEqual([]);
      expect(existsSync(file)).toBe(true);
      if (mode === 'close-all') {
        const drain = promisify(execFile)(process.execPath, [CLI, 'session', 'close-all', '--json'], {
          cwd: project.dir, timeout: 45_000,
        }).catch((error: unknown) => error);
        // The slot stays occupied until disposal. Wait for the host to refuse all new opens.
        await expect.poll(() => command(project.dir, ['open'], 2), { timeout: 15_000 }).toContain('shutting down');
        release();
        expect(await drain).toMatchObject({ code: 3, stdout: expect.stringContaining('idle disposal failed') });
      } else {
        release();
      }
      await expect.poll(() => existsSync(file), { timeout: 15_000 }).toBe(false);
    } finally {
      release();
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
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
      const opened = JSON.parse(run('open', '--test', 'tests/form.e2e.ts:4', '--json'));
      expect(opened).toMatchObject({ ok: true, testStatus: 'passed' });
      expect(opened.text).toContain('passed after');
      expect(opened.text).not.toContain('close_session');
      expect(run('snapshot')).toContain('Draft');
      expect(existsSync(marker)).toBe(false);
      expect(run('close')).toContain('closed');
      expect(readFileSync(marker, 'utf8')).toBe('closed');
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); }
    }
  });

  it('returns startup failures without leaving a reply file or taking over an old lock', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const dir = path.dirname(address.file);
    try {
      writeFileSync(address.lock, 'earlier launch');
      utimesSync(address.lock, 1, 1);
      const failed = JSON.parse(command(project.dir, ['open', '--json'], 2));
      expect(failed).toMatchObject({ code: 'RUNNER_BUSY', text: expect.stringContaining(address.lock) });
      expect(readFileSync(address.lock, 'utf8')).toBe('earlier launch');
      expect(readdirSync(dir)).toEqual([path.basename(address.lock)]);
      rmSync(address.lock);
      expect(JSON.parse(command(project.dir, ['open', '--json']))).toMatchObject({ ok: true, target: 'desk' });
      expect(readdirSync(dir).some((file) => file.startsWith('start-'))).toBe(false);
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('does not publish a Windows host after cancellation before or during its launch', async () => {
    const project = createProject({
      'e2e.config.ts': KIOSK,
      'cancel.mjs': `import { rmSync, writeFileSync } from 'node:fs';
if (process.send) {
  writeFileSync('forked', '');
  rmSync('startup', { recursive: true, force: true });
}`,
    });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const dir = path.join(project.dir, 'startup');
    const reply = path.join(dir, 'reply');
    try {
      for (const during of [false, true]) {
        if (during) mkdirSync(dir);
        const result = spawnSync(process.execPath, [path.join(path.dirname(CLI), 'session-launch.js')], {
          cwd: project.dir, encoding: 'utf8', timeout: 15_000,
          env: { ...process.env, NODE_OPTIONS: '--import=./cancel.mjs', E2E_SESSION_START: JSON.stringify({ project: address.project, reply }) },
        });
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.status, result.stderr).toBe(1);
        expect(existsSync(path.join(project.dir, 'forked'))).toBe(during);
        expect(existsSync(dir)).toBe(false);
        expect(readdirSync(path.dirname(address.file))).toEqual([]);
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('exits the launcher and failed host after replying even if a preload keeps a timer running', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK, 'timer.mjs': 'setInterval(() => {}, 60_000);' });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const reply = path.join(project.dir, 'reply');
    try {
      writeFileSync(address.lock, 'earlier launch');
      utimesSync(address.lock, 1, 1);
      const launcher = path.join(path.dirname(CLI), 'session-launch.js');
      const run = spawnSync(process.execPath, ['--import', './timer.mjs', launcher], {
        cwd: project.dir, encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, E2E_SESSION_START: JSON.stringify({ project: address.project, reply }) },
      });
      expect(run.error, run.stderr).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      const failure = { code: 'RUNNER_BUSY', exitCode: 2 };
      expect(JSON.parse(readFileSync(reply, 'utf8'))).toMatchObject(failure);

      const host = fork(path.join(path.dirname(CLI), 'session-server.js'), [], {
        cwd: project.dir, execArgv: ['--import', './timer.mjs'], stdio: 'ignore', timeout: 15_000,
      });
      const stopped = once(host, 'close');
      let reported: unknown;
      host.once('message', (message) => { reported = message; });
      host.send({ project: address.project });
      expect(await stopped).toEqual([1, null]);
      expect(reported).toMatchObject(failure);
    } finally {
      rmSync(address.lock, { force: true });
      project.cleanup();
    }
  });

  it('keeps the selected config and target in the rerun command for a failed test', () => {
    const config = `for (const key of ['E2E_SESSION_NODE', 'E2E_SESSION_LAUNCHER', 'E2E_SESSION_START']) {
  if (process.platform === 'win32' && process.env[key] !== undefined) throw Error('unexpected launcher environment');
}
` + KIOSK.replace('targets: [', "targets: [{ name: 'other', app: FAKE_APP, engine: createFakeEngine({ platform: 'kiosk' }).engine }, ");
    const configPath = "Sam's $checkout.config.ts";
    const file = 'tests/$draft,copy.e2e.ts';
    const project = createProject({
      [configPath]: config,
      [file]: "import { test } from 'e2e'; test('draft', () => { throw Error('draft failed'); });",
    });
    const flags = ['--config', configPath];
    try {
      const reply = JSON.parse(command(project.dir, ['open', '-s', 'draft', '--headed', ...flags, '--target', 'desk', '--test', file, '--json']));
      expect(reply).toMatchObject({ ok: true, testStatus: 'failed' });
      const opened: string = reply.text;
      const rerun = /run e2e session (open .+)\.\n/u.exec(opened)?.[1];
      expect(rerun).toContain('open --session=draft --headed --config');
      expect(rerun).toContain('--target desk --test');
      command(project.dir, ['close', ...flags]);

      // Replay the printed arguments in their actual shell, including dollar signs and quotes.
      const win = process.platform === 'win32';
      if (win) expect(opened).toContain('use PowerShell to run');
      const replay = spawnSync(win ? 'powershell.exe' : '/bin/sh', win
        ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `function e2e { & $env:TEST_NODE $env:TEST_CLI @args }; e2e session ${rerun}`]
        : ['-c', `"$TEST_NODE" "$TEST_CLI" session ${rerun}`], {
        cwd: project.dir, encoding: 'utf8', timeout: 45_000,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, CI: '', TEST_NODE: process.execPath, TEST_CLI: CLI },
      });
      expect(replay.error, replay.stdout + replay.stderr).toBeUndefined();
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stderr).toBe('');
      expect(replay.stdout).toContain('draft failed');
      expect(JSON.parse(command(project.dir, ['list', ...flags, '--json'])).sessions).toMatchObject([{ name: 'draft', headed: true }]);
      expect(command(project.dir, ['snapshot', ...flags, '-s', 'draft'])).toContain('Start order');
    } finally {
      try { command(project.dir, ['close-all', ...flags]); } finally { project.cleanup(); }
    }
  });

  it.each(['disconnect', 'close-all'])('releases a host waiting on config after %s', async (action) => {
    const project = createProject({
      'e2e.config.ts': `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync('loading', '');
await new Promise((resolve) => {
  const timer = setInterval(() => {
    if (existsSync('release')) { clearInterval(timer); resolve(); }
  }, 20);
});
${KIOSK}`,
    });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const config = path.join(project.dir, 'e2e.config.ts');
    const address = projectAddress(config);
    const child = spawn(process.execPath, [CLI, 'session', 'open', '--json'], { cwd: project.dir, timeout: 45_000 });
    const exited = once(child, 'close');
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await expect.poll(() => existsSync(path.join(project.dir, 'loading')), { timeout: 15_000 }).toBe(true);
      expect(existsSync(address.file)).toBe(true);
      if (action === 'disconnect') {
        child.kill('SIGINT');
      } else {
        await expect(promisify(execFile)(process.execPath, [CLI, 'session', 'close-all'], {
          cwd: project.dir, timeout: 10_000,
        })).resolves.toHaveProperty('stdout');
      }
      await expect.poll(() => existsSync(address.file), { timeout: 5000 }).toBe(false);
      const [status] = await exited;
      if (action === 'close-all') {
        expect(status).toBe(3);
        expect(JSON.parse(output)).toMatchObject({ ok: false, code: 'CANCELLED', exitCode: 3 });
      } else if (process.platform !== 'win32') {
        expect(status).toBe(130);
        expect(JSON.parse(output)).toMatchObject({ schemaVersion: 'terminal-session-1', ok: false, code: 'INTERRUPTED', exitCode: 130 });
      }
      writeFileSync(config, KIOSK);
      command(project.dir, ['open']);
      expect(command(project.dir, ['snapshot'])).toContain('Start order');
    } finally {
      writeFileSync(path.join(project.dir, 'release'), '');
      await exited;
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('releases the name of a cancelled test import without interrupting a live session', async () => {
    const project = createProject({
      'e2e.config.ts': KIOSK,
      'tests/wait.e2e.ts': `import { test } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
writeFileSync('collecting', '');
while (!existsSync('release')) await wait(20);
test('draft', () => {});`,
    });
    const run = (...args: string[]): string => command(project.dir, args);
    try {
      run('open', '-s', 'active', '--max-sessions', '2');
      const child = spawn(process.execPath, [CLI, 'session', 'open', '-s', 'draft', '--test', 'tests/wait.e2e.ts'], {
        cwd: project.dir, timeout: 45_000,
      });
      const exited = once(child, 'close');
      await expect.poll(() => existsSync(path.join(project.dir, 'collecting')), { timeout: 15_000 }).toBe(true);
      child.kill('SIGINT');
      await exited;
      expect(run('snapshot', '-s', 'active')).toContain('Start order');
      writeFileSync(path.join(project.dir, 'tests/wait.e2e.ts'), "import { test } from 'e2e'; test('fresh', () => {});");
      const retry = ['open', '-s', 'draft', '--test', 'tests/wait.e2e.ts', '--json'];
      const busy = spawnSync(process.execPath, [CLI, 'session', ...retry], { cwd: project.dir, encoding: 'utf8', timeout: 10_000 });
      expect(busy.status, busy.error?.message ?? busy.stdout).toBe(2);
      expect(JSON.parse(busy.stdout)).toMatchObject({ code: 'RUNNER_BUSY', text: expect.stringContaining('close-all') });
      run('open', '-s', 'draft');
      expect(JSON.parse(run('list', '--json')).sessions).toHaveLength(2);
      writeFileSync(path.join(project.dir, 'release'), '');
      run('close', '-s', 'draft');
      expect(run(...retry)).toContain('fresh');
      expect(run('snapshot', '-s', 'active')).toContain('Start order');
    } finally {
      writeFileSync(path.join(project.dir, 'release'), '');
      try { run('close-all'); } finally { project.cleanup(); }
    }
  });

  it('withdraws a drained host when close-all arrives before its first open', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const host = fork(path.join(path.dirname(CLI), 'session-server.js'), [], {
      cwd: project.dir, execArgv: [], stdio: 'ignore', timeout: 30_000,
    });
    const stopped = once(host, 'exit');
    try {
      const started = once(host, 'message');
      host.send({ project: address.project });
      expect((await started)[0]).toMatchObject({ ok: true });
      command(project.dir, ['close-all']);
      await expect.poll(() => host.exitCode, { timeout: 5000 }).toBe(0);
      expect(existsSync(address.file)).toBe(false);
    } finally {
      if (host.exitCode === null) host.kill();
      await stopped;
      project.cleanup();
    }
  });

  it('keeps the reason a session ended by id while a sibling stays open', () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const other = createProject({ 'e2e.config.ts': KIOSK });
    try {
      const { sessionId } = JSON.parse(command(project.dir, ['open', '-s', 'first', '--json']));
      command(project.dir, ['open', '-s', 'sibling']);
      command(project.dir, ['close', '-s', sessionId]);
      for (const cwd of [project.dir, other.dir]) {
        expect(command(cwd, ['snapshot', '-s', sessionId], 2)).toContain('ended: closed by the user');
      }
      expect(command(project.dir, ['snapshot', '-s', 'first'], 2)).toContain('ended: closed by the user');
      command(project.dir, ['open', '-s', 'first']);
      expect(command(project.dir, ['snapshot', '-s', 'first'])).toContain('Waiting');
      expect(command(project.dir, ['list'])).not.toContain(sessionId);
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); other.cleanup(); }
    }
  });

  it('shares one host between simultaneous first opens, including after a crash', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { newEndpoint, projectAddress, publish } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    try {
      for (const stale of [false, true]) {
        if (stale) publish(address, newEndpoint(address, 'old'));
        const results = await Promise.allSettled(['one', 'two'].map((name) =>
          promisify(execFile)(process.execPath, [CLI, 'session', 'open', '-s', name, '--json'], { cwd: project.dir, timeout: 45_000 }),
        ));
        for (const result of results) expect(result).toMatchObject({ status: 'fulfilled' });
        const listed = JSON.parse(command(project.dir, ['list', '--json']));
        expect(listed.sessions.map(({ name }: { name: string }) => name).toSorted()).toEqual(['one', 'two']);
        command(project.dir, ['close-all']);
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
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
      const empty = command(other.dir, ['close', '--all']);
      expect(empty).toContain('No sessions open');
      expect(empty).toContain('--config');
      expect(empty).toContain('list --all');
      expect(command(other.dir, ['snapshot', '-s', 'bob'], 2)).toContain('NO_SESSION');
      expect(command(other.dir, ['snapshot', '-s', first.sessionId])).toContain('Start order');
      expect(run('close-all')).toContain(second.sessionId);
      expect(JSON.parse(run('list', '--json')).sessions).toEqual([]);
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); other.cleanup(); }
    }
  });

  it('keeps the selected config on a reused host while loading its latest contents', () => {
    const config = KIOSK.replace("'desk'", "process.cwd().endsWith('nested') ? 'nested' : 'desk'");
    const project = createProject({ 'e2e.config.ts': config, 'nested/index.ts': '' });
    const nested = path.join(project.dir, 'nested');
    const parent = (...args: string[]): string => command(project.dir, ['--config', 'e2e.config.ts', ...args]);
    try {
      const first = JSON.parse(command(nested, ['open', '-s', 'first', '--json']));
      expect(first.target).toBe('desk');
      writeFileSync(path.join(nested, 'e2e.config.ts'), KIOSK.replace("'desk'", "'nested'"));
      expect(JSON.parse(parent('open', '-s', 'second', '--json')).target).toBe('desk');
      expect(command(nested, ['list'])).toContain('No sessions open');
      parent('close', '-s', 'second');
      rmSync(path.join(nested, 'e2e.config.ts'));
      writeFileSync(path.join(project.dir, 'e2e.config.mts'), KIOSK);
      expect(command(project.dir, ['list'], 2)).toContain('CONFIG_AMBIGUOUS');
      writeFileSync(path.join(project.dir, 'e2e.config.ts'), KIOSK.replace("'desk'", "'updated'"));
      expect(JSON.parse(parent('open', '-s', 'third', '--json')).target).toBe('updated');
      expect(parent('list')).toContain(first.sessionId);
    } finally {
      try { parent('close-all'); } finally { project.cleanup(); }
    }
  });

  it('reuses the same project after removing the config link that opened it', () => {
    const project = createProject({ 'alpha.ts': KIOSK });
    const link = path.join(project.dir, 'e2e.config.ts');
    const run = (...args: string[]): string => command(project.dir, ['--config', 'alpha.ts', ...args]);
    try {
      symlinkSync(path.join(project.dir, 'alpha.ts'), link, 'file');
      const first = JSON.parse(command(project.dir, ['open', '-s', 'one', '--json']));
      rmSync(link);
      expect(run('list')).toContain(first.sessionId);
      writeFileSync(path.join(project.dir, 'alpha.ts'), KIOSK.replace("'desk'", "'fresh'"));
      expect(JSON.parse(run('open', '-s', 'two', '--json')).target).toBe('fresh');
      expect(run('list')).toContain(first.sessionId);
    } finally {
      try { run('close-all'); } finally { project.cleanup(); }
    }
  });

  it('keeps project roots separate when both link to one config file', () => {
    const first = createProject({ 'e2e.config.ts': CONFIG, 'page.html': PAGE });
    const second = createProject({ 'page.html': PAGE });
    try {
      symlinkSync(path.join(first.dir, 'e2e.config.ts'), path.join(second.dir, 'e2e.config.ts'), 'file');
      const opened = JSON.parse(command(first.dir, ['open', '-s', 'shared', '--json']));
      expect(command(second.dir, ['list'])).toContain('No sessions open');
      command(second.dir, ['open', '-s', 'shared']);
      command(second.dir, ['screenshot', 'screen.png']);
      expect(existsSync(path.join(second.dir, 'screen.png'))).toBe(true);
      expect(existsSync(path.join(first.dir, 'screen.png'))).toBe(false);
      command(second.dir, ['close-all']);
      expect(command(first.dir, ['list'])).toContain(opened.sessionId);
    } finally {
      try {
        command(second.dir, ['close-all']);
        command(first.dir, ['close-all']);
      } finally {
        second.cleanup();
        first.cleanup();
      }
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
      for (const [verb, value] of [['type', 'entry'], ['press', 'Enter']] as const) {
        const error = command(project.dir, [verb, value], 2);
        expect(error).toContain(`e2e session tools ${verb}`);
        expect(error).not.toContain('tools {tool:');
      }
      expect(JSON.parse(command(project.dir, ['--json', 'call', 'tap', '{"target":42}'], 2))).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
      expect(run('close')).toContain('closed');
    } finally {
      try { run('close', '--all'); } finally { project.cleanup(); }
    }
  });

  it('withdraws the record before replying to the last close and rejects a late client', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { lookup, projectAddress } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    try {
      command(project.dir, ['open']);
      const { exchange } = await import('../../src/cli/session-channel.ts');
      const endpoint = lookup(address)!;
      const { socket, frame } = await beginList(endpoint);
      try {
        // Stay within the handshake deadline even if starting another Node process is slow.
        expect(await exchange(endpoint, { action: 'close' }, new AbortController().signal)).toMatchObject({ ok: true });
        expect(existsSync(address.file)).toBe(false);
        socket.write(frame);
        let reply = Buffer.alloc(0);
        for await (const chunk of socket) reply = Buffer.concat([reply, chunk]);
        expect(reply.toString('utf8', 4)).toContain('the session host is closing');
      } finally {
        socket.destroy();
      }
    } finally {
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); }
    }
  });

  it('refuses a shared session directory without changing its permissions', () => {
    const win = process.platform === 'win32';
    const root = win ? process.env['LOCALAPPDATA']! : tmpdir();
    const dir = win ? path.join(root, 'e2e', 'sessions') : path.join(root, `e2e-live-${process.getuid?.()}`);
    mkdirSync(dir, { recursive: true });
    if (!win) chmodSync(dir, 0o755);
    expect(command(root, ['list', '--all'], 2)).toContain('POLICY_DENIED');
    expect(command(root, ['list'], 2)).toContain('POLICY_DENIED');
  });

  it.runIf(process.platform === 'win32')('refuses replaceable Windows ancestors even when the session directory is private', () => {
    const root = process.env['LOCALAPPDATA']!;
    const parent = path.join(root, 'e2e');
    const dir = path.join(parent, 'sessions');
    // icacls resolves even numeric SIDs. The well-known null SID has no members.
    const grant = (folder: string, rights: string): void => {
      const acl = spawnSync('icacls.exe', [folder, '/grant:r', `*S-1-0-0:${rights}`], { encoding: 'utf8' });
      expect(acl.status, acl.stdout + acl.stderr).toBe(0);
    };
    command(root, ['list']);
    grant(parent, 'RX');
    command(root, ['list']);
    grant(parent, '(DC)');
    expect(command(root, ['list'], 2)).toContain('POLICY_DENIED');
    grant(parent, 'RX');
    command(root, ['list']);
    grant(root, '(DC)');
    expect(command(root, ['list', '--all'], 2)).toContain('POLICY_DENIED');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('refuses a junction above the Windows session directory before creating anything there', () => {
    const root = process.env['LOCALAPPDATA']!;
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(root, 'e2e'), 'junction');
    expect(command(root, ['list'], 2)).toContain('POLICY_DENIED');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses an exposed record and distinguishes a broken host from an absent one', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const { newEndpoint, projectAddress, publish } = await import('../../src/cli/session-endpoint.ts');
    const address = projectAddress(path.join(project.dir, 'e2e.config.ts'));
    const endpoint = newEndpoint(address, 'old');
    const server = createServer((socket) => { socket.resume(); socket.end(); });
    try {
      // Publication must exclusively create its own temporary file, even under an elevated account.
      const occupied = `${address.file}.${endpoint.nonce}`;
      writeFileSync(occupied, 'occupied');
      expect(() => publish(address, endpoint)).toThrow();
      expect(readFileSync(occupied, 'utf8')).toBe('occupied');
      expect(existsSync(address.file)).toBe(false);
      rmSync(occupied);
      publish(address, endpoint);
      if (process.platform === 'win32') {
        // Add an extra reader only to this test's synthetic record, never a live host's token.
        const extra = spawnSync('icacls.exe', [address.file, '/grant', '*S-1-5-18:R'], { encoding: 'utf8' });
        expect(extra.status, extra.stderr).toBe(0);
        expect(command(project.dir, ['list'], 2)).toContain('POLICY_DENIED');
        expect(command(project.dir, ['list', '--all'])).toContain('No sessions open.');
        rmSync(address.file);
        publish(address, endpoint);
      } else {
        chmodSync(address.file, 0o644);
        expect(command(project.dir, ['list'], 2)).toContain('POLICY_DENIED');
        chmodSync(address.file, 0o600);
      }
      server.listen(endpoint.socket);
      await once(server, 'listening');
      await expect(promisify(execFile)(process.execPath, [CLI, 'session', 'list', '--json'], { cwd: project.dir, timeout: 20_000 }))
        .rejects.toMatchObject({ code: 3, stdout: expect.stringContaining('SESSION_CLOSED: the session host did not answer the list request') });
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

  it('ignores a damaged record only when searching for sessions across projects', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const other = createProject({ 'e2e.config.ts': KIOSK });
    try {
      const { projectAddress } = await import('../../src/cli/session-endpoint.ts');
      const damaged = projectAddress(path.join(other.dir, 'e2e.config.ts'));
      writeFileSync(damaged.file, '{', { mode: 0o600 });
      const id = JSON.parse(command(project.dir, ['open', '--json'])).sessionId;
      expect(command(other.dir, ['list'], 2)).toContain('POLICY_DENIED');
      expect(command(other.dir, ['list', '--all'])).toContain(id);
      expect(command(other.dir, ['snapshot', '-s', id])).toContain('Start order');
    } finally {
      try { command(project.dir, ['close-all']); } finally {
        project.cleanup();
        other.cleanup();
      }
    }
  });

  it('finds live sessions while another host stalls or refuses discovery', async () => {
    const project = createProject({ 'e2e.config.ts': KIOSK });
    const other = createProject({ 'e2e.config.ts': KIOSK });
    const { newEndpoint, projectAddress, publish } = await import('../../src/cli/session-endpoint.ts');
    const { readRequest, sendReply } = await import('../../src/cli/session-channel.ts');
    const address = projectAddress(path.join(other.dir, 'e2e.config.ts'));
    const endpoint = newEndpoint(address, 'old');
    let refuse = false;
    let contacts = 0;
    const server = createServer((socket) => {
      contacts++;
      void readRequest(socket, endpoint).then(() => {
        if (refuse) sendReply(socket, { ok: false, text: 'closing', code: 'SESSION_OPEN', exitCode: 2 });
        else socket.resume();
      }).catch(() => socket.destroy());
    });
    const run = async (cwd: string, ...args: string[]): Promise<string> => {
      const result = await promisify(execFile)(process.execPath, [CLI, 'session', ...args], { cwd, timeout: 20_000 });
      return result.stdout;
    };
    try {
      const id = JSON.parse(command(project.dir, ['open', '--json'])).sessionId;
      publish(address, endpoint);
      server.listen(endpoint.socket);
      await once(server, 'listening');
      expect(await run(project.dir, 'snapshot', '-s', id)).toContain('Start order');
      expect(contacts).toBe(0);
      const [all, byId, direct] = await Promise.all([
        run(other.dir, 'list', '--all'),
        run(other.dir, 'snapshot', '-s', id),
        run(other.dir, 'list').catch((error: { code: number }) => error.code),
      ]);
      expect(all).toContain(id);
      expect(byId).toContain('Start order');
      expect(direct).toBe(3);
      refuse = true;
      expect(await run(other.dir, 'list', '--all')).toContain(id);
      writeFileSync(path.join(other.dir, 'e2e.config.mts'), KIOSK);
      expect(await run(other.dir, 'snapshot', '-s', id)).toContain('Start order');
    } finally {
      if (server.listening) server.close();
      rmSync(address.file, { force: true });
      try { command(project.dir, ['close-all']); } finally { project.cleanup(); other.cleanup(); }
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
        ['resize', 'abc', '720'],
        ['resize', '1280', '199'],
        ['tab-select', 'two'],
        ['tab-close', '0'],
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
