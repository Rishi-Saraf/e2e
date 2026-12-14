import { execFile, fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DriverRequest } from './driver.ts';
import { reap, registeredDaemon } from './teardown.ts';

const exec = promisify(execFile);

/** The installed agent-device package: its version and CLI entry, found without importing its private modules. */
export function agentDevice(): { version: string; bin: string } {
  let directory = path.dirname(fileURLToPath(import.meta.resolve('agent-device')));
  while (true) {
    const file = path.join(directory, 'package.json');
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8'));
    } catch { /* the entry may be several directories below its package */ }
    if (isRecord(manifest) && manifest['name'] === 'agent-device') {
      const version = manifest['version'];
      const bin = isRecord(manifest['bin']) ? manifest['bin']['agent-device'] : undefined;
      if (typeof version !== 'string' || typeof bin !== 'string') throw new Error(`${file} declares no version or agent-device bin`);
      return { version, bin: path.join(directory, bin) };
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('Cannot find the installed agent-device package');
    directory = parent;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Starts the agent-device daemon in `request.stateDir` with `env`, from a separate process so the runner's own environment is untouched. */
export function startDaemon(request: DriverRequest, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const entry = new URL(import.meta.url.endsWith('.ts') ? './driver.ts' : './driver.js', import.meta.url);
  return new Promise((resolve, reject) => {
    const child = fork(entry, [], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const abort = () => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    let answered = false;
    child.once('error', reject);
    child.once('message', (reply: { ok?: boolean; error?: string }) => {
      answered = true;
      if (reply.ok) resolve();
      else reject(new Error(reply.error ?? 'the Argent driver returned no answer'));
    });
    // 'close', not 'exit': it waits for the IPC channel to end, so a reply sent just before exiting is in.
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', abort);
      if (!answered) reject(signal.aborted ? signal.reason : new Error(`the Argent driver exited (${exitSignal ?? `code ${code}`}) before the daemon started`));
    });
    child.send(request);
  });
}

/**
 * Stops the daemon in `stateDir`, and with it the runner it keeps on the leased simulator. A lease's
 * daemon never idles out, so one that is still alive a few seconds after `daemon stop` is killed.
 */
export async function stopDaemon(stateDir: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  const daemon = await registeredDaemon(stateDir, signal);
  try {
    // Bounded on its own: a hung stop must leave the rest of the release its time.
    await exec(process.execPath, [agentDevice().bin, 'daemon', 'stop', '--state-dir', stateDir, '--clean', '--json'], { env, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  } finally {
    if (daemon !== undefined) await reap(daemon, 5000);
  }
}
