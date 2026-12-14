/** Launched core contexts, storage, secrets, timeouts, and link bases. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { launch, secrets, type Context, type SessionEvent, type WindowContext } from '@e2e-dev/core';
import { defineEngine } from '@e2e-dev/core/engine';
import { openCoreHost } from '@e2e-dev/core/lib/run/standalone';
import { resolveProjectConfig } from '@e2e-dev/core/lib/config/resolve';
import { createFakeEngine, FAKE_APP, FAKE_STORAGE, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import { shop } from '../helpers/core-shop.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { useCoreLaunches } from '../helpers/core-launches.ts';

/** A context a fake engine's `launch()` opens, its screens navigating. */
type FakeContext = Context<FakeEngineHandle['engine']>;

describe('e2e/core', { timeout: 60_000 }, () => {
  const { host, projectDir } = useCoreLaunches();

  it('launches straight into a context with screen, storage, and the engine members, and create() opens siblings at once', async () => {
    const fake = createFakeEngine({ scene: shop, gadget: true });
    const context = await host(fake.engine, { app: FAKE_APP });
    expect(context.platform).toBe('fake');
    await context.screen.navigate('/');
    expect(await context.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    const gadget = 'gadget' in context ? context.gadget : undefined;
    if (!gadget || typeof gadget !== 'object' || !('describe' in gadget) || typeof gadget.describe !== 'function') throw new Error('missing gadget.describe');
    expect(gadget.describe()).toBe('gadget on handle 0');
    // A program's context has no test's name or target, and its app has no deprecated members.
    for (const member of ['name', 'target', 'newSession', 'saveState', 'setDefaultTimeout', 'secret', 'baseUrl', 'launch', 'dispose', 'restart']) expect(member in context, member).toBe(false);
    for (const member of ['restart', 'clearState', 'back', 'screenshot', 'baseUrl']) expect(member in context.app, member).toBe(false);
    // Siblings open beside the first, any number at once, each on its own handle.
    const [second, third] = await Promise.all([context.create(), context.create()]);
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 3 });
    await second.close();
    await second.close();
    await context.close();
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 3, closes: 2, disposes: 0 });
    await expect(context.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    await third.app.open();
    expect(await third.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    const fourth = await third.create();
    await third.close();
    await expect(third.screen.getByTestId('sale-price').count()).rejects.toMatchObject({ code: 'CANCELLED' });
    await fourth.app.open();
    await fourth.close();
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 4, closes: 4, disposes: 1 });
  });

  it('lets two launches share one engine instance, each on a worker scope of its own', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    const first = await host(fake.engine);
    const second = await host(fake.engine);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, disposes: 0 });
    await first.close();
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, closes: 1, disposes: 1 });
    await second.close();
    expect(fake.events.filter((event) => event === 'prepare' || event === 'prepare.dispose')).toEqual(['prepare', 'prepare', 'prepare.dispose', 'prepare.dispose']);
  });

  it('gives a context the engine\'s screens, acted on and read each by itself', async () => {
    const fake = createFakeEngine({ scene: shop, screens: {} });
    const context = (await host(fake.engine, { app: FAKE_APP })) as FakeContext & WindowContext;
    expect([context.platform, context.metadata]).toEqual(['fake', {}]);
    await context.screen.navigate('/');
    fake.screens!.add('Popup');
    const [first, popup] = await context.screens();
    expect(await Promise.all([first!.title(), popup!.title()])).toEqual(['Main', 'Popup']);
    await popup!.getByRole('button', 'Add to cart').tap();
    expect([await popup!.getByRole('region', 'Cart').isVisible(), await context.screen.getByRole('region', 'Cart').isVisible()]).toEqual([true, false]);
  });

  it('refuses an engine\'s context member named as a core one, and opens nothing it would have shadowed', async () => {
    const fake = createFakeEngine({
      scene: shop,
      extend: () => () => ({ context: { close: async () => undefined } }),
    });
    await expect(host(fake.engine, { app: FAKE_APP })).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('the engine\'s context member "close" would replace the core one') });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('retires the worker when a launch whose fixtures failed cannot end its attempt', async () => {
    const fake = createFakeEngine({ onClose: () => { throw new Error('isolation did not close'); }, platform: 'kiosk' });
    const resolved = resolveProjectConfig({ targets: [{ name: 'kiosk', engine: fake.engine, app: FAKE_APP }] }, { projectRoot: projectDir(), env: {} });
    const worker = await openCoreHost({ config: resolved, target: resolved.targets[0]!, headed: false, env: {}, signal: new AbortController().signal, hostId: 'retire' });
    await expect(worker.openAttempt({
      signal: new AbortController().signal,
      environment: () => { throw new Error('fixtures broke'); },
    })).rejects.toThrow('fixtures broke');
    const reuse = await worker.openAttempt({ signal: new AbortController().signal }).then(() => 'opened', (cause: unknown) => cause);
    expect(reuse).toMatchObject({ code: 'WORKER_PROTOCOL' });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
    expect((await worker.close()).map((error) => error.message).join('\n')).toContain('isolation did not close');
  });

  it('has no deadline even when a context stays open past 24.9 days', async () => {
    const fake = createFakeEngine();
    const context = await host(fake.engine);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 2_147_483_648);
    try {
      await expect(context.close()).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('closes an e2e mcp test whose beforeAll hook failed with no close errors, and the engine opens again', async () => {
    const attemptModule = new URL('../../dist/mcp/attempt.js', import.meta.url).href;
    const standaloneTestModule = new URL('../../dist/run/standalone-test.js', import.meta.url).href;
    const resolveRunModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
    const { openStandaloneAttempt } = (await import(attemptModule)) as typeof import('../../src/mcp/attempt.ts');
    const { selectStandaloneTest } = (await import(standaloneTestModule)) as typeof import('../../src/run/standalone-test.ts');
    const { resolveConfig } = (await import(resolveRunModule)) as typeof import('../../src/config/resolve-run.ts');
    writeFileSync(path.join(projectDir(), 'hooks.e2e.ts'), `import { beforeAll, test } from 'e2e';
beforeAll(() => { throw new Error('db down'); });
test('needs db', async () => {});
`);
    const fake = createFakeEngine({ platform: 'kiosk' });
    const resolved = resolveConfig({ targets: [{ name: 'kiosk', engine: fake.engine, app: FAKE_APP }], tests: ['hooks.e2e.ts'] }, { projectRoot: projectDir(), env: {} });
    const selected = await selectStandaloneTest(resolved, resolved.targets[0]!, 'hooks.e2e.ts', 'before-all-test');
    const mcpAttempt = await openStandaloneAttempt({
      config: resolved, target: resolved.targets[0]!, headed: false, env: {}, signal: new AbortController().signal, timeoutMs: 60_000, test: selected,
    });
    let closeErrors: readonly unknown[];
    try {
      const outcome = await mcpAttempt.test!.run();
      expect(outcome.status).toBe('failed');
    } finally {
      closeErrors = await mcpAttempt.close();
    }
    expect(closeErrors).toEqual([]);

    const reopened = await host(fake.engine, { app: FAKE_APP });
    expect(reopened.platform).toBe('kiosk');
  });

  it('runs past screen.pause() right away in a program', async () => {
    const fake = createFakeEngine({ scene: shop });
    const context = await host(fake.engine, { app: FAKE_APP });
    await context.screen.navigate('/');
    await context.screen.pause();
    expect(await context.screen.getByTestId('sale-price').textContent()).toBe('39,000');
  });

  it('names a worker\'s artifact folders after its token, so a platform that is a secret\'s value never reaches a path', async () => {
    const secret = 'private-label';
    const artifactsDir = path.join(projectDir(), 'kept');
    const context = await host(defineEngine({
      name: 'labelled', platform: secret, version: '1',
      start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
    }), {
      secrets: { LABEL: secret }, artifactsDir,
    });
    await context.close();
    const entries = readdirSync(artifactsDir, { recursive: true }).map(String);
    expect(entries.some((entry) => /(^|[\\/])core[\\/]host-[0-9a-f]{24}-[^\\/]+$/.test(entry))).toBe(true);
    expect(entries.filter((entry) => entry.includes(secret))).toEqual([]);
  });

  it('keeps the downloads a context reported before it was disposed of, and none the engine reports after', async () => {
    const fake = createFakeEngine();
    const artifactsDir = path.join(projectDir(), 'kept');
    const context = await host(fake.engine, { app: FAKE_APP, artifactsDir });
    const sibling = await context.create();
    fake.emit(1, { type: 'download', data: new Blob(['before.txt']), suggestedFilename: 'before.txt' });
    await sibling.close();
    fake.emit(1, { type: 'download', data: new Blob(['after.txt']), suggestedFilename: 'after.txt' });
    await context.close();
    const kept = readdirSync(artifactsDir, { recursive: true }).map(String).filter((entry) => /[\\/]downloads[\\/]/.test(entry));
    expect(kept.map((entry) => readFileSync(path.join(artifactsDir, entry), 'utf8'))).toEqual(['before.txt']);
  });

  it('hands onEvent the engine\'s notices, redacted, the app\'s events, and background failures, and ignores what it throws', async () => {
    const fake = createFakeEngine({
      onStart: (options) => options.onEvent({ type: 'notice', message: 'booting with launch-notice-token-1' }),
    });
    const heard: SessionEvent[] = [];
    const context = await launch(fake.engine, {
      app: FAKE_APP,
      cwd: projectDir(),
      secrets: { NOTICE_TOKEN: 'launch-notice-token-1' },
      onEvent: (event) => {
        heard.push(event);
        throw new Error('the listener broke');
      },
    });
    fake.emit(0, { type: 'notice', message: 'leased launch-notice-token-1' });
    fake.emit(0, { type: 'console', level: 'error', text: 'boom' });
    fake.emit(0, { type: 'download', data: new Blob(['a']), suggestedFilename: 'a.txt' });
    fake.emit(0, { type: 'error', error: new Error('a route handler threw') });
    await expect(context.close()).rejects.toThrow(/a route handler threw/);
    expect(heard.map((event) => event.type)).toEqual(['notice', 'notice', 'console', 'error']);
    const notices = heard.flatMap((event) => (event.type === 'notice' ? [event.message] : []));
    expect(notices).toEqual(['booting with <secret:NOTICE_TOKEN>', 'leased <secret:NOTICE_TOKEN>']);
    expect(notices.join('\n')).not.toContain('launch-notice-token-1');
  });

  it('hands onEvent the app\'s events with every secret redacted, and ignores an async listener that rejects', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    onTestFinished(() => void process.off('unhandledRejection', record));
    const fake = createFakeEngine();
    const heard: SessionEvent[] = [];
    const context = await host(fake.engine, {
      app: FAKE_APP,
      secrets: { API_TOKEN: 'launch-event-token-1' },
      onEvent: async (event) => {
        heard.push(event);
        throw new Error('the async listener broke');
      },
    });
    fake.emit(0, { type: 'console', level: 'error', text: 'token launch-event-token-1' });
    fake.emit(0, { type: 'network', method: 'GET', url: 'https://app.test/?t=launch-event-token-1', status: 500 });
    fake.emit(0, { type: 'navigation', line: 'navigated to /?t=launch-event-token-1' });
    await context.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard.map((event) => event.type)).toEqual(['console', 'network', 'navigation']);
    expect(JSON.stringify(heard)).not.toContain('launch-event-token-1');
    expect(unhandled).toEqual([]);
  });

  it('refuses what is not an engine, an option or app key it does not take, and a relative artifactsDir resolves from cwd', async () => {
    const web = () => createFakeEngine().engine;
    await expect(launch(web as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('got a function') });
    await expect(launch(undefined as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('launch(web())') });
    await expect(launch({ name: 'toy', version: '1.0.0' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('engine "toy": platform must be a non-empty string') });
    for (const removed of [{ env: {} }, { handleSignals: false }]) {
      await expect(launch(web(), { cwd: projectDir(), ...removed } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`has no key "${Object.keys(removed)[0]}"`) });
    }
    await expect(launch(web(), { cwd: projectDir(), storage: 'saved' as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('Blob') });
    for (const refused of [{ environment: 'staging' }, { command: 'pnpm dev' }, { readyUrl: 'http://127.0.0.1:9/health' }]) {
      await expect(host(web(), { app: { ...FAKE_APP, ...refused } as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`launch app does not take ${Object.keys(refused)[0]}`) });
    }
    // Every other key is the engine's to check: one its validate takes passes, one it refuses is a config error.
    const validated: unknown[] = [];
    const flavored = defineEngine({ name: 'flavored', version: '1.0.0', platform: 'fake', start: createFakeEngine().engine.start!, validate: (declared) => {
      validated.push(declared['flavor']);
      if (declared['flavor'] !== 'beta') throw new Error(`flavor must be beta, got ${String(declared['flavor'])}`);
      return {};
    } });
    const flavoredApp = (flavor: string) => ({ ...FAKE_APP, flavor });
    await expect(host(flavored, { app: flavoredApp('alpha') })).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('flavor must be beta, got alpha') });
    await (await host(flavored, { app: flavoredApp('beta') })).close();
    expect(validated).toEqual(['alpha', 'beta']);
    const context = await host(createFakeEngine({ scene: shop, artifacts: true }).engine, { app: FAKE_APP, artifactsDir: 'shots' });
    await context.screen.navigate('/');
    expect(await context.screen.screenshot('product')).toContain(path.join(projectDir(), 'shots'));
    expect(String(context)).toBe('[object Object]');
  });

  it('says a disposed context is disposed of, and redacts a secret from the error an operation throws', async () => {
    const fake = createFakeEngine({
      scene: shop,
      onNavigate: (url) => { if (url.endsWith('/broken')) throw new Error('the page printed hunter2-secret and stopped'); },
    });
    const context = await host(fake.engine, { app: FAKE_APP, secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    const failure = await context.screen.navigate('/broken').then(() => undefined, (cause: Error) => cause);
    // Whatever an engine throws reaches the program with a code.
    expect(failure).toMatchObject({ code: expect.any(String), message: expect.stringContaining('the page printed') });
    expect(`${failure?.message} ${failure?.stack} ${String((failure?.cause as Error | undefined)?.message)}`).not.toContain('hunter2-secret');
    await context.close();
    await expect(context.screen.getByRole('button', 'Add to cart').tap()).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('the context is disposed of') });
    await expect(context.screen.navigate('/')).rejects.toMatchObject({ code: 'CANCELLED' });
    // A read reaches the engine with no step around it, and says the same.
    await expect(context.screen.getByTestId('sale-price').count()).rejects.toMatchObject({ code: 'CANCELLED', message: 'the context is disposed of' });
  });

  it('cancels only the closing context\'s running calls, each by name at its own line', async () => {
    const slow = gate();
    const fake = createFakeEngine({ scene: shop, onNavigate: (url) => (url.endsWith('/slow') ? slow.promise : undefined) });
    const root = await host(fake.engine, { app: FAKE_APP });
    const sibling = await root.create();
    await sibling.screen.navigate('/');
    const missing = sibling.screen.getByRole('button', 'Missing');
    const failed = (call: Promise<unknown>) => call.then(() => undefined, (cause: Error) => cause);
    // A step that returns its own promise and one an async method wraps end the same way.
    const tap = failed(missing.tap());
    const wait = failed(missing.waitFor());
    // Disposing is how a program cancels: what it cut is the caller's to handle, never a failure of the dispose.
    await sibling.close();
    for (const [failure, api] of [[await tap, 'locator.tap'], [await wait, 'locator.waitFor']] as const) {
      expect(failure).toMatchObject({ code: 'CANCELLED' });
      expect(failure?.message.startsWith(`the context was disposed of while ${api} "`), failure?.message).toBe(true);
      expect(failure?.message.endsWith('" was running'), failure?.message).toBe(true);
      expect(failure?.stack).toContain(path.basename(import.meta.filename));
    }
    const next = await root.create();
    const open = failed(next.screen.navigate('/slow'));
    const own = failed(root.screen.navigate('/slow'));
    await root.close();
    slow.open();
    expect(await own).toMatchObject({ code: 'CANCELLED', message: 'the context was disposed of while screen.navigate "/slow" was running' });
    expect(await open).toBeUndefined();
    await next.close();
    // A call made after the dispose has nothing to name.
    await expect(next.screen.navigate('/')).rejects.toMatchObject({ code: 'CANCELLED', message: 'the context is disposed of' });
  });

  it('reads storage as a Blob and restores it into a launch or a sibling of the same engine', async () => {
    const fake = createFakeEngine({ scene: shop, storage: true });
    const context = await host(fake.engine, { app: FAKE_APP });
    const storage = await context.storage.get();
    expect(storage).toBeInstanceOf(Blob);
    expect(new Uint8Array(await storage.arrayBuffer())).toEqual(FAKE_STORAGE);

    const sibling = await context.create({ storage });
    await sibling.storage.set(storage);
    // An engine with no reset cannot clear, and says so with nothing of its own attached.
    await expect(sibling.storage.clear()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await sibling.close();
    await (await host(fake.engine, { app: FAKE_APP, storage })).close();
    expect(fake.restoredStates).toHaveLength(3);
    for (const restored of fake.restoredStates) expect(new Uint8Array(await restored.data.arrayBuffer())).toEqual(FAKE_STORAGE);
    await expect(context.storage.set('saved' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(context.create({ storage: {} as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(context.create({ nmae: 'second' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('fails a storage read with the error classified and redacted, carrying no engine cause', async () => {
    const fake = createFakeEngine({
      storage: true,
      onCapture: () => { throw Object.assign(new Error('capture failed with capture-secret-123'), { leaked: 'capture-secret-123' }); },
    });
    const context = await host(fake.engine, { app: FAKE_APP, secrets: { CAPTURE: 'capture-secret-123' } });
    const failure: unknown = await context.storage.get().then(() => undefined, (cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(String((failure as Error).message)).not.toContain('capture-secret-123');
    expect((failure as Error).cause).toBeUndefined();
  });

  it('redacts in each context the values every other launch was given while it is open', async () => {
    const BROWSER = 'browser-only-secret-5511';
    const PHONE = 'phone-only-secret-8823';
    const showing = (text: string) => (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text }];
    const browser = await host(createFakeEngine({ scene: showing(`the phone sent ${PHONE}`) }).engine, { app: FAKE_APP, secrets: { BROWSER }, timeout: 200 });
    await browser.screen.navigate('/');
    expect(await browser.screen.tree()).toContain(PHONE);

    // A context opened before the other launch redacts its values from the moment it declares them; one opened after does too.
    const phone = await host(createFakeEngine({ scene: showing(`the browser sent ${BROWSER}`) }).engine, { app: FAKE_APP, secrets: { PHONE } });
    expect(await browser.screen.tree()).toContain('the phone sent <secret:PHONE>');
    await phone.screen.navigate('/');
    expect(await phone.screen.tree()).toContain('the browser sent <secret:BROWSER>');

    const failure = await browser.screen.getByText(PHONE).tap().then(() => undefined, (cause: Error) => cause);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', message: expect.stringContaining('<secret:PHONE>'), details: { locator: expect.stringContaining('<secret:PHONE>') } });
    expect(`${failure?.message} ${failure?.stack} ${JSON.stringify((failure as { details?: unknown }).details)}`).not.toContain(PHONE);

    const sibling = await phone.create();
    await phone.close();
    expect(await browser.screen.tree()).toContain('the phone sent <secret:PHONE>');
    await sibling.close();
    expect(await browser.screen.tree()).toContain(PHONE);
  });

  it('hands secrets out by name and redacts their values from what the screen reads', async () => {
    const fake = createFakeEngine({ scene: () => [{ id: 'password', role: 'textbox', name: 'Password', value: '' }] });
    const context = await host(fake.engine, { app: FAKE_APP, secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    await context.screen.navigate('/');
    await expect(context.screen.getByLabel('Password').fill(secrets.get('NOPE'))).rejects.toMatchObject({ code: 'SECRET_UNAVAILABLE' });
    await context.screen.getByLabel('Password').fill(secrets.get('SHOP_PASSWORD'));
    expect(fake.callsOf(0, 'perform').map((call) => call.action).findLast((action) => action?.kind === 'fill')).toMatchObject({ kind: 'fill', value: 'hunter2-secret', sensitive: true });
    expect(await context.screen.tree()).not.toContain('hunter2-secret');
  });

  it('bounds each operation by the launch timeout, the agent\'s engine operations too, with no context deadline', async () => {
    const fake = createFakeEngine({ scene: shop });
    const observer = { name: 'observer', version: '1', runStep: async (step: StepExecutorContext) => { await step.observe(); return { status: 'passed' as const, summary: 'looked' }; } };
    const context = await host(fake.engine, { app: FAKE_APP, timeout: 200, agents: { default: { executor: observer } } });
    await context.screen.navigate('/');
    const started = Date.now();
    await expect(context.screen.getByRole('button', 'Missing').tap()).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(launch(fake.engine, { cwd: projectDir(), timeout: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const before = fake.operations.length;
    await context.agent.act('look at the page');
    const observes = fake.operations.slice(before).filter((operation) => operation.method === 'observe');
    expect(observes.length).toBeGreaterThan(0);
    for (const operation of observes) expect(operation.timeoutMs).toBeLessThanOrEqual(200);
  });

  it('gives a navigation the long default until launch sets a timeout, which then bounds it too', async () => {
    const device = () => createFakeEngine({ device: true, links: true, scene: shop });
    const app = { bundleId: 'com.example.shop', linkBase: 'shopapp://' };
    const navigateTimeout = async (fake: ReturnType<typeof device>, context: FakeContext) => {
      const before = fake.operations.length;
      await context.screen.navigate('/cart');
      return fake.operations.slice(before).find((operation) => operation.method === 'navigate')!.timeoutMs;
    };
    const plain = device();
    expect(await navigateTimeout(plain, await host(plain.engine, { app }))).toBeGreaterThan(60_000);
    const bounded = device();
    expect(await navigateTimeout(bounded, await host(bounded.engine, { app, timeout: 5_000 }))).toBeLessThanOrEqual(5_000);
  });

  it('hands screen.navigate(path) to a device engine as written, for its navigate to resolve against its link base', async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: shop });
    const context = await host(fake.engine, { app: { bundleId: 'com.example.shop', linkBase: 'shopapp://' } });
    await context.screen.navigate('/products/A-1001');
    await context.screen.navigate('https://shop.example.com/orders/42');
    expect(fake.callsOf(0, 'session').filter((call) => call.method === 'navigate').map((call) => call.url)).toEqual([
      '/products/A-1001',
      'https://shop.example.com/orders/42',
    ]);
    const nowhere = await host(createFakeEngine({ device: true }).engine, { app: { bundleId: 'com.example.shop' } });
    await expect(nowhere.screen.navigate('/orders')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(nowhere.screen.back()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});
