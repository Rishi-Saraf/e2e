// Process teardown shared by release() and the lease watchdog: finding a lease's agent-device
// daemon, and stopping it and the processes it left without signalling a process that took
// over one of their pids.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Written in a lease directory by release() when it could not log out: the watchdog then logs out at once, not when the owner exits. */
export const UNRELEASED = 'unreleased';

export type Identity = { group: number; start: string; command: string };
type Member = [pid: number, Pick<Identity, 'group' | 'start'>];

/** A lease's agent-device daemon, and the other processes of its group while it ran (a recorder it left). */
export interface Daemon {
  readonly pid: number;
  readonly identity: Identity;
  readonly others: readonly Member[];
}

/**
 * The agent-device daemon registered in `stateDir`, if it still runs. A daemon whose start was
 * interrupted registers a moment later, so this waits up to 5 s for one. Its pid counts only while
 * it is a process agent-device started for `stateDir`: one that exited may have passed its pid on.
 */
export async function registeredDaemon(stateDir: string, signal?: AbortSignal): Promise<Daemon | undefined> {
  for (const deadline = Date.now() + 5000; daemonPid(stateDir) === undefined && existsSync(stateDir) && Date.now() < deadline;) {
    if (signal?.aborted) break;
    await sleep(200);
  }
  const pid = daemonPid(stateDir);
  if (pid === undefined) return undefined;
  const identity = await identify(pid);
  if (identity === undefined || !await startedFor(pid, stateDir)) return undefined;
  // agent-device starts its daemon detached, so it leads its own process group, and a shim child it left
  // running (a recorder) is still in that group. Read while the daemon still runs, by which a group whose
  // leader is gone is still known; trusted only if the daemon is still the same after, as is the check above.
  const read = identity.group === pid ? await members(pid) : [];
  if (!await same(pid, identity)) return undefined;
  return { pid, identity, others: read };
}

/**
 * Stops `daemon` and then its process group. It is given `graceMs` to exit on its own (after
 * `agent-device daemon stop`), then SIGTERM, then SIGKILL. Each signal goes only to a process
 * that is still the one identified.
 */
export async function reap({ pid, identity, others }: Daemon, graceMs: number): Promise<void> {
  if (!await exited(pid, graceMs) && await same(pid, identity)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone meanwhile */ }
    if (!await exited(pid, 5000) && await same(pid, identity)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  if (identity.group !== pid) return;
  // The group is the daemon's while its leader, or a process that was in it while the daemon ran,
  // still runs: its id is not reused before all of them exit. A leaderless group with none of them
  // left may be another one with the same id, so it is left alone.
  const ours = async () => (await Promise.all([[pid, identity] as Member, ...others].map(([member, then]) => same(member, then)))).includes(true);
  if (!await ours()) return;
  // SIGINT first: a recorder then stops its remote recording, which would otherwise keep the simulator busy.
  try { process.kill(-pid, 'SIGINT'); } catch { return; }
  if (!await exited(-pid, 5000) && await ours()) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
}

/** Whether a runner xcodebuild shim of the lease in `dir`, or its janitor, still runs. */
export async function shimRunning(dir: string): Promise<boolean> {
  for (const entry of (await readdir(dir).catch(() => [])).filter((name) => name.startsWith('argent-xcodebuild-'))) {
    const state: unknown = await readFile(path.join(dir, entry, 'state.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    for (const pid of isRecord(state) ? [state['pid'], state['janitor']] : []) {
      if (typeof pid === 'number' && alive(pid)) return true;
    }
  }
  return false;
}

/**
 * The process group, start time and command line of `pid`: from /proc on Linux, where `ps` may be
 * missing, else from `ps`. A process that later has the same pid has another start time. A zombie
 * has exited: it has none.
 */
export async function identify(pid: number): Promise<Identity | undefined> {
  try {
    if (process.platform === 'linux') {
      const fields = procStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (fields[0] === 'Z') return undefined;
      return { group: Number(fields[2]), start: fields[19] ?? '', command: (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ') };
    }
    // In the C locale, lstart is always 24 characters: "Fri Dec  4 12:39:54 2026".
    const { stdout } = await exec('ps', ['-o', 'pgid=,lstart=,command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
    const match = /^\s*(\d+)\s+(.{24})\s+(.*)$/s.exec(stdout);
    return match ? { group: Number(match[1]), start: match[2]!, command: match[3]! } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `pid` runs (a zombie does not), or for a negative `pid`, whether any process of that group does. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (pid <= 0 || process.platform !== 'linux') return true;
  try {
    return procStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))[0] !== 'Z';
  } catch {
    // Signalled a moment ago, so it ran then.
    return true;
  }
}

/** The fields of /proc/<pid>/stat after `pid (comm)`, from the state on: comm may hold spaces and parentheses. */
function procStat(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

/** Whether agent-device started `pid` as the daemon of `stateDir`: it names that directory in the daemon's environment. */
async function startedFor(pid: number, stateDir: string): Promise<boolean> {
  const variable = `AGENT_DEVICE_STATE_DIR=${stateDir}`;
  try {
    if (process.platform === 'linux') return (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').includes(variable);
    // -E appends the environment of this user's own processes to their command line.
    const { stdout } = await exec('ps', ['-ww', '-E', '-o', 'command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } });
    return ` ${stdout.trim()} `.includes(` ${variable} `);
  } catch {
    return false;
  }
}

/** The processes of `group` other than its leader, with their start times: from /proc on Linux, else from `ps`. */
async function members(group: number): Promise<Member[]> {
  try {
    if (process.platform === 'linux') {
      const found: Member[] = [];
      for (const entry of await readdir('/proc')) {
        const pid = Number(entry);
        if (!Number.isInteger(pid) || pid === group) continue;
        try {
          const fields = procStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
          if (Number(fields[2]) === group) found.push([pid, { group, start: fields[19] ?? '' }]);
        } catch { /* exited meanwhile */ }
      }
      return found;
    }
    const { stdout } = await exec('ps', ['-A', '-o', 'pid=,pgid=,lstart='], { env: { ...process.env, LC_ALL: 'C' } });
    return stdout.split('\n').flatMap((line): Member[] => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.{24})/.exec(line);
      return match && Number(match[2]) === group && Number(match[1]) !== group ? [[Number(match[1]), { group, start: match[3]! }]] : [];
    });
  } catch {
    return [];
  }
}

/** Whether `pid` is still the process identified as `then`: checked right before each signal, as the pid may be reused meanwhile. */
async function same(pid: number, then: Pick<Identity, 'group' | 'start'>): Promise<boolean> {
  const now = await identify(pid);
  return now?.start === then.start && now.group === then.group;
}

function daemonPid(stateDir: string): number | undefined {
  try {
    const info: unknown = JSON.parse(readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
    return isRecord(info) && typeof info['pid'] === 'number' ? info['pid'] : undefined;
  } catch {
    return undefined;
  }
}

async function exited(pid: number, withinMs: number): Promise<boolean> {
  for (const deadline = Date.now() + withinMs; ; await sleep(200)) {
    if (!alive(pid)) return true;
    if (Date.now() >= deadline) return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
