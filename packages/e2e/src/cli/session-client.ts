/** One CLI invocation talks to one host. Only open may start a host. */
import { fork } from 'node:child_process';
import { z } from 'zod';
import { isSocketListening, waitForSocketClaim } from '../internal/local-socket.ts';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { exchange } from './session-channel.ts';
import { allAddresses, lookup, projectAddress, type SessionAddress } from './session-endpoint.ts';
import { SessionReply, type SessionInfo, type SessionRequest } from './session-wire.ts';

const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');

/** Wait for the exclusive socket claim. No project input or secrets travel in the process arguments. */
async function launch(config: string | undefined, maxSessions: number | undefined, signal: AbortSignal): Promise<SessionReply> {
  signal.throwIfAborted();
  const child = fork(new URL('./session-server.js', import.meta.url), [], {
    detached: true, windowsHide: true, stdio: 'ignore', execArgv: [],
  });
  const startup = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  try {
    const reply = await new Promise<unknown>((resolve, reject) => {
      startup.addEventListener('abort', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host did not start')), { once: true });
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host exited before it could start')));
      child.send({ config, maxSessions });
    });
    return SessionReply.parse(reply);
  } finally {
    child.channel?.unref?.();
    child.unref();
  }
}

/** Never replay a tool when the previous host may already have acted. */
async function ask(at: SessionAddress, request: SessionRequest, signal: AbortSignal, scanning = false): Promise<SessionReply | undefined> {
  if (request.action === 'open') await waitForSocketClaim(at.lock, signal);
  const endpoint = lookup(at, scanning);
  if (endpoint === undefined) return undefined;
  if (endpoint.version !== version && request.action !== 'close' && request.action !== 'list') {
    // A host killed before cleanup can leave a record from an older installation.
    if (!await isSocketListening(endpoint.socket)) return undefined;
    throw new ConfigurationError('SESSION_OPEN', `session host runs e2e ${endpoint.version}; close it before using e2e ${version}`);
  }
  return exchange(endpoint, request, signal);
}

/** One session per line in plain mode. Structured callers receive every field separately. */
function listing(sessions: SessionInfo[]): SessionReply {
  const lines = sessions.map(({ sessionId, name, target, platform, headed }) =>
    [sessionId, name ?? '-', target, platform, headed ? 'headed' : 'headless'].join('\t'));
  return { ok: true, sessions, text: lines.length ? ['SESSION\tNAME\tTARGET\tPLATFORM\tMODE', ...lines].join('\n') : 'No sessions open.' };
}

/** List only live sessions. A stale file is replaced under the socket lock on the next open. */
async function list(config: string | undefined, all: boolean, signal: AbortSignal): Promise<SessionReply> {
  const sessions: SessionInfo[] = [];
  for (const address of all ? allAddresses() : [projectAddress(config)]) {
    const reply = await ask(address, { action: 'list' }, signal, all);
    if (reply === undefined) continue;
    if (!reply.ok) return reply;
    sessions.push(...reply.sessions ?? []);
  }
  return listing(sessions);
}

/** ID lookup never guesses from a name in another project. */
async function findById(id: string, signal: AbortSignal): Promise<SessionAddress | undefined> {
  for (const address of allAddresses()) {
    const result = await ask(address, { action: 'list' }, signal, true);
    if (result?.ok && result.sessions?.some(({ sessionId }) => sessionId === id)) return address;
  }
  return undefined;
}

/** Resolve the same project as the host, without loading its code into the client. */
export async function executeSession(
  request: SessionRequest, config: string | undefined, all: boolean, signal: AbortSignal,
): Promise<SessionReply> {
  if (request.action === 'list') return list(config, all, signal);
  const address = request.action !== 'open' && config === undefined && request.session !== undefined && z.uuidv7().safeParse(request.session).success
    ? await findById(request.session, signal)
    : projectAddress(config);
  if (address !== undefined) {
    const reply = await ask(address, request, signal);
    if (reply !== undefined) return reply;
    if (request.action === 'open') {
      const boot = await launch(config, request.maxSessions, signal);
      if (!boot.ok && boot.code !== 'RUNNER_BUSY') return boot;
      const opened = await ask(address, request, signal);
      if (opened !== undefined) return opened;
      if (!boot.ok) return boot;
      throw new InfrastructureError('SESSION_CLOSED', 'the session host went away before it could open a session');
    }
  }
  if (request.action === 'close' && request.session === undefined) return { ok: true, text: 'No sessions open.' };
  throw new ConfigurationError('NO_SESSION', 'no matching session; run e2e session open or e2e session list --all');
}
