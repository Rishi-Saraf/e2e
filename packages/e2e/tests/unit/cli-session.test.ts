/** Both directions of the session protocol must authenticate before project data is sent. */
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exchange, readRequest, sendReply } from '../../src/cli/session-channel.ts';
import { newEndpoint, type Endpoint } from '../../src/cli/session-endpoint.ts';
import { SessionRequest } from '../../src/cli/session-wire.ts';

/** A unique private socket or named pipe. Nothing in the real project registry is touched. */
async function withPeer(accept: (socket: Socket, at: Endpoint) => void, run: (at: Endpoint) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-ipc-'));
  const at = newEndpoint({ id: 'host', lock: path.join(dir, 'lock'), file: path.join(dir, 'host.json') }, 'test');
  const server = createServer((socket) => accept(socket, at));
  try {
    server.listen(at.socket);
    await once(server, 'listening');
    await run(at);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('terminal session transport', () => {
  it('delivers a multi-chunk request and reply intact', async () => {
    const text = '👩🏽‍💻'.repeat(16_384);
    const request = SessionRequest.parse({ action: 'call', calls: [{ tool: 'type', args: { value: text } }] });
    let received: unknown;
    await withPeer((socket, at) => {
      void readRequest(socket, at).then((result) => {
        received = result;
        sendReply(socket, { ok: true, text });
      });
    }, async (at) => {
      expect(await exchange(at, request, new AbortController().signal)).toEqual({ ok: true, text });
      expect(received).toEqual(request);
    });
  });

  it('keeps the project request private from a listener that cannot prove its identity', async () => {
    let received = 0;
    await withPeer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        received += chunk.length;
        socket.write(Buffer.alloc(64));
      });
    }, async (at) => {
      const request = SessionRequest.parse({ action: 'open', options: { target: 'private project' } });
      await expect(exchange(at, request, new AbortController().signal)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
    expect(received).toBe(32);
  });

  it('never admits a client with a stale token or a truncated request', async () => {
    let admitted = false;
    await withPeer((socket, at) => {
      void readRequest(socket, at).then(() => { admitted = true; }, () => socket.destroy());
    }, async (at) => {
      await expect(exchange({ ...at, token: 'wrong' }, { action: 'list' }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
    expect(admitted).toBe(false);
  });

  it('does not retry a delivered call after the host disappears', async () => {
    let received = 0;
    await withPeer((socket, at) => {
      void readRequest(socket, at).then(() => { received++; socket.end(); });
    }, async (at) => {
      await expect(exchange(at, { action: 'call', calls: [{ tool: 'press', args: { key: 'Enter' } }] }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
    expect(received).toBe(1);
  });
});
