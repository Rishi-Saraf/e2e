/** Detached entry point. The parent passes only bootstrap options over its private IPC channel. */
import fs from 'node:fs';
import net from 'node:net';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import type { DiscoveredConfig } from '../config/load.ts';
import { claimSocket, isSocketListening } from '../internal/local-socket.ts';
import { onBun } from '../internal/runtime.ts';
import { projectSessionHost } from '../mcp/project-host.ts';
import { claimStrayRejection } from '../run/standalone-test.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import { claimRunCodeStray } from '../session-tools/code-strays.ts';
import { readRequest, sendReply } from './session-channel.ts';
import { SessionCommands } from './session-dispatch.ts';
import { hostAddress, lookup, newEndpoint, publish } from './session-endpoint.ts';
import { SESSION_STARTUP_MS, sessionFailure, type SessionReply } from './session-wire.ts';

const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');

/** The parent's IPC channel is gone before we load project code. */
function started(reply: SessionReply): void {
  // Flush the reply before exiting a failed host. Preloads can keep the event loop alive.
  const finish = (): void => {
    if (process.connected) process.disconnect?.();
    if (!reply.ok) process.exit(1);
  };
  if (process.connected && process.send) process.send(reply, finish);
  else finish();
}

/** A server lives from its exclusive socket claim through the last session's cleanup. */
async function serve(project: DiscoveredConfig, limit: number, startupDir?: string): Promise<void> {
  const at = hostAddress(project);
  const endpoint = newEndpoint(at, version);
  let pending = 0;
  let stopping = false;
  let awaitingOpen = true;
  const host = projectSessionHost({
    version, cwd: process.cwd(), ...project, env: process.env, headed: false, maxSessions: limit,
    // The server inherits no terminal. Project stdout and stderr never share a stream with a reply.
    log: () => undefined,
    terminalOpening: ({ sessionId, target, platform, kind, headed }, screen, outcome) => [
      `Session ${sessionId} open on target "${target}" (${platform}, ${headed ? 'headed' : 'headless'}).`,
      ...(outcome === undefined ? [] : [outcome]),
      ...(kind === 'attached' ? [] : [screen]),
      'Use e2e session snapshot to see node ids and e2e session tools to list actions.',
      kind === 'attached' ? 'Use e2e session close to detach. The test stays paused.' : 'Use e2e session close when finished.',
    ].join('\n'),
    onSessionEnd: () => queueMicrotask(finishIfEmpty),
  });
  const commands = new SessionCommands(host, limit);
  const server = net.createServer((socket) => {
    const controller = new AbortController();
    socket.once('close', () => controller.abort());
    void handle(socket, controller.signal);
  });

  /** Only authenticated requests count as work. Shutdown can race a handshake, never an admitted open. */
  async function handle(socket: net.Socket, signal: AbortSignal): Promise<void> {
    let admitted = false;
    try {
      const request = await readRequest(socket, endpoint);
      if (stopping) {
        sendReply(socket, sessionFailure(new ConfigurationError('SESSION_OPEN', 'the session host is closing; run e2e session open again')));
        return;
      }
      // EOF while waiting for a tool is a client cancellation.
      socket.resume();
      pending++;
      admitted = true;
      if (request.action === 'open' || (request.action === 'close' && request.all)) awaitingOpen = false;
      let reply: SessionReply;
      try {
        reply = await commands.dispatch(request, signal);
        if (signal.aborted && request.action === 'open' && reply.ok && reply.sessionId !== undefined) {
          await host.close('the opening command disconnected', reply.sessionId);
        }
      } finally {
        // Withdraw the record before replying. The Windows verifier also holds the project directory open.
        pending--;
        finishIfEmpty();
      }
      if (!signal.aborted) sendReply(socket, reply);
    } catch (cause) {
      if (!admitted || signal.aborted) socket.destroy();
      else sendReply(socket, sessionFailure(cause));
    }
  }

  /** Withdraw our record before releasing the socket, so a successor's record survives. */
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearTimeout(grace);
    try {
      if (lookup(at, true)?.token === endpoint.token) fs.rmSync(at.file, { force: true });
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        await commands.shutdown();
      } finally {
        await closed;
      }
    }
  }

  /** Project code may have left timers alive after its own teardown. */
  function stop(exitCode: number): void {
    if (!stopping) void shutdown().then(() => process.exit(exitCode), () => process.exit(1));
  }

  /** The last command and the host's own session deadline both reach this point. */
  function finishIfEmpty(): void {
    if (!awaitingOpen && pending === 0 && !host.isOpen) stop(0);
  }

  try {
    await claimSocket(server, { socket: endpoint.socket, lock: at.lock }, {
      busy: 'another session host owns this project',
      staleLock: (lock) => `a previous host left ${lock} during startup; check that it has stopped before removing the lock`,
    }, {
      occupied: async () => {
        const current = lookup(at);
        return current !== undefined && await isSocketListening(current.socket);
      },
      claimed: () => publish(at, endpoint, startupDir),
    });
  } catch (cause) {
    if (server.listening) server.close();
    throw cause;
  }

  const grace = setTimeout(() => {
    awaitingOpen = false;
    finishIfEmpty();
  }, SESSION_STARTUP_MS);
  server.on('error', () => stop(1));
  process.once('SIGINT', () => stop(130));
  process.once('SIGTERM', () => stop(143));
  process.on('uncaughtException', (cause) => {
    if (!claimRunCodeStray(cause, () => undefined)) stop(1);
  });
  process.on('unhandledRejection', (cause) => {
    if (!isAbandonedRejection(cause) && !claimRunCodeStray(cause, () => undefined) && !claimStrayRejection(cause, () => undefined)) stop(1);
  });
  started({ ok: true, text: '' });
}

if (process.send !== undefined) {
  process.once('message', (boot: { project: DiscoveredConfig; maxSessions?: number; startupDir?: string }) => {
    const limit = onBun ? 1 : boot.maxSessions ?? SESSION_BOUNDS.default;
    void serve(boot.project, limit, boot.startupDir).catch((cause: unknown) => {
      started(sessionFailure(cause));
      process.exitCode = 1;
    });
  });
}
