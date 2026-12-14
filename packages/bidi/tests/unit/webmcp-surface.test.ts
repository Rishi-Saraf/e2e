import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { contextMembers } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { chromiumArgs, firefoxArgs } from '../../src/launch/flags.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { surfaceOf } from '../../src/live-surface.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, fakeBrowser, listening, operation } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-webmcp-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('webmcp launch flags', () => {
  it('enables WebMCP on Chromium and Firefox when requested', () => {
    expect(chromiumArgs('/tmp/p', false, [], true, false)).toContain('--enable-features=CDPScreenshotNewSurface');
    expect(chromiumArgs('/tmp/p', false, [], true, true)).toContain('--enable-features=CDPScreenshotNewSurface,WebMCP');
    const profile = mkdtempSync(path.join(root, 'ff-'));
    firefoxArgs(profile, false, [], true);
    const prefs = readFileSync(path.join(profile, 'user.js'), 'utf8');
    expect(prefs).toContain('"dom.modelcontext.enabled", true');
    expect(prefs).toContain('"dom.modelcontext.testing.enabled", true');
  });
});

describe('context.webmcp and surfaceOf', () => {
  it('lists and calls WebMCP tools through the page and classifies absent/missing tools', async () => {
    const fake = fakeBrowser('chromium');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({ executablePath: '/opt/browser', webmcp: true });
    const worker = (await engine.start!({
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    })) as BidiWorker;
    const surface = await worker.openSurface(listening());
    await surface.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');

    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = contextMembers(surface, steps, (url) => url);

    fake.answers.set('script.callFunction', (params) => {
      const arg = (params['arguments'] as { type: string; value?: unknown }[] | undefined)?.[0];
      const isCall = arg?.type === 'object';
      const payload = isCall
        ? { state: 'ready', tools: [{ name: 'sum', description: 'adds' }], outcome: { text: '{"total":5}' } }
        : { state: 'ready', tools: [{ name: 'sum', description: 'adds', annotations: { readOnly: true } }] };
      return { result: { type: 'success', realm: 'r1', result: { type: 'string', value: JSON.stringify(payload) } } };
    });

    const tools = await members.webmcp.tools();
    expect(tools).toEqual([{ name: 'sum', description: 'adds', annotations: { readOnly: true } }]);
    expect(await members.webmcp.callTool('sum', { a: 2, b: 3 })).toEqual({ total: 5 });
    await expect(members.webmcp.callTool('missing')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('Available tools: sum') });

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('binds surfaceOf(engine) to the open context and stops listeners and rejects after close', async () => {
    expect(surfaceOf(null)).toBeUndefined();
    expect(surfaceOf({})).toBeUndefined();

    const fake = fakeBrowser('chromium');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({ executablePath: '/opt/browser' });
    const worker = (await engine.start!({
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    })) as BidiWorker;

    const first = await worker.openSurface(listening());
    await first.navigate('http://localhost:3000/', 'interactive', operation(), 'navigation');
    const live = surfaceOf(engine);
    expect(live).toBeDefined();
    expect(live!.userContext()).toBe('uc1');
    expect(live!.context()).toBe('tab2');

    const seen: string[] = [];
    live!.on('browsingContext.load', (event) => seen.push(event.url));
    fake.emit('browsingContext.load', { context: 'tab2', navigation: null, timestamp: 1, url: 'http://localhost:3000/a' });
    expect(seen).toEqual(['http://localhost:3000/a']);

    await first.dispose(cleanup);
    // Events after dispose do not reach the old listener.
    fake.emit('browsingContext.load', { context: 'tab2', navigation: null, timestamp: 2, url: 'http://localhost:3000/b' });
    expect(seen).toEqual(['http://localhost:3000/a']);

    // Even after a second attempt opens, the handle bound to the first rejects on every member, including `on`.
    const second = await worker.openSurface(listening());
    expect(() => live!.userContext()).toThrow(/INVALID_STATE|closed/);
    expect(() => live!.context()).toThrow(/INVALID_STATE|closed/);
    expect(() => live!.send('session.status', {})).toThrow(/INVALID_STATE|closed/);
    expect(() => live!.on('browsingContext.load', () => undefined)).toThrow(/INVALID_STATE|closed/);

    await second.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});
