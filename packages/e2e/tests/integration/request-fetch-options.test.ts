/** What the server actually receives through the built request fixture. */

import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { startMethodServer, useServers } from '../helpers/recording-server.ts';
import { contentsUnder, resultByTitle, runProject } from '../helpers/run-project.ts';
import { runRequest } from '../helpers/run-request.ts';

const serve = useServers(afterEach);

it('uppercases only the six methods Fetch normalizes, on the wire and in step labels', async () => {
  await using server = await startMethodServer();
  const { url, methods } = server;
  const report = await runRequest(`
  for (const method of ['deLEte', 'get', 'Head', 'options', 'post', 'put', 'patch', 'pAtCh', 'Purge']) {
    const response = await request.fetch('${url}', { method });
    assert.equal(response.status, 200);
  }
  await request.patch('${url}');`);
  expect(methods).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'patch', 'pAtCh', 'Purge', 'PATCH']);
  expect(JSON.stringify(report)).toContain(`pAtCh ${url}`);
});

it('streams split UTF-8 bytes and async iterable chunks without setting a content type', async () => {
  const server = await serve((_request, response) => { response.end('ok'); });
  await runRequest(`
  const bytes = new TextEncoder().encode('a✓b');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 2));
      controller.enqueue(bytes.slice(2));
      controller.close();
    },
  });
  async function* parts() { yield 'a'; yield bytes.slice(1); }
  await request.put('${server.url}', { body: stream, duplex: 'half' });
  await request.post('${server.url}', { body: parts(), duplex: 'half' });
  const { Readable } = await import('node:stream');
  const nodeStream = Readable.from([bytes.slice(0, 2), bytes.slice(2)]);
  const options = { body: nodeStream, duplex: 'half' };
  const upload = request.put('${server.url}', options);
  await assert.rejects(request.put('${server.url}', options), { code: 'INVALID_ARGUMENT' });
  await upload;
  await assert.rejects(request.put('${server.url}', options), { code: 'INVALID_ARGUMENT' });`);
  expect(server.requests.map(({ method, body, headers }) => [method, body, headers['content-type']]))
    .toEqual([['PUT', 'a✓b', undefined], ['POST', 'a✓b', undefined], ['PUT', 'a✓b', undefined]]);
});

it('refuses reuse of a Node stream without interrupting its active upload', async () => {
  const server = await serve((_request, response) => { response.end('ok'); });
  await runRequest(`
  const { Readable } = await import('node:stream');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  async function* parts() {
    yield 'first';
    started.resolve();
    await resume.promise;
    yield 'last';
  }
  const body = Readable.from(parts(), { highWaterMark: 0 });
  const options = { body, duplex: 'half' };
  const upload = request.put('${server.url}', options);
  await started.promise;
  await assert.rejects(request.put('${server.url}', options), { code: 'INVALID_ARGUMENT' });
  resume.resolve();
  assert.equal((await upload).status, 200);`);
  expect(server.requests.map(({ body }) => body)).toEqual(['firstlast']);
});

it('passes referrer, cache, integrity, keepalive, and priority to Fetch', async () => {
  const server = await serve((_request, response) => { response.end('verified'); });
  const digest = (text: string): string => 'sha256-' + createHash('sha256').update(text).digest('base64');
  await runRequest(`
  for (const integrity of ['md5-abc', 'sha-256-abc', '   ', 'sha256-abc', 'sha512-!!!']) {
    await assert.rejects(request.get('${server.url}', { integrity }), { code: 'INVALID_ARGUMENT' });
  }
  const referrer = 'https://example.org/account?item=7';
  const response = await request.get('${server.url}', {
    referrer, cache: 'no-store', keepalive: true, priority: 'high', integrity: '${digest('verified')}',
  });
  assert.equal(await response.text(), 'verified');
  await request.get('${server.url}', { referrer, referrerPolicy: 'unsafe-url', cache: 'no-cache' });
  await assert.rejects(request.get('${server.url}', { integrity: 'md5-ignored\\t${digest('different')}' }), { code: 'ACTION_FAILED', kind: 'network' });`);
  expect(server.requests).toHaveLength(3);
  expect(server.requests[0]?.headers).toMatchObject({
    referer: 'https://example.org/', 'cache-control': 'no-cache', pragma: 'no-cache',
  });
  expect(server.requests[1]?.headers).toMatchObject({
    referer: 'https://example.org/account?item=7', 'cache-control': 'max-age=0',
  });
});

it('refuses invalid options and unavailable streams before sending anything', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  for (const options of [
    { body: new ReadableStream() }, { body: new ReadableStream(), duplex: 'half', keepalive: true },
    { referrer: 'bad-referrer-value' }, { referrerPolicy: 'bogus' }, { cache: 'only-if-cached' },
    { body: { [Symbol.asyncIterator]: true }, duplex: 'half' },
    { body: { get [Symbol.asyncIterator]() { throw new Error('private-iterator'); } }, duplex: 'half' },
    { priority: 'urgent' }, { mode: 'cors' }, { credentials: 'include' },
  ]) {
    await assert.rejects(request.post('${server.url}', options), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(request.post('${server.url}', { duplex: 'full' }), { code: 'INVALID_ARGUMENT', message: /duplex must be "half"/ });
  let cancelled = false;
  const source = { cancel() { cancelled = true; } };
  await assert.rejects(request.put('http://[bad', { body: new ReadableStream(source), duplex: 'half' }), { code: 'POLICY_DENIED' });
  assert.ok(cancelled);
  cancelled = false;
  const body = new ReadableStream(source);
  const reader = body.getReader();
  const options = { body, duplex: 'half' };
  await assert.rejects(request.fetch('${server.url}', { ...options, method: 'TRACE' }), { code: 'INVALID_ARGUMENT', message: /TRACE/ });
  await assert.rejects(request.put('http://[bad', options), { code: 'POLICY_DENIED' });
  await assert.rejects(request.put('${server.url}/upload', options), { code: 'INVALID_ARGUMENT' });
  assert.equal(cancelled, false);
  await reader.cancel();
  reader.releaseLock();
  await assert.rejects(request.put('${server.url}/upload', options), { code: 'INVALID_ARGUMENT' });`);
  expect(server.requests).toEqual([]);
  const steps = report.run.results[0]!.attempts[0]!.steps;
  expect(steps.slice(-4).map(({ label }) => label)).toEqual(['', '', `PUT ${server.url}/upload`, `PUT ${server.url}/upload`]);
  expect(JSON.stringify(report)).not.toMatch(/bad-referrer-value|private-iterator/);
});

it('cancels stalled uploads and unlocks the source even when cleanup never settles', async () => {
  const server = createHttpServer((request, response) => {
    if (request.url === '/redirect') request.once('data', () => response.writeHead(302, { location: '/next' }).end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await runRequest(`
  test.setTimeout(5000);
  for (const mode of ['redirect', 'timeout', 'aborted', 'pre-abort', 'invalid']) {
    const controller = new AbortController();
    const stalled = Promise.withResolvers();
    let cancelled = false;
    const body = new ReadableStream({
      start(stream) { stream.enqueue('first'); },
      pull() { stalled.resolve(); return new Promise(() => {}); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    if (mode === 'pre-abort') controller.abort();
    const pending = request.put('${url}/' + mode, {
      body, duplex: 'half', redirect: 'error', signal: controller.signal,
      timeout: mode === 'invalid' ? -1 : mode === 'timeout' ? 300 : 2000,
    });
    if (mode === 'aborted') {
      await stalled.promise;
      controller.abort();
    }
    const kind = mode === 'pre-abort' ? 'aborted' : mode;
    await assert.rejects(pending, mode === 'invalid' ? { code: 'INVALID_ARGUMENT' } : { code: 'ACTION_FAILED', kind });
    assert.equal(cancelled, true, mode);
    assert.equal(body.locked, false, mode);
  }
  const { Readable } = await import('node:stream');
  const source = new Readable({ read() {} });
  source.push('first');
  await assert.rejects(request.put('${url}/redirect', { body: source, duplex: 'half', redirect: 'error' }), { kind: 'redirect' });
  assert.equal(source.destroyed, true);
  for (const options of [{ timeout: 300 }, { signal: AbortSignal.abort() }]) {
    let returned = false;
    const iterator = {
      next() { return new Promise(() => {}); },
      return() { returned = true; return new Promise(() => {}); },
    };
    const body = { [Symbol.asyncIterator]() { return iterator; } };
    await assert.rejects(request.put('${url}', { body, duplex: 'half', ...options }), { code: 'ACTION_FAILED' });
    assert.ok(returned);
  }`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('keeps upload errors available to the caller and out of the report', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  const reason = new Error('private-' + 'upload-diagnostic');
  async function* upload() { throw reason; }
  async function* invalid() { yield Number('98765' + '49120'); }
  for (const body of [upload(), { [Symbol.asyncIterator]() { throw reason; } }]) {
    await assert.rejects(request.post('${server.url}', { body, duplex: 'half' }),
      (error) => error.code === 'ACTION_FAILED' && error.kind === 'network' && error.cause === reason);
  }
  await assert.rejects(request.post('${server.url}', { body: invalid(), duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.kind === 'network' && error.cause instanceof TypeError);`);
  const recorded = JSON.stringify(report);
  expect(recorded).toContain('failed during a streamed upload');
  expect(recorded).toContain(`POST ${server.url}/ failed: upload chunks must be strings or Uint8Arrays`);
  expect(recorded).not.toMatch(/private-upload-diagnostic|9876549120/);
});

it('matches private upload causes without printing them in assertion failures or artifacts', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const file = `import { test, expect } from 'e2e';
test('upload assertions', async ({ request }) => {
  const reason = new Error('private-' + 'upload-marker');
  async function* upload() { throw reason; }
  const failure = await request.put('${server.url}', { body: upload(), duplex: 'half' }).catch(error => error);
  expect(failure).toHaveProperty('cause', reason);
  expect(failure).toHaveProperty('cause.message', reason.message);
  expect.soft(() => { throw new Error('different'); }).toThrow(failure);
  expect.soft(failure).toHaveProperty('cause', 'different');
  expect.soft(failure).not.toHaveProperty('cause.message', reason.message);
  expect.soft(new Error('wrapped', { cause: failure })).toHaveProperty('cause.cause.message', 'different');
  await expect.soft(Promise.reject(failure)).rejects.toHaveProperty('cause.message', 'different');
});`;
  const { outcome, project } = await runProject({ 'tests/upload.e2e.ts': file }, { config: { reporters: ['markdown'] } });
  try {
    const error = resultByTitle(outcome, 'upload assertions').attempts[0]!.error;
    expect(error?.code).toBe('ASSERTION_FAILED');
    expect(error?.message).toContain('5 soft assertions failed');
    expect(error?.message).toContain('failed during a streamed upload');
    expect(error?.message).toContain('cause.cause.message');
    const artifacts = contentsUnder(project.dir).map(([, text]) => text).join('\n');
    expect(artifacts).toContain('5 soft assertions failed');
    expect(JSON.stringify(outcome.report) + artifacts).not.toContain('private-upload-marker');
  } finally {
    project.cleanup();
  }
});

it('catches a file open error even before Fetch starts reading the upload', async () => {
  const server = await serve((_request, response) => { response.end(); });
  const report = await runRequest(`
  const { createReadStream } = await import('node:fs');
  const invalid = createReadStream('private-' + 'missing-upload.csv');
  const closed = new Promise(resolve => invalid.once('close', resolve));
  await assert.rejects(request.put('${server.url}', { body: invalid }), { code: 'INVALID_ARGUMENT' });
  await closed;
  const body = createReadStream('private-' + 'missing-upload.csv');
  await assert.rejects(request.put('${server.url}', { body, duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.kind === 'network' && error.cause?.code === 'ENOENT');`);
  const recorded = JSON.stringify(report);
  expect(recorded).toContain('failed during a streamed upload');
  expect(recorded).not.toContain('private-missing-upload.csv');
});

it('keeps the connection error when a streamed upload cannot reach the server', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const report = await runRequest(`
  const { createReadStream } = await import('node:fs');
  const { once } = await import('node:events');
  const body = createReadStream(new URL(import.meta.url), { highWaterMark: 1 });
  await once(body, 'open');
  const closed = once(body, 'close');
  await assert.rejects(request.put('${url}', { body, duplex: 'half' }),
    (error) => error.code === 'ACTION_FAILED' && error.kind === 'network' && error.cause?.cause?.code === 'ECONNREFUSED');
  await closed;
  assert.equal(body.fd, null);`);
  expect(JSON.stringify(report)).toContain('ECONNREFUSED');
});

it('keeps a late upload failure out of the report after response headers arrive', async () => {
  // Answer before the upload finishes so the failure reaches the response reader.
  const server = createHttpServer((request, response) => {
    request.once('data', () => response.write('partial'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
    const report = await runRequest(`
  const resume = Promise.withResolvers<void>();
  async function* upload() {
    yield 'first';
    await resume.promise;
    throw new Error('private-' + 'late-upload-diagnostic');
  }
  const response = await request.post('${url}', { body: upload(), duplex: 'half' });
  assert.equal(response.status, 200);
  await assert.rejects(test.step('read the partial response', async () => {
    const read = response.text();
    resume.resolve();
    return read;
  }));`);
    const recorded = JSON.stringify(report);
    expect(recorded).toContain('read the partial response');
    expect(recorded).not.toContain('private-late-upload-diagnostic');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
