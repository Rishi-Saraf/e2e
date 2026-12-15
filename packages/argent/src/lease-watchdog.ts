// Lease watchdog: started detached, in its own process group, for every Argent lease. All of a
// lease's teardown runs in the e2e process, so a SIGKILL or crash of that process would leave the
// cloud machine held, the argent-cloud and agent-device daemons running and the lease directory
// behind (or let a pending `argent-cloud acquire` take a machine for a dead run). When the owner
// dies before releasing, or its release could not log out, this does what release() does. A
// released lease has no directory, and then this exits without doing anything. The API key comes
// in the environment, as for every argent-cloud call.
import { existsSync } from 'node:fs';
import { appendFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type CloudSession, logout, stopSession } from './cloud.ts';
import { alive, identify, reap, registeredDaemon, shimRunning, UNRELEASED } from './teardown.ts';

const env = process.env;
const dir = env['ARGENT_LEASE_DIR'];
const owner = Number(env['ARGENT_LEASE_OWNER']);
// The owner's start time, as the provider read it: a process that later gets its pid has another one.
const ownerStart = env['ARGENT_LEASE_OWNER_START'];

/** Whether the owner still runs. A start time that cannot be read now (no `ps`) is no sign that it exited. */
async function ownerAlive(): Promise<boolean> {
  if (!alive(owner)) return false;
  const now = ownerStart ? (await identify(owner))?.start : undefined;
  return now === undefined || now === ownerStart;
}

if (dir !== undefined && Number.isInteger(owner)) {
  while (existsSync(dir) && !existsSync(path.join(dir, UNRELEASED)) && await ownerAlive()) await sleep(1000);
  if (existsSync(dir)) await takeOver(dir);
}

async function takeOver(lease: string): Promise<void> {
  // The lease's link to the client, named argent-cloud so that it runs argent-cloud's commands.
  const session: CloudSession = { bin: path.join(lease, 'argent-cloud'), env };
  // The daemon never idles out in a lease; the runner it started exits with it.
  const daemon = await registeredDaemon(path.join(lease, 'state'));
  if (daemon !== undefined) await reap(daemon, 0);
  // The runner's xcodebuild shim tears its tunnel down through the session's daemon, and an argent-cloud
  // call after `daemon stop` would start another one: wait while the shim or its janitor still runs.
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && await shimRunning(lease);) await sleep(250);
  // As release(): from here on the shim's teardown makes no argent-cloud call.
  await writeFile(path.join(lease, 'released'), '').catch(() => {});
  let loggedOut = false;
  for (let attempt = 1; attempt <= 3 && !loggedOut; attempt++) {
    if (attempt > 1) await sleep(2000);
    loggedOut = await logout(session, AbortSignal.timeout(70_000)).then(() => true, () => false);
  }
  if (!loggedOut && env['ARGENT_SHIM_LOG']) {
    await appendFile(env['ARGENT_SHIM_LOG'], `${new Date().toISOString()} lease-watchdog: argent-cloud logout failed 3 times; session ${env['ARGENT_CLOUD_SESSION']} may still hold a machine; lease directory ${lease} kept\n`).catch(() => {});
  }
  await stopSession(session).catch(() => {});
  // As release(): kept when logout failed, as a sign that the session may still hold a machine.
  if (loggedOut) await rm(lease, { recursive: true, force: true });
}
