import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import picocolors from 'picocolors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions, RunOutcome } from '../../src/run/runner.ts';
import { SignalLadder } from '../../src/cli/signals.ts';
import { DEBOUNCE_MS, watchSession, type WatchFn } from '../../src/cli/watch.ts';

const pc = picocolors.createColors(false);

/** A watcher stand-in that remembers its listeners by root. */
function fakeWatch(listeners: Map<string, (event: string, filename: string | null) => void>): WatchFn {
  return (dir, _options, listener) => {
    listeners.set(dir, listener);
    return { close: () => undefined, on: () => undefined };
  };
}

describe('watchSession with target tests globs', () => {
  let root: string;
  let configPath: string;
  const loaded = (): RunOutcome['config'] =>
    ({ projectRoot: root, configPath, tests: ['tests/**/*.e2e.ts'], targets: [{ name: 'web', tests: ['tests/**/*.e2e.ts'] }], reporters: ['list'], output: '.e2e', cache: { dir: path.join(root, '.e2e', 'cache') } }) as unknown as RunOutcome['config'];
  const outcome = (exitCode: number, config: RunOutcome['config']): RunOutcome => ({ exitCode, config }) as unknown as RunOutcome;
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(path.join(tmpdir(), 'e2e-watch-targets-'));
    configPath = path.join(root, 'e2e.config.ts');
    mkdirSync(path.join(root, 'tests'));
    writeFileSync(path.join(root, 'tests', 'a.e2e.ts'), '');
    writeFileSync(configPath, '');
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('watches every target directory and reruns a saved test file matched by any target list', async () => {
    mkdirSync(path.join(root, 'tests', 'api'));
    mkdirSync(path.join(root, 'tests', 'ui'));
    writeFileSync(path.join(root, 'tests', 'api', 'a.e2e.ts'), '');
    writeFileSync(path.join(root, 'tests', 'ui', 'u.e2e.ts'), '');
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const split = (): RunOutcome['config'] =>
      ({
        ...(loaded() as object),
        targets: [
          { name: 'api', tests: ['tests/api/**/*.e2e.ts'] },
          { name: 'ui', tests: ['tests/**/*.e2e.ts', '!tests/api/**'] },
        ],
      }) as unknown as RunOutcome['config'];
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, split());
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: [], configPath: undefined, targetIds: ['api'] },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    expect([...listeners.keys()]).toEqual([root, path.join(root, 'tests')]);
    listeners.get(path.join(root, 'tests'))!('change', path.join('api', 'a.e2e.ts'));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.files).toEqual(['tests/api/a.e2e.ts']);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it("rescopes watches when a config change moves a target's globs", async () => {
    mkdirSync(path.join(root, 'tests', 'api'));
    mkdirSync(path.join(root, 'tests', 'ui'));
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    const scoped = (glob: string): RunOutcome['config'] => ({ ...(loaded() as object), targets: [{ name: 'api', tests: [glob] }] }) as unknown as RunOutcome['config'];
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      return outcome(0, scoped(runs.length === 1 ? 'tests/api/**/*.e2e.ts' : 'tests/ui/**/*.e2e.ts'));
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: [], configPath: undefined },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    expect(listeners.has(path.join(root, 'tests', 'ui'))).toBe(false);
    listeners.get(root)!('change', 'e2e.config.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(runs).toHaveLength(2);
    expect(listeners.has(path.join(root, 'tests', 'ui'))).toBe(true);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });

  it("keeps a pending test save when an unselected target's globs change during a run", async () => {
    mkdirSync(path.join(root, 'tests', 'a'));
    mkdirSync(path.join(root, 'tests', 'b'));
    mkdirSync(path.join(root, 'tests', 'c'));
    writeFileSync(path.join(root, 'tests', 'a', 'one.e2e.ts'), '');
    writeFileSync(path.join(root, 'tests', 'a', 'two.e2e.ts'), '');
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const runs: RunOptions[] = [];
    let finish: (() => void) | undefined;
    const withTargets = (uiGlob: string): RunOutcome['config'] =>
      ({
        ...(loaded() as object),
        targets: [
          { name: 'api', tests: ['tests/a/**/*.e2e.ts'] },
          { name: 'ui', tests: [uiGlob] },
        ],
      }) as unknown as RunOutcome['config'];
    const run = async (options: RunOptions): Promise<RunOutcome> => {
      runs.push(options);
      if (runs.length === 2) await new Promise<void>((resolve) => (finish = resolve));
      return outcome(0, withTargets(runs.length === 1 ? 'tests/b/**/*.e2e.ts' : 'tests/c/**/*.e2e.ts'));
    };
    const signals = new SignalLadder();
    const session = watchSession({
      base: { files: ['tests/a/one.e2e.ts'], configPath: undefined, targetIds: ['api'] },
      cwd: root,
      signals,
      run,
      stdin: undefined,
      write: () => undefined,
      writeError: () => undefined,
      pc,
      clear: true,
      watch: fakeWatch(listeners),
    });
    await settle();
    listeners.get(root)!('change', 'e2e.config.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    listeners.get(path.join(root, 'tests', 'a'))!('change', 'two.e2e.ts');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(runs).toHaveLength(2);
    finish!();
    await settle();
    expect(runs).toHaveLength(3);
    expect(runs[2]!.files).toEqual(['tests/a/two.e2e.ts']);
    signals.escalate(() => undefined);
    await expect(session).resolves.toBe(0);
  });
});
