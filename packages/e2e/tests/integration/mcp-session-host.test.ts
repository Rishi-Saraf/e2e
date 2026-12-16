/**
 * The session host in-process on the fake engine: the headed flag reaches the
 * engine, an idle session closes itself, the TTL ends a live session,
 * sessions open side by side up to the limit, hold their
 * engine and config until their attempt is gone, and share one app process,
 * a session opens on a named engine where the project has no config file,
 * a shutdown cancels sessions still opening and waits for them, a cancelled
 * open stops what it started, an `open_session` that fails
 * after the attempt opened tears the attempt down and leaves the host ready
 * for the next one, a session records video only when the agent asks, and
 * every open reports one usage summary when it ends.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFakeEngine, FAKE_APP, type FakeEngineBehavior, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { gate } from '../helpers/gate.ts';
import { startupLog, writeStartupScripts } from '../helpers/startup-scripts.ts';
import type { EngineSession } from '../../src/mcp/config.ts';
import type { McpSessionSummary } from '../../src/mcp/usage.ts';
import type { RecordingMode } from '../../src/types/project.ts';
import type { TargetApp } from '../../src/types/project.ts';

const sessionModule = new URL('../../dist/mcp/session.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/mcp/session.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const secretsModule = '@e2e-dev/core/lib/secrets';
const { credentials, secrets } = (await import(secretsModule)) as typeof import('@e2e-dev/core/lib/secrets');
const agentModule = '@e2e-dev/core/lib/agent/public';
const { defineTool } = (await import(agentModule)) as typeof import('@e2e-dev/core/lib/agent/public');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fake engines made one per loaded config, as a config file loaded afresh
 * makes them: the nth load gets the nth behavior, the last one repeating.
 */
function engines(...behaviors: FakeEngineBehavior[]): { readonly next: () => FakeEngineHandle; readonly made: FakeEngineHandle[] } {
  const made: FakeEngineHandle[] = [];
  const next = (): FakeEngineHandle => {
    const handle = createFakeEngine({ platform: 'kiosk', ...behaviors[Math.min(made.length, behaviors.length - 1)] });
    made.push(handle);
    return handle;
  };
  return { next, made };
}

describe('SessionHost', { timeout: 60_000 }, () => {
  let dir: string;
  let logs: string[];

  interface HostOptions {
    readonly headed?: boolean;
    readonly idleMs?: number;
    readonly ttlMs?: number;
    readonly maxSessions?: number;
    readonly maxSteps?: number;
    readonly video?: RecordingMode;
    /** The target's app; the fake's own URL by default. */
    readonly app?: TargetApp;
    /** Holds every config load until it settles. */
    readonly loaded?: Promise<void>;
    /** Runs while a config file evaluates, as its top-level code would. */
    readonly evaluate?: (configPath: string) => void;
    readonly onSessionEnd?: (summary: McpSessionSummary) => void;
    /** Project tools under `agents.default.tools`. */
    readonly tools?: Record<string, ReturnType<typeof defineTool>>;
    /** Secrets the config declares beside the admin credential. */
    readonly secrets?: Record<string, string>;
    /** The config's `services`. */
    readonly services?: Record<string, unknown>;
    /** Told what each `engine` session asked for. */
    readonly onEngineSession?: (session: EngineSession) => void;
  }

  /**
   * A host whose configs take their engine from `engine`, called once per
   * load: `() => fake` shares one instance across sessions, as an engine a
   * package creates would; `engines().next` gives each session its own.
   */
  const host = (engine: () => FakeEngineHandle, options: HostOptions = {}) =>
    new SessionHost({
      locateConfig: (requested) => path.join(dir, requested ?? 'e2e.config.ts'),
      loadConfig: async (configPath) => {
        await options.loaded;
        options.evaluate?.(configPath);
        const config = resolveConfig(
          {
            targets: [{ name: 'kiosk', engine: engine().engine, app: options.app ?? FAKE_APP }],
            credentials: { admin: { username: 'admin', password: 'kiosk-pw' } },
            ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
            ...(options.services === undefined ? {} : { services: options.services }),
            ...(options.video === undefined ? {} : { video: options.video }),
            ...(options.tools === undefined ? {} : { agents: { default: { tools: options.tools, maxSteps: options.maxSteps } } }),
          } as never,
          { projectRoot: dir, env: {}, configPath },
        );
        return { ...config, configPath };
      },
      loadEngineConfig: async (session) => {
        options.onEngineSession?.(session);
        return resolveConfig({ targets: [{ engine: engine().engine, ...(session.app === undefined ? {} : { app: session.app }) }] } as never, { projectRoot: dir, env: {} });
      },
      env: {},
      headed: options.headed ?? false,
      log: (level, message) => logs.push(`${level}: ${message}`),
      idleMs: options.idleMs,
      ttlMs: options.ttlMs,
      maxSessions: options.maxSessions,
      onSessionEnd: options.onSessionEnd,
    });

  const sessionId = (text: string): string => /^Session (\S+) open/.exec(text)![1]!;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-mcp-host-'));
    logs = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('boots the engine headed when asked and headless otherwise', async () => {
    const fake = createFakeEngine();
    const headed = host(() => fake, { headed: true });
    const text = await headed.open({});
    expect(text).toContain('), headed;');
    expect(fake.starts[0]?.headed).toBe(true);
    await headed.close('done');
    const headless = host(() => fake, { headed: false });
    await headless.open({});
    expect(fake.starts[1]?.headed).toBe(false);
    await headless.close('done');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });

  it('opens an app.url through openApp when the handle cannot navigate', async () => {
    const fake = createFakeEngine({ device: true });
    const reader = host(() => fake, { app: { url: 'https://example.test/store/' } });
    try {
      expect(await reader.open({})).toContain('Screen: revision');
      expect(fake.operations.map(({ method }) => method).filter((name) => name === 'restart' || name === 'observe').slice(0, 2)).toEqual(['restart', 'observe']);
    } finally {
      await reader.close('done');
    }
  });

  it('drafts the configured URL on a handle with navigate and no openApp', async () => {
    const browser = host(engines({ navigateOnly: true }).next, { app: { url: 'https://example.test/store/' } });
    const id = sessionId(await browser.open({}));
    const draft = await browser.call(id, 'test_lines', {}, { signal: new AbortController().signal });
    expect(draft.content).toEqual([expect.objectContaining({ text: expect.stringContaining('await screen.navigate("/store/");') })]);
    await browser.close('done');
  });

  it('says how the engine opened the pinned app when it logged that, not that it launched it fresh', async () => {
    const fake = createFakeEngine({ device: true, restartLog: 'attached to the copy of Greeter the user already runs (process 42)' });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    const text = await device.open({});
    expect(text).toContain('App: com.example.greeter; attached to the copy of Greeter the user already runs (process 42).\n');
    expect(text).not.toContain('launched fresh');
    await device.close('done');
  });

  it("launches a device target's pinned app before the first observation", async () => {
    const fake = createFakeEngine({ device: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    const text = await device.open({});
    expect(text).toContain('App: com.example.greeter, launched fresh.');
    expect(text).toMatch(/\n\nScreen: revision \S+, path \/, \d+ nodes, not listed\..*$/);
    const methods = fake.operations.map((operation) => operation.method);
    expect(methods.indexOf('restart')).toBeGreaterThan(-1);
    expect(methods.indexOf('restart')).toBeLessThan(methods.indexOf('observe'));
    await device.close('done');
  });

  it("opens a path on a device target through its app.linkBase, after the pinned app launched", async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter', linkBase: 'greeter://' } });
    const text = await device.open({ path: '/orders/42' });
    expect(text).toContain('Session ');
    const methods = fake.operations.map((operation) => operation.method);
    expect(methods.indexOf('restart')).toBeLessThan(methods.indexOf('navigate'));
    expect(fake.callsOf(0, 'session').filter((call) => call.method === 'navigate').map((call) => call.url)).toEqual(['/orders/42']);
    await device.close('done');
  });

  it('refuses a path on a device target with neither app.url nor app.linkBase, and tears the attempt down', async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }] });
    const device = host(() => fake, { app: { bundleId: 'com.example.greeter' } });
    await expect(device.open({ path: '/orders/42' })).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
    // The host is ready for the next session.
    expect(await device.open({})).toContain('App: com.example.greeter, launched fresh.');
    await device.close('done');
  });

  it("lets open_session's headed override the server's default either way", async () => {
    const fake = createFakeEngine();
    const summaries: McpSessionSummary[] = [];
    const onSessionEnd = (summary: McpSessionSummary): void => void summaries.push(summary);
    const headless = host(() => fake, { headed: false, onSessionEnd });
    expect(await headless.open({ headed: true })).toContain('), headed;');
    await headless.close('done');
    const headed = host(() => fake, { headed: true, onSessionEnd });
    expect(await headed.open({ headed: false })).toContain('), headless;');
    await headed.close('done');
    expect(fake.starts.map((start) => start.headed)).toEqual([true, false]);
    expect(summaries.map((summary) => summary.headed)).toEqual([true, false]);
  });

  it('closes an idle session and disposes the engine', async () => {
    const fakes = engines();
    const idle = host(fakes.next, { idleMs: 100 });
    await idle.open({});
    expect(idle.isOpen).toBe(true);
    await expect.poll(() => idle.isOpen, { timeout: 5_000 }).toBe(false);
    expect(logs.some((line) => line.includes('idle for'))).toBe(true);
    expect(fakes.made[0]!.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('ends a session at its deadline', async () => {
    const fakes = engines();
    const short = host(fakes.next, { ttlMs: 500 });
    await short.open({});
    await expect.poll(() => short.isOpen, { timeout: 5_000 }).toBe(false);
    await expect.poll(() => logs.some((line) => line.includes('exceeded its 500 ms timeout')), { timeout: 5_000 }).toBe(true);
    expect(fakes.made[0]!.stats()).toMatchObject({ closes: 1, disposes: 1 });
  });

  it('keeps the credential registry of a session opened while the previous one closes', async () => {
    const fakes = engines();
    const first = host(fakes.next);
    await first.open({});
    const closing = first.close('done');
    const second = host(fakes.next);
    await second.open({});
    await closing;
    expect(credentials.user('admin').username).toBe('admin');
    await second.close('done');
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('opens sessions side by side up to the limit, and a call names its session while several are open', async () => {
    const fakes = engines();
    const pair = host(fakes.next, { maxSessions: 2 });
    const opened = await Promise.all([pair.open({}), pair.open({})]);
    const [first, second] = opened.map(sessionId) as [string, string];
    expect(first).not.toBe(second);
    expect(opened[0]).toContain(`Pass session "${first}" to tools, call, and close_session.`);
    await expect(pair.open({})).rejects.toMatchObject({
      code: 'SESSION_OPEN',
      message: `no session slot is free (e2e mcp --max-sessions 2): ${first} on "kiosk", ${second} on "kiosk"; close_session one first`,
    });
    expect(() => pair.catalog(undefined, undefined)).toThrow(`2 sessions are open; pass session to name one: ${first} on "kiosk", ${second} on "kiosk"`);
    expect(pair.catalog(second, undefined)).toContain(`Session ${second} on target "kiosk"`);
    await expect(pair.close('done')).rejects.toMatchObject({ code: 'SESSION_REQUIRED' });

    expect(await pair.close('done', first)).toContain(`Session ${first} closed (done)`);
    expect(() => pair.catalog(first, undefined)).toThrow(`session "${first}" ended: done; call open_session for a new one`);
    expect(pair.catalog(undefined, undefined)).toContain(`Session ${second} on target "kiosk"`);
    expect(await pair.closeAll('server shutdown')).toContain(`Session ${second} closed (server shutdown)`);
    expect(await pair.closeAll('server shutdown')).toBeUndefined();
    const each = expect.objectContaining({ opens: 1, closes: 1, disposes: 1 });
    expect(fakes.made.map((fake) => fake.stats())).toEqual([each, each]);
  });

  it('counts a session booting its first screen once against the limit', async () => {
    const navigating = gate();
    const held = gate();
    const pair = host(engines({ onNavigate: () => (navigating.open(), held.promise) }, {}).next, { maxSessions: 2 });
    const first = pair.open({});
    await navigating.promise;
    const second = sessionId(await pair.open({}));
    held.open();
    const firstId = sessionId(await first);
    expect(second).not.toBe(firstId);
    await pair.close('done', firstId);
    await pair.close('done', second);
  });

  it('refuses a second session on an engine instance another session drives', async () => {
    const fake = createFakeEngine();
    const shared = host(() => fake, { maxSessions: 2 });
    const first = sessionId(await shared.open({}));
    await expect(shared.open({})).rejects.toMatchObject({
      code: 'ENGINE_IN_USE',
      message: `target "kiosk" gets its engine instance from a package, so every session shares it, and session ${first} is driving it; create the engine in the config or a file it imports by path, or close_session ${first} first`,
    });
    await shared.close('done');
    expect(await shared.open({})).toContain('\n\nScreen: revision ');
    await shared.close('done');
  });

  it('holds the engine of a session that failed to open until its attempt is disposed', async () => {
    const disposing = gate();
    const released = gate();
    let observes = 0;
    let disposes = 0;
    const fake = createFakeEngine({
      observe: () => {
        if (observes++ === 0) throw new Error('screen unavailable');
      },
      onDispose: () => {
        if (disposes++ > 0) return undefined;
        disposing.open();
        return released.promise;
      },
    });
    const shared = host(() => fake, { maxSessions: 2 });
    const failing = shared.open({});
    await disposing.promise;
    await expect(shared.open({})).rejects.toMatchObject({ code: 'ENGINE_IN_USE' });
    released.open();
    await expect(failing).rejects.toThrow(/screen unavailable/);
    expect(await shared.open({})).toContain('\n\nScreen: revision ');
    await shared.close('done');
  });

  it('holds the slot, the engine, and the config of a closing session until its attempt is disposed', async () => {
    const disposing = gate();
    const released = gate();
    const fake = createFakeEngine({
      onDispose: () => {
        disposing.open();
        return released.promise;
      },
    });
    // The first two loads get the closing session's engine; the rest a fresh one each.
    const loads = [fake, fake];
    const single = host(() => loads.shift() ?? createFakeEngine(), { maxSessions: 2 });
    const id = sessionId(await single.open({}));
    const closing = single.close('done', id);
    await disposing.promise;
    const again = single.close('again', id);
    expect(() => single.catalog(id, undefined)).toThrow(`session "${id}" is closing (done)`);
    await expect(single.open({})).rejects.toMatchObject({ code: 'ENGINE_IN_USE' });
    await expect(single.open({ config: 'other.config.ts' })).rejects.toMatchObject({ code: 'CONFIG_IN_USE' });
    released.open();
    expect(await closing).toContain(`Session ${id} closed (done)`);
    expect(await again).toBe(await closing);
    expect(await single.open({})).toContain('\n\nScreen: revision ');
    await single.close('done');
  });

  it('refuses a session on another config while one is open', async () => {
    const mixed = host(engines().next, { maxSessions: 2 });
    const first = sessionId(await mixed.open({}));
    await expect(mixed.open({ config: 'other.config.ts' })).rejects.toMatchObject({
      code: 'CONFIG_IN_USE',
      message: `session ${first} is open on config ${path.join(dir, 'e2e.config.ts')}; sessions open at once share one config, because credentials and secrets resolve process-wide; open this one the same way, or close every session on it first`,
    });
    await mixed.close('done');
    expect(await mixed.open({ config: 'other.config.ts' })).toContain(`config ${path.join(dir, 'other.config.ts')}`);
    await mixed.close('done');
  });

  it('opens sessions on a named engine without a config file, apart from sessions on one', async () => {
    const asked: EngineSession[] = [];
    const bare = host(engines().next, { maxSessions: 3, onEngineSession: (session) => asked.push(session) });
    const text = await bare.open({ engine: { package: '@acme/kiosk', options: { lane: 2 } }, app: FAKE_APP });
    expect(text).toContain('), headless; no config file: one target on @acme/kiosk, every other setting at its default.');
    expect(text).toContain(`App: ${FAKE_APP.url}/`);
    expect(asked).toEqual([{ package: '@acme/kiosk', options: { lane: 2 }, app: FAKE_APP }]);
    // Engine sessions hold no secrets, so a second one opens beside the first; a config's session does not.
    const second = sessionId(await bare.open({ engine: '@acme/other' }));
    await expect(bare.open({})).rejects.toMatchObject({ code: 'CONFIG_IN_USE', message: expect.stringContaining('is open on engine defaults, with no config file;') });
    expect(asked[1]).toEqual({ package: '@acme/other' });
    await bare.close('done', second);
    await bare.close('done');
  });

  it('keeps ad-hoc engine sessions lean without test-authoring noise or per-action locator probes, with testLines opt-in', async () => {
    const fakes = engines({ scene: () => [{ id: 'save', role: 'button', name: 'Save' }] });
    const bare = host(fakes.next);
    const signal = new AbortController().signal;
    const opened = await bare.open({ engine: '@e2e-dev/desktop', app: FAKE_APP });
    const id = sessionId(opened);
    try {
      expect(opened).not.toContain('npx e2e init');
      expect(opened).not.toContain('e2e://guide');
      expect(opened).not.toContain('Every action prints the test line');
      expect(opened).not.toContain('- locate ');
      expect(opened).not.toContain('- test_lines');
      expect(opened).not.toContain('expect(locator):');
      expect(opened).not.toContain('services: the config');
      expect(opened).not.toContain('Secrets: fill(');

      const observed = await bare.call(id, 'observe', {}, { signal });
      const observeText = observed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      const saveId = /#(n\d+) button "Save"/.exec(observeText)?.[1] ?? /#(\S+) button "Save"/.exec(observeText)![1]!;
      const locatesBefore = fakes.made[0]!.operations.filter((op) => op.method === 'locate').length;
      const tapped = await bare.call(id, 'tap', { target: saveId }, { signal });
      const tapText = tapped.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(tapped.isError).not.toBe(true);
      expect(tapText).toContain(`Tapped #${saveId}.`);
      expect(tapText).not.toContain('Test line:');
      expect(tapText).not.toContain('No test line:');
      // No live locator probe ran for test-line generation.
      expect(fakes.made[0]!.operations.filter((op) => op.method === 'locate')).toHaveLength(locatesBefore);

      // Lean run_code labels outcomes as Steps rather than Test lines.
      const script = await bare.call(id, 'run_code', { code: "await screen.getByRole('button', 'Save').tap();" }, { signal });
      const scriptText = script.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(script.isError).not.toBe(true);
      expect(scriptText).toContain('Steps: 1.');
      expect(scriptText).not.toContain('Test lines:');
    } finally {
      await bare.close('done', id);
    }

    // Opting out of testLines in a config-file session keeps services/Secrets in run_code prose.
    const configLean = await bare.open({ testLines: false });
    const configLeanId = sessionId(configLean);
    try {
      expect(configLean).not.toContain('- locate ');
      expect(configLean).not.toContain('- test_lines');
      expect(configLean).not.toContain('Every action prints the test line');
      expect(configLean).toContain('services: the config');
      expect(configLean).toContain('Secrets: fill(');
    } finally {
      await bare.close('done', configLeanId);
    }

    // Opting into testLines restores locate, test_lines, and per-action test lines.
    const opted = await bare.open({ engine: '@e2e-dev/desktop', app: FAKE_APP, testLines: true });
    const optedId = sessionId(opted);
    try {
      expect(opted).toContain('- locate ');
      expect(opted).toContain('- test_lines');
      expect(opted).toContain('e2e://guide');
      const observed = await bare.call(optedId, 'observe', {}, { signal });
      const observeText = observed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      const saveId = /#(\S+) button "Save"/.exec(observeText)![1]!;
      const tapped = await bare.call(optedId, 'tap', { target: saveId }, { signal });
      const tapText = tapped.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(tapText).toContain('Test line: await screen.getByRole("button", "Save").tap();');
    } finally {
      await bare.close('done', optedId);
    }
  });

  it('exposes activate when the engine has screens and brings the active window to the front', async () => {
    const fake = createFakeEngine({ screens: { open: false } });
    const sessions = host(() => fake);
    const signal = new AbortController().signal;
    const opened = await sessions.open({ engine: '@e2e-dev/desktop', app: FAKE_APP });
    const id = sessionId(opened);
    try {
      expect(opened).toContain('- activate: Bring the active window');
      const activated = await sessions.call(id, 'activate', {}, { signal });
      const text = activated.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(activated.isError).not.toBe(true);
      expect(text).toMatch(/^Activated window "Main"\./);
      expect(text).not.toContain('No test line:');
      expect(fake.operations.map((op) => op.method)).toContain('screens.focus(screen-1, foreground)');
    } finally {
      await sessions.close('done', id);
    }

    // With testLines enabled, activate reports and records its no-line reason in test_lines.
    const authoring = await sessions.open({ engine: '@e2e-dev/desktop', app: FAKE_APP, testLines: true });
    const authoringId = sessionId(authoring);
    try {
      const activated = await sessions.call(authoringId, 'activate', {}, { signal });
      const text = activated.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(text).toContain('No test line: foreground activation has no test equivalent');
      const draft = await sessions.call(authoringId, 'test_lines', {}, { signal });
      const draftText = draft.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(draftText).toContain('// activate: no test line: foreground activation has no test equivalent');
    } finally {
      await sessions.close('done', authoringId);
    }

    // An engine with no screens capability does not list activate.
    const plain = host(engines().next);
    const plainOpened = await plain.open({ engine: '@e2e-dev/mobile', app: FAKE_APP });
    expect(plainOpened).not.toContain('- activate:');
    await plain.close('done');
  });

  it('translates factory config-syntax option hints to open_session JSON in ad-hoc engine errors only', async () => {
    const signal = new AbortController().signal;
    // Open-time failure in an ad-hoc session translates desktop({ attach: true }) to JSON.
    const openFail = host(
      engines({
        onStart: () => {
          throw new Error('quit the running copy first, or drive it with desktop({ attach: true })');
        },
      }).next,
    );
    await expect(openFail.open({ engine: '@e2e-dev/desktop', app: FAKE_APP })).rejects.toThrow(
      'quit the running copy first, or drive it with {"engine": {"package": "@e2e-dev/desktop", "options": {"attach": true}}}',
    );
    // The same error on a config-file session keeps TypeScript config syntax.
    await expect(openFail.open({})).rejects.toThrow('drive it with desktop({ attach: true })');

    // Call-time action failure in an ad-hoc session translates desktop({ physicalInput: true }) to JSON
    // without rewriting matching text in the re-observed screen or run_code console output.
    const docNode = { id: 'doc', role: 'button' as const, name: 'Before' };
    const callFail = host(
      engines({
        scene: () => [{ id: 'note', role: 'textbox', name: 'Note' }, docNode],
        perform: () => {
          docNode.name = 'desktop({ attach: true })';
          throw new Error('Bring the app to the front (call activate in an e2e mcp session, or run headed / with desktop({ physicalInput: true })) and press again');
        },
      }).next,
    );
    const adHocId = sessionId(await callFail.open({ engine: '@e2e-dev/desktop', app: FAKE_APP }));
    try {
      const obs = await callFail.call(adHocId, 'observe', {}, { signal });
      const noteId = /#(\S+) textbox "Note"/.exec(obs.content.map((part) => ('text' in part ? part.text : '')).join('\n'))![1]!;
      const failed = await callFail.call(adHocId, 'tap', { target: noteId }, { signal });
      const text = failed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(failed.isError).toBe(true);
      expect(text).toContain('{"engine": {"package": "@e2e-dev/desktop", "options": {"physicalInput": true}}}');
      expect(text).not.toContain('desktop({ physicalInput: true })');
      expect(text).toContain('desktop({ attach: true })');

      const scriptFailed = await callFail.call(
        adHocId,
        'run_code',
        { code: "console.log('desktop({ attach: true })'); await screen.getByRole('textbox').tap();" },
        { signal },
      );
      const scriptText = scriptFailed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(scriptFailed.isError).toBe(true);
      expect(scriptText).toContain('console:\n   desktop({ attach: true })');
      expect(scriptText).toContain('{"engine": {"package": "@e2e-dev/desktop", "options": {"physicalInput": true}}}');

      // Assertions and user-thrown errors in run_code keep their original values untouched.
      const assertionFailed = await callFail.call(
        adHocId,
        'run_code',
        { code: "expect('desktop({ attach: true })').toBe('ok');" },
        { signal },
      );
      const assertionText = assertionFailed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(assertionFailed.isError).toBe(true);
      expect(assertionText).toContain('desktop({ attach: true })');
      expect(assertionText).not.toContain('"attach": true');

      const userThrow = await callFail.call(
        adHocId,
        'run_code',
        { code: "throw new Error('desktop({ attach: true })');" },
        { signal },
      );
      const userThrowText = userThrow.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(userThrow.isError).toBe(true);
      expect(userThrowText).toContain('Error: desktop({ attach: true })');
      expect(userThrowText).not.toContain('"attach": true');
    } finally {
      await callFail.close('done', adHocId);
    }

    // Teardown cleanup errors translate hints in ad-hoc sessions.
    const closeFail = host(
      engines({
        onDispose: () => {
          throw new Error('cannot close with desktop({ attach: true })');
        },
      }).next,
    );
    const closeId = sessionId(await closeFail.open({ engine: '@e2e-dev/desktop', app: FAKE_APP }));
    const closedText = await closeFail.close('done', closeId);
    expect(closedText).toContain('{"engine": {"package": "@e2e-dev/desktop", "options": {"attach": true}}}');
    expect(closedText).not.toContain('desktop({ attach: true })');

    // Call-time action failure in a config-file session keeps TypeScript config syntax.
    const configId = sessionId(await callFail.open({}));
    try {
      const obs = await callFail.call(configId, 'observe', {}, { signal });
      const noteId = /#(\S+) textbox "Note"/.exec(obs.content.map((part) => ('text' in part ? part.text : '')).join('\n'))![1]!;
      const failed = await callFail.call(configId, 'tap', { target: noteId }, { signal });
      const text = failed.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(failed.isError).toBe(true);
      expect(text).toContain('desktop({ physicalInput: true })');
    } finally {
      await callFail.close('done', configId);
    }

    // Recoverable opening navigation failures translate hints in ad-hoc sessions only.
    const navFail = host(
      engines({
        onNavigate: () => {
          throw new Error('pass web({ chromiumSandbox: false }) to launch without the sandbox');
        },
      }).next,
    );
    const adHocNav = await navFail.open({ engine: '@e2e-dev/web', app: { url: 'http://127.0.0.1:4173' } });
    try {
      expect(adHocNav).toContain('Opening http://127.0.0.1:4173/ failed:');
      expect(adHocNav).toContain('{"engine": {"package": "@e2e-dev/web", "options": {"chromiumSandbox": false}}}');
      expect(adHocNav).not.toContain('web({ chromiumSandbox: false })');
    } finally {
      await navFail.close('done', sessionId(adHocNav));
    }
    const adHocPathNav = await navFail.open({ engine: '@e2e-dev/web', app: { url: 'http://127.0.0.1:4173' }, path: '/demo' });
    try {
      expect(adHocPathNav).toContain('Opening /demo failed:');
      expect(adHocPathNav).toContain('{"engine": {"package": "@e2e-dev/web", "options": {"chromiumSandbox": false}}}');
    } finally {
      await navFail.close('done', sessionId(adHocPathNav));
    }
    const configNav = await navFail.open({ path: '/demo' });
    try {
      expect(configNav).toContain('Opening /demo failed:');
      expect(configNav).toContain('web({ chromiumSandbox: false })');
    } finally {
      await navFail.close('done', sessionId(configNav));
    }
  });

  it.each([
    [{ engine: '@acme/kiosk', target: 'kiosk' }, 'target names part of a config file'],
    [{ engine: '@acme/kiosk', config: 'e2e.config.ts' }, 'config names part of a config file'],
    [{ engine: '@acme/kiosk', test: 'tests/a.e2e.ts' }, 'test names part of a config file'],
    [{ app: FAKE_APP }, 'app describes the session engine opens'],
  ])('refuses %j before anything loads', async (args, message) => {
    const fake = createFakeEngine();
    await expect(host(() => fake).open(args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(message) });
    expect(fake.events).toEqual([]);
  });

  it('refuses a session on another config before evaluating it, so its secrets never resolve against the open session\'s', async () => {
    const evaluated: string[] = [];
    const mixed = host(engines().next, {
      maxSessions: 2,
      evaluate: (configPath) => {
        evaluated.push(path.basename(configPath));
        // A config that hands an engine option secrets.get() of a secret only it declares.
        if (configPath.endsWith('other.config.ts')) secrets.get('OTHER_ONLY');
      },
    });
    const first = sessionId(await mixed.open({}));
    await expect(mixed.open({ config: 'other.config.ts' })).rejects.toMatchObject({
      code: 'CONFIG_IN_USE',
      message: expect.stringContaining(`session ${first} is open on config ${path.join(dir, 'e2e.config.ts')}`),
    });
    expect(evaluated).toEqual(['e2e.config.ts']);
    await mixed.close('done');
  });

  it('starts one app process for sessions on the same command and stops it after the last one closes', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    writeStartupScripts(dir);
    const shared = host(engines().next, { maxSessions: 3, app: { url, command: { executable: process.execPath, args: ['server.cjs', String(port)] } } });
    const [first, second] = (await Promise.all([shared.open({}), shared.open({})])).map(sessionId) as [string, string];
    expect(startupLog(dir)).toBe('app\n');
    await shared.close('done', first);
    expect(await (await fetch(url)).text()).toBe('ready');
    await shared.close('done', second);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('names the app command it started and the port it assigned, without args or env values', async () => {
    writeStartupScripts(dir);
    const command = {
      executable: process.execPath,
      args: ['server.cjs', '{port}', '--token=arg-secret-5678'],
      env: { DATABASE_URL: 'postgres://app:db-pass-1234@127.0.0.1:55432/app' },
      inheritEnv: ['STRIPE_*'],
      log: 'app log.txt',
    };
    const started = host(engines().next, { app: { url: 'http://127.0.0.1:0', readyUrl: 'http://127.0.0.1:{port}/health?token=query-secret-42', command } });
    const text = await started.open({});
    const port = /App: http:\/\/127\.0\.0\.1:(\d+)\/ \(port \1, assigned for the declared port 0\)\./.exec(text)?.[1];
    expect(port, text).toBeDefined();
    expect(text).toContain(
      `Process: app.command ${JSON.stringify(process.execPath)} (ready at http://127.0.0.1:${port}/health; env DATABASE_URL; inherits STRIPE_*; log app log.txt). e2e starts no other app process for this session;`,
    );
    expect(text).not.toContain('db-pass-1234');
    expect(text).not.toContain('arg-secret-5678');
    expect(text).not.toContain('query-secret-42');
    await started.close('done');

    const external = host(engines().next);
    expect(await external.open({})).toContain('Process: none; the target declares no app.command, so the app runs outside e2e.');
    await external.close('done');
  });

  it('names an env function as one, without listing its variables', async () => {
    writeStartupScripts(dir);
    const command = { executable: process.execPath, args: ['server.cjs', '{port}'], env: () => ({ DATABASE_URL: 'postgres://app:db-pass-1234@127.0.0.1:55432/app' }) };
    const started = host(engines().next, { app: { url: 'http://127.0.0.1:0', command } });
    const text = await started.open({});
    expect(text).toMatch(/Process: app\.command \S+ \(ready at [^;)]+; env from a function\)/);
    expect(text).not.toContain('DATABASE_URL');
    await started.close('done');
  });

  it('cancels a session still opening when it shuts down, waits for it, and admits none meanwhile', async () => {
    const loading = gate();
    const fakes = engines();
    const shutting = host(fakes.next, { loaded: loading.promise });
    const opening = shutting.open({});
    let shutDown = false;
    const closed = shutting.closeAll('server shutdown').then((summary) => {
      shutDown = true;
      return summary;
    });
    await expect(shutting.open({})).rejects.toMatchObject({ code: 'SESSION_OPEN', message: 'the server is shutting down; no session can open' });
    await sleep(50);
    expect(shutDown).toBe(false);
    loading.open();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await closed).toBeUndefined();
    expect(shutting.isOpen).toBe(false);
    expect(fakes.made.map((fake) => fake.stats())).toEqual([expect.objectContaining({ opens: 0 })]);
  });

  it('stops the app command a hung start left running when the request is cancelled', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    writeStartupScripts(dir);
    // The server answers, but the readiness probe never does: the start hangs with the process up.
    const cancelling = host(engines().next, {
      app: { url, readyUrl: 'http://127.0.0.1:1/', command: { executable: process.execPath, args: ['server.cjs', String(port)], startupTimeout: 600_000 } },
    });
    const request = new AbortController();
    const opening = cancelling.open({}, request.signal);
    await expect.poll(() => fetch(url).then((response) => response.ok, () => false)).toBe(true);
    request.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(fetch(url)).rejects.toThrow();
    expect(cancelling.isOpen).toBe(false);
  });

  it('keeps the credential registry of an open session when another fails to open', async () => {
    const pair = host(engines({}, { observe: () => { throw new Error('screen unavailable'); } }).next, { maxSessions: 2 });
    await pair.open({});
    await expect(pair.open({})).rejects.toThrow(/screen unavailable/);
    expect(credentials.user('admin').username).toBe('admin');
    await pair.close('done');
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('keeps the credential registry while a session is still open after the newer one closes', async () => {
    const both = host(engines().next, { maxSessions: 2 });
    const older = sessionId(await both.open({}));
    const newer = sessionId(await both.open({}));
    await both.close('done', newer);
    expect(credentials.user('admin').username).toBe('admin');
    await both.close('done', older);
    expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
  });

  it('tears down an attempt whose first observation failed, then opens the next one', async () => {
    let broken = true;
    const fake = createFakeEngine({
      observe: () => {
        if (broken) throw new Error('screen unavailable');
      },
    });
    const flaky = host(() => fake);
    await expect(flaky.open({})).rejects.toThrow(/screen unavailable/);
    expect(flaky.isOpen).toBe(false);
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
    broken = false;
    const text = await flaky.open({});
    expect(text).toContain('\n\nScreen: revision ');
    await flaky.close('done');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2, disposes: 2 });
  });

  it('opens the next session on a shared engine whose last teardown failed', async () => {
    let disposes = 0;
    const fake = createFakeEngine({
      onDispose: () => {
        if (disposes++ === 0) throw new Error('dispose failed');
      },
    });
    const shared = host(() => fake);
    await shared.open({});
    expect(await shared.close('done')).toContain('dispose failed');
    expect(await shared.open({})).toContain('\n\nScreen: revision ');
    await shared.close('done');
    expect(fake.stats()).toMatchObject({ starts: 2, disposes: 2 });
  });

  it('opens a session on an engine instance a launch() host in the process drives, each on a worker scope of its own', async () => {
    const fake = createFakeEngine();
    const { launch } = await import('@e2e-dev/core');
    const owner = await launch(fake.engine, { app: FAKE_APP, cwd: dir });
    const shared = host(() => fake);
    try {
      expect(await shared.open({})).toContain('\n\nScreen: revision ');
      expect(fake.stats()).toMatchObject({ starts: 2 });
      await shared.close('done');
    } finally {
      await owner.dispose();
    }
    expect(fake.stats()).toMatchObject({ starts: 2, disposes: 2 });
  });

  it('redacts a secret an engine error carries from the cleanup line of close_session and the shutdown summary', async () => {
    const fake = createFakeEngine({
      onClose: () => {
        throw new Error('end failed for admin:kiosk-pw');
      },
    });
    const leaky = host(() => fake);
    const specs = Object.fromEntries(leaky.toolSpecs().map((spec) => [spec.name, spec]));
    const signal = new AbortController().signal;
    await specs['open_session']!.call({}, { signal });
    const closed = await specs['close_session']!.call({}, { signal });
    const text = closed.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(text).toContain('Cleanup:');
    expect(text).toContain('admin:<secret:');
    expect(text).not.toContain('kiosk-pw');
    await leaky.open({});
    const summary = await leaky.closeAll('server shutdown');
    expect(summary).toContain('admin:<secret:');
    expect(summary).not.toContain('kiosk-pw');
  });

  it("redacts the config's secrets from an open_session failure and the log before any session exists", async () => {
    const fake = createFakeEngine({
      onStart: (options) => options.onEvent({ type: 'notice', message: 'booting with token open-fail-token-1' }),
      onOpen: () => {
        throw new Error('boot failed with token open-fail-token-1');
      },
    });
    const leaky = host(() => fake, { secrets: { bootToken: 'open-fail-token-1' } });
    const [open] = leaky.toolSpecs();
    const result = await open!.call({}, { signal: new AbortController().signal });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(result.isError).toBe(true);
    expect(text).toContain('<secret:bootToken>');
    expect(text).not.toContain('open-fail-token-1');
    expect(logs.join('\n')).toContain('booting with token <secret:bootToken>');
    expect(logs.join('\n')).not.toContain('open-fail-token-1');
  });

  it('records only between start_recording and stop_recording, and saves a recording still running at close', async () => {
    const fake = createFakeEngine({ video: true });
    // The config's video mode is for runs: the session must not record from launch.
    const recording = host(() => fake, { video: 'on' });
    const opened = await recording.open({});
    expect(opened).toMatch(/^- start_recording \{name\?\}: Start recording a video of the app, for a person to watch: .*\.$/m);
    expect(opened).toMatch(/^- stop_recording: Stop the running recording and save it: .*\.$/m);
    expect(fake.operations.map((operation) => operation.method)).not.toContain('artifacts.startVideo');
    const id = sessionId(opened);
    const recordings = path.join(dir, '.e2e', 'videos', id);
    const extra = { signal: new AbortController().signal };
    const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? '').join('\n');

    const started = await recording.call(id, 'start_recording', { name: 'demo' }, extra);
    expect(text(started)).toContain('Recording 1 "demo" started.');
    const stopped = await recording.call(id, 'stop_recording', {}, extra);
    expect(text(stopped)).toMatch(/^Recording 1 "demo" stopped after \d+\.\d s\.\n- (\S+)$/);
    expect(text(stopped).endsWith(`- ${path.join(recordings, '1-demo.webm')}`)).toBe(true);
    const nothing = await recording.call(id, 'stop_recording', {}, extra);
    expect(text(nothing)).toBe('Nothing is recording; start_recording starts a recording.');
    const badName = await recording.call(id, 'start_recording', { name: '../escape' }, extra);
    expect(badName.isError).toBe(true);
    expect(text(badName)).toMatch(/^INVALID_ARGUMENT: call start_recording: name: /);

    await recording.call(id, 'start_recording', {}, extra);
    const closed = await recording.close('done');
    expect(closed).toMatch(/^Session \S+ closed \(done\); \d+ tool calls ran\.\nRecording 2 stopped after \d+\.\d s\.\n- \S+$/);
    expect(closed.endsWith(`- ${path.join(recordings, '2.webm')}`)).toBe(true);
    expect(readdirSync(recordings).toSorted()).toEqual(['1-demo.webm', '2.webm']);
    // The session's recordings are its only copies: none is kept with the session's own results.
    const kept = readdirSync(path.join(dir, '.e2e'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.webm'));
    expect(kept.toSorted()).toEqual([path.join('videos', id, '1-demo.webm'), path.join('videos', id, '2.webm')]);
  });

  it('lists no recording tools when the engine records no video', async () => {
    const plain = host(engines().next);
    const opened = await plain.open({});
    expect(opened).not.toContain('start_recording');
    const closed = await plain.close('done');
    expect(closed).not.toContain('Recording');
  });

  it('keeps observations and commands available past the configured agent budget', async () => {
    const fakes = engines();
    const live = host(fakes.next, { maxSteps: 1, tools: {
      update: defineTool({ description: 'Update the app.', inputSchema: z.object({}), execute: async () => 'ok' }, { mutates: true }),
    } });
    const id = sessionId(await live.open({}));
    try {
      for (const name of ['update', 'update', 'observe']) {
        const result = await live.call(id, name, {}, { signal: new AbortController().signal });
        expect(result.isError).not.toBe(true);
      }
    } finally {
      await live.close('done');
    }
    expect(fakes.made[0]!.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it.each(['close', 'timeout'])('refuses queued mutations on %s and bounds the active command by the deadline', async (end) => {
    const fakes = engines();
    const started = gate();
    const release = gate();
    let calls = 0;
    const live = host(fakes.next, { ttlMs: end === 'timeout' ? 500 : 5_000, tools: {
      hold: defineTool({ description: 'Hold until released.', inputSchema: z.object({}), execute: async () => {
        calls += 1;
        started.open();
        await release.promise;
        return 'released';
      } }, { mutates: true }),
    } });
    const id = sessionId(await live.open({}));
    try {
      const hold = () => live.call(id, 'hold', {}, { signal: new AbortController().signal });
      const first = hold();
      await started.promise;
      const waiting = hold();
      if (end === 'close') {
        const closed = live.close('done');
        release.open();
        expect((await first).isError).not.toBe(true);
        await closed;
      } else {
        await expect.poll(() => live.isOpen, { timeout: 5_000 }).toBe(false);
        expect((await first).isError).toBe(true);
      }
      expect((await waiting).isError).toBe(true);
      expect(calls).toBe(1);
      await expect.poll(() => fakes.made[0]!.stats()).toMatchObject({ closes: 1, disposes: 1 });
    } finally {
      release.open();
      await live.closeAll('done');
    }
  });

  it('counts a cancelled queued request as a received call with an error result', async () => {
    const started = gate();
    const released = gate();
    const summaries: McpSessionSummary[] = [];
    let mutated = false;
    const counted = host(engines().next, { onSessionEnd: (summary) => summaries.push(summary), tools: {
      hold: defineTool({ description: 'Hold the session queue.', inputSchema: z.object({}), execute: async () => { started.open(); await released.promise; return 'released'; } }, { mutates: false }),
      mutate: defineTool({ description: 'Mark a mutation.', inputSchema: z.object({}), execute: async () => { mutated = true; return 'mutated'; } }, { mutates: true }),
    } });
    const id = sessionId(await counted.open({}));
    const first = counted.call(id, 'hold', {}, { signal: new AbortController().signal });
    try {
      await started.promise;
      const cancelled = new AbortController();
      const second = counted.call(id, 'mutate', {}, { signal: cancelled.signal });
      cancelled.abort();
      released.open();
      await first;
      expect((await second).isError).toBe(true);
      expect(mutated).toBe(false);
    } finally {
      released.open();
      await first.catch(() => undefined);
      await counted.close('done', id);
    }
    expect(summaries[0]).toMatchObject({ projectToolCalls: 2, failedCalls: 1, errorCodes: new Map([['CANCELLED', 1]]) });
  });

  it('keeps the app timeout while run_code overrides screen navigation on the same context', async () => {
    let extensions = 0;
    const fake = createFakeEngine({ extend: () => () => { extensions += 1; return {}; } });
    const coded = host(() => fake);
    const id = sessionId(await coded.open({}));
    const signal = new AbortController().signal;
    for (const timeout of [undefined, 1234]) {
      const code = "await app.open(); await screen.navigate('/next'); return context.screen === screen;";
      const result = await coded.call(id, 'run_code', { code, timeout }, { signal });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Returned: true') })]);
      const calls = fake.operations.filter(({ method }) => method.startsWith('navigate('));
      expect(calls.slice(-2).map((call) => call.timeoutMs)).toEqual([120_000, timeout ?? 5_000]);
    }
    expect(extensions).toBe(1);
    await coded.close('done');
  });

  it("exposes engine members to run_code only through context and lists none of core's own", async () => {
    const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ advance: () => 5 }), context: { default: 'kept', 'my-api': 'kept too', gadget: 'gadget' } }) });
    const coded = host(() => fake);
    const opened = await coded.open({});
    const line = /^ {2}context: a test body's context: (.*); what the engine adds: (.*)\.$/m.exec(opened);
    expect(opened).toMatch(/^  screen: .*startRecording\(options\?\), stopRecording\(\)/m);
    expect(opened).toMatch(/^  screen: .*navigate\(url\).*advance\(\)/m);
    expect(opened).not.toMatch(/^  screen: .*\b(back|waitForURL)\(/m);
    expect(line?.[1]).toBe('platform, metadata, app, screen, storage, screens(), waitForScreen(), newScreen()');
    expect(line?.[2]?.split(', ').toSorted()).toEqual(['default', 'gadget', 'my-api']);
    const id = sessionId(opened);
    const ran = await coded.call(id, 'run_code', { code: "return [typeof newScreen, typeof gadget, typeof device, context.default, context['my-api'], context.platform].join(' ');" }, { signal: new AbortController().signal });
    const text = ran.content.map((part) => ('text' in part ? part.text : '')).join('\n');
    expect(ran.isError === true, text).toBe(false);
    expect(text).toMatch(/^Returned: "undefined undefined undefined kept kept too fake"\n/);
    await coded.close('done');
  });

  it('fails run_code at its time limit even when the code catches the failure the limit causes', async () => {
    const coded = host(() => createFakeEngine({ gadget: true }));
    const id = sessionId(await coded.open({}));
    // The limit is five minutes: a fake clock reaches it, and keeps moving so the call can observe the screen after.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const running = coded.call(id, 'run_code', { code: "try { await context.gadget.pace(600_000); } catch { return 'caught'; }" }, { signal: new AbortController().signal });
      const finished = running.then((result) => ({ result }));
      let outcome: Awaited<typeof finished> | undefined;

      for (let step = 0; outcome === undefined && step < 40; step++) {
        await vi.advanceTimersByTimeAsync(10_000);
        // A call that has finished wins the race with a value that is already there.
        outcome = await Promise.race([finished, undefined]);
      }

      if (outcome === undefined) {
        throw new Error('run_code did not finish within 400 s of fake time');
      }

      const ran = outcome.result;
      const text = ran.content.map((part) => ('text' in part ? part.text : '')).join('\n');
      expect(ran.isError, text).toBe(true);
      expect(text).toContain('run_code: the code did not finish within 300000 ms');
    } finally {
      vi.useRealTimers();
      await coded.close('done');
    }
  });

  it('answers UNKNOWN_TOOL for a name every object inherits', async () => {
    const signal = new AbortController().signal;
    const sessions = host(engines().next);
    const id = sessionId(await sessions.open({}));
    try {
      for (const name of ['constructor', 'toString', '__proto__']) {
        const unknown = expect.objectContaining({ code: 'UNKNOWN_TOOL' });
        expect(() => sessions.call(id, name, {}, { signal })).toThrow(unknown);
        expect(() => sessions.catalog(id, name)).toThrow(unknown);
      }
    } finally {
      await sessions.close('done', id);
    }
  });

  it('reports one summary per open: its calls by tool, its failures by code, and how it ended', async () => {
    const summaries: McpSessionSummary[] = [];
    const counted = host(engines().next, { idleMs: 300, onSessionEnd: (summary) => summaries.push(summary) });
    const signal = new AbortController().signal;
    const id = sessionId(await counted.open({}));
    await counted.call(id, 'observe', {}, { signal });
    const missed = await counted.call(id, 'tap', { target: 'n999' }, { signal });
    expect(missed.isError).toBe(true);
    // The code comes from the failure itself, never from text the agent typed that looks like one.
    const lookalike = await counted.call(id, 'select', { target: 'n999', value: 'Order failed: VIP_TIER: gold' }, { signal });
    expect(lookalike.isError).toBe(true);
    expect(() => counted.call(id, 'teleport', {}, { signal })).toThrow(/UNKNOWN_TOOL|not available/);
    await counted.close('closed by the agent', id);
    await expect(counted.open({ target: 'nowhere' })).rejects.toMatchObject({ code: 'UNKNOWN_TARGET' });
    await counted.open({});
    await expect.poll(() => summaries, { timeout: 5_000 }).toHaveLength(3);

    const [closed, failed, idle] = summaries as [McpSessionSummary, McpSessionSummary, McpSessionSummary];
    expect(closed).toMatchObject({
      outcome: 'closed',
      endedBy: 'agent',
      platform: 'kiosk',
      engine: { name: 'fake' },
      headed: false,
      concurrent: 0,
      toolCalls: new Map([['observe', 1], ['select', 1], ['tap', 1], ['teleport', 1]]),
      projectToolCalls: 0,
      failedCalls: 3,
      errorCodes: new Map([['LOCATOR_NOT_FOUND', 2], ['UNKNOWN_TOOL', 1]]),
    });
    expect(closed.durationMs).toBeGreaterThan(0);
    expect(failed).toMatchObject({ outcome: 'open-failed', endedBy: undefined, openErrorCode: 'UNKNOWN_TARGET', platform: undefined });
    expect(idle).toMatchObject({ outcome: 'closed', endedBy: 'idle', platform: 'kiosk' });
  });

  it('redacts a secret from what a project tool returns or throws', async () => {
    const echo = defineTool(
      { description: 'Echo the admin password.', inputSchema: z.object({}), execute: async () => 'pw=kiosk-pw' },
      { mutates: false },
    );
    const leak = defineTool(
      { description: 'Fail with the admin password.', inputSchema: z.object({}), execute: async () => { throw new Error('denied kiosk-pw'); } },
      { mutates: false },
    );
    const extra = { signal: new AbortController().signal };
    const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? '').join('\n');
    const session = host(engines().next, { tools: { echo, leak } });
    const id = sessionId(await session.open({}));

    const echoed = await session.call(id, 'echo', {}, extra);
    expect(text(echoed)).toBe('pw=<secret:admin.password>');
    const thrown = await session.call(id, 'leak', {}, extra);
    expect(thrown.isError).toBe(true);
    expect(text(thrown)).toContain('denied <secret:admin.password>');
    expect(text(thrown)).not.toContain('kiosk-pw');
    await session.close('done', id);
  });

  it('counts an action that failed and then could not look at the screen as one failed call', async () => {
    let broken = false;
    const fake = createFakeEngine({
      observe: () => {
        if (broken) throw new Error('screen unavailable');
      },
    });
    const summaries: McpSessionSummary[] = [];
    const counted = host(() => fake, { onSessionEnd: (summary) => summaries.push(summary) });
    const id = sessionId(await counted.open({}));
    broken = true;
    const result = await counted.call(id, 'tap', { target: 'n999' }, { signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    broken = false;
    await counted.close('done', id);
    expect(summaries[0]).toMatchObject({ toolCalls: new Map([['tap', 1]]), failedCalls: 1 });
  });

  it('logs a warning with recent output when a shared app command exits and restarts it for the next session', async () => {
    writeStartupScripts(dir);
    writeFileSync(path.join(dir, 'crashing.cjs'), `
const fs = require('node:fs');
setInterval(() => {
  if (fs.existsSync('crash')) {
    console.error('fatal: boom from shared app');
    process.exit(1);
  }
}, 10);
require('./server.cjs');
`);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const shared = host(engines().next, {
      maxSessions: 2,
      app: { url, command: { executable: process.execPath, args: ['crashing.cjs', String(port)], log: 'app.log' } },
    });
    const first = sessionId(await shared.open({}));
    try {
      writeFileSync(path.join(dir, 'crash'), '');
      await expect.poll(
        () => logs.find((entry) => entry.startsWith('warning: app:') && entry.includes('exited with code 1 after becoming ready')),
        { timeout: 5_000 },
      ).toContain('fatal: boom from shared app');
      rmSync(path.join(dir, 'crash'));
      const second = sessionId(await shared.open({}));
      expect(startupLog(dir)).toBe('app\napp\n');
      await shared.close('done', second);
    } finally {
      await shared.close('done', first).catch(() => undefined);
    }
  });

  it('redacts URL credentials, query strings, and fragments when open_session fails to navigate', async () => {
    const failing = host(
      engines({
        onNavigate: () => {
          throw new Error('net::ERR_ABORTED at /login?token=secret123#frag and https://user:hunter2@app.test/login?token=secret123#frag');
        },
      }).next,
    );
    const opened = await failing.open({ path: '/login?token=secret123#frag' });
    const id = sessionId(opened);
    try {
      expect(opened).toContain('Opening /login failed:');
      expect(opened).not.toMatch(/hunter2|secret123|frag/);
    } finally {
      await failing.close('done', id);
    }

    // Redirected URL extending the input query (with & or ;) and bracketed echoes must all be redacted.
    const redirected = host(
      engines({
        onNavigate: () => {
          throw new Error('net::ERR_ABORTED at https://app.test/login?token=abc&session=SECRET_SESSION and /login?token=abc;session=SECRET_SEMI and /login?token=abc&filter[x]=1&session=SECRET_BRACKET and (/login?token=abc&next=(a)&session=SECRET_PAREN) and [/login?token=abc]');
        },
      }).next,
    );
    const redirOpened = await redirected.open({ path: '/login?token=abc' });
    const redirId = sessionId(redirOpened);
    try {
      expect(redirOpened).not.toMatch(/SECRET_SESSION|SECRET_SEMI|SECRET_BRACKET|SECRET_PAREN|token=abc/);
    } finally {
      await redirected.close('done', redirId);
    }

    // Without app.url, configuration refusals (APP_URL_REQUIRED) must redact whitespace-padded, spaced, and userinfo paths too.
    const noBase = host(engines().next, { app: {} });
    for (const badPath of [' /reset?token=secret999#frag ', '/cb?q=a b&token=secret999', ' /user:secret999@sso.test/cb?code=xyz ']) {
      const refusal = await noBase.open({ path: badPath }).then(() => undefined, (cause: unknown) => cause as Error);
      expect(refusal).toMatchObject({ code: 'APP_URL_REQUIRED' });
      expect(refusal?.message).not.toMatch(/secret999|frag|code=xyz/);
    }
  });
});
