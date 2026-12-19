/**
 * Local IPC client for `e2e session`: locates or spawns the detached session
 * daemon for a scope, sends one authenticated request per socket, streams
 * progress notices, and cancels on `signal` by closing the socket.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigurationError, E2EError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { isLockFresh, parseLine, probeSocket, readSocketLines } from '../../internal/local-socket.ts';
import type { SessionInfo } from '../info.ts';
import type { OpenSessionOptions } from '../open-options.ts';
import {
  ensureSessionDir,
  listDaemonMetas,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  type DaemonMeta,
  type SessionAddress,
} from './socket.ts';
import {
  ClientEnvelope,
  DaemonReply,
  REPLY_SCHEMAS,
  SESSION_PROTOCOL,
  type DaemonReplyMap,
  type DaemonRequest,
  type RequestKind,
} from './wire.ts';

const CONNECT_POLL_MS = 50;
const BOOT_TIMEOUT_MS = 30_000;
/** How long a daemon may take to accept a request; a tool call after `accepted` is never bounded by this. */
const ACCEPT_TIMEOUT_MS = 5_000;
const LIST_REQUEST_TIMEOUT_MS = 5_000;

/** Failures from a daemon that went away before it accepted the request, so asking another daemon cannot run anything twice. */
const unreached = new WeakSet<Error>();

function unreachedDaemon<T extends Error>(error: T): T {
  unreached.add(error);
  return error;
}

export interface EnsureDaemonOptions {
  readonly version: string;
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly cliEntry?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RequestOptions {
  readonly onNotice?: ((level: 'info' | 'warning' | 'error', message: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional reply deadline after acceptance, distinct from caller cancellation (used for `close --all` and `list --all`). */
  readonly replyTimeoutMs?: number | undefined;
}

/**
 * Returns the live daemon for `options.scope`, spawning one if none is running.
 * Safe under concurrent `e2e session open` calls: if a racing starter wins the
 * lock, this client waits for the winning daemon to finish listening and reuses it.
 */
async function ensureDaemon(options: EnsureDaemonOptions, address: SessionAddress, deadline: number): Promise<{ readonly meta: DaemonMeta; readonly reused: boolean }> {
  const existing = readDaemonMeta(address.meta);
  if (existing !== undefined) return { meta: existing, reused: true };

  const serveArgs = [
    'session',
    '__serve',
    '--scope',
    options.scope,
    '--log',
    address.log,
    ...(options.configPath === undefined ? [] : ['--config', options.configPath]),
  ];

  // Verify the log path is writable upfront, then spawn with stdio ignored so raw child descriptors never bypass SessionOutput redaction.
  try {
    const fd = fs.openSync(address.log, 'a', 0o600);
    fs.closeSync(fd);
  } catch (cause) {
    throw new InfrastructureError('SESSION_DAEMON_FAILED', `could not open session daemon log ${address.log}: ${errorMessage(cause)}`, { cause });
  }
  const entry = options.cliEntry ?? process.argv[1]!;
  const child = spawn(process.execPath, [...process.execArgv, entry, ...serveArgs], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });

  let exitCode: number | undefined;
  let spawnError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code ?? 1;
      resolve();
    });
    child.once('error', (cause) => {
      spawnError = cause;
      exitCode = 2;
      resolve();
    });
  });

  for (;;) {
    if (options.signal?.aborted === true) {
      if (readDaemonMeta(address.meta) === undefined) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
        await Promise.race([exited, sleep(200)]);
        if (readDaemonMeta(address.meta) === undefined) fs.rmSync(address.log, { force: true });
      }
      child.unref();
      throw cancelledError();
    }

    const meta = readDaemonMeta(address.meta);
    if (meta !== undefined) {
      child.unref();
      if (meta.pid !== child.pid) {
        void exited.then(() => fs.rmSync(address.log, { force: true }));
        return { meta, reused: true };
      }
      return { meta, reused: false };
    }

    if (exitCode !== undefined) {
      const peerBooting = spawnError === undefined && isLockFresh(address.lock);
      if (!peerBooting) {
        const log = readAndRemoveLog(address.log).trim();
        if (spawnError === undefined && log.includes('RUNNER_BUSY')) {
          const busy = new ConfigurationError('RUNNER_BUSY', log);
          throw fs.existsSync(address.lock) ? busy : unreachedDaemon(busy);
        }
        const detail = spawnError !== undefined ? spawnError.message : log;
        if (detail === '') {
          const quit = new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon exited with code ${exitCode} before listening`);
          throw exitCode === 0 ? unreachedDaemon(quit) : quit;
        }
        throw new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon failed to start:\n${detail}`);
      }
    }

    if (Date.now() >= deadline) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      const log = readAndRemoveLog(address.log).trim();
      throw new InfrastructureError(
        'SESSION_DAEMON_FAILED',
        log === '' ? 'session daemon did not start in time' : `session daemon did not start in time:\n${log}`,
      );
    }

    await (exitCode === undefined ? Promise.race([exited, sleep(CONNECT_POLL_MS)]) : sleep(CONNECT_POLL_MS));
  }
}

function readAndRemoveLog(logPath: string): string {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch {
    return '';
  } finally {
    fs.rmSync(logPath, { force: true });
  }
}

/** Finds the live daemon hosting `session` by querying live daemons in the session directory. */
async function findDaemonHostingSession(
  session: string,
  version: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<DaemonMeta | undefined> {
  for (const entry of listDaemonMetas(ensureSessionDir(env))) {
    if (signal?.aborted === true) throw cancelledError();
    const probe = await probeSocket(entry.meta.socket, undefined, signal);
    if (probe === 'absent') {
      pruneStaleMeta(entry.path, entry.lock, entry.meta);
      continue;
    }
    try {
      const reply = await sendDaemonRequest(entry.meta, version, { type: 'list' }, { signal, replyTimeoutMs: LIST_REQUEST_TIMEOUT_MS });
      if (reply.sessions.some((item) => item.id === session)) return entry.meta;
    } catch {
      if (signal?.aborted) throw cancelledError();
    }
  }
  return undefined;
}

/**
 * Finds the live daemon for a command (`tools`, `call`, `close`, `list`).
 * Explicit `--config` is authoritative. Without `--config`, checks the current
 * scope first and falls back to querying live daemons when `--session` is given.
 */
export async function resolveLiveDaemon(options: {
  readonly cwd: string;
  readonly version: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}): Promise<DaemonMeta | undefined> {
  const { session, configPath, version, env, signal } = options;
  const address = sessionAddress(resolveSessionScope(options.cwd, configPath).scope, env);
  const meta = readDaemonMeta(address.meta);
  if (meta !== undefined) {
    const probe = await probeSocket(meta.socket, undefined, signal);
    if (probe !== 'absent') {
      if (configPath !== undefined || session === undefined) return meta;
      try {
        const listed = await sendDaemonRequest(meta, version, { type: 'list' }, { signal, replyTimeoutMs: LIST_REQUEST_TIMEOUT_MS });
        if (listed.sessions.some((item) => item.id === session)) return meta;
      } catch {
        if (signal?.aborted === true) throw cancelledError();
      }
      return (await findDaemonHostingSession(session, version, env, signal)) ?? meta;
    }
    pruneStaleMeta(address.meta, address.lock, meta);
  }
  if (session !== undefined && configPath === undefined) {
    return findDaemonHostingSession(session, version, env, signal);
  }
  return undefined;
}

/** Requires a running daemon for `options`, throwing `NO_SESSION` when none is open. */
export async function requireLiveDaemon(options: {
  readonly cwd: string;
  readonly version: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}): Promise<DaemonMeta> {
  const meta = await resolveLiveDaemon(options);
  if (meta === undefined) {
    throw new ConfigurationError(
      'NO_SESSION',
      options.session === undefined
        ? 'no session is open; run e2e session open first'
        : `session "${options.session}" is not open; no matching session daemon is running`,
    );
  }
  return meta;
}

/** Sends one authenticated request to `meta`, streams notices, and returns its typed reply. */
export async function sendDaemonRequest<K extends RequestKind>(
  meta: DaemonMeta,
  version: string,
  request: Extract<DaemonRequest, { readonly type: K }>,
  options: RequestOptions = {},
): Promise<DaemonReplyMap[K]> {
  if (options.signal?.aborted === true) throw cancelledError();
  // Allow `list` and `close` across CLI upgrades on the same protocol so users are never locked out.
  if (meta.version !== version && request.type !== 'list' && request.type !== 'close') {
    throw new ConfigurationError(
      'SESSION_DAEMON_MISMATCH',
      `running session daemon is e2e ${meta.version}, while this CLI is ${version}; run e2e session close --all before opening or driving sessions`,
    );
  }

  const replySchema = REPLY_SCHEMAS[request.type];

  return new Promise<DaemonReplyMap[K]>((resolve, reject) => {
    let settled = false;
    let accepted = false;
    let replyTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: { readonly ok: DaemonReplyMap[K] } | { readonly err: Error }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(acceptTimer);
      if (replyTimer !== undefined) clearTimeout(replyTimer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if ('ok' in outcome) resolve(outcome.ok);
      else reject(outcome.err);
    };

    const onAbort = (): void => finish({ err: cancelledError() });

    const acceptTimer = setTimeout(() => {
      finish({
        err: new InfrastructureError(
          'SESSION_DAEMON_FAILED',
          `session daemon (pid ${meta.pid}) did not accept "${request.type}" in time; stop pid ${meta.pid} and retry`,
        ),
      });
    }, ACCEPT_TIMEOUT_MS);
    acceptTimer.unref();

    const socket = net.connect(meta.socket, () => {
      const envelope: ClientEnvelope = { protocol: SESSION_PROTOCOL, version, token: meta.token, request };
      socket.write(`${JSON.stringify(envelope)}\n`);
    });

    options.signal?.addEventListener('abort', onAbort, { once: true });

    socket.on('error', (cause: NodeJS.ErrnoException) => {
      const absent = cause.code === 'ENOENT' || cause.code === 'ECONNREFUSED';
      const err = absent
        ? new ConfigurationError('NO_SESSION', 'no session daemon is running; run e2e session open first', { cause })
        : new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon connection failed: ${cause.message}`, { cause });
      finish({ err: accepted ? err : unreachedDaemon(err) });
    });

    socket.once('close', () => {
      const err = new InfrastructureError('SESSION_DAEMON_FAILED', 'session daemon closed the connection before answering');
      finish({ err: accepted ? err : unreachedDaemon(err) });
    });

    readSocketLines(socket, (line) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply === undefined) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', 'received an invalid reply from the session daemon') });
        return false;
      }
      if (reply.type === 'accepted') {
        if (accepted) {
          finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', 'received an invalid reply from the session daemon') });
          return false;
        }
        accepted = true;
        clearTimeout(acceptTimer);
        if (options.replyTimeoutMs !== undefined) {
          replyTimer = setTimeout(() => {
            finish({
              err: new InfrastructureError(
                'SESSION_DAEMON_FAILED',
                `session daemon (pid ${meta.pid}) did not finish "${request.type}" within ${options.replyTimeoutMs} ms; stop pid ${meta.pid} and retry`,
              ),
            });
          }, options.replyTimeoutMs);
          replyTimer.unref();
        }
        return true;
      }
      if (reply.type === 'notice') {
        options.onNotice?.(reply.level, reply.message);
        return true;
      }
      if (reply.type === 'error') {
        const err = new E2EError(reply.category, reply.code, reply.message);
        finish({ err: reply.stopping === true ? unreachedDaemon(err) : err });
        return false;
      }
      if (!accepted) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', 'expected acceptance reply from the session daemon') });
        return false;
      }
      const matched = replySchema.safeParse(reply);
      if (!matched.success) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', `unexpected "${reply.type}" reply for "${request.type}" request`) });
        return false;
      }
      finish({ ok: matched.data as DaemonReplyMap[K] });
      return false;
    });
  });
}

export interface OpenOnDaemonOptions extends EnsureDaemonOptions {
  /** Told when the open goes to a daemon that was already running. */
  readonly onReused?: ((meta: DaemonMeta) => void) | undefined;
  readonly onNotice?: RequestOptions['onNotice'];
}

/**
 * Boots or reuses the scope's daemon and opens a session on it. Retries when a
 * daemon stopped before accepting the open (e.g. a peer's failed open emptied it).
 */
export async function openOnDaemon(daemon: OpenOnDaemonOptions, options: OpenSessionOptions): Promise<DaemonReplyMap['open']> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  const address = sessionAddress(daemon.scope, daemon.env);
  for (;;) {
    if (daemon.signal?.aborted === true) throw cancelledError();
    let meta: DaemonMeta | undefined;
    try {
      const ensured = await ensureDaemon(daemon, address, deadline);
      meta = ensured.meta;
      if (ensured.reused) daemon.onReused?.(meta);
      return await sendDaemonRequest(meta, daemon.version, { type: 'open', options }, {
        signal: daemon.signal,
        onNotice: daemon.onNotice,
      });
    } catch (cause) {
      if (meta !== undefined && (await probeSocket(meta.socket, undefined, daemon.signal)) === 'absent') {
        pruneStaleMeta(address.meta, address.lock, meta);
      }
      const retry = cause instanceof Error && unreached.has(cause) && Date.now() < deadline;
      if (!retry) throw cause;
      await sleep(CONNECT_POLL_MS);
    }
  }
}

/** Listed session entry with its owning daemon's scope: the config file, or the working directory without one. */
export interface ListedSession extends SessionInfo {
  readonly scope: string;
}

/** A live daemon that could not be queried during `list --all`. */
export interface SkippedDaemon {
  readonly version: string;
  readonly scope: string;
  readonly reason: string;
}

/** Queries one live daemon for its open sessions. */
export async function listDaemonSessions(meta: DaemonMeta, version: string, signal?: AbortSignal): Promise<readonly ListedSession[]> {
  const reply = await sendDaemonRequest(meta, version, { type: 'list' }, { signal, replyTimeoutMs: LIST_REQUEST_TIMEOUT_MS });
  return reply.sessions.map((session) => ({ ...session, scope: reply.scope }));
}

/** Queries every live daemon in the session directory (pruning dead ones) and returns all live sessions plus any skipped daemons. */
export async function listAllSessions(
  version: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ readonly sessions: readonly ListedSession[]; readonly skipped: readonly SkippedDaemon[] }> {
  const dir = ensureSessionDir(env);
  const sessions: ListedSession[] = [];
  const skipped: SkippedDaemon[] = [];
  for (const entry of listDaemonMetas(dir)) {
    if (signal?.aborted === true) throw cancelledError();
    const probe = await probeSocket(entry.meta.socket, undefined, signal);
    if (probe === 'absent') {
      pruneStaleMeta(entry.path, entry.lock, entry.meta);
      continue;
    }
    try {
      sessions.push(...(await listDaemonSessions(entry.meta, version, signal)));
    } catch (cause) {
      if (signal?.aborted) throw cancelledError();
      skipped.push({
        version: entry.meta.version,
        scope: entry.meta.scope,
        reason: errorMessage(cause),
      });
    }
  }
  return { sessions, skipped };
}
