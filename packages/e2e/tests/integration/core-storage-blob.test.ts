/** A storage Blob carries its expiry and whose engine and app read it, in-process: a restore past either is refused. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';
import { createFakeEngine, FAKE_APP, FAKE_STORAGE } from '../helpers/fake-engine.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('storage Blob facts', { timeout: 60_000 }, () => {
  let launched: Context[] = [];
  afterEach(async () => {
    for (const opened of launched) await opened.close().catch(() => undefined);
    launched = [];
  });
  async function host<Engine extends Parameters<typeof launch>[0]>(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<Context<Engine>> {
    mkdirSync(PROJECTS, { recursive: true });
    const opened = await launch(engine, { cwd: mkdtempSync(path.join(PROJECTS, 'storage-blob-')), ...options });
    launched.push(opened);
    return opened;
  }

  it('refuses storage past its expiresAt with SESSION_EXPIRED in storage.set(), launch(), and create()', async () => {
    const fake = createFakeEngine({ storage: true, storageExpiresAt: '2000-01-01T00:00:00Z' });
    const context = await host(fake.engine, { app: FAKE_APP });
    const storage = await context.storage.get();
    const expired = { code: 'SESSION_EXPIRED', message: expect.stringContaining('expired at 2000-01-01T00:00:00Z') };
    await expect(context.storage.set(storage)).rejects.toMatchObject(expired);
    await expect(launch(fake.engine, { cwd: mkdtempSync(path.join(PROJECTS, 'storage-blob-')), app: FAKE_APP, storage })).rejects.toMatchObject(expired);
    await expect(context.create({ storage })).rejects.toMatchObject(expired);
    expect(fake.restoredStates).toEqual([]);
  });

  it('refuses storage another app read with SESSION_MISMATCH in storage.set(), launch(), and create()', async () => {
    const fake = createFakeEngine({ storage: true });
    const other = await host(fake.engine, { app: { url: 'http://127.0.0.1:9/other' } });
    const storage = await other.storage.get();
    const context = await host(fake.engine, { app: FAKE_APP });
    const mismatch = { code: 'SESSION_MISMATCH', message: expect.stringContaining('another engine, engine version, or app') };
    await expect(context.storage.set(storage)).rejects.toMatchObject(mismatch);
    await expect(launch(fake.engine, { cwd: mkdtempSync(path.join(PROJECTS, 'storage-blob-')), app: FAKE_APP, storage })).rejects.toMatchObject(mismatch);
    await expect(context.create({ storage })).rejects.toMatchObject(mismatch);
    expect(fake.restoredStates).toEqual([]);
    // The same app's own read restores, and bytes reloaded into a new Blob carry no facts to refuse.
    await context.storage.set(await context.storage.get());
    await context.storage.set(new Blob([await storage.arrayBuffer()]));
    expect(fake.restoredStates).toHaveLength(2);
    for (const restored of fake.restoredStates) expect(new Uint8Array(await restored.data.arrayBuffer())).toEqual(FAKE_STORAGE);
  });

  it('refuses a malformed storage Blob on the web engine with SESSION_INVALID in storage.set(), launch(), and create()', async () => {
    const app = { url: 'https://shop.example.test/' };
    const context = await host(web(), { app });
    await context.route('**/*', (route) => route.fulfill({ body: '<title>Live tab</title>', contentType: 'text/html' }));
    await context.app.open();
    const second = await context.newScreen('/second');
    const invalid = { code: 'SESSION_INVALID' };
    await expect(context.storage.set(new Blob(['not JSON']))).rejects.toMatchObject(invalid);
    expect(await context.screens()).toHaveLength(2);
    expect(await second.url()).toBe('https://shop.example.test/second');
    await expect(context.storage.set(new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state: '/etc/passwd' })]))).rejects.toMatchObject(invalid);
    await expect(context.create({ storage: new Blob(['not json']) })).rejects.toMatchObject(invalid);
    await expect(launch(web(), { cwd: mkdtempSync(path.join(PROJECTS, 'storage-blob-')), app, storage: new Blob(['not json']) })).rejects.toMatchObject(invalid);
    expect(await context.screen.title()).toBe('Live tab');
    await context.storage.set(await context.storage.get());
    expect(await context.screens()).toHaveLength(0);
    await expect(context.screen.tree()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it('refuses storage another version of the same engine read with SESSION_MISMATCH', async () => {
    const older = createFakeEngine({ storage: true, version: '1.0.0' });
    const newer = createFakeEngine({ storage: true, version: '2.0.0' });
    const storage = await (await host(older.engine, { app: FAKE_APP })).storage.get();
    const context = await host(newer.engine, { app: FAKE_APP });
    await expect(context.storage.set(storage)).rejects.toMatchObject({ code: 'SESSION_MISMATCH', message: expect.stringContaining('engine version') });
    expect(newer.restoredStates).toEqual([]);
  });
});
