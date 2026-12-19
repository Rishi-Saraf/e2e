/** Request failures as callers catch them and as the built CLI reports them. */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { Report } from '../../src/run-types.ts';
import { useServers } from '../helpers/recording-server.ts';
import { contentsUnder, createProject, workerFakeConfigSource } from '../helpers/run-project.ts';
import { runRequest } from '../helpers/run-request.ts';

const serve = useServers(afterEach);
const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

it('refuses only Fetch redirect statuses and rejects before checking a stalled redirect body', async () => {
  const server = await serve(({ url }, response) => {
    response.writeHead(Number(url.slice(1)), { location: '/followed' });
    if (url === '/302') response.flushHeaders();
    else response.end();
  });
  await runRequest(`
  const url = '${server.url}/';
  const options = { redirect: 'error', timeout: 2000 };
  for (const status of [301, 302, 303, 307, 308]) {
    await assert.rejects(request.get(url + status, options), { code: 'ACTION_FAILED', kind: 'redirect' });
  }
  for (const status of [300, 304]) {
    assert.equal((await request.get(url + status, options)).status, status);
  }
  const checked = { ...options, integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  await assert.rejects(request.get(url + '302', checked), { kind: 'redirect' });
  async function* upload() { yield 'first'; }
  await assert.rejects(request.post(url + '307', { ...checked, body: upload(), duplex: 'half' }), { kind: 'redirect' });
  const reason = new Error('unexpected redirect');
  async function* broken() { throw reason; }
  await assert.rejects(request.post(url + '200', { ...checked, body: broken(), duplex: 'half' }),
    (error) => error.kind === 'network' && error.cause === reason);`);
  expect(server.requests.map(({ url }) => url)).not.toContain('/followed');
});

it('preserves arbitrary abort reasons by identity behind a non-enumerable getter', async () => {
  const server = await serve((_request, response) => { response.end(); });
  await runRequest(`
  for (const reason of [null, false, 0, 'cancelled', { id: 1 }]) {
    const failure = await request.get('${server.url}', { signal: AbortSignal.abort(reason) }).catch(error => error);
    assert.equal(failure.kind, 'aborted');
    assert.equal(failure.cause, reason);
    const descriptor = Object.getOwnPropertyDescriptor(failure, 'cause');
    assert.equal(descriptor.enumerable, false);
    assert.equal(typeof descriptor.get, 'function');
  }`);
  expect(server.requests).toEqual([]);
});

/** An embedded artifact may start at any of the three base64 byte offsets. */
function containsMarker(text: string, marker: string): boolean {
  return text.includes(marker) || [0, 1, 2].some((offset) =>
    text.includes(Buffer.from('x'.repeat(offset) + marker).toString('base64').slice(4, -4)));
}

it('keeps abort reasons out of assertion messages, wrapped errors, terminal output and serialized artifacts', async () => {
  const server = await serve(({ url }, response) => {
    if (url === '/body') response.write('partial');
  });
  const file = `import { expect, test } from 'e2e';

const url = '${server.url}';
const marker = process.env.ABORT_MARKER;
const reason = new Error(marker, { cause: new Error('nested ' + marker) });

test('abort assertions', async ({ request }) => {
  expect(marker).toBeTruthy();
  const controller = new AbortController();
  setTimeout(() => controller.abort(reason), 100);
  const failure = await request.get(url + '/waiting', { signal: controller.signal }).catch(error => error);
  expect(failure.kind).toBe('aborted');
  expect(failure.cause).toBe(reason);
  expect(failure).toHaveProperty('cause.message', marker);
  expect.soft(() => { throw new Error('different'); }).toThrow(failure);
  expect.soft(failure).toHaveProperty('cause', 'different');
  expect.soft(failure).not.toHaveProperty('cause.message', marker);
  expect.soft(new Error('wrapped', { cause: failure })).toHaveProperty('cause.cause.message', 'different');
  await expect.soft(Promise.reject(failure)).rejects.toHaveProperty('cause.message', 'different');
});

test('wrapped abort', async ({ request }) => {
  try {
    await request.get(url + '/wrapped', { signal: AbortSignal.abort(reason) });
  } catch (cause) {
    throw new Error('order failed', { cause });
  }
});

test('aborted clone', async ({ request }) => {
  const controller = new AbortController();
  const response = await request.get(url + '/body', { signal: controller.signal });
  const read = response.clone().text();
  controller.abort(reason);
  await read;
});

test('earlier failure as reason', async ({ request }) => {
  const earlier = await request.get(url + '/first', { signal: AbortSignal.abort(reason) }).catch(error => error);
  await request.get(url + '/second', { signal: AbortSignal.abort(earlier) });
});
`;
  const project = createProject({ 'e2e.config.ts': workerFakeConfigSource(1), 'tests/failures.e2e.ts': file });
  const marker = crypto.randomUUID();
  try {
    const args = [CLI, 'run', '--no-cache', '--reporter', 'list,json,junit,markdown,ctrf', '--debug', '--trace', 'on'];
    const env = { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1', ABORT_MARKER: marker };
    const { code, output } = await new Promise<{ code: unknown; output: string }>((resolve) => {
      execFile(process.execPath, args, { cwd: project.dir, env, timeout: 30_000 }, (error, stdout, stderr) => {
        resolve({ code: error?.code, output: stdout + stderr });
      });
    });
    expect(code, output).toBe(1);
    const reports = path.join(project.dir, '.e2e');
    const report = JSON.parse(readFileSync(path.join(reports, 'report.json'), 'utf8')) as Report;
    const attempt = (title: string) => report.run.results.find((result) => result.titlePath.at(-1) === title)?.attempts.at(-1);
    const assertions = attempt('abort assertions')?.error;
    expect(assertions).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('5 soft assertions failed') });
    expect(assertions?.message).toContain('was aborted by its signal');
    expect(assertions?.message).toContain('cause.cause.message');
    expect(attempt('wrapped abort')?.error?.message).toContain('order failed: GET ' + server.url + '/wrapped was aborted by its signal');
    expect(attempt('aborted clone')?.error?.message).toContain('aborted');
    const second = attempt('earlier failure as reason');
    const expected = {
      code: 'ACTION_FAILED', message: 'GET ' + server.url + '/second was aborted by its signal',
      source: { file: 'tests/failures.e2e.ts', line: file.split('\n').findIndex((line) => line.includes("'/second'")) + 1 },
    };
    expect(second?.error).toMatchObject(expected);
    expect(second?.steps.at(-1)).toMatchObject({ api: 'request.get', status: 'failed', error: expected });
    expect(output).toContain('was aborted by its signal');
    expect(containsMarker(output, marker)).toBe(false);
    const artifacts = contentsUnder(reports);
    const names = artifacts.map(([name]) => path.basename(name));
    expect(names).toEqual(expect.arrayContaining(['report.json', 'summary.md', 'trace.md']));
    expect(artifacts.filter(([, text]) => containsMarker(text, marker)).map(([name]) => name)).toEqual([]);
  } finally {
    project.cleanup();
  }
});
