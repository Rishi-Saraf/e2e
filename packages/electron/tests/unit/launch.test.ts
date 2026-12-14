import { describe, expect, it, vi } from 'vitest';
import { keyChord } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { resolveOptions } from '../../src/options.ts';
import { Windows } from '../../src/windows.ts';
import { AppProcess, launchEnv } from '../../src/app-process.ts';
import { processArguments } from '../../src/launcher.ts';

it('does not wait for exit when a blocked main process never confirmed a quit', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const blocked = new Promise<never>(() => undefined);
    const evaluate = vi.fn(() => blocked);
    Object.assign(app, { app: { main: { evaluate }, process: { exited: blocked } } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const wait = expect(budget.run(() => app.waitForPendingExit(budget))).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    await wait;
    expect(evaluate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for process exit when the inspector disconnects before the first quit probe', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 50));
    const evaluate = vi.fn().mockRejectedValue(new Error('connection closed'));
    Object.assign(app, { app: { main: { evaluate }, process: { exited } } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(49);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps waiting for a confirmed quit past two seconds, until exit, veto or caller timeout', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    let resolveExited!: (value: object) => void;
    const exited = new Promise<object>((resolve) => { resolveExited = resolve; });
    let quitting = true;
    Object.assign(app, { app: { main: { evaluate: async () => quitting }, process: { exited: exited } } });
    const wait = (timeoutMs: number) => {
      const budget = new Budget({ timeoutMs, signal: new AbortController().signal, origin: 'test' }, 'app.open');
      return budget.run(() => app.waitForPendingExit(budget));
    };
    const timedOut = expect(wait(3_000)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(3_000);
    await timedOut;
    const vetoed = wait(5_000);
    await vi.advanceTimersByTimeAsync(200);
    quitting = false;
    await vi.advanceTimersByTimeAsync(100);
    await vetoed;
    quitting = true;
    const ending = wait(5_000);
    await vi.advanceTimersByTimeAsync(2_500);
    resolveExited({});
    await ending;
  } finally {
    vi.useRealTimers();
  }
});

describe('launchEnv', () => {
  it('gives the app what a process needs to start and draw, never the rest of the run\'s environment', () => {
    const run = { PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'sk-secret', AI_GATEWAY_API_KEY: 'secret', GITHUB_TOKEN: 'ghs', MODE: 'run', UNSET: undefined };
    expect(launchEnv(run, [])).toEqual({ PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows' });
  });

  it('adds the engine\'s env option over it, and never ELECTRON_RUN_AS_NODE or NODE_OPTIONS in any case', () => {
    expect(launchEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect' }, [{ PATH: '/app/bin', API_URL: 'http://localhost', electron_run_as_node: '1', Node_Options: '--x' }])).toEqual({ PATH: '/app/bin', API_URL: 'http://localhost' });
  });

  it('lays a test\'s variables over the engine\'s, by name in any case on Windows', () => {
    const layers = [{ TESTBED_MODE: 'engine', KEPT: '1' }, { testbed_mode: 'test' }];
    expect(launchEnv({ Path: 'C:\\bin' }, layers, 'win32')).toEqual({ Path: 'C:\\bin', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({ Path: 'C:\\bin' }, [{ PATH: 'C:\\app' }], 'win32')).toEqual({ PATH: 'C:\\app' });
    // Elsewhere the two names are two variables.
    expect(launchEnv({}, layers, 'linux')).toEqual({ TESTBED_MODE: 'engine', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({}, [{ MODE: 'engine' }, { MODE: 'test' }], 'linux')).toEqual({ MODE: 'test' });
  });

  it('leaves out empty variable names and variable names holding =', () => {
    expect(launchEnv({ PATH: '/bin', 'LC_ALL=NODE_OPTIONS': '1' }, [{ '': '1', 'NODE_OPTIONS=--inspect': '1', 'A=B': '2', KEPT: 'yes' }])).toEqual({ PATH: '/bin', KEPT: 'yes' });
  });
});

describe('processArguments', () => {
  it('opens the main process\'s inspector and the DevTools pipe, and no port, before the caller\'s arguments', () => {
    const drawing = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
    expect(processArguments(['/app'], { platform: 'win32' })).toEqual(['--inspect=0', '--remote-debugging-pipe', '--force-color-profile=srgb', ...drawing, '--disable-features=CalculateNativeWinOcclusion', '/app']);
    expect(processArguments(['--force-color-profile=display-p3-d65', '--disable-features=Other'], { platform: 'win32' })).toEqual(['--inspect=0', '--remote-debugging-pipe', ...drawing, '--force-color-profile=display-p3-d65', '--disable-features=Other']);
  });

  it('holds the app\'s code until the engine connects to the inspector, for hidden windows', () => {
    expect(processArguments(['/app'], { platform: 'win32', breakOnStart: true }).slice(0, 2)).toEqual(['--inspect-brk=0', '--remote-debugging-pipe']);
    expect(processArguments(['/app'], { platform: 'win32', breakOnStart: true })).not.toContain('--inspect=0');
  });

  it('treats switches after -- as positional arguments', () => {
    const args = processArguments(['/app', '--', '--no-sandbox'], { platform: 'linux' });
    expect(args.slice(0, args.indexOf('--'))).toContain('--no-sandbox');
    expect(args.slice(-3)).toEqual(['/app', '--', '--no-sandbox']);
  });

  it('turns Chromium\'s sandbox off on Linux, once', () => {
    expect(processArguments([], { platform: 'linux' })).toContain('--no-sandbox');
    expect(processArguments(['--no-sandbox'], { platform: 'linux' }).filter((argument) => argument === '--no-sandbox')).toHaveLength(1);
    expect(processArguments([], { platform: 'win32' })).not.toContain('--no-sandbox');
  });

  it('keeps macOS from asking to reopen the windows of an app that quit uncleanly, after the app\'s path and arguments', () => {
    expect(processArguments(['/app', '--greeting=hi'], { platform: 'darwin' }).slice(-4)).toEqual(['/app', '--greeting=hi', '-ApplePersistenceIgnoreState', 'YES']);
    expect(processArguments(['/app'], { platform: 'linux' })).not.toContain('-ApplePersistenceIgnoreState');
  });
});

describe('keyChord', () => {
  it('splits a key of the contract grammar into the key and the modifiers held with it', () => {
    expect(keyChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(keyChord('Space')).toEqual({ key: 'Space', modifiers: [] });
    expect(keyChord('Shift+Space')).toEqual({ key: 'Space', modifiers: ['Shift'] });
    expect(keyChord('ControlOrMeta+A')).toEqual({ key: 'A', modifiers: ['ControlOrMeta'] });
    expect(keyChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('refuses a key the keyboard has none for', () => {
    expect(() => keyChord('é')).toThrow(/cannot press/);
    expect(() => keyChord('Not+A+Key+At+All')).toThrow(/not a key of the contract grammar/);
  });
});
