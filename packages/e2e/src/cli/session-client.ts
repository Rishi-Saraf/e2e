/** One CLI invocation talks to one host. Only open may start a host. */
import { fork } from 'node:child_process';
import { z } from 'zod';
import type { DiscoveredConfig } from '../config/load.ts';
import { isSocketListening, waitForSocketClaim } from '../internal/local-socket.ts';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { exchange } from './session-channel.ts';
import { allAddresses, lookup, projectAddress, type SessionAddress } from './session-endpoint.ts';
import { SESSION_STARTUP_MS, SessionReply, type SessionInfo, type SessionRequest } from './session-wire.ts';

const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');

/** Wait for the exclusive socket claim. No project input or secrets travel in the process arguments. */
async function launch(project: DiscoveredConfig, maxSessions: number | undefined, signal: AbortSignal): Promise<SessionReply> {
  signal.throwIfAborted();
  const child = fork(new URL('./session-server.js', import.meta.url), [], {
    cwd: project.projectRoot, detached: true, windowsHide: true, stdio: 'ignore', execArgv: [],
  });
  const startup = AbortSignal.any([signal, AbortSignal.timeout(SESSION_STARTUP_MS)]);
  try {
    const reply = await new Promise<unknown>((resolve, reject) => {
      startup.addEventListener('abort', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host did not start')), { once: true });
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host exited before it could start')));
      child.send({ project, maxSessions });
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

const EMPTY_PROJECT = 'No sessions open here. Repeat --config if used, or run e2e session list --all.';

/** One session per line in plain mode. Structured callers receive every field separately. */
function listing(sessions: SessionInfo[], empty = EMPTY_PROJECT): SessionReply {
  const lines = sessions.map(({ sessionId, name, target, platform, headed }) =>
    [sessionId, name ?? '-', target, platform, headed ? 'headed' : 'headless'].join('\t'));
  return { ok: true, sessions, text: lines.length ? ['SESSION\tNAME\tTARGET\tPLATFORM\tMODE', ...lines].join('\n') : empty };
}

/** Discovery is best effort. A different project's stopped or busy host cannot hide live sessions. */
async function discover(address: SessionAddress, signal: AbortSignal, id?: string): Promise<Extract<SessionReply, { ok: true }> | undefined> {
  try {
    const reply = await ask(address, { action: 'list', lookup: id }, signal, true);
    return reply?.ok ? reply : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/** Direct requests still surface failures, including a damaged local record. */
async function list(config: string | undefined, all: boolean, signal: AbortSignal): Promise<SessionReply> {
  if (!all) {
    const reply = await ask(projectAddress(config), { action: 'list' }, signal);
    return reply === undefined || reply.ok ? listing(reply?.sessions ?? []) : reply;
  }
  const sessions: SessionInfo[] = [];
  for (const address of allAddresses()) sessions.push(...((await discover(address, signal))?.sessions ?? []));
  return listing(sessions, 'No sessions open.');
}

/** Prefer the caller's project, but ids also work outside a project or beside an ambiguous config. */
async function findById(id: string, signal: AbortSignal): Promise<SessionAddress | undefined> {
  let local: SessionAddress | undefined;
  try {
    local = projectAddress();
  } catch {
    // A config is optional when the user supplied a session id.
  }
  // The public list omits closing sessions. Their ids can still join cleanup.
  const matches = async (address: SessionAddress): Promise<boolean> => (await discover(address, signal, id))?.sessionId === id;
  if (local && await matches(local)) return local;
  for (const address of allAddresses()) {
    if (address.id !== local?.id && await matches(address)) return address;
  }
  return undefined;
}

/** A new host gets the exact same resolved paths that identify it in the registry. */
async function open(request: Extract<SessionRequest, { action: 'open' }>, config: string | undefined, signal: AbortSignal): Promise<SessionReply> {
  const address = projectAddress(config);
  const reply = await ask(address, request, signal);
  if (reply !== undefined) return reply;
  const boot = await launch(address.project, request.maxSessions, signal);
  if (!boot.ok && boot.code !== 'RUNNER_BUSY') return boot;
  const opened = await ask(address, request, signal);
  if (opened !== undefined) return opened;
  if (!boot.ok) return boot;
  throw new InfrastructureError('SESSION_CLOSED', 'the session host went away before it could open a session');
}

/** Only opening a session may launch a host. */
export async function executeSession(
  request: SessionRequest, config: string | undefined, all: boolean, signal: AbortSignal,
): Promise<SessionReply> {
  if (request.action === 'list') return list(config, all, signal);
  if (request.action === 'open') return open(request, config, signal);
  const address = config === undefined && request.session !== undefined && z.uuidv7().safeParse(request.session).success
    ? await findById(request.session, signal)
    : projectAddress(config);
  if (address !== undefined) {
    const reply = await ask(address, request, signal);
    if (reply !== undefined) return reply;
  }
  if (request.action === 'close' && request.session === undefined) return { ok: true, text: EMPTY_PROJECT };
  throw new ConfigurationError('NO_SESSION', 'no matching session; run e2e session open or e2e session list --all');
}
