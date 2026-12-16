import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { failure, fakeDriver, spawnApp, standIn } from '../helpers/fake-driver.ts';
import { cleanUp, last, launched, ok, operation, scratchDir, signal, startedSurface } from '../helpers/surface.ts';

afterEach(cleanUp);

describe('DesktopSurface on Windows', () => {
  const windowsEnv = { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', Path: 'C:\\Windows\\system32', TEMP: 'C:\\Temp', USERPROFILE: 'C:\\Users\\ada', HOME: 'C:\\Users\\ada', LC_ALL: 'C', E2E_PROBE_SECRET: 'hunter2' };

  it('refuses desktop({ attach }), before it touches anything', async () => {
    const fake = fakeDriver();
    await expect(startedSurface(fake, { platform: 'windows', env: windowsEnv, options: { attach: true } })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/attaches on macOS only; on Windows the session launches its own copy/),
    });
    expect(fake.calls).toEqual([]);
  });

  it("launches with the target's arguments alone, and only the system's variables of the run's environment, in any case", async () => {
    const directory = scratchDir();
    const doc = path.join(directory, 'note.txt');
    writeFileSync(doc, 'hello');
    const { fake } = await launched({}, { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { bundleId: 'notepad', launchArguments: ['--e2e', 'on'], openFiles: ['note.txt'] }, observe: false });
    const launch = last<{ arguments: string[]; openFiles?: string[]; environment: Record<string, string> }>(fake, 'launch')!;
    expect(launch.arguments).toEqual(['--e2e', 'on']);
    expect(launch.openFiles).toEqual([realpathSync(doc)]);
    expect(launch.environment).toEqual({ SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', Path: 'C:\\Windows\\system32', TEMP: 'C:\\Temp', USERPROFILE: 'C:\\Users\\ada' });
    expect(JSON.stringify(launch)).not.toContain('hunter2');
  });

  it('presses ControlOrMeta as Control, and refuses Alt+F4', async () => {
    const { surface, fake } = await launched({}, { platform: 'windows', env: windowsEnv });
    await surface.pressKey('ControlOrMeta+a', operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'ctrl+a' });
    await expect(surface.pressKey('Alt+F4', operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('launches an appPath .exe by its path, and refuses a bundleId that is not its name, or a .app bundle', async () => {
    const directory = scratchDir();
    const exe = path.join(directory, 'SignIn.exe');
    writeFileSync(exe, '');
    const { surface, fake } = await startedSurface({}, { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { appPath: 'SignIn.exe', bundleId: 'signin' } });
    await surface.openApp(operation(), true);
    expect(last<{ path: string }>(fake, 'launch')?.path).toBe(realpathSync(exe));
    await expect(startedSurface({}, { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { appPath: 'SignIn.exe', bundleId: 'Other.exe' } })).rejects.toThrow(/is not the executable "SignIn.exe"/);
    await expect(startedSurface({}, { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { appPath: 'Missing.exe' } })).rejects.toThrow(/is not a file/);
    mkdirSync(path.join(directory, 'Built.app'));
    await expect(startedSurface({}, { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { appPath: 'Built.app' } })).rejects.toThrow(/runs on macOS only/);
    await expect(startedSurface({}, { projectRoot: directory, app: { appPath: 'SignIn.exe' } })).rejects.toThrow(/is a Windows \.exe/);
  });

  it('checks no macOS permission in doctor', async () => {
    const surface = new DesktopSurface(resolveOptions({}), 'windows', () => fakeDriver());
    const checks = await surface.doctor({ projectRoot: process.cwd(), app: { declared: { bundleId: 'notepad' } }, signal });
    expect(checks.map((check) => check.id)).toEqual(['desktop-driver']);
  });

  it('omits macOS-only attach advice from Windows hand-off diagnostics', async () => {
    const directory = scratchDir();
    const doc = path.join(directory, 'note.txt');
    writeFileSync(doc, 'hello');
    const running = standIn();

    const { surface: unclaimed } = await startedSurface(
      { launch: [failure('TIMEOUT', 'delivered_unverified', "notepad.exe was opened, but no new process carries this launch's token", { kind: 'unclaimed', running_before: [running] })] },
      { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { bundleId: 'notepad', openFiles: ['note.txt'] } },
    );
    const unclaimedError = await unclaimed.openApp(operation(), true).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(unclaimedError).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(unclaimedError?.message).toContain('quit the running copy first: otherwise the engine drives only a copy it launched');
    expect(unclaimedError?.message).not.toContain('desktop({ attach: true })');

    const exitError = await launched(
      { launch: [spawnApp({ exits: true, runningBefore: [running] })], listWindows: [ok([])] },
      { platform: 'windows', env: windowsEnv, projectRoot: directory, app: { bundleId: 'notepad', openFiles: ['note.txt'] }, observe: false },
    ).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(exitError).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(exitError?.message).toContain('quit the running copy first: otherwise the engine drives only a copy it launched');
    expect(exitError?.message).not.toContain('desktop({ attach: true })');
  });
});
