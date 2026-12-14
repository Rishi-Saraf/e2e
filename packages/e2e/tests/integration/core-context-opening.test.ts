/** `@e2e-dev/core` contexts as they open: secrets a storage Blob carries, opening failures, and a dispose that races an opening. */
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

const TOKEN = 'carried-token-7741';
/** A screen that shows the token, as an app echoes a value its stored session holds. */
const echoing = (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text: `signed in as ${TOKEN}` }];

describe('@e2e-dev/core context opening', { timeout: 30_000 }, () => {
  let dir = '';
  let launched: { close(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-opening-'));
    launched = [];
  });

  afterEach(async () => {
    for (const opened of launched) await opened.close().catch(() => undefined);
  });

  async function host<Engine extends Parameters<typeof launch>[0]>(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<Context<Engine>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  /** Storage read on a context configured with `TOKEN`, which is disposed of before the Blob is restored anywhere. */
  async function savedStorage(): Promise<Blob> {
    const saving = await launch(createFakeEngine({ scene: echoing, storage: true }).engine, { cwd: dir, app: FAKE_APP, secrets: { TOKEN } });
    const storage = await saving.storage.get();
    await saving.close();
    return storage;
  }

  it('redacts the secrets a storage Blob carries in a context restored with it through launch({ storage })', async () => {
    const storage = await savedStorage();
    const restored = await host(createFakeEngine({ scene: echoing, storage: true }).engine, { app: FAKE_APP, storage });
    await restored.screen.navigate('/');
    const tree = await restored.screen.tree();
    expect(tree).toContain('signed in as <secret:TOKEN>');
    expect(tree).not.toContain(TOKEN);
  });

  it('redacts them after storage.set() and on a named launch with storage', async () => {
    const storage = await savedStorage();
    const engine = createFakeEngine({ scene: echoing, storage: true }).engine;
    const plain = await launch(engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    launched.push(plain);
    await plain.screen.navigate('/');
    // Nothing configured or shared names the value yet.
    expect(await plain.screen.tree()).toContain(TOKEN);

    const sibling = await launch(engine, { cwd: dir, app: FAKE_APP, name: 'second', storage });
    await sibling.screen.navigate('/');
    expect(await sibling.screen.tree()).not.toContain(TOKEN);
    expect(await plain.screen.tree()).toContain('signed in as <secret:TOKEN>');
    await plain.storage.set(storage);
    await sibling.close();
    await plain.screen.navigate('/');
    expect(await plain.screen.tree()).toContain('signed in as <secret:TOKEN>');
    await plain.close();

    const other = await host(createFakeEngine({ scene: echoing, storage: true }).engine, { app: FAKE_APP });
    await other.storage.set(storage);
    await other.screen.navigate('/');
    expect(await other.screen.tree()).toContain('signed in as <secret:TOKEN>');
  });

  it('fails independent launches with an engine open failure sanitized, its cause left behind', async () => {
    const SECRET = 'proxy-password-90210';
    const failing = (index: number) => createFakeEngine({
      onOpen: (_options, opened) => {
        if (opened === index) throw Object.assign(new Error(`proxy refused user:${SECRET}`), { cause: new Error(SECRET), cookie: SECRET });
      },
    });
    const first: unknown = await launch(failing(0).engine, { cwd: dir, app: FAKE_APP, secrets: { SECRET } }).then(() => undefined, (cause: unknown) => cause);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain('<secret:SECRET>');
    expect(JSON.stringify(first)).not.toContain(SECRET);
    expect(`${(first as Error).message} ${(first as Error).stack}`).not.toContain(SECRET);
    expect((first as Error).cause).toBeUndefined();

    const engine = failing(1).engine;
    const defaults = { cwd: dir, app: FAKE_APP, secrets: { SECRET } } as const;
    const context = await launch(engine, { ...defaults, name: 'first' });
    launched.push(context);
    const sibling: unknown = await launch(engine, { ...defaults, name: 'second' }).then(() => undefined, (cause: unknown) => cause);
    expect(sibling).toBeInstanceOf(Error);
    expect(`${(sibling as Error).message} ${(sibling as Error).stack}`).not.toContain(SECRET);
    expect((sibling as Error).cause).toBeUndefined();
  });

  it('fails independent launches with an extend() failure sanitized, its cause left behind', async () => {
    const SECRET = 'extend-password-31337';
    const throwing = (index: number) => createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === index) throw Object.assign(new Error(`members refused user:${SECRET}`), { cause: new Error(SECRET), cookie: SECRET });
        return {};
      },
    });
    const sanitized = (error: unknown): void => {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('<secret:SECRET>');
      expect(`${(error as Error).message} ${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain(SECRET);
      expect((error as Error).cause).toBeUndefined();
    };
    const first = throwing(0);
    sanitized(await launch(first.engine, { cwd: dir, app: FAKE_APP, secrets: { SECRET } }).then(() => undefined, (cause: unknown) => cause));
    expect(first.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });

    const second = throwing(1);
    const defaults = { cwd: dir, app: FAKE_APP, secrets: { SECRET } } as const;
    const context = await launch(second.engine, { ...defaults, name: 'first' });
    launched.push(context);
    sanitized(await launch(second.engine, { ...defaults, name: 'second' }).then(() => undefined, (cause: unknown) => cause));
    expect(second.stats()).toMatchObject({ opens: 2, closes: 1 });
  });

  it('keeps the successful parallel launch open when another rejects, until its caller closes it', async () => {
    const fake = createFakeEngine({
      artifacts: true,
      onOpen: (_options, index) => {
        if (index === 1) throw new Error('open refused');
      },
    });
    const first = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    launched.push(first);
    await first.app.open();
    const screenshot = await first.screen.screenshot('first');
    const results = await Promise.allSettled([launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second' }), launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'third' })]);
    await first.close();
    expect(results.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ message: expect.stringContaining('open refused') });
        continue;
      }
      await using sibling = result.value;
      expect(fake.stats()).toMatchObject({ opens: 3, closes: 2, disposes: 2 });
      expect(existsSync(screenshot)).toBe(false);
      await sibling.app.open();
    }
    expect(fake.stats()).toMatchObject({ closes: 3, disposes: 3 });
    expect(existsSync(screenshot)).toBe(false);
  });

  it('disposes one worker while another launch is still closing', async () => {
    const closing = gate();
    const release = gate();
    const fake = createFakeEngine({
      onClose: async (index) => {
        if (index !== 1) return;
        closing.open();
        await release.promise;
      },
    });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    const sibling = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second' });
    const pending = sibling.close();
    await closing.promise;
    await context.close();
    expect(fake.stats().disposes).toBe(1);
    expect(sibling.close()).toBe(pending);
    release.open();
    await pending;
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 2 });
  });

  it('removes only the closing launch\'s temporary artifacts', async () => {
    const fake = createFakeEngine({ artifacts: true });
    const first = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    await first.app.open();
    const screenshot = await first.screen.screenshot('first');
    {
      await using sibling = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second' });
      await sibling.app.open();
      const other = await sibling.screen.screenshot('second');
      await first.close();
      expect(existsSync(screenshot)).toBe(false);
      expect(existsSync(other)).toBe(true);
    }
    expect(existsSync(screenshot)).toBe(false);
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 2 });
  });

  it('keeps a sibling whose engine members were being built when the first context closed', async () => {
    let disposing: Promise<void> | undefined;
    let first: Context | undefined;
    const fake = createFakeEngine({
      extend: () => (handle) => {
        // The dispose starts while the sibling's members are built.
        if (handle.index === 1) disposing = first!.close();
        return {};
      },
    });
    first = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    const sibling = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second' });
    await disposing;
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 1, disposes: 1 });
    await sibling.close();
    expect(sibling).not.toHaveProperty('create');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });

  it('fails launch() with CANCELLED and closes the attempt when its signal aborts while the engine members are built', async () => {
    const controller = new AbortController();
    const fake = createFakeEngine({
      extend: () => () => {
        controller.abort();
        return {};
      },
    });
    await expect(launch(fake.engine, { cwd: dir, app: FAKE_APP, signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('refuses a signal that is no AbortSignal with INVALID_ARGUMENT, before the engine prepares', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    await expect(launch(fake.engine, { cwd: dir, app: FAKE_APP, signal: 'bad' as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('AbortSignal') });
    expect(fake.events).toEqual([]);
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    launched.push(context);
    await expect(launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second', signal: {} as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('refuses an expired or mismatched storage Blob before the engine prepares or starts', async () => {
    const expiring = createFakeEngine({ storage: true, storageExpiresAt: '2000-01-01T00:00:00Z' });
    const expired = await (await host(expiring.engine, { app: FAKE_APP })).storage.get();
    const other = createFakeEngine({ storage: true });
    const mismatched = await (await host(other.engine, { app: { url: 'http://127.0.0.1:9/other' } })).storage.get();
    for (const [storage, code] of [[expired, 'SESSION_EXPIRED'], [mismatched, 'SESSION_MISMATCH']] as const) {
      const fresh = createFakeEngine({ storage: true, preparedWorkers: 1 });
      await expect(launch(fresh.engine, { cwd: dir, app: FAKE_APP, storage })).rejects.toMatchObject({ code });
      expect(fresh.events).toEqual([]);
    }
  });

  it.each([true, false])('releases one worker while another launch is opening, even if opening fails: %s', async (fail) => {
    const started = gate();
    const release = gate();
    const fake = createFakeEngine({
      onOpen: async (_options, index) => {
        if (index !== 1) return;
        started.open();
        await release.promise;
        if (fail) throw new Error('open refused');
      },
    });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'first' });
    const opening = launch(fake.engine, { cwd: dir, app: FAKE_APP, name: 'second' });
    await started.promise;
    await context.close();
    expect(fake.stats()).toMatchObject({ closes: 1, disposes: 1 });
    release.open();
    if (fail) {
      await expect(opening).rejects.toThrow('open refused');
    } else {
      const sibling = await opening;
      await sibling.app.open();
      await sibling.close();
    }
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });
});
