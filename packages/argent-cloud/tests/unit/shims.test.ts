import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, type TestContext } from 'vitest';
import { agentDevice } from '../../src/daemon.ts';
import { fakeDaemon, running } from './fake-daemon.ts';

const shims = fileURLToPath(new URL('../../shims/', import.meta.url));
const watchdogEntry = fileURLToPath(new URL('../../src/lease-watchdog.ts', import.meta.url));
const test = it.extend<{ root: string }>({
  root: async ({}, use) => {
    const root = await mkdtemp(path.join(tmpdir(), 'argent-shim-'));
    try {
      await use(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
});

// On a Mac the platform is darwin already.
test.runIf(process.platform === 'linux')('tells agent-device and the lease driver they run on a Mac, and no other node script', async ({ root }) => {
  const printer = path.join(root, 'print-platform.cjs');
  await writeFile(printer, 'console.log(process.platform); process.exit(0);\n');
  // The printer exits before the entry runs, so the entry is only named.
  const platform = (entry: string) => execFileSync(process.execPath, ['--require', path.join(shims, 'agent-device-host.cjs'), '--require', printer, entry], { encoding: 'utf8' }).trim();
  expect(platform(agentDevice().bin)).toBe('darwin');
  expect(platform(fileURLToPath(new URL('../../src/driver.ts', import.meta.url)))).toBe('darwin');
  // Installed from npm, the driver runs from the package's own directory, not the workspace's.
  expect(platform(path.join(root, 'node_modules', '@e2e-dev', 'argent-cloud', 'dist', 'driver.js'))).toBe('darwin');
  expect(platform(printer)).toBe('linux');
});

// Only Linux has /proc to read a process group from without `ps`.
test.runIf(process.platform === 'linux')('stops the lease\'s agent-device daemon after the owner died, without `ps`', async ({ root }) => {
  const lease = path.join(root, 'lease');
  await mkdir(path.join(lease, 'state'), { recursive: true });
  const client = path.join(lease, 'argent-cloud');
  await writeFile(client, '#!/bin/sh\nexit 0\n');
  await chmod(client, 0o755);
  // Started for the lease's state directory, leading its own process group as agent-device's daemon does.
  const daemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { AGENT_DEVICE_STATE_DIR: path.join(lease, 'state') } });
  const daemonExit = new Promise((resolve) => daemon.once('exit', resolve));
  try {
    await writeFile(path.join(lease, 'state', 'daemon.json'), JSON.stringify({ pid: daemon.pid }));
    const owner = spawnSync(process.execPath, ['-e', '']).pid;
    const watchdog = spawn(process.execPath, [watchdogEntry], {
      stdio: 'ignore',
      // No `ps` on PATH, as in a slim container.
      env: { PATH: root, HOME: root, ARGENT_LEASE_DIR: lease, ARGENT_LEASE_OWNER: String(owner), ARGENT_CLOUD_SESSION: 'test' },
    });
    await new Promise((resolve) => watchdog.once('exit', resolve));
    expect(await Promise.race([daemonExit.then(() => 'stopped'), new Promise((resolve) => setTimeout(resolve, 1000, 'running'))])).toBe('stopped');
    expect(existsSync(lease)).toBe(false);
  } finally {
    daemon.kill('SIGKILL');
  }
});

/**
 * Runs the lease watchdog for the stand-in daemon `pid`, if any, once its owner has died, until it
 * exits, failing after 10 s; `env` adds to its environment. Returns the lease directory.
 */
async function runWatchdog(root: string, pid?: number, env: Record<string, string> = {}, logout = 'exit 0', before?: (lease: string) => Promise<void>): Promise<string> {
  const lease = path.join(root, 'lease');
  await mkdir(path.join(lease, 'state'), { recursive: true });
  // Where the provider links the client.
  const client = path.join(lease, 'argent-cloud');
  await writeFile(client, `#!/bin/sh\n[ "$1" = logout ] && ${logout}\nexit 0\n`);
  await chmod(client, 0o755);
  if (pid !== undefined) await writeFile(path.join(lease, 'state', 'daemon.json'), JSON.stringify({ pid }));
  await before?.(lease);
  const owner = spawnSync(process.execPath, ['-e', '']).pid;
  const child = spawn(process.execPath, [watchdogEntry], {
    stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: root, ARGENT_LEASE_DIR: lease, ARGENT_LEASE_OWNER: String(owner), ARGENT_CLOUD_SESSION: 'test', ...env },
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let timer: NodeJS.Timeout | undefined;
  const done = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 10_000); })]);
  clearTimeout(timer);
  if (!done) {
    child.kill('SIGKILL');
    await exited;
    throw new Error('the watchdog did not exit within 10 s');
  }
  return lease;
}

test.concurrent('releases the lease once its owner\'s pid is another process\'s', async ({ root }) => {
  // Runs under the owner's pid, but started at another time than the owner did.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const lease = await runWatchdog(root, undefined, { ARGENT_LEASE_OWNER: String(other.pid), ARGENT_LEASE_OWNER_START: 'Thu Jan  1 00:00:00 1970' });
    expect(existsSync(lease)).toBe(false);
  } finally {
    other.kill('SIGKILL');
  }
});

test.concurrent('keeps the lease directory when logout fails', async ({ root }) => {
  const lease = await runWatchdog(root, undefined, { ARGENT_SHIM_LOG: path.join(root, 'watchdog.log') }, 'exit 1');
  expect(existsSync(lease)).toBe(true);
  expect(readFileSync(path.join(root, 'watchdog.log'), 'utf8')).toContain('logout failed 3 times');
});

test.concurrent('logs out at once, while its owner still runs, a lease whose release could not log out', async ({ root }) => {
  const lease = await runWatchdog(root, undefined, { ARGENT_LEASE_OWNER: String(process.pid) }, `echo out >>${JSON.stringify(path.join(root, 'calls'))}; exit 0`, async (dir) => {
    await writeFile(path.join(dir, 'unreleased'), '');
  });
  expect(readFileSync(path.join(root, 'calls'), 'utf8')).toBe('out\n');
  expect(existsSync(lease)).toBe(false);
});

test.concurrent('stops a process left in the daemon\'s group once its owner died', async ({ root }) => {
  const { daemon, child } = await fakeDaemon(root, 'now', path.join(root, 'lease', 'state'));
  const recorder = await child();
  try {
    await runWatchdog(root, daemon.pid!);
    expect(running(recorder)).toBe(false);
  } finally {
    daemon.kill('SIGKILL');
    try { process.kill(recorder, 'SIGKILL'); } catch { /* stopped */ }
  }
});

test.concurrent('signals no leaderless group that has none of the processes it had while the daemon ran, after its owner died', async ({ root }) => {
  // The process the daemon starts as it exits stands for one of another group that took over its id.
  const { daemon, child } = await fakeDaemon(root, 'on-sigterm', path.join(root, 'lease', 'state'));
  try {
    await runWatchdog(root, daemon.pid!);
    const bystander = await child();
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      expect(running(bystander)).toBe(true);
    } finally {
      try { process.kill(bystander, 'SIGKILL'); } catch { /* gone */ }
    }
  } finally {
    daemon.kill('SIGKILL');
  }
});

/** Kills what a shim test left running in the shim's process group, as when the test failed. */
function stopGroup(pid: number): void {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* all exited */ }
}

/** Polls `check` every 50 ms until it holds, failing after 10 s with `what`. */
async function until(what: string, check: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 10_000; !check();) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// An argent-cloud for the runner shim: its log stream prints a line of noise at once and its banner
// after FAKE_BANNER_MS, then reports each runner launched after that: the first fails to listen
// when FAKE_FIRST_LISTEN_FAILS is set, the others listen. A launch before the banner goes unseen.
const FAKE_RUNNER_HOST = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
const record = (line) => fs.appendFileSync(dir + '/calls', line + '\\n');
const launches = () => fs.readFileSync(dir + '/launches', 'utf8').split('\\n').filter(Boolean);
record(args[0] === 'spawn' ? 'spawn log stream' : args.join(' '));
if (args[0] === 'spawn') {
  process.on('SIGTERM', () => { record('stream stopped'); process.exit(0); });
  console.log('getpwuid_r did not find a match for uid 603');
  setTimeout(() => {
    console.log('Filtering the log data using "process == \\\\"Runner\\\\""');
    record('stream started');
    if (process.env.FAKE_STREAM_EXITS) setTimeout(() => { console.log('authenticated with ' + process.env.ARGENT_CLOUD_API_KEY); process.exit(0); }, 100);
    let seen = launches().length;
    let reported = 0;
    setInterval(() => {
      for (const port of launches().slice(seen)) {
        seen++;
        const failed = reported++ === 0 && process.env.FAKE_FIRST_LISTEN_FAILS;
        console.log('AGENT_DEVICE_RUNNER_LISTENER_' + (failed ? 'FAILED' : 'READY') + ' port=' + port);
      }
    }, 50);
  }, Number(process.env.FAKE_BANNER_MS));
} else if (args[0] === 'simctl' && args[1] === 'listapps') {
  const app = '/Users/host/Library/Developer/CoreSimulator/Devices/U1/data/Containers/Bundle/Application/A/Runner.app';
  console.log(JSON.stringify({ 'dev.runner': { Path: app } }));
} else if (args[0] === 'simctl' && args[1] === 'launch') {
  fs.appendFileSync(dir + '/launches', process.env.SIMCTL_CHILD_AGENT_DEVICE_RUNNER_PORT + '\\n');
} else if (args[0] === 'forward' && args[1] === 'start' && process.env.FAKE_FORWARD_HANGS) {
  setInterval(() => {}, 1000);
}
`;

/**
 * Starts the xcodebuild shim's \`test-without-building\` for a runner whose xctestrun names local
 * port 41234, against FAKE_RUNNER_HOST, and waits until it forwards that port. Plists are JSON,
 * which a stand-in plutil prints as they are.
 */
async function startRunner(root: string, onTestFinished: TestContext['onTestFinished'], env: Record<string, string>, forwards = true) {
  const bin = path.join(root, 'bin');
  const lease = path.join(root, 'lease');
  const products = path.join(root, 'products');
  await mkdir(bin);
  await mkdir(lease);
  await mkdir(path.join(products, 'Runner.app'), { recursive: true });
  await writeFile(path.join(root, 'calls'), '');
  await writeFile(path.join(root, 'launches'), '');
  await writeFile(path.join(bin, 'argent-cloud'), FAKE_RUNNER_HOST);
  await writeFile(path.join(bin, 'plutil'), '#!/bin/sh\n[ "$5" = - ] && exec cat\nexec cat "$5"\n');
  await chmod(path.join(bin, 'argent-cloud'), 0o755);
  await chmod(path.join(bin, 'plutil'), 0o755);
  await writeFile(path.join(products, 'Runner.app', 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'dev.runner', CFBundleExecutable: 'Runner' }));
  const xctestrun = path.join(products, 'Runner.xctestrun');
  await writeFile(xctestrun, JSON.stringify({
    RunnerUITests: {
      TestHostPath: '__TESTROOT__/Runner.app',
      TestBundlePath: '__TESTHOST__/PlugIns/RunnerUITests.xctest',
      UITargetAppPath: '__TESTROOT__/Runner.app',
      EnvironmentVariables: { AGENT_DEVICE_RUNNER_PORT: '41234' },
    },
  }));
  const shim = spawn(process.execPath, [path.join(shims, 'xcodebuild'), 'test-without-building', '-xctestrun', xctestrun, '-destination', 'platform=iOS Simulator,id=U1'], {
    stdio: 'ignore',
    detached: true,
    env: { PATH: `${bin}:${process.env.PATH}`, ARGENT_CLOUD_BIN: path.join(bin, 'argent-cloud'), ARGENT_LEASE_DIR: lease, ARGENT_SHIM_LOG: path.join(root, 'shims.log'), FAKE_DIR: root, FAKE_BANNER_MS: '0', ...env },
  });
  const exited = new Promise((resolve) => shim.once('exit', resolve));
  onTestFinished(() => stopGroup(shim.pid!));
  const calls = () => readFileSync(path.join(root, 'calls'), 'utf8').split('\n').filter(Boolean);
  const launched = () => readFileSync(path.join(root, 'launches'), 'utf8').split('\n').filter(Boolean);
  const work = () => readdirSync(lease).filter((entry) => entry.startsWith('argent-xcodebuild-'));
  if (forwards) await until('the forward', () => calls().some((call) => call.startsWith('forward start')));
  return { shim, exited, lease, calls, launched, work };
}

test.concurrent('launches the runner once its log stream has started, on another port after a failed listener, and forwards agent-device\'s port to it', async ({ root, onTestFinished }) => {
  // Later than the shim's former fixed wait.
  const { shim, exited, calls, launched } = await startRunner(root, onTestFinished, { FAKE_BANNER_MS: '3500', FAKE_FIRST_LISTEN_FAILS: '1' });
  try {
    const made = calls();
    expect(made.indexOf('stream started')).toBeGreaterThan(-1);
    expect(made.indexOf('stream started')).toBeLessThan(made.findIndex((call) => call.startsWith('simctl launch')));
    const ports = launched();
    expect(ports).toHaveLength(2);
    expect(made.filter((call) => call.startsWith('forward start'))).toEqual([`forward start U1 41234:${ports[1]}`]);
  } finally {
    shim.kill('SIGTERM');
    await exited;
  }
});

test.concurrent('fails at once when the runner\'s log stream exits after its banner, not after the runner\'s startup time, and logs its output without the key', async ({ root, onTestFinished }) => {
  const { exited, calls, lease } = await startRunner(root, onTestFinished, { FAKE_STREAM_EXITS: '1', ARGENT_CLOUD_API_KEY: 'sk-sentinel-key' }, false);
  const code = await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000, 'still waiting'))]);
  expect(code).toBe(1);
  expect(calls().some((call) => call.startsWith('forward start'))).toBe(false);
  const logged = readFileSync(path.join(lease, '..', 'shims.log'), 'utf8');
  expect(logged).toContain('authenticated with [ARGENT_CLOUD_API_KEY]');
  expect(logged).not.toContain('sk-sentinel-key');
});

test.concurrent('logs a plist it cannot read without the key, before the runner starts', async ({ root }) => {
  await writeFile(path.join(root, 'plutil'), '#!/bin/sh\necho "denied for $ARGENT_CLOUD_API_KEY" >&2\nexit 1\n');
  await chmod(path.join(root, 'plutil'), 0o755);
  const shim = spawnSync(process.execPath, [path.join(shims, 'xcodebuild'), 'test-without-building', '-xctestrun', path.join(root, 'Runner.xctestrun')], {
    encoding: 'utf8',
    env: { PATH: `${root}:${process.env.PATH}`, ARGENT_CLOUD_API_KEY: 'sk-sentinel-key' },
  });
  expect(shim.status).toBe(1);
  expect(shim.stdout + shim.stderr).toContain('denied for [ARGENT_CLOUD_API_KEY]');
  expect(shim.stdout + shim.stderr).not.toContain('sk-sentinel-key');
});

test.concurrent('tears the tunnel, the runner and the log stream down after the runner shim is SIGKILLed', async ({ root, onTestFinished }) => {
  const { shim, exited, calls, work } = await startRunner(root, onTestFinished, {});
  shim.kill('SIGKILL');
  await exited;
  await until('the janitor\'s teardown', () => work().length === 0);
  expect(calls()).toEqual(expect.arrayContaining(['forward stop 41234', 'simctl terminate U1 dev.runner', 'stream stopped']));
});

test.concurrent('stops the tunnel after the runner shim\'s group is SIGKILLed while the forward starts', async ({ root, onTestFinished }) => {
  const { shim, exited, calls, work } = await startRunner(root, onTestFinished, { FAKE_FORWARD_HANGS: '1' });
  // As agent-device stops the runner: the hung `forward start` dies with the shim.
  stopGroup(shim.pid!);
  await exited;
  await until('the janitor\'s teardown', () => work().length === 0);
  expect(calls()).toContain('forward stop 41234');
});

test.concurrent('makes no argent-cloud call in the teardown of a released lease, whose session is logging out', async ({ root, onTestFinished }) => {
  const { shim, exited, lease, calls, work } = await startRunner(root, onTestFinished, {});
  await writeFile(path.join(lease, 'released'), '');
  shim.kill('SIGKILL');
  await exited;
  await until('the janitor\'s teardown', () => work().length === 0);
  const made = calls();
  expect(made).toContain('stream stopped');
  expect(made.filter((call) => call.startsWith('forward stop') || call.startsWith('simctl terminate'))).toEqual([]);
});

test.concurrent('lays the release runner out where agent-device looks for its build-for-testing products', async ({ root }) => {
  const release = path.join(root, 'Runner.app');
  await mkdir(release);
  await writeFile(path.join(release, 'Info.plist'), 'runner info');
  for (const symroot of [undefined, path.join(root, 'symroot')]) {
    const derived = path.join(root, 'derived');
    const products = symroot ?? path.join(derived, 'Build', 'Products');
    await mkdir(products, { recursive: true });
    await writeFile(path.join(products, 'stale.xctestrun'), '');
    execFileSync(process.execPath, [path.join(shims, 'xcodebuild'), 'build-for-testing', '-derivedDataPath', derived, ...(symroot ? [`SYMROOT=${symroot}`] : [])], { env: { PATH: process.env.PATH, ARGENT_RUNNER_APP: release } });
    const xctestruns = readdirSync(products).filter((entry) => entry.endsWith('.xctestrun'));
    expect(xctestruns).toHaveLength(1);
    const xctestrun = readFileSync(path.join(products, xctestruns[0]!), 'utf8');
    for (const key of ['TestHostPath', 'UITargetAppPath']) {
      const app = new RegExp(`<key>${key}</key><string>__TESTROOT__/([^<]+)</string>`).exec(xctestrun)?.[1];
      expect(readFileSync(path.join(products, app!, 'Info.plist'), 'utf8')).toBe('runner info');
    }
  }
});

// An argent-cloud recorder: it reports "Recording started" after FAKE_START_MS, ignoring SIGINT until
// then as argent-cloud does under a shell; on SIGINT it writes the movie to its last argument and exits.
// Under FAKE_HELD, it reports only once the test creates the calls file's `.released` sibling.
const FAKE_RECORDER = `#!/usr/bin/env node
const fs = require('node:fs');
const out = process.argv[process.argv.length - 1];
const record = (line) => fs.appendFileSync(process.env.FAKE_CALLS, line + '\\n');
record('running');
process.on('SIGINT', () => {});
process.on('SIGTERM', () => { record('SIGTERM'); process.exit(143); });
setTimeout(() => {
  process.removeAllListeners('SIGINT');
  process.on('SIGINT', () => { record('SIGINT'); setTimeout(() => { fs.writeFileSync(out, 'movie'); process.exit(0); }, 300); });
  // Handling SIGINT now, before it says so.
  fs.writeFileSync(process.env.FAKE_CALLS + '.armed', '');
  const announce = setInterval(() => {
    if (!process.env.FAKE_HELD || fs.existsSync(process.env.FAKE_CALLS + '.released')) {
      clearInterval(announce);
      console.log('Recording started');
    }
  }, 10);
}, Number(process.env.FAKE_START_MS));
setInterval(() => {}, 1000);
`;

async function startRecording(root: string, onTestFinished: TestContext['onTestFinished'], startMs: number, held = false) {
  const recorder = path.join(root, 'argent-cloud');
  await writeFile(recorder, FAKE_RECORDER);
  await chmod(recorder, 0o755);
  await writeFile(path.join(root, 'calls'), '');
  const movie = path.join(root, 'out.mp4');
  const shim = spawn(path.join(shims, 'xcrun'), ['simctl', 'io', 'U1', 'recordVideo', '--codec=h264', '--force', movie], {
    stdio: 'ignore',
    detached: true,
    env: { PATH: process.env.PATH, ARGENT_CLOUD_BIN: recorder, ARGENT_LEASE_DIR: root, FAKE_CALLS: path.join(root, 'calls'), FAKE_START_MS: String(startMs), ...(held ? { FAKE_HELD: '1' } : {}) },
  });
  const exited = new Promise<number | null>((resolve) => shim.once('exit', resolve));
  onTestFinished(() => stopGroup(shim.pid!));
  return { shim, exited, movie, calls: () => readFileSync(path.join(root, 'calls'), 'utf8').split('\n').filter(Boolean) };
}

test.concurrent('creates the recording file once argent-cloud records, and on SIGINT stops argent-cloud and waits for it to write the movie', async ({ root, onTestFinished }) => {
  const { shim, exited, movie, calls } = await startRecording(root, onTestFinished, 200);
  // agent-device waits for the file to appear before it takes the recording as started.
  await until('the recording file', () => existsSync(movie));
  shim.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(readFileSync(movie, 'utf8')).toBe('movie');
  expect(calls()).toEqual(['running', 'SIGINT']);
});

test.concurrent('stops a recording that was stopped before argent-cloud reported it started', async ({ root, onTestFinished }) => {
  const { shim, exited, movie, calls } = await startRecording(root, onTestFinished, 1000);
  // The shell has set its trap and started argent-cloud, which has not started recording yet.
  await until('argent-cloud', () => calls().length > 0);
  shim.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(readFileSync(movie, 'utf8')).toBe('movie');
  expect(calls()).toEqual(['running', 'SIGINT']);
});

test.concurrent('sends one SIGINT to a recording stopped after argent-cloud began handling it but before it reported that', async ({ root, onTestFinished }) => {
  const { shim, exited, movie, calls } = await startRecording(root, onTestFinished, 200, true);
  await until('argent-cloud to handle SIGINT', () => existsSync(path.join(path.dirname(movie), 'calls.armed')));
  shim.kill('SIGINT');
  await writeFile(path.join(root, 'calls.released'), '');
  expect(await exited).toBe(0);
  expect(readFileSync(movie, 'utf8')).toBe('movie');
  // A second SIGINT may force-quit argent-cloud before it writes the movie.
  expect(calls()).toEqual(['running', 'SIGINT']);
});

test.concurrent('extracts a value with the plutil shim off macOS, and writes it to -o', async ({ root }) => {
  const clientShims = path.join(root, 'client-shims');
  await mkdir(clientShims);
  // argent-cloud's plutil, converting a plist that is JSON already.
  await writeFile(path.join(clientShims, 'plutil'), '#!/bin/sh\nexec cat "$5"\n');
  await chmod(path.join(clientShims, 'plutil'), 0o755);
  await writeFile(path.join(root, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'dev.app', Nested: { Key: 'v' } }));
  // A copy without the Mac's plutil branch: on a Mac the shim would run /usr/bin/plutil.
  const shim = path.join(root, 'plutil');
  await writeFile(shim, readFileSync(path.join(shims, 'plutil'), 'utf8').replace('[ -x /usr/bin/plutil ] && exec /usr/bin/plutil "$@"\n', ''));
  await chmod(shim, 0o755);
  const run = (...args: string[]) => spawnSync(shim, args, { encoding: 'utf8', env: { PATH: process.env.PATH, ARGENT_CLOUD_SHIMS: clientShims } });
  expect(run('-extract', 'CFBundleIdentifier', 'raw', path.join(root, 'Info.plist')).stdout).toBe('dev.app\n');
  expect(run('-extract', 'Nested.Key', 'raw', '-o', path.join(root, 'out'), path.join(root, 'Info.plist')).status).toBe(0);
  expect(readFileSync(path.join(root, 'out'), 'utf8')).toBe('v\n');
  // Not a property of every object, and not a flag to node.
  expect(run('-extract', 'toString', 'raw', path.join(root, 'Info.plist')).status).toBe(1);
  expect(run('-extract', '--version', 'raw', path.join(root, 'Info.plist')).stderr).toContain('No value at that key path');
});
