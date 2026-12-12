/** `@e2e-dev/core` contexts as they open: secrets a storage Blob carries, opening failures, and a dispose that races an opening. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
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
    await restored.app.open('/');
    const tree = await restored.screen.tree();
    expect(tree).toContain('signed in as <secret:TOKEN>');
    expect(tree).not.toContain(TOKEN);
  });

  it('redacts them after storage.set() and in a sibling create({ storage }) opened', async () => {
    const storage = await savedStorage();
    const plain = await host(createFakeEngine({ scene: echoing, storage: true }).engine, { app: FAKE_APP });
    await plain.app.open('/');
    // Nothing configured or shared names the value yet.
    expect(await plain.screen.tree()).toContain(TOKEN);

    const sibling = await plain.create({ storage });
    await sibling.app.open('/');
    expect(await sibling.screen.tree()).not.toContain(TOKEN);
    await sibling.close();

    const other = await host(createFakeEngine({ scene: echoing, storage: true }).engine, { app: FAKE_APP });
    await other.storage.set(storage);
    await other.app.open('/');
    expect(await other.screen.tree()).toContain('signed in as <secret:TOKEN>');
  });

  it('fails launch() and create() with an engine open failure sanitized, its cause left behind', async () => {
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

    const context = await host(failing(1).engine, { app: FAKE_APP, secrets: { SECRET } });
    const sibling: unknown = await context.create().then(() => undefined, (cause: unknown) => cause);
    expect(sibling).toBeInstanceOf(Error);
    expect(`${(sibling as Error).message} ${(sibling as Error).stack}`).not.toContain(SECRET);
    expect((sibling as Error).cause).toBeUndefined();
  });

  it('fails launch() and create() with an extend() failure sanitized, its cause left behind', async () => {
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
    const context = await host(second.engine, { app: FAKE_APP, secrets: { SECRET } });
    sanitized(await context.create().then(() => undefined, (cause: unknown) => cause));
    expect(second.stats()).toMatchObject({ opens: 2, closes: 1 });
  });

  it('ends the worker only after a sibling\'s own dispose, still running, has closed it', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const fake = createFakeEngine({
      onClose: async (index) => {
        if (index !== 1) return;
        await held;
        order.push('sibling closed');
      },
      onDispose: () => void order.push('worker disposed'),
    });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    const sibling = await context.create();
    const siblingDisposing = sibling.close().then(() => void order.push('sibling disposed'));
    // The sibling's handle is closing when the first context's dispose starts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const disposing = context.close().then(() => void order.push('first disposed'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    release();
    await Promise.all([siblingDisposing, disposing]);
    expect(order).toEqual(['sibling closed', 'sibling disposed', 'worker disposed', 'first disposed']);
  });

  it('fails create() with CANCELLED on a context disposed of, and on any once the first context is', async () => {
    const fake = createFakeEngine();
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    const child = await context.create();
    await child.close();
    await expect(child.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 2 });
    const other = await context.create();
    await context.close();
    await expect(context.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(other.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 3, closes: 3, disposes: 1 });
  });

  it('closes a sibling whose engine members were being built when the first context was disposed of', async () => {
    let disposing: Promise<void> | undefined;
    let first: Context | undefined;
    const fake = createFakeEngine({
      extend: () => (handle) => {
        // The dispose starts while the sibling's members are built.
        if (handle.index === 1) disposing = first!.close();
        return {};
      },
    });
    first = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    await expect(first.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    await disposing;
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 1 });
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
    const context = await host(fake.engine, { app: FAKE_APP });
    await expect(context.create({ signal: {} as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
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

  it('closes a sibling still opening when the first context is disposed of', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fake = createFakeEngine({ onOpen: async (_options, index) => { if (index === 1) await held; } });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    const opening = context.create();
    // The sibling's handle is opening when the dispose starts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const disposing = context.close();
    release();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    await disposing;
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 1 });
  });
});
