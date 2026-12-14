import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineDisposeOptions } from '@e2e-dev/core/lib/engine/index';
import { checkTargetApp, resolveTargetApp } from '@e2e-dev/core/lib/config/app';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { PreparedEngines } from '@e2e-dev/core/lib/run/provision';
import { web, type BrowserProvider } from '@e2e-dev/web/engine';
import { idleStart } from '../helpers/fake-engine.ts';

/** A target whose engine's `prepare` hands over `workers`, and records whether its `dispose` ran. */
function targetPreparing(workers: readonly unknown[], disposed: string[], reservedResources?: readonly string[]): ResolvedTarget {
  const engine = defineEngine({
    name: 'fake',
    version: '1.0.0',
    platform: 'fake',
    start: idleStart,
    prepare: async () => ({ workers, ...(reservedResources === undefined ? {} : { reservedResources }), dispose: async () => void disposed.push('fake') }),
  });
  const app = resolveTargetApp('web', checkTargetApp('web', engine, { url: 'https://app.example.com' }), '/tmp/project');
  // The hook reads the target's name, engine, and app alone.
  return { name: 'web', engine, app } as unknown as ResolvedTarget;
}

/** A target whose engine's `prepare` hands over one worker, with `dispose` as its `dispose`. */
function targetDisposing(dispose: (options: EngineDisposeOptions) => Promise<void>): ResolvedTarget {
  const engine = defineEngine({ name: 'leasing', version: '1.0.0', platform: 'fake', start: idleStart, prepare: async () => ({ workers: [{}], dispose }) });
  const app = resolveTargetApp('web', checkTargetApp('web', engine, { url: 'https://app.example.com' }), '/tmp/project');
  return { name: 'web', engine, app } as unknown as ResolvedTarget;
}

/** Worker entries with a hole at index 1, which `forEach` never visits and JSON writes as `null`. */
function sparse(): unknown[] {
  const workers: unknown[] = [{ device: 'A' }];
  workers.length = 2;
  return workers;
}

const scope = { runId: 'run', projectRoot: '/tmp/project', signal: new AbortController().signal, headed: false, notice: () => undefined };

describe('PreparedEngines.prepare', () => {
  it('hands JSON worker entries over as they are', async () => {
    const engines = new PreparedEngines();
    const workers = [{ device: 'A', port: 4723, tags: ['fast'] }, null, 'B'];
    await expect(engines.prepare(targetPreparing(workers, []), 3, scope)).resolves.toEqual(workers);
  });

  it('rejects a malformed resource list and still disposes the workers', async () => {
    const engines = new PreparedEngines();
    const disposed: string[] = [];
    await expect(engines.prepare(targetPreparing([{}], disposed, ['']), 1, scope)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', message: expect.stringContaining('reservedResources'),
    });
    expect(engines.reservations).toEqual([]);
    await engines.dispose({ timeoutMs: 1_000, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });

  it('uses the first maxWorkers entries of more, and says so', async () => {
    const engines = new PreparedEngines();
    const notices: string[] = [];
    const workers = [{ device: 'A' }, { device: 'B' }, { device: 'C' }];
    await expect(engines.prepare(targetPreparing(workers, []), 2, { ...scope, notice: (target, line) => notices.push(`${target}: ${line}`) })).resolves.toEqual(workers.slice(0, 2));
    expect(notices).toEqual(['web: engine fake prepared 3 worker entries for at most 2 workers; the run uses the first 2']);
  });

  it('keeps an interrupted prepare CANCELLED and names the lease its rollback could not release', async () => {
    const interrupt = new AbortController();
    let leased!: () => void;
    const firstLeased = new Promise<void>((resolve) => { leased = resolve; });
    const provider: BrowserProvider = {
      name: 'farm',
      async acquire({ slot }) {
        if (slot === 0) {
          leased();
          return { id: 'lease-0', cdpEndpoint: 'wss://0.example' };
        }
        await firstLeased;
        interrupt.abort();
        throw new Error('gave up');
      },
      release: async () => { throw new Error('stop failed'); },
    };
    const engine = web({ browser: provider });
    const app = resolveTargetApp('web', checkTargetApp('web', engine, { url: 'https://app.example.com' }), '/tmp/project');
    const target = { name: 'web', engine, app } as unknown as ResolvedTarget;
    await expect(new PreparedEngines().prepare(target, 2, { ...scope, signal: interrupt.signal })).rejects.toMatchObject({
      category: 'infrastructure',
      code: 'CANCELLED',
      message: expect.stringContaining('could not release browser lease-0: stop failed'),
    });
  });

  it.each([
    ['a function', [{ connect: () => undefined }], 'prepare() worker entry 0 must be JSON-safe, found function'],
    ['a class instance', [{ url: new URL('https://grid.example.com') }], 'prepare() worker entry 0 must be JSON-safe'],
    ['a non-finite number', [{ port: 1 }, { port: Number.NaN }], 'prepare() worker entry 1 contains a non-finite number'],
    ['undefined in a list', [[undefined]], 'prepare() worker entry 0 must be JSON-safe, found undefined'],
    ['a hole', sparse(), 'prepare() worker entry 1 is missing'],
    ['a BigInt', [{ port: 4723n }], 'prepare() worker entry 0 must be JSON-safe, found bigint'],
    // Past the slots the run asked for, an entry is still checked: the array is validated as a whole.
    ['a bad entry past the slots', [{ device: 'A' }, { port: Number.NaN }], 'prepare() worker entry 1 contains a non-finite number', 1],
  ])('refuses %s as a non-retryable engine failure, and still disposes what it prepared', async (_name, workers, message, slots?: number) => {
    const disposed: string[] = [];
    const engines = new PreparedEngines();
    await expect(engines.prepare(targetPreparing(workers, disposed), slots ?? workers.length, scope)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining(message),
    });
    await engines.dispose({ timeoutMs: 1000, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });
});

describe('PreparedEngines.dispose', () => {
  it('aborts the dispose signal at the deadline, so a dispose that settles on it reports its own failure', async () => {
    const engines = new PreparedEngines();
    let signal: AbortSignal | undefined;
    await engines.prepare(targetDisposing((options) => {
      signal = options.signal;
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('farm did not release browser lease-1 within 300ms'))));
    }), 1, scope);
    const failures: unknown[] = [];
    await engines.dispose({ timeoutMs: 300, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining('farm did not release browser lease-1 within 300ms') })]);
    expect(signal?.aborted).toBe(true);
  });

  it('aborts the dispose signal as soon as dispose rejects, so work it started stops before the deadline', async () => {
    const engines = new PreparedEngines();
    let signal: AbortSignal | undefined;
    await engines.prepare(targetDisposing(async (options) => {
      signal = options.signal;
      throw new Error('farm refused release');
    }), 1, scope);
    const failures: unknown[] = [];
    await engines.dispose({ timeoutMs: 60_000, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining('farm refused release') })]);
    expect(signal?.aborted).toBe(true);
  });

  it('reports CLEANUP_TIMEOUT for a dispose that rethrows its aborted signal at the deadline', async () => {
    const engines = new PreparedEngines();
    await engines.prepare(targetDisposing((options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      try {
        options.signal.throwIfAborted();
      } catch (reason) {
        reject(reason);
      }
    }))), 1, scope);
    const failures: unknown[] = [];
    await engines.dispose({ timeoutMs: 50, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('releasing what engine leasing prepared for target "web" timed out') })]);
  });

  it('abandons a dispose that ignores its signal with CLEANUP_TIMEOUT', async () => {
    const engines = new PreparedEngines();
    await engines.prepare(targetDisposing(() => new Promise(() => undefined)), 1, scope);
    const failures: unknown[] = [];
    await engines.dispose({ timeoutMs: 50, onFailure: (cause) => failures.push(cause) });
    expect(failures).toEqual([expect.objectContaining({ code: 'CLEANUP_TIMEOUT', message: expect.stringContaining('releasing what engine leasing prepared for target "web" timed out') })]);
  });
});
