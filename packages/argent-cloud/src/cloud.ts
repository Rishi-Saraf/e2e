import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** One `argent-cloud` session: its own daemon, login and machine, named by `ARGENT_CLOUD_SESSION`. */
export interface CloudSession {
  /** The `argent-cloud` executable. */
  readonly bin: string;
  /** Environment every `argent-cloud` call of this session runs with. */
  readonly env: NodeJS.ProcessEnv;
}

export interface Simulator {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
  readonly runtime: string;
}

export async function argentCloud(session: CloudSession, args: readonly string[], signal?: AbortSignal, timeoutMs = 120_000): Promise<string> {
  try {
    return await run(session.bin, args, session.env, signal, timeoutMs);
  } catch (cause) {
    if (signal?.aborted) throw signal.reason;
    const stderr = typeof cause === 'object' && cause !== null && 'stderr' in cause ? String(cause.stderr).trim() : '';
    // An argent-cloud that cannot be started (ENOENT, EACCES) prints nothing; its cause is in the message.
    const detail = redact(stderr || (cause instanceof Error ? cause.message : ''), session.env['ARGENT_CLOUD_API_KEY']);
    // The cause keeps no stderr: as printed, it holds the API key if the client echoed it.
    if (typeof cause === 'object' && cause !== null) delete (cause as { stderr?: unknown }).stderr;
    throw new Error(`argent-cloud ${args[0]} failed${detail === '' ? '' : `: ${detail}`}`, { cause });
  }
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.replaceAll(secret, '[ARGENT_CLOUD_API_KEY]') : text;
}

/** What one call may print before it is stopped. */
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Runs the client and returns its stdout; rejects with its stderr when it fails. Stopped by `signal`,
 * `timeout` or too much output, it gets SIGTERM, then SIGKILL 5 s later, and the call settles only
 * once it has exited (execFile settles at once), so nothing it still does overlaps the next call.
 */
function run(bin: string, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let kept = 0;
    let overflowed = false;
    let failure: Error | undefined;
    let escalation: NodeJS.Timeout | undefined;
    const stop = (reason: Error) => {
      if (failure !== undefined) return;
      failure = reason;
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
    };
    const timer = setTimeout(() => stop(new Error(`timed out after ${timeout / 1000} s`)), timeout);
    const abort = () => stop(new Error('stopped'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    // Past the limit the pipes are still read, so the client is not blocked on them, but nothing is kept.
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      if (kept + chunk.length > MAX_OUTPUT) {
        overflowed = true;
        return stop(new Error(`printed more than ${MAX_OUTPUT / 1024 / 1024} MiB`));
      }
      kept += chunk.length;
      into.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    const settle = (error: Error | undefined) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', abort);
      if (error === undefined) resolve(Buffer.concat(stdout).toString('utf8'));
      // Cut short, stderr could end inside the key, which redaction would then miss: the error says why instead.
      else reject(overflowed ? error : Object.assign(error, { stderr: Buffer.concat(stderr).toString('utf8') }));
    };
    // A client that never started has no 'close' to wait for.
    child.on('error', (error) => {
      if (child.pid === undefined) settle(error);
      else failure ??= error;
    });
    child.on('close', (code, killed) => settle(failure ?? (code === 0 ? undefined : new Error(`exited with ${code ?? killed}`))));
  });
}

/** Logs the session in. Its daemon starts with it. */
export async function login(session: CloudSession, signal: AbortSignal): Promise<void> {
  // The API key travels in ARGENT_CLOUD_API_KEY, not in argv where `ps` would show it.
  await argentCloud(session, ['login'], signal);
}

/** Waits up to `timeoutSeconds` for a machine. Returns the machine's name. */
export async function acquire(session: CloudSession, timeoutSeconds: number, signal: AbortSignal): Promise<string> {
  const out = await argentCloud(session, ['acquire', '--timeout', String(timeoutSeconds), '--json'], signal, (timeoutSeconds + 60) * 1000);
  let lease: unknown;
  try { lease = JSON.parse(out); } catch { /* named below without it */ }
  return isRecord(lease) && typeof lease['machine_id'] === 'string' ? lease['machine_id'] : 'a machine';
}

/** Releases the session's machine, and makes an `acquire` still waiting for one fail. */
export async function logout(session: CloudSession, signal: AbortSignal): Promise<void> {
  await argentCloud(session, ['logout'], signal, 60_000);
}

/** Stops the session's daemon, which `logout` leaves running, and removes its socket. */
export async function stopSession(session: CloudSession): Promise<void> {
  try {
    await argentCloud(session, ['daemon', 'stop'], undefined, 10_000);
  } finally {
    // argent-cloud leaves the stopped daemon's socket behind; one per lease piles up in HOME (else /tmp, as argent-cloud does).
    await rm(path.join(session.env['HOME'] || '/tmp', `.sim-remote-daemon-${session.env['ARGENT_CLOUD_SESSION']}.sock`), { force: true }).catch(() => {});
  }
}

export async function simulators(session: CloudSession, signal: AbortSignal): Promise<Simulator[]> {
  const list: unknown = JSON.parse(await argentCloud(session, ['simctl', 'list', 'devices', 'available', '-j'], signal));
  const runtimes = isRecord(list) && isRecord(list['devices']) ? list['devices'] : {};
  return Object.entries(runtimes)
    .filter(([runtime]) => runtime.includes('SimRuntime.iOS'))
    .flatMap(([runtime, devices]) => (Array.isArray(devices) ? devices : []).flatMap((device: unknown) => {
      if (!isRecord(device)) return [];
      const { udid, name, state } = device;
      return typeof udid === 'string' && typeof name === 'string' && typeof state === 'string' ? [{ udid, name, state, runtime }] : [];
    }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The simulator to lease: the one named `name`, else a booted iPhone, else the
 * first iPhone, newest runtime first. An iPhone of a runtime made for a single
 * device (`iOS-27-2-iPhone19-4`, a preview device) is taken only when there is no other.
 */
export function pickSimulator(available: readonly Simulator[], name: string | undefined): Simulator | undefined {
  const newestFirst = available.toSorted((a, b) => runtimeVersion(b.runtime) - runtimeVersion(a.runtime));
  if (name !== undefined) return newestFirst.find((device) => device.name === name);
  const phones = newestFirst.filter((device) => device.name.startsWith('iPhone'));
  const pick = (from: Simulator[]) => from.find((device) => device.state === 'Booted') ?? from[0];
  return pick(phones.filter((device) => /iOS-\d+-\d+$/.test(device.runtime))) ?? pick(phones);
}

function runtimeVersion(runtime: string): number {
  const [major = 0, minor = 0] = (/iOS-(\d+)-(\d+)/.exec(runtime) ?? []).slice(1).map(Number);
  return major * 1000 + minor;
}

export async function boot(session: CloudSession, udid: string, signal: AbortSignal): Promise<void> {
  await argentCloud(session, ['simctl', 'bootstatus', udid, '-b'], signal, 300_000);
}

/** Writes argent-cloud's own shims into `directory`: its xcrun forwards simctl. */
export async function installShims(session: CloudSession, directory: string, signal: AbortSignal): Promise<void> {
  await argentCloud(session, ['install-shims', '--dir', directory, '--shell', 'posix'], signal);
}

/** Opens `argent-cloud reverse` so the simulator reaches `port` on this machine (a dev server). */
export async function reverse(session: CloudSession, udid: string, port: number, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await argentCloud(session, ['reverse', 'start', udid, String(port)], signal);
      return;
    } catch (error) {
      const verdict = reverseFailure(error instanceof Error ? error.message : String(error));
      if (verdict === 'done') return;
      if (verdict === 'fatal' || attempt === 4) throw error;
      await sleep(2000 * attempt, undefined, { signal }).catch(() => { throw signal.reason; });
    }
  }
}

/**
 * What a failed `reverse start` means: the port forwarder sometimes answers 5xx right after a
 * machine boots, which passes on retry, and a retry after a late success finds the tunnel up.
 */
export function reverseFailure(message: string): 'retry' | 'done' | 'fatal' {
  if (/tunnel already active/i.test(message)) return 'done';
  return /HTTP 5\d\d|Gateway Timeout/i.test(message) ? 'retry' : 'fatal';
}
