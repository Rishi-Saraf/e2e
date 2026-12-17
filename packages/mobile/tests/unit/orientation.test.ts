/** Android sensor-driven `context.setOrientation` handling: `wm fixed-to-user-rotation` toggle, restore, and error enrichment. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import type { DeviceOrientation } from '../../src/device.ts';
import { resolveAdbBinary, type AdbShellRunner, type FixedToUserRotationMode } from '../../src/orientation.ts';
import { cleanup, harness, openHandle, operation, recordedExtensions } from '../helpers/harness.ts';

const SERIAL = 'emulator-5554';

const BOOTED_ANDROID = {
  platform: 'android',
  id: SERIAL,
  device: 'Pixel 9',
  booted: true,
};

function dumpsysDisplays(lastOrientation: number, fixedToUserRotation?: boolean): string {
  return [
    'WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)',
    '  Display: mDisplayId=0 (organized)',
    '    DisplayRotation',
    `      mLastOrientation=${lastOrientation}`,
    ...(fixedToUserRotation === undefined ? [] : [`      mFixedToUserRotation=${String(fixedToUserRotation)}`]),
  ].join('\n');
}

function didNotTakeEffectError(orientation: DeviceOrientation): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `orientation ${orientation} did not take effect: the display still reports rotation 0 after 15000ms`,
    { hint: 'The foreground app may pin its orientation, or the device may ignore user_rotation.' },
  );
}

interface AdbCall {
  readonly serial: string;
  readonly args: readonly string[];
}

function scriptedAdb(handler: (serial: string, args: readonly string[], signal: AbortSignal) => string | Promise<string>): {
  readonly calls: AdbCall[];
  readonly runner: AdbShellRunner;
} {
  const calls: AdbCall[] = [];
  const runner: AdbShellRunner = async (serial, args, signal) => {
    calls.push({ serial, args: [...args] });
    return handler(serial, args, signal);
  };
  return { calls, runner };
}

describe('Android sensor-driven setOrientation', () => {
  const { contextFor } = recordedExtensions();
  const originalDaemonUrl = process.env['AGENT_DEVICE_DAEMON_BASE_URL'];

  beforeEach(() => {
    delete process.env['AGENT_DEVICE_DAEMON_BASE_URL'];
  });

  afterEach(() => {
    if (originalDaemonUrl === undefined) delete process.env['AGENT_DEVICE_DAEMON_BASE_URL'];
    else process.env['AGENT_DEVICE_DAEMON_BASE_URL'] = originalDaemonUrl;
  });

  it.each<[string, number, DeviceOrientation, FixedToUserRotationMode]>([
    ['fullSensor (landscape-left)', 10, 'landscape-left', 'default'],
    ['fullSensor (portrait-upside-down)', 10, 'portrait-upside-down', 'disabled'],
    ['sensor (landscape-right)', 4, 'landscape-right', 'enabled_if_no_auto_rotation'],
    ['sensor (portrait)', 4, 'portrait', 'default'],
    ['sensorLandscape (landscape-left)', 6, 'landscape-left', 'default'],
    ['sensorLandscape (landscape-right)', 6, 'landscape-right', 'default'],
    ['sensorPortrait (portrait)', 7, 'portrait', 'default'],
    ['sensorPortrait (portrait-upside-down)', 7, 'portrait-upside-down', 'default'],
  ])('enables wm fixed-to-user-rotation before orientation for %s and restores %s on close', async (_label, lastOrientation, orientation, priorMode) => {
    const timeline: string[] = [];
    let fixed = false;
    const adb = scriptedAdb((_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      // Android 12-16 DisplayContent.getOrientation() reports mLastOrientation=-1 while fixed-to-user-rotation is active.
      if (args[0] === 'dumpsys') return dumpsysDisplays(fixed ? -1 : lastOrientation, fixed);
      if (args.length === 2 && args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') return `${fixed ? 'enabled' : priorMode}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', () => {
      timeline.push('client:command.orientation');
      return {};
    });
    await openHandle(h);

    await contextFor(h).setOrientation(orientation);
    expect(timeline).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation',
      'adb:wm fixed-to-user-rotation enabled',
      'client:command.orientation',
    ]);
    expect(adb.calls.every((call) => call.serial === SERIAL)).toBe(true);

    // Second qualifying orientation call in the same handle restores to unmask mLastOrientation=-1, re-probes, and re-enables.
    const secondOrientation: DeviceOrientation = lastOrientation === 6 ? 'landscape-right' : 'portrait';
    await contextFor(h).setOrientation(secondOrientation);
    expect(timeline).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation',
      'adb:wm fixed-to-user-rotation enabled',
      'client:command.orientation',
      'adb:dumpsys window displays',
      `adb:wm fixed-to-user-rotation ${priorMode}`,
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation',
      'adb:wm fixed-to-user-rotation enabled',
      'client:command.orientation',
    ]);

    // Closing the handle restores the prior mode once.
    await h.handle.dispose(cleanup());
    expect(timeline.at(-1)).toBe(`adb:wm fixed-to-user-rotation ${priorMode}`);

    // A later handle that does not rotate makes no adb calls.
    const callsAfterClose = adb.calls.length;
    await h.open();
    await h.handle.dispose(cleanup());
    expect(adb.calls).toHaveLength(callsAfterClose);
  });

  it.each<[string, number, DeviceOrientation]>([
    ['sensorLandscape with portrait', 6, 'portrait'],
    ['sensorLandscape with portrait-upside-down', 6, 'portrait-upside-down'],
    ['sensorPortrait with landscape-left', 7, 'landscape-left'],
    ['sensorPortrait with landscape-right', 7, 'landscape-right'],
    ['unspecified (-1)', -1, 'landscape-left'],
    ['landscape-locked (0)', 0, 'portrait'],
    ['portrait-locked (1)', 1, 'landscape-left'],
    ['nosensor (5)', 5, 'landscape-left'],
  ])('does not override wm fixed-to-user-rotation for %s', async (_label, lastOrientation, orientation) => {
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(lastOrientation, false);
      throw new Error(`unexpected wm call: ${args.join(' ')}`);
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation(orientation);
    await h.handle.dispose(cleanup());
    expect(adb.calls).toEqual([{ serial: SERIAL, args: ['dumpsys', 'window', 'displays'] }]);
  });

  it('does not toggle or restore when fixed-to-user-rotation is already active', async () => {
    for (const scenario of ['dumpsys-true', 'wm-enabled'] as const) {
      const adb = scriptedAdb((_serial, args) => {
        if (args[0] === 'dumpsys') return dumpsysDisplays(10, scenario === 'dumpsys-true');
        if (args.length === 2 && args[0] === 'wm') return 'enabled\n';
        throw new Error(`unexpected adb call: ${args.join(' ')}`);
      });
      const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
      h.fake.respond('devices.boot', () => BOOTED_ANDROID);
      await openHandle(h);

      await contextFor(h).setOrientation('landscape-left');
      await h.handle.dispose(cleanup());
      const expectedArgs = scenario === 'dumpsys-true'
        ? [['dumpsys', 'window', 'displays']]
        : [['dumpsys', 'window', 'displays'], ['wm', 'fixed-to-user-rotation']];
      expect(adb.calls.map((call) => call.args)).toEqual(expectedArgs);
    }
  });

  it('retries a failed restore on the next open() and does not restore again once it succeeds', async () => {
    let failFirstRestore = true;
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      if (args.length === 2 && args[0] === 'wm') return 'default\n';
      if (args[2] === 'default' && failFirstRestore) {
        failFirstRestore = false;
        throw new Error('adb transport offline');
      }
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    // Best-effort close: does not reject when restore fails, keeps mode to retry.
    await h.handle.dispose(cleanup());
    expect(adb.calls.map((call) => call.args)).toEqual([
      ['dumpsys', 'window', 'displays'],
      ['wm', 'fixed-to-user-rotation'],
      ['wm', 'fixed-to-user-rotation', 'enabled'],
      ['wm', 'fixed-to-user-rotation', 'default'],
    ]);

    // Next open() retries restoring the prior mode before the next test runs.
    await h.open();
    expect(adb.calls.map((call) => call.args)).toEqual([
      ['dumpsys', 'window', 'displays'],
      ['wm', 'fixed-to-user-rotation'],
      ['wm', 'fixed-to-user-rotation', 'enabled'],
      ['wm', 'fixed-to-user-rotation', 'default'],
      ['wm', 'fixed-to-user-rotation', 'default'],
    ]);

    // Closing the second handle does not restore again.
    await h.handle.dispose(cleanup());
    expect(adb.calls).toHaveLength(5);
  });

  it('restores wm fixed-to-user-rotation on worker dispose() when close() was skipped or failed', async () => {
    let failRestore = true;
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      if (args.length === 2 && args[0] === 'wm') return 'disabled\n';
      if (args[2] === 'disabled' && failRestore) {
        failRestore = false;
        throw new Error('transient adb error');
      }
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    await h.handle.dispose(cleanup());
    await h.worker.dispose({ ...cleanup(), timeoutMs: 5_000 });

    const restoreCalls = adb.calls.filter((call) => call.args[0] === 'wm' && call.args[2] === 'disabled');
    expect(restoreCalls).toHaveLength(2);
    // Worker dispose restored before closing the agent-device session.
    expect(h.fake.methods().at(-1)).toBe('sessions.close');
  });

  it('enriches did-not-take-effect error with detected sensor orientation when wm fixed-to-user-rotation is unsupported', async () => {
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      return "Error: unknown command 'fixed-to-user-rotation'\n";
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    const originalError = didNotTakeEffectError('landscape-left');
    h.fake.respond('command.orientation', () => {
      throw originalError;
    });
    await openHandle(h);

    const failure = await contextFor(h).setOrientation('landscape-left').catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      cause: originalError,
      message: expect.stringContaining('did not take effect'),
    });
    expect((failure as Error).message).toContain('screenOrientation="fullSensor"');
    expect((failure as Error).message).toContain('wm fixed-to-user-rotation enabled');
    // Original hint is preserved.
    expect((failure as Error).message).toContain('The foreground app may pin its orientation');
  });

  it('falls through cleanly to client.command.orientation when adb is missing or dumpsys fails', async () => {
    const adb = scriptedAdb(() => {
      const error = Object.assign(new Error('spawn adb ENOENT'), { code: 'ENOENT' });
      throw error;
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await expect(contextFor(h).setOrientation('landscape-left')).resolves.toBeUndefined();
    expect(h.fake.lastArgs('command.orientation')).toEqual({
      platform: 'android',
      serial: SERIAL,
      orientation: 'landscape-left',
    });
    await h.handle.dispose(cleanup());
    expect(adb.calls).toHaveLength(1);
  });

  it('skips local adb on leased Android devices and enriches did-not-take-effect errors', async () => {
    const adb = scriptedAdb(() => {
      throw new Error('local adb must not run for leased devices');
    });
    const h = harness({ platform: 'android', bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    const originalError = didNotTakeEffectError('landscape-left');
    h.fake.respond('command.orientation', () => {
      throw originalError;
    });
    await openHandle(h, {
      resource: {
        binding: { deviceId: SERIAL, leaseId: 'lease-1', daemon: { baseUrl: 'https://daemon.example' } },
        session: 'leased-session',
        runId: 'run-1',
        targetName: 'android',
      },
    });

    const failure = await contextFor(h).setOrientation('landscape-left').catch((error: unknown) => error);
    expect(adb.calls).toHaveLength(0);
    expect(failure).toMatchObject({
      code: 'ENGINE_FAILURE',
      cause: originalError,
      message: expect.stringContaining('remote or leased Android device'),
    });
    expect((failure as Error).message).toContain('fullSensor');
  });

  it('skips local adb when AGENT_DEVICE_DAEMON_BASE_URL points to a remote daemon', async () => {
    process.env['AGENT_DEVICE_DAEMON_BASE_URL'] = 'https://remote-daemon.example';
    const adb = scriptedAdb(() => {
      throw new Error('local adb must not run for remote daemons');
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    const originalError = didNotTakeEffectError('landscape-left');
    h.fake.respond('command.orientation', () => {
      throw originalError;
    });
    await openHandle(h);

    const failure = await contextFor(h).setOrientation('landscape-left').catch((error: unknown) => error);
    expect(adb.calls).toHaveLength(0);
    expect(failure).toMatchObject({
      code: 'ENGINE_FAILURE',
      cause: originalError,
      message: expect.stringContaining('remote or leased Android device'),
    });
  });

  it('leaves iOS completely unaffected and never calls adb', async () => {
    const adb = vi.fn<AdbShellRunner>(() => Promise.resolve(''));
    const h = harness({ platform: 'ios', device: 'iPhone 17 Pro', adbShell: adb });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', id: 'UDID-1', device: 'iPhone 17 Pro', booted: true }));
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    expect(adb).not.toHaveBeenCalled();

    const originalError = didNotTakeEffectError('landscape-right');
    h.fake.respond('command.orientation', () => {
      throw originalError;
    });
    const failure = await contextFor(h).setOrientation('landscape-right').catch((error: unknown) => error);
    expect(adb).not.toHaveBeenCalled();
    expect((failure as Error).message).not.toContain('wm fixed-to-user-rotation');
    expect((failure as Error).message).not.toContain('screenOrientation');
  });

  it('does not enrich unrelated Android orientation errors', async () => {
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      return "Error: unknown command 'fixed-to-user-rotation'\n";
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'orientation is not supported on this device');
    });
    await openHandle(h);

    const failure = await contextFor(h).setOrientation('landscape-left').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect((failure as Error).message).not.toContain('wm fixed-to-user-rotation');
  });

  it('restores wm fixed-to-user-rotation mid-handle when rotating to an ineligible orientation or activity', async () => {
    let currentOrientation = 6;
    let fixed = false;
    const timeline: string[] = [];
    const adb = scriptedAdb((_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      if (args[0] === 'dumpsys') return dumpsysDisplays(fixed ? -1 : currentOrientation, fixed);
      if (args.length === 2 && args[0] === 'wm') return `${fixed ? 'enabled' : 'default'}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', () => {
      timeline.push('client:command.orientation');
      return {};
    });
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    // Requesting portrait on a sensorLandscape (6) activity restores to unmask mLastOrientation=-1, re-probes (seeing 6), and keeps prior mode restored.
    await contextFor(h).setOrientation('portrait');
    expect(timeline).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation',
      'adb:wm fixed-to-user-rotation enabled',
      'client:command.orientation',
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation default',
      'adb:dumpsys window displays',
      'client:command.orientation',
    ]);

    // Returning to fullSensor re-enables and restores on handle close.
    currentOrientation = 10;
    await contextFor(h).setOrientation('landscape-left');
    await h.handle.dispose(cleanup());
    expect(timeline.slice(8)).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation',
      'adb:wm fixed-to-user-rotation enabled',
      'client:command.orientation',
      'adb:wm fixed-to-user-rotation default',
    ]);
  });

  it('reports a failed final wm fixed-to-user-rotation restore on worker dispose() after closing the session', async () => {
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      if (args.length === 2 && args[0] === 'wm') return 'default\n';
      if (args[2] === 'default') throw new Error('adb disconnected');
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    // Handle close stays best-effort and keeps the pending restore.
    await expect(h.handle.dispose(cleanup())).resolves.toBeUndefined();
    // Final worker dispose closes the session and surfaces the restore failure.
    await expect(h.worker.dispose({ ...cleanup(), timeoutMs: 5_000 })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('failed to restore Android wm fixed-to-user-rotation to default: adb disconnected'),
    });
    expect(h.fake.methods()).toContain('sessions.close');
  });

  it('resolves adb from ANDROID_SDK_ROOT or ANDROID_HOME before falling back to PATH', () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'e2e-adb-resolve-'));
    try {
      const sdkRoot = path.join(tempRoot, 'sdk-root');
      const androidHome = path.join(tempRoot, 'android-home');
      mkdirSync(path.join(sdkRoot, 'platform-tools'), { recursive: true });
      mkdirSync(path.join(androidHome, 'platform-tools'), { recursive: true });
      const binary = process.platform === 'win32' ? 'adb.exe' : 'adb';
      const sdkAdb = path.join(sdkRoot, 'platform-tools', binary);
      const homeAdb = path.join(androidHome, 'platform-tools', binary);
      writeFileSync(sdkAdb, '');
      writeFileSync(homeAdb, '');

      expect(resolveAdbBinary({ ANDROID_SDK_ROOT: sdkRoot, ANDROID_HOME: androidHome })).toBe(sdkAdb);
      expect(resolveAdbBinary({ ANDROID_SDK_ROOT: path.join(tempRoot, 'missing'), ANDROID_HOME: androidHome })).toBe(homeAdb);
      expect(resolveAdbBinary({ ANDROID_SDK_ROOT: path.join(tempRoot, 'missing'), ANDROID_HOME: '' })).toBe('adb');
      expect(resolveAdbBinary({})).toBe('adb');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fails before sending orientation if restoring wm fixed-to-user-rotation fails for an ineligible activity', async () => {
    let currentOrientation = 10;
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(currentOrientation, false);
      if (args.length === 2 && args[0] === 'wm') return 'default\n';
      if (args[2] === 'default') throw new Error('adb disconnected');
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    const callsBefore = h.fake.calls.filter((call) => call.method === 'command.orientation').length;

    // Activity switches to portrait-locked (1); restoring the prior mode fails so orientation must not be sent.
    currentOrientation = 1;
    await expect(contextFor(h).setOrientation('landscape-right')).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('failed to restore Android wm fixed-to-user-rotation to default: adb disconnected'),
    });
    expect(h.fake.calls.filter((call) => call.method === 'command.orientation')).toHaveLength(callsBefore);
  });

  it('serializes concurrent orientation calls so a concurrent restore cannot leave managed state stale', async () => {
    let fixed = false;
    let releaseFirstDump: (() => void) | undefined;
    let dumpsysCount = 0;
    const timeline: string[] = [];
    const adb = scriptedAdb(async (_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      if (args[0] === 'dumpsys') {
        dumpsysCount += 1;
        // Hold the second dumpsys (started by the concurrent landscape call) until the portrait call is queued behind it.
        if (dumpsysCount === 2) {
          await new Promise<void>((resolve) => {
            releaseFirstDump = resolve;
          });
        }
        return dumpsysDisplays(fixed ? -1 : 6, fixed);
      }
      if (args.length === 2 && args[0] === 'wm') return fixed ? 'enabled\n' : 'default\n';
      if (args[2] === 'enabled') fixed = true;
      if (args[2] === 'default') fixed = false;
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', (params) => {
      timeline.push(`client:${(params as { orientation: string }).orientation}:fixed=${fixed}`);
      return {};
    });
    await openHandle(h);

    // Enable fixed-to-user-rotation for sensorLandscape.
    await contextFor(h).setOrientation('landscape-left');
    expect(fixed).toBe(true);

    // Start a landscape call (which pauses in dumpsys) and concurrently start a portrait call (which restores) and another landscape call.
    const first = contextFor(h).setOrientation('landscape-right');
    await vi.waitFor(() => expect(releaseFirstDump).toBeDefined());
    const second = contextFor(h).setOrientation('portrait');
    const third = contextFor(h).setOrientation('landscape-left');
    releaseFirstDump!();
    await Promise.all([first, second, third]);

    // First landscape ran with fixed=true, portrait restored fixed=false before sending, and third landscape re-enabled fixed=true before sending.
    expect(timeline.filter((entry) => entry.startsWith('client:'))).toEqual([
      'client:landscape-left:fixed=true',
      'client:landscape-right:fixed=true',
      'client:portrait:fixed=false',
      'client:landscape-left:fixed=true',
    ]);
  });

  it('restores wm fixed-to-user-rotation when dumpsys fails while the override is managed', async () => {
    let failDumpsys = false;
    let fixed = false;
    const timeline: string[] = [];
    const adb = scriptedAdb((_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      if (args[0] === 'dumpsys') {
        if (failDumpsys) throw new Error('dumpsys timed out');
        return dumpsysDisplays(fixed ? -1 : 10, fixed);
      }
      if (args.length === 2 && args[0] === 'wm') return `${fixed ? 'enabled' : 'default'}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', () => {
      timeline.push(`client:fixed=${fixed}`);
      return {};
    });
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    expect(fixed).toBe(true);

    // If dumpsys fails on a subsequent call, restore the prior mode before sending orientation.
    failDumpsys = true;
    await contextFor(h).setOrientation('portrait');
    expect(fixed).toBe(false);
    expect(timeline.slice(4)).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation default',
      'client:fixed=false',
    ]);
  });

  it('still restores the prior mode on close if adb times out after dispatching wm fixed-to-user-rotation enabled', async () => {
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') return dumpsysDisplays(10, false);
      if (args.length === 2 && args[0] === 'wm') return 'default\n';
      if (args[2] === 'enabled') throw new Error('adb timed out after device applied enabled');
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    await h.handle.dispose(cleanup());
    expect(adb.calls.map((call) => call.args)).toEqual([
      ['dumpsys', 'window', 'displays'],
      ['wm', 'fixed-to-user-rotation'],
      ['wm', 'fixed-to-user-rotation', 'enabled'],
      ['wm', 'fixed-to-user-rotation', 'default'],
    ]);
  });

  it('restores and re-probes when a fullSensor activity locks orientation at runtime without changing focus', async () => {
    let fixed = false;
    const activity = 'com.example.app/.MainActivity';
    let activityOrientation = 10;
    const timeline: string[] = [];
    const adb = scriptedAdb((_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      if (args[0] === 'dumpsys') {
        return `${dumpsysDisplays(fixed ? -1 : activityOrientation, fixed)}\n  mCurrentFocus=Window{1234 u0 ${activity}}\n`;
      }
      if (args.length === 2 && args[0] === 'wm') return `${fixed ? 'enabled' : 'default'}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    h.fake.respond('command.orientation', () => {
      timeline.push(`client:fixed=${fixed}`);
      return {};
    });
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    expect(fixed).toBe(true);

    // Same activity calls setRequestedOrientation(SCREEN_ORIENTATION_PORTRAIT) at runtime without changing focus.
    activityOrientation = 1;
    await contextFor(h).setOrientation('landscape-right');
    expect(fixed).toBe(false);
    expect(timeline.slice(4)).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation default',
      'adb:dumpsys window displays',
      'client:fixed=false',
    ]);
  });

  it('does not claim stale sensorOrientation in error enrichment after a dumpsys probe failure', async () => {
    let failDumpsys = false;
    let fixed = false;
    const adb = scriptedAdb((_serial, args) => {
      if (args[0] === 'dumpsys') {
        if (failDumpsys) throw new Error('dumpsys timed out');
        return dumpsysDisplays(fixed ? -1 : 10, fixed);
      }
      if (args.length === 2 && args[0] === 'wm') return `${fixed ? 'enabled' : 'default'}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    failDumpsys = true;
    h.fake.respond('command.orientation', () => {
      throw new AppError('COMMAND_FAILED', 'Orientation did not take effect');
    });
    const failure = await contextFor(h).setOrientation('landscape-right').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect((failure as Error).message).not.toContain('fullSensor');
  });

  it('does not send wm fixed-to-user-rotation enabled if worker dispose clears the binding before the probe finishes', async () => {
    let releaseDump!: () => void;
    const adb = scriptedAdb(async (_serial, args) => {
      if (args[0] === 'dumpsys') {
        await new Promise<void>((resolve) => {
          releaseDump = resolve;
        });
        return dumpsysDisplays(10, false);
      }
      if (args.length === 2 && args[0] === 'wm') return 'default\n';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    const pendingRotation = contextFor(h).setOrientation('landscape-left');
    await vi.waitFor(() => expect(releaseDump).toBeDefined());

    const disposeAbort = new AbortController();
    const disposing = h.worker.dispose({ signal: disposeAbort.signal });
    disposeAbort.abort();
    await disposing.catch(() => undefined);

    releaseDump();
    await pendingRotation.catch(() => undefined);
    expect(adb.calls.map((call) => call.args)).not.toContainEqual(['wm', 'fixed-to-user-rotation', 'enabled']);
  });

  it('keeps fixed-to-user-rotation until the attempt ends across invalid and valid app.open() calls, then re-probes on the next setOrientation', async () => {
    let fixed = false;
    let activityOrientation = 10;
    const timeline: string[] = [];
    const adb = scriptedAdb((_serial, args) => {
      timeline.push(`adb:${args.join(' ')}`);
      if (args[0] === 'dumpsys') return dumpsysDisplays(fixed ? -1 : activityOrientation, fixed);
      if (args.length === 2 && args[0] === 'wm') return `${fixed ? 'enabled' : 'default'}\n`;
      if (args[0] === 'wm' && args[1] === 'fixed-to-user-rotation') fixed = args[2] === 'enabled';
      return '';
    });
    const h = harness({ platform: 'android', device: SERIAL, bundleId: 'com.example.app', adbShell: adb.runner });
    h.fake.respond('devices.boot', () => BOOTED_ANDROID);
    await openHandle(h);

    await contextFor(h).setOrientation('landscape-left');
    expect(fixed).toBe(true);
    const beforeOpen = timeline.length;

    // Invalid app.open() fails validation without mutating device orientation state.
    await expect(
      h.handle.openApp!({ app: 'com.example.other', restart: true, launchArguments: { AppleLocale: 'fr_FR' } }, operation()),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fixed).toBe(true);
    expect(timeline.slice(beforeOpen)).toEqual([]);

    // Valid app.open() does not prematurely drop the override before the attempt ends.
    await h.handle.openApp!({ app: 'com.example.other', restart: true }, operation());
    expect(fixed).toBe(true);
    expect(timeline.slice(beforeOpen)).toEqual([]);

    // If the newly opened activity is portrait-locked, the next setOrientation restores and re-probes.
    activityOrientation = 1;
    await contextFor(h).setOrientation('landscape-right');
    expect(fixed).toBe(false);
    expect(timeline.slice(beforeOpen)).toEqual([
      'adb:dumpsys window displays',
      'adb:wm fixed-to-user-rotation default',
      'adb:dumpsys window displays',
    ]);
  });
});
