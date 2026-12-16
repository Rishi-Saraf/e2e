import { describe, expect, it, vi } from 'vitest';
import { EngineError } from '@e2e-dev/core/lib/engine/contract';
import type { Engine, EngineDiscoveredApp } from '@e2e-dev/core/lib/engine/index';
import { isE2EError } from '@e2e-dev/core/lib/internal/errors';
import type { FactoryRef } from '../../src/mcp/default-engine.ts';
import { SessionHost } from '../../src/mcp/session.ts';

function createHost(loadEngine?: (ref: FactoryRef) => Promise<Engine>, withholdOutput?: <T>(load: () => Promise<T>) => Promise<T>) {
  return new SessionHost({
    locateConfig: () => {
      throw new Error('unused');
    },
    loadConfig: async () => {
      throw new Error('unused');
    },
    loadEngineConfig: async () => {
      throw new Error('unused');
    },
    loadEngine,
    withholdOutput,
    env: {},
    headed: false,
    log: () => undefined,
  });
}

function fakeDiscoveryEngine(apps: readonly EngineDiscoveredApp[], name = 'desktop'): Engine {
  return {
    name,
    version: '1.0.0',
    platform: 'macos',
    listApps: async () => apps,
  };
}

describe('SessionHost.listApps', () => {
  const sampleApps: readonly EngineDiscoveredApp[] = [
    { bundleId: 'com.apple.finder', name: 'Finder', appPath: '/System/Library/CoreServices/Finder.app', running: true },
    { bundleId: 'com.apple.systempreferences', name: 'System Settings', localizedName: '시스템 설정', appPath: '/System/Applications/System Settings.app', running: true },
    { bundleId: 'com.apple.calculator', name: 'Calculator', localizedName: '계산기', appPath: '/System/Applications/Calculator.app', running: false },
    { bundleId: 'com.apple.Notes', name: 'Notes', localizedName: 'Notes', appPath: '/System/Applications/Notes.app', running: false },
  ];

  it('lists installed and running apps with localized names, bundle IDs, and running status', async () => {
    const loadEngine = vi.fn(async () => fakeDiscoveryEngine(sampleApps));
    const host = createHost(loadEngine);

    const output = await host.listApps({ engine: '@e2e-dev/desktop' });
    expect(loadEngine).toHaveBeenCalledWith({ package: '@e2e-dev/desktop' });
    expect(output).toBe(
      [
        '4 apps on desktop, 2 running. Pass app: {bundleId: "<id>"} to open_session (or set app.bundleId in e2e.config.ts); for a [running] app on engines that support attaching, pass engine: {package: "@e2e-dev/desktop", options: {attach: true}}:',
        '- Finder (com.apple.finder) [running]',
        '- 시스템 설정 / System Settings (com.apple.systempreferences) [running]',
        '- 계산기 / Calculator (com.apple.calculator)',
        '- Notes (com.apple.Notes)',
      ].join('\n'),
    );
  });

  it('filters by NFC-normalized case-insensitive query across localized name, canonical name, and bundle ID', async () => {
    const host = createHost(async () => fakeDiscoveryEngine(sampleApps));

    // NFD Korean "계산" matches NFC "계산기".
    const nfdQuery = '\u1100\u1168\u1109\u1161\u11AB';
    const koResult = await host.listApps({ engine: '@e2e-dev/desktop', query: nfdQuery });
    expect(koResult).toContain('1 app on desktop (matching "계산"), 0 running.');
    expect(koResult).toContain('- 계산기 / Calculator (com.apple.calculator)');
    expect(koResult).not.toContain('Finder');

    // Bundle ID substring match (case-insensitive).
    const idResult = await host.listApps({ engine: '@e2e-dev/desktop', query: 'SYSTEMPREFERENCES' });
    expect(idResult).toContain('- 시스템 설정 / System Settings (com.apple.systempreferences) [running]');
    expect(idResult).not.toContain('Calculator');
  });

  it('filters by runningOnly and combines query with runningOnly', async () => {
    const host = createHost(async () => fakeDiscoveryEngine(sampleApps));

    const runningOnly = await host.listApps({ engine: '@e2e-dev/desktop', runningOnly: true });
    expect(runningOnly).toContain('2 apps on desktop (running only).');
    expect(runningOnly).toContain('- Finder (com.apple.finder) [running]');
    expect(runningOnly).toContain('- 시스템 설정 / System Settings (com.apple.systempreferences) [running]');
    expect(runningOnly).not.toContain('Calculator');

    const emptyRunning = await host.listApps({ engine: '@e2e-dev/desktop', query: '계산기', runningOnly: true });
    expect(emptyRunning).toBe('No running apps matching "계산기" found on engine "desktop".');

    const emptyAny = await host.listApps({ engine: '@e2e-dev/desktop', query: 'nonexistent' });
    expect(emptyAny).toBe('No apps matching "nonexistent" found on engine "desktop".');
  });

  it('rejects with UNSUPPORTED_CAPABILITY when the engine does not implement listApps or loader is absent', async () => {
    const unsupportedEngine: Engine = { name: 'web', version: '1.0.0', platform: 'web' };
    const host = createHost(async () => unsupportedEngine);

    await expect(host.listApps({ engine: '@e2e-dev/web' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'engine "web" (@e2e-dev/web) does not support listing apps',
    });

    const unconfigured = createHost(undefined);
    await expect(unconfigured.listApps({ engine: '@e2e-dev/desktop' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });

    const failingEngine: Engine = {
      name: 'desktop',
      version: '1.0.0',
      platform: 'windows',
      listApps: async () => {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'listing installed apps is supported on macOS only', { retryable: false });
      },
    };
    const failingHost = createHost(async () => failingEngine);
    const caught = await failingHost.listApps({ engine: '@e2e-dev/desktop' }).catch((cause: unknown) => cause);
    expect(isE2EError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'listing installed apps is supported on macOS only' });
  });

  it('passes factory ref objects through withholdOutput to loadEngine', async () => {
    const loadEngine = vi.fn(async () => fakeDiscoveryEngine([]));
    let withheld = 0;
    const withholdOutput = <T>(load: () => Promise<T>): Promise<T> => {
      withheld += 1;
      return load();
    };
    const host = createHost(loadEngine, withholdOutput);

    const ref: FactoryRef = { package: '@acme/engine', export: 'custom', options: { region: 'us' } };
    const output = await host.listApps({ engine: ref });
    expect(withheld).toBe(1);
    expect(loadEngine).toHaveBeenCalledWith(ref);
    expect(output).toBe('No apps found on engine "desktop".');
  });

  it('folds NBSP, Unicode case (ß and Greek sigma), matches appPath filenames, and preserves custom factory ref attach guidance', async () => {
    const apps: readonly EngineDiscoveredApp[] = [
      { bundleId: 'com.apple.findmy', name: 'Find My', localizedName: '나의\u00A0찾기', appPath: '/System/Applications/FindMy.app', running: false },
      { bundleId: 'com.apple.AppStore', name: 'App Store', localizedName: 'App\u00A0Store', appPath: '/System/Applications/App Store.app', running: false },
      { bundleId: 'dev.example.strasse', name: 'Straße Test', appPath: '/Applications/Straße Test.app', running: false },
      { bundleId: 'com.apple.Notes', name: 'Notes', localizedName: 'Σημειώσεις', appPath: '/System/Applications/Notes.app', running: false },
      { bundleId: 'com.microsoft.VSCode', name: 'Code', appPath: '/Applications/Visual Studio Code.app', running: true },
    ];
    const host = createHost(async () => fakeDiscoveryEngine(apps));

    // Ordinary space matches U+00A0 NBSP, and NBSP-only differences are not duplicated.
    const findMy = await host.listApps({ engine: '@e2e-dev/desktop', query: '나의 찾기' });
    expect(findMy).toContain('com.apple.findmy');
    const appStore = await host.listApps({ engine: '@e2e-dev/desktop', query: 'App Store' });
    expect(appStore).toContain('- App Store (com.apple.AppStore)');
    expect(appStore).not.toContain('App Store / App Store');

    // German ß <-> SS and Greek final sigma ΣΗΜΕΙΏΣ <-> Σημειώσεις.
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'STRASSE TEST' })).toContain('dev.example.strasse');
    expect(await host.listApps({ engine: '@e2e-dev/desktop', query: 'ΣΗΜΕΙΏΣ' })).toContain('com.apple.Notes');

    // Filename stem from appPath matches Finder display name when CFBundleName differs.
    const vscode = await host.listApps({
      engine: { package: '@acme/desktop', export: 'custom', options: { endpoint: 'secret-endpoint' } },
      query: 'Visual Studio Code',
    });
    expect(vscode).toContain('- Code (com.microsoft.VSCode) [running]');
    expect(vscode).toContain('reuse this engine reference with attach: true merged into its options:');
    expect(vscode).not.toContain('secret-endpoint');
  });

  it('translates synchronous EngineError throws, validates malformed results, and honors cancellation during engine loading', async () => {
    const syncThrowEngine: Engine = {
      name: 'sync-fail',
      version: '1.0.0',
      platform: 'windows',
      listApps: () => {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'sync unsupported platform', { retryable: false });
      },
    };
    const syncCaught = await createHost(async () => syncThrowEngine).listApps({ engine: '@acme/sync' }).catch((cause: unknown) => cause);
    expect(isE2EError(syncCaught)).toBe(true);
    expect(syncCaught).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'sync unsupported platform' });

    const malformedMissingId: Engine = {
      name: 'bad-engine',
      version: '1.0.0',
      platform: 'macos',
      listApps: async () => [{ name: 'Malformed', running: 'false' }] as unknown as readonly EngineDiscoveredApp[],
    };
    await expect(createHost(async () => malformedMissingId).listApps({ engine: '@acme/bad' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('bundleId'),
    });

    const malformedRunning: Engine = {
      name: 'bad-engine',
      version: '1.0.0',
      platform: 'macos',
      listApps: async () => [{ bundleId: 'dev.bad', name: 'Bad', running: 'false' }] as unknown as readonly EngineDiscoveredApp[],
    };
    await expect(createHost(async () => malformedRunning).listApps({ engine: '@acme/bad' })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('running'),
    });

    // Cancellation while loadEngine is pending rejects with CANCELLED instead of hanging or returning UNSUPPORTED_CAPABILITY.
    let resolveLoad!: (engine: Engine) => void;
    const deferredHost = createHost(() => new Promise<Engine>((resolve) => { resolveLoad = resolve; }));
    const controller = new AbortController();
    const pending = deferredHost.listApps({ engine: '@e2e-dev/web' }, controller.signal);
    controller.abort();
    resolveLoad({ name: 'web', version: '1.0.0', platform: 'web' });
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
