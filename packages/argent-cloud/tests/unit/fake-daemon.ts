import { type ChildProcess, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A stand-in agent-device daemon of `stateDir`: started for it, as agent-device starts one, and
 * leading its own process group as it does, with
 * a child in that group. With `when: 'now'` the child starts with it, as a recorder the daemon left
 * does; with `when: 'on-sigterm'` the daemon starts it as it exits on SIGTERM, so no process of the
 * group but the leader ran while the daemon was identified.
 */
export async function fakeDaemon(root: string, when: 'now' | 'on-sigterm', stateDir: string): Promise<{ daemon: ChildProcess; child: () => Promise<number> }> {
  const script = path.join(root, 'agent-device-daemon.cjs');
  const out = path.join(root, 'child.pid');
  await writeFile(script, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = () => fs.writeFileSync(${JSON.stringify(out)}, String(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid));
if (${JSON.stringify(when)} === 'now') child();
else process.on('SIGTERM', () => { child(); process.exit(0); });
setInterval(() => {}, 1000);
process.send('ready');
`);
  const daemon = spawn(process.execPath, [script], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir } });
  await new Promise((resolve) => daemon.once('message', resolve));
  daemon.disconnect();
  return { daemon, child: async () => Number(await readFile(out, 'utf8')) };
}

export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
