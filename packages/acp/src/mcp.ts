/**
 * Serves the step tools on a random loopback URL. HTTP agents connect
 * directly, and stdio agents start a relay that upgrades the same URL to a
 * byte stream. The tool handlers always run here in the test worker.
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { McpServerStdio } from '@agentclientprotocol/sdk/unstable';
import type { StdioServerTransport as StdioTransport } from '@modelcontextprotocol/server/stdio';
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

const STDIO_PROTOCOL = 'e2e-mcp-stdio';

const STDIO_RELAY = fileURLToPath(new URL('./mcp-stdio-relay.ts', import.meta.url)).replace(/\.ts$/, import.meta.url.endsWith('.ts') ? '.ts' : '.js');

/** What a tool answers: text, with a screenshot once the step shows pixels. */
export interface ToolResult {
  readonly text: string;
  /** A base64 image. */
  readonly image?: { readonly data: string; readonly mimeType: string };
  readonly isError?: boolean;
}

/** One tool the agent can call: a closed input schema and its handler. */
export interface ServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<Record<string, unknown>>;
  readonly readOnly: boolean;
  /** Whether the tool reaches the app (or, for a project tool, anything the project's code reaches) and returns what it finds. */
  readonly openWorld: boolean;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

/** A running tool server. */
export interface ToolServer {
  readonly url: string;
  /** Enables the relay and returns its ACP stdio server configuration. */
  stdioConfig(): McpServerStdio;
  /** The first unexpected forwarding failure, kept local for the runner to report. */
  readonly failed: Promise<never>;
  close(): Promise<void>;
}

/** Starts the tool server on an ephemeral 127.0.0.1 port. The MCP SDK loads here, with the first server, not with the config. */
export async function serveTools(tools: readonly ServedTool[], name: string): Promise<ToolServer> {
  const [{ createMcpHandler, McpServer }, { serveStdio, StdioServerTransport }] = await Promise.all([
    import('@modelcontextprotocol/server'),
    import('@modelcontextprotocol/server/stdio'),
  ]);
  const route = `/${randomUUID()}/mcp`;
  /** An MCP instance with the same tool catalog for either transport. */
  const factory = () => {
    const server = new McpServer({ name, version: '1' }, { capabilities: { tools: {} } });
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: tool.readOnly, openWorldHint: tool.openWorld },
        },
        async (args: Record<string, unknown>) => {
          const result = await tool.run(args);
          return {
            content: [
              { type: 'text' as const, text: result.text },
              ...(result.image === undefined ? [] : [{ type: 'image' as const, ...result.image }]),
            ],
            ...(result.isError === true ? { isError: true } : {}),
          };
        },
      );
    }
    return server;
  };
  const handler = createMcpHandler(factory);
  let reportFailure: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => { reportFailure = reject; });
  // A session can fail between prompt turns; keep the rejection until the next reader.
  failed.catch(() => undefined);
  const http = createServer((request, response) => {
    if (request.url !== route) {
      response.writeHead(404).end();
      return;
    }
    void forward(handler.fetch, request, response, error => reportFailure(error));
  });
  let stdioEnabled = false;
  const relays = new Map<Duplex, StdioTransport>();
  /** Connects the relay to the worker's MCP catalog. */
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const accepted = stdioEnabled && request.url === route && request.headers.upgrade === STDIO_PROTOCOL;
    socket.on('error', (error: Error) => {
      if (accepted && !isDisconnect(error)) reportFailure(new Error(`step-tool stdio forwarding failed: ${error.message}`, { cause: error }));
      socket.destroy();
    });
    if (!accepted) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.once('end', () => socket.end());
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${STDIO_PROTOCOL}\r\n\r\n`);
    if (head.length > 0) socket.unshift(head);
    const transport = new StdioServerTransport(socket, socket);
    serveStdio(factory, { transport });
    relays.set(socket, transport);
    socket.once('close', () => { relays.delete(socket); });
  }
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  const { port } = http.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${route}`;
  return {
    url,
    stdioConfig() {
      if (!stdioEnabled) http.on('upgrade', upgrade);
      stdioEnabled = true;
      return { name, command: process.execPath, args: [STDIO_RELAY], env: [{ name: 'E2E_ACP_MCP_URL', value: url }] };
    },
    failed,
    close: async () => {
      stdioEnabled = false;
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      const closing = [...relays].map(async ([socket, transport]) => {
        // Close the wire as a disconnect so the SDK does not wait for a departing client to read subscription results.
        await transport.close();
        socket.destroy();
      });
      await Promise.all([handler.close(), ...closing]);
      http.closeAllConnections();
      await closed;
    },
  };
}

/** Hands one Node request to the web-standard handler and streams its response back. */
async function forward(
  fetch: (request: Request) => Promise<Response>,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  reportFailure: (error: unknown) => void,
): Promise<void> {
  let sourceFailed = false;
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    }
    const method = incoming.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readAll(incoming);
    const response = await fetch(
      new Request(`http://127.0.0.1${incoming.url ?? '/'}`, { method, headers, ...(body === undefined ? {} : { body }) }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body === null) {outgoing.end();}
    else {
      const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
      // pipeline destroys both ends on failure; remember whether the source
      // failed before that socket teardown so it is not mistaken for a peer disconnect.
      source.once('error', () => { sourceFailed = !outgoing.destroyed; });
      await pipeline(source, outgoing);
    }
  } catch (cause) {
    // Closing an MCP connection is normal during cancellation or session cleanup.
    if (!sourceFailed && isDisconnect(cause) && (incoming.aborted || outgoing.destroyed)) return;
    if (!outgoing.headersSent) {
      outgoing.writeHead(500);
      outgoing.end('Internal server error');
    } else {outgoing.destroy();}
    const detail = cause instanceof Error ? cause.message : String(cause);
    reportFailure(new Error(`step-tool request forwarding failed: ${detail}`, { cause }));
  }
}

/** Node stream errors caused by a peer ending its connection. */
function isDisconnect(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return error.code === 'ERR_STREAM_PREMATURE_CLOSE' || error.code === 'ECONNRESET' || error.code === 'EPIPE';
}

async function readAll(stream: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}
