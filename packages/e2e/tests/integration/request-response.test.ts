/** Response bodies stay readable after the request step, until the attempt ends. */

import type { ServerResponse } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { useServers } from '../helpers/recording-server.ts';
import { runRequest } from '../helpers/run-request.ts';

const serve = useServers(afterEach);

it('lets the test read and acknowledge the first chunk before the server finishes', async () => {
  let held: ServerResponse | undefined;
  const server = await serve((incoming, response) => {
    if (incoming.url === '/ack') {
      held?.end('last');
      response.writeHead(204).end();
      return;
    }
    held = response;
    response.writeHead(200, 'Streaming', { 'content-type': 'text/event-stream' });
    response.write('first');
  });
  await runRequest(`
  const reply = await request.get('${server.url}/events', { timeout: 1500 });
  assert.ok(reply instanceof Response);
  assert.equal(reply.statusText, 'Streaming');
  const reader = reply.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'first');
  assert.equal(reply.bodyUsed, true);
  assert.equal((await request.post('${server.url}/ack')).status, 204);
  assert.equal(decoder.decode((await reader.read()).value), 'last');
  assert.equal((await reader.read()).done, true);`);
  expect(server.requests.map(({ url }) => url)).toEqual(['/events', '/ack']);
});

it('keeps native metadata and allows one read per clone', async () => {
  const server = await serve((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'application/x-www-form-urlencoded', 'set-cookie': ['a=1', 'b=2'] });
    response.end('name=Ada');
  });
  await runRequest(`
  const response = await request.get('${server.url}/form');
  assert.equal(response.type, 'basic');
  assert.equal(response.bodyUsed, false);
  const copy = response.clone();
  assert.equal(copy.url, response.url);
  assert.deepEqual(copy.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal(Buffer.from(await copy.clone().arrayBuffer()).toString(), 'name=Ada');
  assert.equal(Buffer.from(await copy.clone().bytes()).toString(), 'name=Ada');
  assert.equal(await (await copy.clone().blob()).text(), 'name=Ada');
  assert.equal((await copy.formData()).get('name'), 'Ada');
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), 'name=Ada');
  assert.equal(response.bodyUsed, true);
  await assert.rejects(response.json(), TypeError);
  assert.throws(() => response.clone(), TypeError);
  const empty = await request.head('${server.url}/form');
  assert.equal(empty.body, null);
  assert.equal(await empty.text(), '');`);
});

it('keeps invalid JSON out of errors on every clone', async () => {
  const server = await serve((_incoming, response) => { response.end('private-response-body'); });
  await runRequest(`
  const original = await request.get('${server.url}/bad?hidden=1');
  for (const copy of [original.clone().clone(), original]) {
    await assert.rejects(copy.json(), {
      name: 'SyntaxError', message: 'the response body of GET ${server.url}/bad is not valid JSON',
    });
  }`);
});
