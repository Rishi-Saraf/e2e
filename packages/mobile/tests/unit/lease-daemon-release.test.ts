/** Lease release through the installed agent-device and a loopback WebDriver server. */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { agentDeviceLeases, agentDevicePlugin } from '../../src/lease/index.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'lease-daemon-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForDaemonExit(pid: number, timeoutMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

async function withMockWebDriver(
  onDelete: (reply: (status: number, body: unknown) => void) => void,
  run: (endpoint: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'POST' && req.url?.endsWith('/session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: { sessionId: 'wd-short-1', capabilities: {} } }));
      return;
    }
    if (req.method === 'DELETE' && req.url?.includes('/session/')) {
      onDelete((status, body) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}/wd/hub`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withRealMockLease(
  runId: string,
  onDelete: (reply: (status: number, body: unknown) => void) => void,
  fn: (ctx: {
    leases: ReturnType<typeof agentDeviceLeases>;
    lease: Awaited<ReturnType<ReturnType<typeof agentDeviceLeases>['acquire']>>;
    env: NodeJS.ProcessEnv;
    pid: number;
  }) => Promise<void>,
): Promise<void> {
  let pid: number | undefined;
  let leaseDir: string | undefined;
  const leases = agentDeviceLeases({ provider: 'browserstack', label: 'BrowserStack' });
  try {
    await withMockWebDriver(onDelete, async (endpoint) => {
      const env = { ...process.env, BROWSERSTACK_USERNAME: 'u', BROWSERSTACK_ACCESS_KEY: 'k', BROWSERSTACK_WEBDRIVER_ENDPOINT: endpoint, BROWSERSTACK_SESSION_DETAILS_ENDPOINT: endpoint };
      const lease = await leases.acquire({
        platform: 'android',
        runId,
        targetName: 'android',
        slot: 0,
        slots: 1,
        agentDeviceVersion: '0.21.38',
        projectRoot: dir,
        env,
        signal: AbortSignal.timeout(20_000),
        log: () => undefined,
      }, {
        env: {},
        selectors: { device: 'Pixel 9', providerOsVersion: '15.0', providerApp: 'bs://app' },
        summary: 'Pixel 9, android 15.0',
        prepareHome: agentDevicePlugin(import.meta.resolve('@agent-device/browserstack')).prepareHome,
      });
      const stateDir = lease.client!['stateDir'] as string;
      leaseDir = path.dirname(stateDir);
      pid = (JSON.parse(readFileSync(path.join(stateDir, 'daemon.json'), 'utf8')) as { pid: number }).pid;
      expect(isPidAlive(pid)).toBe(true);
      await fn({ leases, lease, env, pid });
    });
  } finally {
    if (pid !== undefined && isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    if (leaseDir !== undefined) rmSync(leaseDir, { recursive: true, force: true });
  }
}

it.concurrent('stops the real daemon process within a 5 s budget when DELETE takes 1.5 s (passing on POSIX, unconfirmed-stop on Windows)', async () => {
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    await withRealMockLease(
      'short-ok',
      (reply) => {
        const timer = setTimeout(() => reply(200, { value: null }), 1_500);
        timer.unref?.();
        timers.push(timer);
      },
      async ({ leases, lease, env, pid }) => {
        const releasePromise = leases.release(lease, { runId: 'short-ok', targetName: 'android', env, signal: AbortSignal.timeout(5_000), timeoutMs: 5_000, log: () => undefined });
        if (process.platform === 'win32') {
          // Budgets below STOP_RESERVE_MS + MIN_RELEASE_RPC_MS (20 s) skip the RPC and fall back to daemon stop, whose Win32 SIGTERM leaves no shutdown report in agent-device@0.21.38.
          await expect(releasePromise).rejects.toThrow('could not confirm its BrowserStack sessions ended');
        } else {
          await expect(releasePromise).resolves.toBeUndefined();
        }
        expect(await waitForDaemonExit(pid)).toBe(true);
      },
    );
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
});

it.concurrent('releases a slow 4 s DELETE 200 via RPC under a 30 s budget and stops the real daemon cleanly', async () => {
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    await withRealMockLease(
      'rpc-30s-ok',
      (reply) => {
        const timer = setTimeout(() => reply(200, { value: null }), 4_000);
        timer.unref?.();
        timers.push(timer);
      },
      async ({ leases, lease, env, pid }) => {
        await expect(leases.release(lease, { runId: 'rpc-30s-ok', targetName: 'android', env, signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, log: () => undefined })).resolves.toBeUndefined();
        expect(await waitForDaemonExit(pid)).toBe(true);
      },
    );
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}, 40_000);

it.concurrent('caps the RPC after 12 s and stops the real daemon process under a 30 s budget when DELETE /session hangs', async () => {
  await withRealMockLease(
    'hung-30s',
    () => {
      // Intentionally never respond so the 12 s RPC cap fires and daemon stop still has STOP_RESERVE_MS to shut down cleanly.
    },
    async ({ leases, lease, env, pid }) => {
      await expect(leases.release(lease, { runId: 'hung-30s', targetName: 'android', env, signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, log: () => undefined })).rejects.toThrow('Timed out after 12000 ms waiting for lease RPC release');
      expect(await waitForDaemonExit(pid)).toBe(true);
    },
  );
}, 40_000);

it.concurrent('fails release and stops the real daemon when DELETE /session returns HTTP 500', async () => {
  await withRealMockLease(
    'rpc-500',
    (reply) => reply(500, { value: { error: 'unknown error', message: 'provider failed' } }),
    async ({ leases, lease, env, pid }) => {
      await expect(leases.release(lease, { runId: 'rpc-500', targetName: 'android', env, signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, log: () => undefined })).rejects.toThrow('WEBDRIVER_SESSION_DELETE_FAILED');
      expect(await waitForDaemonExit(pid)).toBe(true);
    },
  );
});
