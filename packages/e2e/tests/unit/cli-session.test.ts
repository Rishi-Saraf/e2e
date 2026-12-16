/** Both directions of the session protocol must authenticate before project data is sent. */
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { exchange, readRequest, sendReply } from '../../src/cli/session-channel.ts';
import { newEndpoint, type Endpoint } from '../../src/cli/session-endpoint.ts';
import { SessionCommands } from '../../src/cli/session-dispatch.ts';
import { privateWindowsPath, windowsStartupReply } from '../../src/cli/session-windows.ts';
import { SessionRequest } from '../../src/cli/session-wire.ts';
import { rerunCommand } from '../../src/cli/shell-argument.ts';
import { beginList } from '../helpers/session-peer.ts';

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

describe('terminal session commands', () => {
  it('reports Windows startup file failures without losing a more specific host error', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'start-'));
    try {
      const start = vi.fn(() => Promise.resolve());
      const failed = await windowsStartupReply(path.join(base, 'missing'), start);
      expect(failed).toMatchObject({ ok: false, code: 'SESSION_CLOSED', exitCode: 3 });
      expect(start).not.toHaveBeenCalled();
      expect(failed.text).toContain('startup directory');
      const missing = await windowsStartupReply(base, start);
      expect(missing).toMatchObject({ code: 'SESSION_CLOSED', exitCode: 3, text: expect.stringContaining('valid session startup reply') });
      const stopped = await windowsStartupReply(base, () => Promise.reject(new Error('private shell output')));
      expect(stopped).toMatchObject({ code: 'SESSION_CLOSED', exitCode: 3, text: expect.stringContaining('Windows PowerShell') });
      expect(stopped.text).not.toContain('private shell output');
      expect(readdirSync(base)).toEqual([]);

      // Another file prevents removal of the directory. Only the launcher's reply belongs to us.
      for (const ok of [true, false]) {
        const result = await windowsStartupReply(base, async (reply) => {
          writeFileSync(reply, JSON.stringify(ok ? { ok, text: '' } : { ok, code: 'RUNNER_BUSY', exitCode: 2, text: 'already starting' }));
          writeFileSync(path.join(path.dirname(reply), 'other'), 'keep');
        });
        expect(result).toMatchObject(ok
          ? { ok: false, code: 'SESSION_CLOSED', exitCode: 3 }
          : { ok: false, code: 'RUNNER_BUSY', exitCode: 2, text: expect.stringContaining('already starting') });
        expect(result.text).toContain('Could not remove');
      }
      expect(readdirSync(base)).toHaveLength(2);
      for (const entry of readdirSync(base)) expect(readdirSync(path.join(base, entry))).toEqual(['other']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses Windows session paths when the ACL verifier cannot start', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'no-shell-'));
    try {
      vi.stubEnv('SystemRoot', dir);
      for (const kind of ['directory', 'create-file', 'file'] as const) {
        expect(() => privateWindowsPath(path.join(dir, kind), kind)).toThrowError(
          expect.objectContaining({ code: 'POLICY_DENIED', message: expect.stringContaining('Windows PowerShell could not start') }),
        );
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('quotes rerun arguments literally for PowerShell on Windows', () => {
    const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
    try {
      const args = ['e2e', 'session', 'open', '--config', "Sam's $cfg.ts", '--target', 'desk', '--test', 'tests/it’s $draft.e2e.ts'];
      expect(rerunCommand(['e2e', '--test', 'tests/a,b.e2e.ts'])).toBe("use PowerShell to run e2e --test 'tests/a,b.e2e.ts'");
      expect(rerunCommand(args)).toBe("use PowerShell to run e2e session open --config 'Sam''s $cfg.ts' --target desk --test 'tests/it’’s $draft.e2e.ts'");
    } finally {
      platform.mockRestore();
    }
  });

  it('keeps submit together on one session while another session runs independently', async () => {
    let signalStart!: () => void;
    let finishTyping!: () => void;
    const started = new Promise<void>((resolve) => { signalStart = resolve; });
    const release = new Promise<void>((resolve) => { finishTyping = resolve; });
    const order: string[] = [];
    const commands = new SessionCommands({
      sessionState: () => 'live',
      pressSupport: () => ({ node: true, keyboard: true }),
      list: () => ['one', 'two'].map((sessionId) => ({ sessionId, kind: 'standalone', target: 'web', platform: 'web', headed: false })),
      call: async (id, tool) => {
        order.push(`${id} ${tool}`);
        if (tool === 'type') {
          signalStart();
          await release;
        }
        return { content: [] };
      },
      openWithInfo: async () => { throw new Error('unexpected open'); },
      catalog: () => '',
      close: async () => '',
      closeAll: async () => undefined,
    }, 2);
    const send = (session: string, tool: string, submit = false) => commands.dispatch({
      action: 'call', session, call: { tool, args: {} }, submit,
    }, new AbortController().signal);
    const submit = send('one', 'type', true);
    await started;
    const competing = send('one', 'tap');
    await send('two', 'tap');
    finishTyping();
    await Promise.all([submit, competing]);
    expect(order).toEqual(['one type', 'two tap', 'one press', 'one tap']);
  });
});

describe('terminal session transport', () => {
  it('delivers a multi-chunk request and reply intact', async () => {
    const text = '👩🏽‍💻'.repeat(16_384);
    const request = SessionRequest.parse({ action: 'call', call: { tool: 'type', args: { value: text } } });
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

  it.each(['wrong token', 'truncated'] as const)('rejects a client request with a bad frame (%s)', async (fault) => {
    let rejection: unknown;
    await withPeer((socket, at) => {
      void readRequest(socket, at).catch((error: unknown) => { rejection = error; }).finally(() => socket.destroy());
    }, async (at) => {
      const { socket, frame } = await beginList(at, fault);
      socket.end(frame);
      await once(socket, 'close');
    });
    expect(rejection).toMatchObject({ code: 'SESSION_CLOSED' });
  });

  it('does not retry a delivered call after the host disappears', async () => {
    let received = 0;
    await withPeer((socket, at) => {
      void readRequest(socket, at).then(() => { received++; socket.end(); });
    }, async (at) => {
      await expect(exchange(at, { action: 'call', call: { tool: 'press', args: { key: 'Enter' } } }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
    expect(received).toBe(1);
  });
});
