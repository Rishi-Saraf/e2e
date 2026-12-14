import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { contextMembers } from '../../src/browser.ts';
import { chromiumArgs } from '../../src/launch/flags.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, fakeBrowser, listening, operation } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-setup-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('emulation, initScripts, chromiumSandbox, and app.permissions', () => {
  it('controls --no-sandbox via chromiumSandbox', () => {
    expect(chromiumArgs('/tmp/p', false, [], true)).not.toContain('--no-sandbox');
    expect(chromiumArgs('/tmp/p', false, [], false)).toContain('--no-sandbox');
  });

  it('applies emulation options, initScripts, and app.permissions on open and across reset', async () => {
    const file = path.join(root, 'preload.js');
    writeFileSync(file, 'window.__fromFile = true;');
    const fake = fakeBrowser('chromium');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(
      resolveOptions({
        executablePath: '/opt/browser',
        deviceScaleFactor: 2,
        userAgent: 'CustomUA/1.0',
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        initScripts: ['window.initA = 1;', { path: 'preload.js' }, () => { (globalThis as Record<string, unknown>)['initB'] = 2; }],
      }),
      {
        app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000', permissions: { geolocation: 'grant', 'midi-sysex': 'grant' } } },
        projectRoot: root,
        headed: false,
        signal: new AbortController().signal,
        onEvent: () => undefined,
      },
    );
    const surface = await worker.openSurface(listening());
    expect(fake.calls('browsingContext.setViewport')).toContainEqual({
      method: 'browsingContext.setViewport',
      params: { userContexts: ['uc1'], viewport: { width: 1280, height: 720 }, devicePixelRatio: 2 },
    });
    expect(fake.calls('emulation.setUserAgentOverride')).toContainEqual({
      method: 'emulation.setUserAgentOverride',
      params: { userAgent: 'CustomUA/1.0', userContexts: ['uc1'] },
    });
    expect(fake.calls('emulation.setLocaleOverride')).toContainEqual({
      method: 'emulation.setLocaleOverride',
      params: { locale: 'de-DE', userContexts: ['uc1'] },
    });
    expect(fake.calls('emulation.setTimezoneOverride')).toContainEqual({
      method: 'emulation.setTimezoneOverride',
      params: { timezone: 'Europe/Berlin', userContexts: ['uc1'] },
    });
    expect(fake.calls('emulation.setMediaFeaturesOverride')).toContainEqual({
      method: 'emulation.setMediaFeaturesOverride',
      params: { features: { 'prefers-color-scheme': 'dark', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc1'] },
    });
    expect(fake.calls('permissions.setPermission')).toEqual(
      expect.arrayContaining([
        { method: 'permissions.setPermission', params: { descriptor: { name: 'geolocation' }, state: 'granted', origin: 'http://localhost:3000', userContext: 'uc1' } },
        { method: 'permissions.setPermission', params: { descriptor: { name: 'midi', sysex: true }, state: 'granted', origin: 'http://localhost:3000', userContext: 'uc1' } },
      ]),
    );
    const uc1Preloads = fake.calls('script.addPreloadScript').filter((c) => Array.isArray(c.params['userContexts']));
    expect(uc1Preloads).toHaveLength(3);

    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const { members } = contextMembers(surface, steps, (url) => url);
    await members.addInitScript((value: number) => { (globalThis as Record<string, unknown>)['initC'] = value; }, 42);
    await members.emulateMedia({ colorScheme: 'light' });
    expect(fake.calls('emulation.setMediaFeaturesOverride').at(-1)).toEqual({
      method: 'emulation.setMediaFeaturesOverride',
      params: { features: { 'prefers-color-scheme': 'light', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc1'] },
    });

    // Reset replaces the user context and re-applies initScripts (including runtime addInitScript) and updated media.
    await surface.reset(operation());
    const uc2Preloads = fake.calls('script.addPreloadScript').filter((c) => JSON.stringify(c.params['userContexts']) === '["uc2"]');
    expect(uc2Preloads).toHaveLength(4);
    expect(fake.calls('emulation.setMediaFeaturesOverride').at(-1)).toEqual({
      method: 'emulation.setMediaFeaturesOverride',
      params: { features: { 'prefers-color-scheme': 'light', 'prefers-reduced-motion': 'reduce' }, userContexts: ['uc2'] },
    });

    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('skips setViewport on open when viewport is null', async () => {
    const fake = fakeBrowser('chromium');
    vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
    const worker = await BidiWorker.start(resolveOptions({ executablePath: '/opt/browser', viewport: null }), {
      app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
      projectRoot: root,
      headed: false,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    const surface = await worker.openSurface(listening());
    expect(fake.calls('browsingContext.setViewport')).toEqual([]);
    await surface.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});
