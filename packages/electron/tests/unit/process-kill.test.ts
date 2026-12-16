import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronProcess } from '../../src/launcher.ts';

const spawned = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:child_process')>()), spawn: spawned.spawn, spawnSync: spawned.spawnSync }));

/** The app's process as the launcher holds it: its pipes, and a kill the test sees. No real process has its pid. */
class FakeApp extends EventEmitter {
  readonly pid = 2 ** 30;
  readonly stdio = [null, null, new PassThrough(), new PassThrough(), new PassThrough()];
  readonly kill = vi.fn(() => true);

  get stderr(): PassThrough {
    return this.stdio[2] as PassThrough;
  }
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
let app: FakeApp;
let taskkill: EventEmitter;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  app = new FakeApp();
  taskkill = new EventEmitter();
  spawned.spawn.mockImplementation((command: string) => (command === 'taskkill' ? taskkill : app));
  spawned.spawnSync.mockReturnValue({ status: 0 });
});

afterEach(() => {
  // Ends the fake app while taskkill is still mocked, so no kill reaches a real process group.
  app.emit('exit', 0, null);
  if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
  vi.clearAllMocks();
});

describe('killing an app on Windows', () => {
  it('ends the process tree without blocking the event loop', () => {
    new ElectronProcess({ executable: 'app.exe', args: [], cwd: '.', env: {} }).killNow();
    expect(spawned.spawnSync).not.toHaveBeenCalled();
    expect(spawned.spawn).toHaveBeenCalledWith('taskkill', ['/pid', String(app.pid), '/T', '/F'], expect.objectContaining({ timeout: 5_000 }));
    expect(app.kill).not.toHaveBeenCalled();
  });

  it.each([
    ['exits with an error', () => taskkill.emit('exit', 1, null)],
    ['cannot start', () => taskkill.emit('error', new Error('spawn taskkill ENOENT'))],
  ])('kills the process alone when taskkill %s', (_, fail) => {
    new ElectronProcess({ executable: 'app.exe', args: [], cwd: '.', env: {} }).killNow();
    fail();
    expect(app.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('is gone only once taskkill has ended the tree, though the process exited before', async () => {
    const launched = new ElectronProcess({ executable: 'app.exe', args: [], cwd: '.', env: {} });
    launched.killNow();
    let gone = false;
    void launched.gone.then(() => {
      gone = true;
    });
    app.stderr.destroy();
    app.emit('exit', null, 'SIGKILL');
    await launched.exited;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gone).toBe(false);
    taskkill.emit('exit', 0, null);
    await launched.gone;
  });

  it('waits for taskkill when the runner exits, since no callback runs after', () => {
    new ElectronProcess({ executable: 'app.exe', args: [], cwd: '.', env: {} }).killBeforeExit();
    expect(spawned.spawnSync).toHaveBeenCalledWith('taskkill', ['/pid', String(app.pid), '/T', '/F'], expect.objectContaining({ timeout: 5_000 }));
    expect(app.kill).not.toHaveBeenCalled();
  });
});
