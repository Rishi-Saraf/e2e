/** Cancellation, cleanup, storage expiry, secrets and replay on launched contexts. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTool } from '@e2e-dev/core/agent';
import { launch, secrets, type Context } from '@e2e-dev/core';
import { z } from 'zod';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { scripted, shop } from '../helpers/core-shop.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('@e2e-dev/core launch lifecycle', { timeout: 60_000 }, () => {
  let dir = '';
  let launched: { close(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-lifecycle-'));
    launched = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const opened of launched) await opened.close().catch(() => undefined);
  });

  async function host<Engine extends Parameters<typeof launch>[0]>(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<Context<Engine>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  const recordings = (cacheDir: string): string[] =>
    existsSync(cacheDir) ? readdirSync(cacheDir, { recursive: true }).map(String).filter((file) => file.endsWith('.json')) : [];

  it('refuses an aborted signal with CANCELLED before the engine prepares, in launch() and create()', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    await expect(launch(fake.engine, { cwd: dir, app: FAKE_APP, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.events).toEqual([]);
    const context = await host(fake.engine, { app: FAKE_APP });
    await expect(context.create({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 1 });
  });

  it('refuses create() on a context whose signal aborted, and closes one whose signal aborts while its members are built', async () => {
    const aborting = new AbortController();
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 2) aborting.abort();
        return {};
      },
    });
    const context = await host(fake.engine, { app: FAKE_APP });
    const cancelled = new AbortController();
    const sibling = await context.create({ signal: cancelled.signal });
    cancelled.abort();
    await expect(sibling.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 2 });
    await expect(context.create({ signal: aborting.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 3, closes: 1 });
  });

  it('joins the close an abort listener starts while the close cancels a running call', async () => {
    const opened: { context?: Context; joined?: Promise<void> | undefined } = {};
    let locating = false;
    const fake = createFakeEngine({
      locate: (_expression, call) => new Promise((_resolve, reject) => {
        locating = true;
        call.signal.addEventListener('abort', () => {
          opened.joined = opened.context?.close();
          reject(call.signal.reason);
        }, { once: true });
      }),
    });
    const context = await host(fake.engine, { app: FAKE_APP });
    opened.context = context;
    const running = context.screen.getByRole('button', 'Send').tap().catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(locating).toBe(true));
    const closing = context.close();
    await closing;
    expect(await running).toMatchObject({ code: 'CANCELLED' });
    expect(opened.joined).toBe(closing);
    expect(fake.stats()).toMatchObject({ closes: 1, disposes: 1 });
  });

  it.each([true, false])('reports a failed sibling cleanup once when family close overlaps opening: %s', async (overlap) => {
    let closing: Promise<void> | undefined;
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 1) {
          if (overlap) {
            closing = context.close();
            void closing.catch(() => undefined);
          }
          throw new Error('members refused');
        }
        return {};
      },
      onClose: (index) => {
        if (index === 1) throw new Error('the handle did not close');
      },
    });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    await expect(context.create()).rejects.toThrow('members refused');
    const closed: unknown = await (closing ?? context.close()).then(() => undefined, (cause: unknown) => cause);
    expect(closed).toBeInstanceOf(AggregateError);
    expect((closed as AggregateError).errors).toHaveLength(1);
    expect((closed as AggregateError).message).toContain('the handle did not close');
  });

  it('keeps a caught model failure to its call: the close succeeds and another agent still runs', async () => {
    const cacheless = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: {}, working: { executor: scripted() } } });
    await cacheless.app.open('/');
    await expect(cacheless.agent.act('checkout')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    await expect(cacheless.agent.act('checkout', { agent: 'working' })).resolves.toBeDefined();
    await expect(cacheless.close()).resolves.toBeUndefined();
  });

  it('refuses act options that are not a plain object', async () => {
    const context = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: scripted() } } });
    for (const options of [[], 'checkout', null]) {
      await expect(context.agent.act('checkout', options as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('refuses a tool factory in launch({ agents }), since a program starts no services for one to read', async () => {
    const lookup = defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
    await expect(launch(createFakeEngine().engine, { cwd: dir, app: FAKE_APP, agents: { default: { tools: { lookup: () => lookup } } } as never })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('agents.default'),
    });
  });

  it('takes a secret provider, prefers a value it was given over E2E_SECRET_<NAME>, and names launch({ secrets }) for one it lacks', async () => {
    vi.stubEnv('E2E_SECRET_TOKEN', 'from-the-environment');
    vi.stubEnv('E2E_SECRET_KEY', 'overridden-provider');
    vi.stubEnv('E2E_SECRET_PIN', 'pin-from-the-environment');
    const fields = ['Token', 'Key', 'Pin'].map((name) => ({ id: name.toLowerCase(), role: 'textbox', name, value: '' }));
    const fake = createFakeEngine({ scene: () => fields });
    // An entry left undefined still reads its E2E_SECRET_<NAME>, beside ones given in code.
    const context = await host(fake.engine, { app: FAKE_APP, secrets: { TOKEN: 'given-in-code', KEY: () => 'from-a-provider', PIN: undefined } });
    await context.app.open('/');
    await context.screen.getByLabel('Token').fill(secrets.get('TOKEN'));
    await context.screen.getByLabel('Key').fill(secrets.get('KEY'));
    await context.screen.getByLabel('Pin').fill(secrets.get('PIN'));
    expect(fake.callsOf(0, 'perform').map((call) => call.action).filter((action) => action?.kind === 'fill')).toMatchObject([
      { kind: 'fill', value: 'given-in-code' },
      { kind: 'fill', value: 'from-a-provider' },
      { kind: 'fill', value: 'pin-from-the-environment' },
    ]);
    await expect(context.screen.getByLabel('Token').fill(secrets.get('MISSING'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
      message: expect.stringContaining('launch({ secrets })'),
    });
  });

  it('refuses a storage Blob that expires while the engine prepares', async () => {
    const now = Date.now();
    using clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const expiring = createFakeEngine({ storage: true, storageExpiresAt: new Date(now + 1_000).toISOString() });
    const storage = await (await host(expiring.engine, { app: FAKE_APP })).storage.get();
    const onPrepare = vi.fn(() => { clock.mockReturnValue(now + 1_001); });
    const slow = createFakeEngine({ storage: true, preparedWorkers: 1, onPrepare });
    await expect(launch(slow.engine, { cwd: dir, app: FAKE_APP, storage })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(onPrepare).toHaveBeenCalledOnce();
    expect(slow.stats().opens).toBe(0);
  });

  describe('context.agent cache', () => {
    const checkout = async (session: Context, agent = 'default') => {
      await session.app.open('/');
      const result = await session.agent.act('checkout with the coupon', { agent });
      await session.screen.getByRole('status', 'Paid').waitFor();
      return result.cache?.mode;
    };

    it('isolates recordings by context and agent name, including outside a test', async () => {
      const cacheDir = path.join(dir, 'cache');
      const executor = scripted();
      const root = await host(createFakeEngine({ scene: shop }).engine, {
        app: FAKE_APP, cache: { dir: cacheDir, mode: 'read-write' },
        agents: { default: { executor }, express: { executor } },
      });
      const round = async (name?: string, agent?: string) => {
        await using session = await root.create({ name });
        return await checkout(session, agent);
      };
      for (const mode of ['missed', 'self-finalized']) {
        expect(await round()).toBe(mode);
        expect(await round('checkout')).toBe(mode);
        expect(await round('checkout', 'express')).toBe(mode);
        expect(await round('coupon')).toBe(mode);
      }
      expect(executor.calls).toBe(4);
      expect(recordings(cacheDir)).toHaveLength(4);
    });

    it('uses the live redaction ledger for the agent context', async () => {
      const cacheDir = path.join(dir, 'cache');
      const round = async (TOKEN: string) => {
        await using opened = await host(createFakeEngine({ scene: shop }).engine, {
          app: FAKE_APP, secrets: { TOKEN }, cache: { dir: cacheDir, mode: 'read-write' },
          agents: { default: { executor: scripted(), context: `Sign in with ${TOKEN}.` } },
        });
        return await checkout(opened);
      };
      expect(await round('first-token-1234')).toBe('missed');
      expect(await round('second-token-5678')).toBe('self-finalized');
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('inherits the launch cache and honors CI defaults, explicit modes and E2E_CACHE_DIR', async () => {
      vi.stubEnv('CI', 'true');
      const cacheDir = path.join(dir, 'from-env');
      vi.stubEnv('E2E_CACHE_DIR', cacheDir);
      const round = async (cache: 'read-write' | 'off' | { mode?: 'read-write' }) => {
        await using root = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: scripted() } }, cache });
        return await checkout(await root.create());
      };
      expect(await round({})).toBe('missed');
      expect(recordings(cacheDir)).toEqual([]);
      expect(await round('read-write')).toBe('missed');
      expect(recordings(cacheDir)).toHaveLength(1);
      expect(await round({})).toBe('self-finalized');
      expect(await round('off')).toBeUndefined();
    });
  });
});
