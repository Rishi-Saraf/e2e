/** Exercises process ownership and CDP discovery through a fake Moli executable. */

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserLease, BrowserProvider, BrowserReleaseContext, BrowserRequest } from '@e2e-dev/web';
import { describe, it } from 'vitest';
import { moli } from '../../src/index.ts';

const FAKE_SERVER = `
const args = process.argv.slice(2);
const { writeFileSync } = require('node:fs');
const flag = (name) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1]; };
const mark = (name) => { const file = flag(name); if (file) writeFileSync(file, ''); };
if (args[0] !== 'serve') { process.stderr.write('usage: moli serve'); process.exit(2); }
if (args.includes('--crash')) { process.stderr.write('moli could not initialize'); process.exit(1); }
if (args.includes('--ignore-term')) process.on('SIGTERM', () => {});
else process.on('SIGTERM', () => process.exit(0));
mark('--started');
let probes = 0;
setTimeout(() => {
  require('node:http').createServer((request, response) => {
    if (request.url !== '/json/version') { response.writeHead(404); response.end(); return; }
    if (++probes === 2) mark('--retried-discovery');
    response.setHeader('content-type', 'application/json');
    response.end(flag('--version-body') ?? JSON.stringify({
      'Moli-Version': '1.1.25-test',
      webSocketDebuggerUrl: 'ws://127.0.0.1:' + flag('--port') + '/devtools/browser/fake',
      args,
      marker: process.env.MOLI_TEST_MARKER,
    }));
  }).listen(Number(flag('--port')), flag('--host'));
}, Number(flag('--delay') ?? 0));
`;

/** A worker request with its logs available to the test. */
function browserRequest(overrides: Partial<BrowserRequest> = {}): BrowserRequest & { lines: string[] } {
  const lines: string[] = [];
  return {
    runId: 'moli-test', targetName: 'web', slot: 0, slots: 1,
    env: {}, signal: new AbortController().signal,
    log: (line) => lines.push(line), lines,
    ...overrides,
  };
}

const releaseContext: BrowserReleaseContext = {
  runId: 'moli-test', targetName: 'web', env: {},
  signal: new AbortController().signal, log: () => undefined,
};

/** Reads the discovery response, or returns undefined after the process exits. */
async function discovery(lease: BrowserLease): Promise<{ args: string[]; marker?: string } | undefined> {
  try {
    const response = await fetch(`${lease.cdpEndpoint}/json/version`);
    return await response.json() as { args: string[]; marker?: string };
  } catch {
    return undefined;
  }
}

type MoliFixture = {
  binary: string;
  directory: string;
  script: string;
  cleanup: Array<() => Promise<void>>;
  acquire: (provider: BrowserProvider, request?: BrowserRequest) => Promise<BrowserLease>;
  runningServers: (pattern?: string) => number;
};

const test = it.extend<{ fixture: MoliFixture }>({
  fixture: async ({}, use) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-moli-'));
    const script = path.join(directory, 'fake-moli.cjs');
    const binary = path.join(directory, 'moli');
    const cleanup: Array<() => Promise<void>> = [];

    try {
      writeFileSync(script, FAKE_SERVER);
      writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      chmodSync(binary, 0o755);
      await use({
        binary,
        directory,
        script,
        cleanup,
        async acquire(provider, request = browserRequest()) {
          const lease = await provider.acquire(request);
          cleanup.push(() => provider.release(lease, releaseContext));
          return lease;
        },
        runningServers(pattern = script) {
          try {
            return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim().split('\n').length;
          } catch (cause) {
            if (typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 1) return 0;
            throw cause;
          }
        },
      });
    } finally {
      try {
        await Promise.all(cleanup.map((close) => close()));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
});

// The fake executable uses a POSIX shell wrapper.
describe.skipIf(process.platform === 'win32')('moli()', () => {
  test.concurrent('starts a local browser with layout and resources, then stops it on release', async ({ expect, fixture: { acquire, binary } }) => {
    const provider = moli({ binary });
    const request = browserRequest({ env: { MOLI_TEST_MARKER: 'worker-environment' } });
    const lease = await acquire(provider, request);
    expect(lease.cdpEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(lease.id).toBe(lease.cdpEndpoint);
    expect(request.lines).toEqual([`moli 1.1.25-test at ${lease.cdpEndpoint}`]);
    expect(await discovery(lease)).toMatchObject({ args: ['serve', '--host', '127.0.0.1', '--port', new URL(lease.cdpEndpoint).port, '--layout', '--resource'], marker: 'worker-environment' });
    await provider.release(lease, releaseContext);
    expect(await discovery(lease)).toBeUndefined();
  });

  test.concurrent('opts out of layout and resources and forwards additional serve flags', async ({ expect, fixture: { acquire, binary } }) => {
    const lease = await acquire(moli({ binary, layout: false, loadResources: false, args: ['--log-level', 'warn'] }));
    expect((await discovery(lease))?.args.slice(5)).toEqual(['--log-level', 'warn']);
  });

  test.concurrent('starts a separate server for each worker slot', async ({ expect, fixture: { acquire, binary } }) => {
    const provider = moli({ binary });
    const [first, second] = await Promise.all([
      acquire(provider, browserRequest({ slot: 0, slots: 2 })),
      acquire(provider, browserRequest({ slot: 1, slots: 2 })),
    ]);
    expect(first.cdpEndpoint).not.toBe(second.cdpEndpoint);
    await provider.release(first, releaseContext);
    expect(await discovery(first)).toBeUndefined();
    expect(await discovery(second)).toBeDefined();
  });

  test.concurrent('uses MOLI_PATH from the run environment and lets binary override it', async ({ expect, fixture: { acquire, binary, directory } }) => {
    const request = browserRequest({ env: { MOLI_PATH: ` ${binary} ` } });
    expect(await discovery(await acquire(moli(), request))).toBeDefined();
    const explicit = await acquire(moli({ binary }), browserRequest({ env: { MOLI_PATH: path.join(directory, 'missing') } }));
    expect(await discovery(explicit)).toBeDefined();
  });

  test.concurrent('finds an executable on PATH, skipping a directory and a non-executable file', async ({ expect, fixture: { acquire, directory } }) => {
    const shadow = path.join(directory, 'shadow');
    const locked = path.join(directory, 'locked');
    mkdirSync(path.join(shadow, 'moli'), { recursive: true });
    mkdirSync(locked);
    writeFileSync(path.join(locked, 'moli'), 'not executable');
    const lease = await acquire(moli(), browserRequest({ env: { PATH: [shadow, locked, directory].join(path.delimiter), MOLI_PATH: ' ' } }));
    expect(await discovery(lease)).toBeDefined();
  });

  test.concurrent('falls back to ~/.local/bin and names the install guide when no binary exists', async ({ expect, fixture: { acquire, binary, directory } }) => {
    const home = path.join(directory, 'home');
    mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    copyFileSync(binary, path.join(home, '.local', 'bin', 'moli'));
    expect(await discovery(await acquire(moli(), browserRequest({ env: { HOME: home } })))).toBeDefined();
    await expect(acquire(moli(), browserRequest({ env: { HOME: path.join(directory, 'missing-home') } }))).rejects.toThrow(/install it \(https:\/\/github.com\/lexmount\/moli#direct-installation\) or set MOLI_PATH/);
  });

  test.concurrent('accepts CDP discovery without a Moli version', async ({ expect, fixture: { acquire, binary } }) => {
    const request = browserRequest();
    const lease = await acquire(moli({ binary, args: ['--version-body', JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/fake' })] }), request);
    expect(request.lines).toEqual([`moli unknown at ${lease.cdpEndpoint}`]);
  });

  test.concurrent('requires a WebSocket endpoint in CDP discovery', async ({ expect, fixture: { acquire, binary, directory, runningServers } }) => {
    const retried = path.join(directory, 'retried-discovery');
    const controller = new AbortController();
    const provider = moli({ binary, args: ['--version-body', '{}', '--retried-discovery', retried] });
    const pending = acquire(provider, browserRequest({ signal: controller.signal }));
    try {
      await Promise.race([expect.poll(() => existsSync(retried), { timeout: 5_000 }).toBe(true), pending]);
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled before the Moli CDP server answered/);
      expect(runningServers()).toBe(0);
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
    }
  });

  test.concurrent('reports the stderr of a process that exits before discovery is ready', async ({ expect, fixture: { acquire, binary, runningServers } }) => {
    await expect(acquire(moli({ binary, args: ['--crash'] }))).rejects.toThrow(/exited with code 1 before its CDP server answered:\nmoli could not initialize/);
    expect(runningServers()).toBe(0);
  });

  test.concurrent('reports a missing executable without leaking the startup poll', async ({ expect, fixture: { acquire, directory } }) => {
    await expect(acquire(moli({ binary: path.join(directory, 'missing') }))).rejects.toThrow(/could not start .*missing/);
  });

  test.concurrent('starts no process for an already cancelled acquisition', async ({ expect, fixture: { acquire, binary, runningServers } }) => {
    const controller = new AbortController();
    controller.abort();
    await expect(acquire(moli({ binary }), browserRequest({ signal: controller.signal }))).rejects.toThrow(/cancelled/);
    expect(runningServers()).toBe(0);
  });

  test.concurrent('stops a process when cancellation arrives during startup', async ({ expect, fixture: { acquire, binary, directory, runningServers } }) => {
    const started = path.join(directory, 'started');
    const controller = new AbortController();
    const provider = moli({ binary, args: ['--delay', '60000', '--started', started] });
    const pending = acquire(provider, browserRequest({ signal: controller.signal }));
    try {
      await Promise.race([expect.poll(() => existsSync(started), { timeout: 5_000 }).toBe(true), pending]);
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled before the Moli CDP server answered/);
      expect(runningServers()).toBe(0);
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
    }
  });

  test.concurrent('ends a server that never answers within the startup timeout', async ({ expect, fixture: { acquire, binary, runningServers } }) => {
    await expect(acquire(moli({ binary, args: ['--delay', '60000'] }))).rejects.toThrow(/within 10000ms/);
    expect(runningServers()).toBe(0);
  }, 20_000);

  test.concurrent.for(['on SIGTERM', 'before release'])('stops descendants when the wrapper exits %s', async (when, { expect, fixture: { acquire, directory, runningServers, cleanup, script } }) => {
    const wrapper = path.join(directory, `wrapper-${when.replaceAll(' ', '-')}.cjs`);
    const wrapperBinary = `${wrapper}.sh`;
    const pidFile = `${wrapper}.pid`;
    writeFileSync(wrapper, `
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
require('node:child_process').spawn(process.execPath, [${JSON.stringify(script)}, ...process.argv.slice(2), '--ignore-term'], { stdio: 'ignore' });
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
    writeFileSync(wrapperBinary, `#!/bin/sh\nexec "${process.execPath}" "${wrapper}" "$@"\n`, { mode: 0o755 });
    cleanup.push(async () => {
      if (!existsSync(pidFile) || (runningServers() === 0 && runningServers(wrapper) === 0)) return;
      try {
        process.kill(-Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch (cause) {
        if (!(typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ESRCH')) throw cause;
      }
      await expect.poll(() => runningServers()).toBe(0);
    });
    const provider = moli({ binary: wrapperBinary });
    const lease = await acquire(provider);
    if (when === 'before release') {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM');
      await expect.poll(() => runningServers(wrapper)).toBe(0);
    }
    expect(await discovery(lease)).toBeDefined();
    await provider.release(lease, releaseContext);
    await expect.poll(() => discovery(lease)).toBeUndefined();
    expect(runningServers()).toBe(0);
  });

  test.concurrent('kills a server that ignores SIGTERM', async ({ expect, fixture: { acquire, binary, runningServers } }) => {
    const provider = moli({ binary, args: ['--ignore-term'] });
    const lease = await acquire(provider);
    await provider.release(lease, releaseContext);
    expect(await discovery(lease)).toBeUndefined();
    expect(runningServers()).toBe(0);
  });
});
