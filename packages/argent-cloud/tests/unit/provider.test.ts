import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { DeviceRequest } from '@e2e-dev/mobile';
import { agentDevice, startDaemon, stopDaemon } from '../../src/daemon.ts';
import { argent, RUNNER_SHA256 } from '../../src/provider.ts';

// The argent-cloud package's binary for this machine, which a test points at the fake below.
const noClient = (): string => { throw new Error('There is no argent-cloud build for this test'); };
const clientModule = vi.hoisted(() => ({ binaryPath: (): string => { throw new Error('unset'); } }));
vi.mock('argent-cloud', () => ({ binaryPath: () => clientModule.binaryPath() }));

// The lease's agent-device daemon, which a successful acquire starts and release stops: stand-ins
// that note the stop in argent-cloud's calls, to show its order against the logout.
vi.mock('../../src/daemon.ts', async (importActual) => ({
  ...await importActual<typeof import('../../src/daemon.ts')>(),
  startDaemon: vi.fn(async () => {}),
  stopDaemon: vi.fn(async () => { await appendFile(calls, 'agent-device daemon stop\n'); }),
}));

let root: string;
let client: string;
let calls: string;

// An argent-cloud that records its arguments and answers like one whose machine has a booted iPhone.
const FAKE = `#!/bin/sh
echo "$*" >>"$FAKE_CALLS"
echo "$ARGENT_CLOUD_SESSION $ARGENT_CLOUD_API_KEY" >>"$FAKE_CALLS.env"
echo "$ARGENT_CLOUD_CLIENT" >>"$FAKE_CALLS.client"
case "$1 $2" in
  "login ") [ -z "$FAKE_LOGIN_FAILS" ] || { echo "error: key $ARGENT_CLOUD_API_KEY refused" >&2; exit 1; }; echo "Logged in." ;;
  "logout ") [ -z "$FAKE_LOGOUT_FAILS" ] || exit 1 ;;
  "acquire "*) echo '{"lease_id":"l1","platform":"ios","machine_id":"m1","held_here":true}' ;;
  "install-shims --dir") echo "install-shims ran" >>"\${3%/*}/shims.log"
    # Its plutil, which the lease's plutil runs off macOS: plists here are JSON already.
    mkdir -p "$3" && printf '#!/bin/sh\nexec cat "$5"\n' >"$3/plutil" && chmod +x "$3/plutil" ;;
  "reverse start") [ -n "$FAKE_REVERSE_OK" ] || { echo "error: reverse refused" >&2; exit 1; } ;;
  "simctl list") [ -z "$FAKE_TRUNCATED_STATE" ] || { d=$(echo "$FAKE_TRUNCATED_STATE"/e2e-argent-*)/argent-xcodebuild-x; mkdir "$d" && printf '{"pid":' >"$d/state.json"; }
    echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-0":[{"udid":"U1","name":"'"$FAKE_SIMULATOR"'","state":"Booted"}]}}' ;;
esac
`;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'argent-provider-'));
  client = path.join(root, 'bin', 'argent-cloud');
  calls = path.join(root, 'calls');
  await mkdir(path.dirname(client));
  await writeFile(client, FAKE);
  await chmod(client, 0o755);
  await writeFile(calls, '');
  // Lease directories, the cache and argent-cloud's socket all land under `root`.
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('XDG_CACHE_HOME', '');
  // agent-device's runner, as a previous run left it in the cache: no test downloads it unless it removes this.
  await mkdir(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app'), { recursive: true });
  await writeFile(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app', 'Info.plist'), '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const request = (overrides: Partial<DeviceRequest> = {}, env: DeviceRequest['env'] = {}): DeviceRequest => ({
  platform: 'ios', runId: 'run-a', targetName: 'ios', slot: 0, slots: 1, agentDeviceVersion: agentDevice().version,
  projectRoot: root, signal: new AbortController().signal, log: vi.fn(),
  env: { ARGENT_CLOUD_API_KEY: 'key', PATH: process.env['PATH'], ARGENT_CLOUD_BIN: client, FAKE_CALLS: calls, FAKE_SIMULATOR: 'iPhone 17', ...env },
  ...overrides,
});

const recorded = async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean);
const leaseDirs = async () => (await readdir(root)).filter((entry) => entry.startsWith('e2e-argent-'));

it.each<[string, Partial<DeviceRequest>, DeviceRequest['env']]>([
  ['no API key', {}, { ARGENT_CLOUD_API_KEY: '' }],
  ['an Android target', { platform: 'android' }, {}],
  ['another agent-device version', { agentDeviceVersion: '0.0.1' }, {}],
  ['a missing build', { appPath: '/nonexistent/App.app' }, {}],
  ['no argent-cloud', {}, { ARGENT_CLOUD_BIN: '/nonexistent/argent-cloud' }],
  ['a directory as argent-cloud', {}, { ARGENT_CLOUD_BIN: '.' }],
  ['a DEVELOPER_DIR without Xcode', {}, { DEVELOPER_DIR: '/nonexistent/Developer' }],
])('refuses %s as a configuration error before calling argent-cloud', async (_, overrides, env) => {
  await expect(argent().acquire(request(overrides, env))).rejects.toMatchObject({ name: 'ConfigurationError', code: 'INVALID_CONFIG' });
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it.each([
  { acquireTimeout: 0 }, { acquireTimeout: Number.NaN }, { reversePorts: [70_000] }, { reversePorts: '8081' as unknown as number[] },
  { device: 123 as unknown as string }, { device: ' ' }, { argentCloud: true as unknown as string }, { argentCloud: ' ' },
])('refuses option %o as a configuration error', (options) => {
  expect(() => argent(options)).toThrow(expect.objectContaining({ name: 'ConfigurationError', code: 'INVALID_CONFIG' }));
});

const keptLogs = (log: ReturnType<typeof vi.fn>) => log.mock.calls.map(([line]) => /diagnostic logs in (\S+)/.exec(String(line))?.[1]).find(Boolean);

it('logs out, stops the session daemon and removes the lease when acquire fails after login, with no logs to keep before the shims ran', async () => {
  const log = vi.fn();
  await expect(argent({ device: 'iPhone 99' }).acquire(request({ log }))).rejects.toThrow(/no simulator named "iPhone 99"/);
  const made = await recorded();
  expect(made.slice(0, 2)).toEqual(['login', 'acquire --timeout 600 --json']);
  expect(made.slice(-2)).toEqual(['logout', 'daemon stop']);
  expect(await leaseDirs()).toEqual([]);
  expect(keptLogs(log)).toBeUndefined();
});

it('makes no logout when login failed, still stops the session daemon, and leaves the API key out of the error', async () => {
  const failure = argent().acquire(request({}, { FAKE_LOGIN_FAILS: '1', ARGENT_CLOUD_API_KEY: 'secret-key' }));
  await expect(failure).rejects.toThrow(/argent-cloud login failed: error: key \[ARGENT_CLOUD_API_KEY\] refused/);
  await expect(failure).rejects.not.toThrow(/secret-key/);
  expect(await recorded()).toEqual(['login', 'daemon stop']);
  expect(await leaseDirs()).toEqual([]);
});

it('still stops the session daemon when logout fails, and hands the lease to its watchdog at once', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { FAKE_LOGOUT_FAILS: '1' }))).rejects.toThrow(/argent-cloud logout failed/);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
  const [dir] = await leaseDirs();
  expect(await readdir(path.join(root, dir!))).toContain('unreleased');
});

it('logs out when a runner shim left a truncated state file in the lease', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { FAKE_TRUNCATED_STATE: root }))).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
});

it('names itself to Argent Cloud with its package version', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request())).rejects.toThrow(/no simulator named "iPhone 99"/);
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  expect(new Set((await readFile(`${calls}.client`, 'utf8')).split('\n').filter(Boolean))).toEqual(new Set([`e2e-argent/${version}`]));
});

it('runs an ARGENT_CLOUD_BIN path relative to the project root', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { ARGENT_CLOUD_BIN: 'bin/argent-cloud' }))).rejects.toThrow(/no simulator/);
  expect((await recorded())[0]).toBe('login');
});

const cache = () => path.join(root, ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']), 'e2e-argent');
/** Installs the fake as the argent-cloud package's binary for this machine. */
const packageClient = () => {
  clientModule.binaryPath = () => client;
  onTestFinished(() => { clientModule.binaryPath = noClient; });
};

it('runs the argent-cloud package\'s client in place when ARGENT_CLOUD_BIN is blank', async () => {
  packageClient();
  // No argent-cloud on PATH counts: only the packaged client can run the fake.
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { ARGENT_CLOUD_BIN: ' ', PATH: '/usr/bin:/bin' }))).rejects.toThrow(/no simulator/);
  expect((await recorded())[0]).toBe('login');
});

it('refuses a machine the argent-cloud package has no client for as a configuration error, before leasing', async () => {
  clientModule.binaryPath = noClient;
  await expect(argent().acquire(request({}, { ARGENT_CLOUD_BIN: undefined }))).rejects.toMatchObject({ name: 'ConfigurationError', code: 'INVALID_CONFIG', message: expect.stringMatching(/no argent-cloud build/) });
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it('says how to get past a first run that cannot reach github.com, before leasing', async () => {
  await rm(path.join(cache(), `runner-${agentDevice().version}`), { recursive: true });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  await expect(argent().acquire(request())).rejects.toThrow(/fetch failed\. .*release-assets\.githubusercontent\.com.*#troubleshooting/);
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
});

it('runs argent-cloud in the lease session with the resolved key, over ARGENT_CLOUD_ names in the run environment', async () => {
  await expect(argent({ device: 'iPhone 99' }).acquire(request({}, { ARGENT_CLOUD_SESSION: 'shared', ARGENT_CLOUD_API_KEY: ' key ' }))).rejects.toThrow(/no simulator/);
  const used = new Set((await readFile(`${calls}.env`, 'utf8')).split('\n').filter(Boolean));
  expect([...used]).toEqual([expect.stringMatching(/^e2e-[0-9a-f]{12} key$/)]);
});

it('rejects a runner archive that does not match the release sha256 before leasing, and does not cache it', async () => {
  await rm(path.join(cache(), `runner-${agentDevice().version}`), { recursive: true });
  const fetch = vi.fn(async () => new Response('not the runner'));
  vi.stubGlobal('fetch', fetch);
  await expect(argent().acquire(request())).rejects.toThrow(/does not match the runner sha256 pinned/);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await recorded()).toEqual([]);
  expect(await leaseDirs()).toEqual([]);
  expect((await readdir(cache())).filter((entry) => entry.includes('runner-'))).toEqual([]);
});

/** A runner archive as agent-device publishes one, pinned for the installed agent-device until the test ends. */
async function stubRunnerRelease(): Promise<ReturnType<typeof vi.fn>> {
  const version = agentDevice().version;
  const staged = path.join(root, 'staged');
  await mkdir(path.join(staged, `agent-device-ios-runner-${version}.app`), { recursive: true });
  await writeFile(path.join(staged, `agent-device-ios-runner-${version}.app`, 'Info.plist'), '');
  await promisify(execFile)('tar', ['-czf', path.join(root, 'runner.tar.gz'), '-C', staged, '.']);
  const archive = await readFile(path.join(root, 'runner.tar.gz'));
  const pinned = RUNNER_SHA256[version];
  RUNNER_SHA256[version] = createHash('sha256').update(archive).digest('hex');
  onTestFinished(() => { RUNNER_SHA256[version] = pinned!; });
  const fetch = vi.fn(async () => new Response(archive));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('pins the sha256 of the runner of every agent-device it accepts', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { peerDependencies: Record<string, string> };
  for (const version of [agentDevice().version, ...manifest.peerDependencies['agent-device']!.split('||').map((range) => range.trim())]) {
    expect(RUNNER_SHA256[version], version).toMatch(/^[0-9a-f]{64}$/);
  }
});

it('downloads the runner into a cache that does not exist yet, with ARGENT_CLOUD_BIN set', async () => {
  await rm(cache(), { recursive: true });
  await stubRunnerRelease();
  await expect(argent({ device: 'iPhone 99' }).acquire(request())).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect((await stat(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app', 'Info.plist'))).isFile()).toBe(true);
});

it('downloads the runner again over one left without its Info.plist', async () => {
  await rm(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app', 'Info.plist'));
  const fetch = await stubRunnerRelease();
  await expect(argent({ device: 'iPhone 99' }).acquire(request())).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await stat(path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app', 'Info.plist'))).isFile()).toBe(true);
});

it('leaves a runner another process published while it waited for the cache lock', async () => {
  const app = path.join(cache(), `runner-${agentDevice().version}`, 'Runner.app');
  await rm(path.join(app, 'Info.plist'));
  await writeFile(path.join(app, 'being published'), '');
  const lock = `${path.dirname(app)}.lock`;
  // Held by a process on another host, so it is taken over only after going untouched for 10 s.
  await writeFile(lock, 'another-host 1 holder');
  await stubRunnerRelease();
  const acquired = argent({ device: 'iPhone 99' }).acquire(request());
  await new Promise((resolve) => setTimeout(resolve, 500));
  // Untouched while the other process holds the lock; it then finishes publishing its runner and lets go.
  expect((await stat(path.join(app, 'being published'))).isFile()).toBe(true);
  await writeFile(path.join(app, 'Info.plist'), 'published elsewhere');
  await rm(lock);
  await expect(acquired).rejects.toThrow(/no simulator named "iPhone 99"/);
  expect(await readFile(path.join(app, 'Info.plist'), 'utf8')).toBe('published elsewhere');
});

it('downloads the runner once for leases that start together on a cold cache', async () => {
  await rm(cache(), { recursive: true });
  const fetch = await stubRunnerRelease();
  const provider = argent({ device: 'iPhone 99' });
  const results = await Promise.allSettled([provider.acquire(request()), provider.acquire(request({ slot: 1 }))]);
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps the logs of a lease that failed after its shims ran, readable by this user only', async () => {
  const log = vi.fn();
  await expect(argent({ reversePorts: [8081] }).acquire(request({ log }))).rejects.toThrow(/reverse refused/);
  const kept = keptLogs(log);
  expect(await readFile(path.join(kept!, 'shims.log'), 'utf8')).toContain('install-shims ran');
  expect((await stat(path.dirname(kept!))).mode & 0o777).toBe(0o700);
  expect((await recorded()).slice(-2)).toEqual(['logout', 'daemon stop']);
});

it('installs the build on the leased simulator, opens the reverse ports, and on release stops the daemon, logs out and removes the lease', async () => {
  const app = path.join(root, 'HelloApp.app');
  await mkdir(app);
  await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'dev.e2e.hello' }));
  const provider = argent({ reversePorts: [8081] });
  const lease = await provider.acquire(request({ appPath: app }, { FAKE_REVERSE_OK: '1' }));
  const [dir] = await leaseDirs();
  expect(lease).toEqual({ id: expect.stringMatching(/^e2e-/), client: { stateDir: path.join(root, dir!, 'state') }, deviceId: 'U1', installedApp: 'dev.e2e.hello' });
  expect(await recorded()).toEqual(expect.arrayContaining(['reverse start U1 8081', `simctl install U1 ${app}`]));
  // The shell shims start the client by this path, so it must be named argent-cloud whatever ARGENT_CLOUD_BIN is called.
  const clientLink = path.join(root, dir!, 'argent-cloud');
  expect(vi.mocked(startDaemon)).toHaveBeenCalledWith({ stateDir: path.join(root, dir!, 'state'), udid: 'U1' }, expect.objectContaining({ ARGENT_CLOUD_BIN: clientLink }), expect.anything());
  expect(await realpath(clientLink)).toBe(await realpath(client));

  await provider.release(lease, { runId: 'run-a', targetName: 'ios', env: {}, signal: new AbortController().signal, log: vi.fn() });
  expect(vi.mocked(stopDaemon)).toHaveBeenCalledWith(path.join(root, dir!, 'state'), expect.anything(), expect.anything());
  expect((await recorded()).slice(-3)).toEqual(['agent-device daemon stop', 'logout', 'daemon stop']);
  expect(await leaseDirs()).toEqual([]);
});

it('creates its cache private to this user under a umask that lets the group write', async () => {
  await rm(cache(), { recursive: true });
  // No runner download: the cache is made before it.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  const umask = process.umask(0o002);
  try {
    await expect(argent().acquire(request())).rejects.toThrow(/could not download/);
  } finally {
    process.umask(umask);
  }
  expect((await stat(cache())).mode & 0o777).toBe(0o700);
  // A cache an earlier version left group-writable is made private too.
  await chmod(cache(), 0o775);
  await expect(argent().acquire(request())).rejects.toThrow(/could not download/);
  expect((await stat(cache())).mode & 0o777).toBe(0o700);
});

// On a Mac the cache is in ~/Library/Caches, whatever XDG_CACHE_HOME says.
it.runIf(process.platform === 'linux')('keeps its downloads in the run environment\'s XDG_CACHE_HOME', async () => {
  vi.stubEnv('XDG_CACHE_HOME', path.join(root, 'not-the-run'));
  const xdg = path.join(root, 'xdg');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  // The runner is fetched into the run's cache, and the error says which one to copy.
  await expect(argent().acquire(request({}, { XDG_CACHE_HOME: xdg }))).rejects.toThrow(`copy ${path.join(xdg, 'e2e-argent', 'runner-*')} from`);
});
