import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { argentCloud, pickSimulator, reverseFailure, type Simulator } from '../../src/cloud.ts';

const ios = (version: string) => `com.apple.CoreSimulator.SimRuntime.iOS-${version}`;
const device = (name: string, state: string, runtime: string): Simulator => ({ udid: `${name}-${runtime}`, name, state, runtime });

describe('pickSimulator', () => {
  const available = [
    device('iPad Air 11-inch (M3)', 'Booted', ios('26-5')),
    device('iPhone SE (3rd generation)', 'Shutdown', ios('26-5')),
    device('iPhone 17 Pro', 'Shutdown', ios('26-5')),
    device('iPhone 17 Pro', 'Shutdown', ios('26-10')),
  ];

  it('takes a booted iPhone over a shut-down one, and never a booted iPad', () => {
    const booted = [...available, device('iPhone 17 Pro (Slimmed)', 'Booted', ios('26-5'))];
    expect(pickSimulator(booted, undefined)?.name).toBe('iPhone 17 Pro (Slimmed)');
  });

  it('compares runtimes numerically, so iOS 26.10 is newer than 26.5', () => {
    expect(pickSimulator(available, 'iPhone 17 Pro')?.runtime).toBe(ios('26-10'));
  });

  it('takes an iPhone of a general runtime over a booted one of a runtime made for a single device', () => {
    const machine = [
      device('iPhone Duo', 'Booted', ios('27-2-iPhone19-4')),
      device('iPhone 18 Pro', 'Shutdown', ios('27-2')),
    ];
    expect(pickSimulator(machine, undefined)?.name).toBe('iPhone 18 Pro');
    expect(pickSimulator(machine.slice(0, 1), undefined)?.name).toBe('iPhone Duo');
    expect(pickSimulator(machine, 'iPhone Duo')?.name).toBe('iPhone Duo');
  });

  it('finds nothing for a name the machine does not have', () => {
    expect(pickSimulator(available, 'iPhone 99')).toBeUndefined();
  });
});

describe('reverseFailure', () => {
  it('retries the port forwarder\'s gateway timeout, and takes a tunnel a late success opened as done', () => {
    expect(reverseFailure('argent-cloud reverse failed: error: port forwarder: POST /rules answered HTTP 504 Gateway Timeout')).toBe('retry');
    expect(reverseFailure('argent-cloud reverse failed: error: tunnel already active for ABC port 8081')).toBe('done');
    expect(reverseFailure('argent-cloud reverse failed: error: not logged in')).toBe('fatal');
  });
});

describe('argentCloud', () => {
  it('names the cause when argent-cloud cannot be started', async () => {
    await expect(argentCloud({ bin: '/nonexistent/argent-cloud', env: {} }, ['login'])).rejects.toThrow(/argent-cloud login failed: .*ENOENT/);
  });

  /** A client that takes 500 ms to exit on SIGTERM, and notes when it has. */
  async function slowClient(): Promise<{ bin: string; ready: string; done: string }> {
    const root = await mkdtemp(path.join(tmpdir(), 'argent-cloud-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, 'argent-cloud');
    const ready = path.join(root, 'ready');
    const done = path.join(root, 'done');
    await writeFile(bin, `#!/bin/sh\ntrap 'sleep 0.5; touch ${JSON.stringify(done)}; exit 1' TERM\ntouch ${JSON.stringify(ready)}\nwhile :; do sleep 0.1; done\n`);
    await chmod(bin, 0o755);
    return { bin, ready, done };
  }

  it('settles a stopped call only once argent-cloud has exited', async () => {
    const { bin, ready, done } = await slowClient();
    const controller = new AbortController();
    const call = argentCloud({ bin, env: { PATH: process.env['PATH'] } }, ['keepalive'], controller.signal);
    try {
      await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
    } finally {
      controller.abort(new Error('released'));
      await Promise.allSettled([call]);
    }
    await expect(call).rejects.toThrow('released');
    expect(existsSync(done)).toBe(true);
  });

  it('stops a client that prints without end and ignores SIGTERM, keeping no more than the output limit', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'argent-cloud-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, 'argent-cloud');
    await writeFile(bin, `#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nprocess.stderr.write('cut short');\nconst chunk = Buffer.alloc(1 << 20, 120);\nconst write = () => process.stdout.write(chunk, write);\nwrite();\n`);
    await chmod(bin, 0o755);
    const before = process.memoryUsage().arrayBuffers;
    await expect(argentCloud({ bin, env: { PATH: process.env['PATH'] } }, ['list'])).rejects.toThrow(/printed more than 64 MiB/);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(256 * 1024 * 1024);
  }, 30_000);

  it('names a timeout, and settles only once argent-cloud has exited', async () => {
    const { bin, ready, done } = await slowClient();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const call = argentCloud({ bin, env: { PATH: process.env['PATH'] } }, ['login'], undefined, 300);
    let settled = false;
    void call.then(() => { settled = true; }, () => { settled = true; });
    try {
      // expect.poll advances fake timers while it waits, which would time the call out before the client traps TERM.
      // Date is not faked, so the deadline runs on real time.
      const deadline = Date.now() + 5_000;
      while (!existsSync(ready)) {
        if (settled) {
          throw new Error('argent-cloud exited before it trapped TERM');
        }

        if (Date.now() > deadline) {
          throw new Error('argent-cloud did not trap TERM within 5 s');
        }

        await sleep(10);
      }
    } finally {
      vi.advanceTimersByTime(300);
      // The stop scheduled its SIGKILL on the fake clock, which nothing else advances: a client
      // still running after 5 s of real time gets it here, so one that ignores SIGTERM cannot hang the test.
      await Promise.race([Promise.allSettled([call]), sleep(5_000)]);
      vi.advanceTimersByTime(5_000);
      vi.useRealTimers();
      await Promise.allSettled([call]);
    }
    await expect(call).rejects.toThrow(/argent-cloud login failed: timed out after 0.3 s/);
    expect(existsSync(done)).toBe(true);
  });
});
