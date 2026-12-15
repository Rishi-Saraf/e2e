/** Forwarding failures stay off HTTP while the owning session retains their cause. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveTools, type ToolServer } from '../src/mcp.ts';
import { startSession, type AcpSession } from '../src/session.ts';

const state = vi.hoisted(() => ({
  error: undefined as Error | undefined,
  stream: false,
  controller: undefined as ReadableStreamDefaultController<Uint8Array> | undefined,
  cancelled: false,
}));

vi.mock('@modelcontextprotocol/server', async importOriginal => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/server')>();
  return {
    ...actual,
    createMcpHandler: (...args: Parameters<typeof actual.createMcpHandler>) => {
      const handler = actual.createMcpHandler(...args);
      return {
        ...handler,
        fetch: async (request: Request) => {
          if (state.stream) {
            return new Response(new ReadableStream<Uint8Array>({
              start(controller) {
                state.controller = controller;
                controller.enqueue(new TextEncoder().encode('data: ready\n\n'));
              },
              cancel() { state.cancelled = true; },
            }), { headers: { 'content-type': 'text/event-stream' } });
          }
          if (state.error !== undefined) throw state.error;
          return handler.fetch(request);
        },
      };
    },
  };
});

const servers: ToolServer[] = [];
const sessions: AcpSession[] = [];
const AGENT = fileURLToPath(new URL('./fixtures/scripted-agent.ts', import.meta.url));
const launch = { command: process.execPath, args: [AGENT], env: { ACP_SCRIPT: '[[{"call":"observe"}]]' } };

beforeEach(() => {
  state.error = undefined;
  state.stream = false;
  state.controller = undefined;
  state.cancelled = false;
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const server of servers.splice(0)) await server.close();
});

describe('MCP transport selection', () => {
  it('serves an HTTP client that offers an h2c upgrade', async () => {
    state.stream = true;
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      httpRequest(server.url, { headers: { connection: 'Upgrade', upgrade: 'h2c' } })
        .once('response', (response) => {
          resolve(response.statusCode);
          response.destroy();
        })
        .once('error', reject)
        .end();
    });
    expect(status).toBe(200);
  });

  /** Opens the same bundled relay that an ACP agent launches. */
  function openRelay(server: ToolServer) {
    const config = server.stdioConfig();
    const relay = spawn(config.command, config.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: Object.fromEntries(config.env.map(({ name, value }) => [name, value])),
    });
    const exited = once(relay, 'exit');
    void exited.catch(() => undefined);
    const replies = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
    return { relay, exited, replies };
  }

  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  };

  it('answers a revision probe and lets the stdio relay exit on EOF', async () => {
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    let failure: unknown;
    void server.failed.catch(error => { failure = error; });
    const { relay, exited, replies } = openRelay(server);
    const discover = {
      jsonrpc: '2.0', id: 1, method: 'server/discover',
      params: { _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
    };
    const initialize = {
      jsonrpc: '2.0', id: 2, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    };
    try {
      relay.stdin.write(`${JSON.stringify(discover)}\n`);
      expect(JSON.parse((await replies.next()).value as string)).toMatchObject({ id: 1, error: { code: -32022 } });
      relay.stdin.write(`${JSON.stringify(initialize)}\n`);
      expect(JSON.parse((await replies.next()).value as string)).toMatchObject({ id: 2, result: { protocolVersion: '2025-11-25' } });
      relay.stdin.end();
      await expect(exited).resolves.toEqual([0, null]);
      expect(failure).toBeUndefined();
    } finally {
      relay.kill();
    }
  });

  it('closes the stdio relay with an outstanding tool subscription', async () => {
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    const { relay, exited, replies } = openRelay(server);
    const listen = {
      jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
      params: { notifications: { toolsListChanged: true }, _meta: modernMeta },
    };
    try {
      relay.stdin.write(`${JSON.stringify(listen)}\n`);
      expect(JSON.parse((await replies.next()).value as string)).toMatchObject({ method: 'notifications/subscriptions/acknowledged' });
      await server.close();
      await expect(exited).resolves.toEqual([0, null]);
    } finally {
      relay.kill();
    }
  });
});

describe('step-tool forwarding diagnostics', () => {
  it('sends a generic response and retains the original local failure', async () => {
    const error = new Error('cannot read synthetic-server-secret-271828');
    state.error = error;
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    const response = await fetch(server.url, { method: 'POST', body: '{}' });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal server error');
    await expect(server.failed).rejects.toMatchObject({
      message: `step-tool request forwarding failed: ${error.message}`,
      cause: error,
    });
  });

  it('retains an asynchronous response-stream error without sending its text', async () => {
    state.stream = true;
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    const response = await fetch(server.url);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: ready\n\n');
    const secret = 'synthetic-server-secret-314159';
    const error = Object.assign(new Error(`stream failed with ${secret}`), { code: 'ECONNRESET' });
    state.controller!.error(error);
    await expect(server.failed).rejects.toMatchObject({ cause: error });
    const reading = reader.read();
    await expect(reading).rejects.toThrow();
    const clientError: unknown = await reading.catch((cause: unknown) => cause);
    expect(clientError).toBeInstanceOf(Error);
    expect(inspect(clientError, { depth: null })).not.toContain(secret);
    expect(inspect(clientError, { depth: null })).not.toContain(error.message);
  });

  it('cancels the response stream without failing the session when the client disconnects', async () => {
    state.stream = true;
    const server = await serveTools([], 'e2e_step');
    servers.push(server);
    let failure: unknown;
    void server.failed.catch(error => { failure = error; });
    const controller = new AbortController();
    const response = await fetch(server.url, { signal: controller.signal });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    controller.abort();
    await vi.waitFor(() => expect(state.cancelled).toBe(true));
    await setImmediate();
    expect(failure).toBeUndefined();
  });

  it('propagates a forwarding failure during agent startup', async () => {
    const error = new Error('startup forwarding failed');
    state.error = error;
    await expect(startSession(launch, [], new AbortController().signal, vi.fn())).rejects.toMatchObject({
      message: `step-tool request forwarding failed: ${error.message}`,
      cause: error,
    });
  });

  it('interrupts an active agent turn with the forwarding cause', async () => {
    const session = await startSession(launch, [], new AbortController().signal, vi.fn());
    sessions.push(session);
    const error = new Error('active forwarding failed');
    state.error = error;
    await expect(session.prompt('try observe')).rejects.toMatchObject({
      message: `step-tool request forwarding failed: ${error.message}`,
      cause: error,
    });
  });
});
