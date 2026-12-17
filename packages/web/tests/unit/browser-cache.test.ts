import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { BrowserName } from '../../src/browser-connection.ts';

interface Lookup {
  name?: BrowserName;
  arch?: 'x64' | 'arm64';
  env?: NodeJS.ProcessEnv;
  runEnv?: NodeJS.ProcessEnv;
  installed?: boolean;
  preload?: boolean;
}

/** Use a fresh registry for each case. Pretend the executable exists so even the package-local cache stays untouched. */
function lookup({ name = 'chromium', arch = 'x64', env = {}, runEnv = {}, installed = true, preload = false }: Lookup) {
  const probe = `
    import fs from 'node:fs';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { missingBrowserLibraries } from './dist/install.js';
    const require = createRequire(import.meta.url);
    const name = ${JSON.stringify(name)};
    Object.defineProperty(process, 'platform', { value: 'linux' });
    Object.defineProperty(process, 'arch', { value: ${JSON.stringify(arch)} });
    if (${String(preload)}) {
      await import('playwright-core');
      process.env.PLAYWRIGHT_BROWSERS_PATH = '/changed';
    }
    const exists = fs.existsSync;
    fs.existsSync = (file) => /\\/(chrome|firefox|pw_run\\.sh)$/.test(file) ? ${String(installed)} : exists(file);
    syncBuiltinESMExports();
    const files = [];
    await missingBrowserLibraries(name, { ...process.env, ...${JSON.stringify(runEnv)} }, true, {
      ldd: async (file) => { files.push(file); },
    });
    const loaded = !!require.cache[require.resolve('playwright-core')];
    const expected = (await import('playwright-core'))[name].executablePath();
    console.log(JSON.stringify({ loaded, file: files[0], expected }));
  `;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
    env,
  });
  return JSON.parse(result) as { loaded: boolean; file?: string; expected: string };
}

describe.skipIf(process.platform === 'win32')('Linux browser cache', () => {
  it.each([
    {},
    { XDG_CACHE_HOME: '/xdg' },
    { XDG_CACHE_HOME: 'relative', INIT_CWD: '/project' },
    { PLAYWRIGHT_BROWSERS_PATH: '0' },
    { PLAYWRIGHT_BROWSERS_PATH: '/direct', npm_config_playwright_browsers_path: '/npm', XDG_CACHE_HOME: '/xdg' },
    { PLAYWRIGHT_BROWSERS_PATH: '', npm_config_playwright_browsers_path: '/npm', XDG_CACHE_HOME: '/xdg' },
    { npm_config_playwright_browsers_path: '/npm', npm_package_config_playwright_browsers_path: '/package' },
    { npm_package_config_playwright_browsers_path: '0' },
    { PLAYWRIGHT_BROWSERS_PATH: 'relative' },
    { PLAYWRIGHT_BROWSERS_PATH: 'relative', INIT_CWD: '/project', npm_config_init_cwd: '/npm' },
    { npm_config_playwright_browsers_path: 'relative', npm_config_init_cwd: '/npm' },
    { npm_package_config_playwright_browsers_path: 'relative', npm_package_config_init_cwd: '/package' },
  ])('matches executablePath() without loading Playwright for %j', (env) => {
    const { loaded, file, expected } = lookup({ env });
    expect(loaded).toBe(false);
    expect(file).toBe(expected);
  });

  it.each(['chromium', 'firefox'] as const)('matches the arm64 %s executable without loading Playwright', (name) => {
    const { loaded, file, expected } = lookup({ name, arch: 'arm64' });
    expect(loaded).toBe(false);
    expect(file).toBe(expected);
  });

  it('checks a miss with Playwright before reporting a missing browser', () => {
    const { loaded, file } = lookup({ installed: false });
    expect(loaded).toBe(true);
    expect(file).toBeUndefined();
  });

  it.each<Lookup>([
    { env: { PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: 'ubuntu24.04-arm64' } },
    { name: 'webkit' },
    { runEnv: { npm_config_playwright_browsers_path: '/different' } },
    { runEnv: { XDG_CACHE_HOME: '/different' } },
    { env: { PLAYWRIGHT_BROWSERS_PATH: 'relative' }, runEnv: { INIT_CWD: '/different' } },
    { preload: true },
  ])('uses the Playwright registry for overrides, mismatched environments and preloaded registries: %j', (options) => {
    const { loaded, file, expected } = lookup(options);
    expect(loaded).toBe(true);
    expect(file).toBe(expected);
  });
});
