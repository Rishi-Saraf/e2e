import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browserCheck, ensureBrowsersInstalled, installArgs } from '../../src/install.ts';
import type { BrowserName } from '../../src/browser-connection.ts';

describe('browserCheck', () => {
  const firstRun = [
    { id: 'browser', status: 'warn', message: 'firefox is not installed; the first run downloads it, or run "npx @e2e-dev/web install firefox" now' },
  ];

  it('passes an installed browser, warns of a first-run download, and reports nothing it cannot tell', async () => {
    expect(await browserCheck('chromium', {}, false, () => true, () => [])).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
    // A detection that answers later is read for its verdict, not its promise.
    expect(await browserCheck('firefox', {}, false, async () => false)).toEqual(firstRun);
    expect(await browserCheck('chromium', {}, false, () => undefined)).toEqual([]);
  });

  it('fails an installed browser whose system libraries do not resolve, with the install that adds them', async () => {
    expect(await browserCheck('chromium', {}, false, () => true, () => ['libnss3.so', 'libgbm.so.1'])).toEqual([
      {
        id: 'browser',
        status: 'fail',
        message:
          'chromium cannot launch: 2 system libraries are missing (libnss3.so, libgbm.so.1); run "npx @e2e-dev/web install chromium --with-deps" (pnpm: "pnpm exec e2e-web install chromium --with-deps")',
      },
    ]);
    expect(await browserCheck('chromium', {}, false, () => true, async () => [])).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
  });

  it('does not look for libraries of a browser that is not installed', async () => {
    const asked: BrowserName[] = [];
    const missing = (name: BrowserName) => {
      asked.push(name);
      return ['libnss3.so'];
    };
    expect(await browserCheck('firefox', {}, false, () => false, missing)).toEqual(firstRun);
    expect(await browserCheck('firefox', {}, false, () => undefined, missing)).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('ensureBrowsersInstalled', () => {
  it('does nothing when every browser is installed', async () => {
    const installed: BrowserName[][] = [];
    const logs: string[] = [];
    await ensureBrowsersInstalled(['chromium', 'firefox'], {
      log: (line) => logs.push(line),
      isInstalled: () => true,
      install: async (names) => {
        installed.push([...names]);
      },
    });
    expect(installed).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('installs missing browsers once, deduplicated', async () => {
    const installed: BrowserName[][] = [];
    const logs: string[] = [];
    await ensureBrowsersInstalled(['chromium', 'firefox', 'chromium'], {
      log: (line) => logs.push(line),
      isInstalled: (name) => name === 'firefox',
      install: async (names) => {
        installed.push([...names]);
      },
    });
    expect(installed).toEqual([['chromium']]);
    expect(logs[0]).toContain('chromium');
    expect(logs[0]).not.toContain('firefox');
  });

  it('hands the progress log, the signal, and the run mode to the installer', async () => {
    const logs: string[] = [];
    const controller = new AbortController();
    const contexts: { headed: boolean }[] = [];
    await ensureBrowsersInstalled(['chromium'], {
      log: (line) => logs.push(line),
      isInstalled: () => false,
      signal: controller.signal,
      headed: true,
      install: async (_names, context) => {
        expect(context.signal).toBe(controller.signal);
        contexts.push({ headed: context.headed });
        context.log('|■■■■    |  50% of 171 MiB');
      },
    });
    expect(logs).toContain('|■■■■    |  50% of 171 MiB');
    expect(contexts[0]?.headed).toBe(true);
  });

  it('defers to the installer when the run points at another browser cache', async () => {
    // The default detection cannot see a cache this process was not started
    // with, so it declines a verdict: the CLI runs with the run's environment
    // and is a no-op when the cache is already complete, and the headline is
    // not printed because nothing is known to be missing.
    const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: '/elsewhere/browsers' };
    const installed: BrowserName[][] = [];
    const logs: string[] = [];
    await ensureBrowsersInstalled(['chromium'], {
      log: (line) => logs.push(line),
      env,
      install: async (names, context) => {
        installed.push([...names]);
        expect(context.env['PLAYWRIGHT_BROWSERS_PATH']).toBe('/elsewhere/browsers');
      },
    });
    expect(installed).toEqual([['chromium']]);
    expect(logs).toEqual([]);
  });

  it('does not collect the browsers the declared cache holds', async () => {
    // The run spawns the install with the cache it was pointed at, and that
    // command removes every revision no installed Playwright declares. Those
    // revisions belong to the other tools sharing that cache.
    const contexts: { env: NodeJS.ProcessEnv }[] = [];
    await ensureBrowsersInstalled(['chromium'], {
      log: () => {},
      isInstalled: () => false,
      install: async (_names, context) => {
        contexts.push({ env: context.env });
      },
    });
    expect(contexts[0]?.env['PLAYWRIGHT_SKIP_BROWSER_GC']).toBe('1');
  });

  it('keeps a browser collection the caller asked for', async () => {
    const contexts: { env: NodeJS.ProcessEnv }[] = [];
    await ensureBrowsersInstalled(['chromium'], {
      log: () => {},
      isInstalled: () => false,
      env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '0' },
      install: async (_names, context) => {
        contexts.push({ env: context.env });
      },
    });
    expect(contexts[0]?.env['PLAYWRIGHT_SKIP_BROWSER_GC']).toBe('0');
  });

  it('asks for the shell only on a headless chromium run', () => {
    // The assertion the install runs on: a headless chromium run launches the
    // shell, so `--only-shell` keeps the full build out of its download. A headed
    // run launches the full build, and so does a browser that has no shell.
    expect(installArgs(['chromium'], false)).toEqual(['--only-shell', 'chromium']);
    expect(installArgs(['chromium'], true)).toEqual(['chromium']);
    expect(installArgs(['firefox'], false)).toEqual(['firefox']);
    expect(installArgs(['chromium', 'firefox'], false)).toEqual(['--only-shell', 'chromium', 'firefox']);
  });

  // The bug lived in the built-in detection, so it is exercised against a real
  // browser cache rather than an injected verdict. Playwright resolves its cache
  // when it is first loaded and this file has already loaded it, so the real
  // function runs in a child process started with the environment set up here.
  describe('the built-in detection', () => {
    // The revision the installed Playwright declares: the reported executable
    // names it, and a cache under another revision is not the one a run reads.
    const reported = chromium.executablePath();
    const revision = reported.slice(reported.lastIndexOf('chromium-') + 'chromium-'.length).split(path.sep)[0] ?? '';
    // The child runs the built package, the same one a user gets, so the check it
    // exercises is the one that ships.
    const built = createRequire(import.meta.url).resolve('../../dist/install.js');
    const packageDir = path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
    let cache = '';
    let previous: string | undefined;

    /** Runs the built-in check in a process that loaded Playwright with this cache; true when nothing would install. */
    const verdict = (headed: boolean, expectLoaded?: boolean): boolean => {
      const probe = path.join(cache, 'probe.mjs');
      writeFileSync(
        probe,
        `import { createRequire } from 'node:module';
import { ensureBrowsersInstalled } from ${JSON.stringify(built)};
const require = createRequire(${JSON.stringify(built)});
let value = true;
const logs = [];
await ensureBrowsersInstalled(['chromium'], {
  headed: ${String(headed)},
  log: (line) => logs.push(line),
  install: async () => { value = logs.length > 0 ? false : undefined; },
});
console.log(String(value), Boolean(require.cache[require.resolve('playwright-core')]));
`,
      );
      const child = spawnSync(process.execPath, [probe], {
        encoding: 'utf8',
        cwd: path.dirname(path.dirname(packageDir)),
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache },
      });
      if (child.status !== 0) throw new Error(`the detection probe failed: ${child.stderr}`);
      const [installed, loaded] = child.stdout.trim().split(' ');
      expect(installed).not.toBe('undefined');
      if (expectLoaded !== undefined) expect(loaded).toBe(String(expectLoaded));
      return installed === 'true';
    };

    // This platform's paths inside each build's directory, e.g. `chrome-linux64/chrome`
    // and `chrome-headless-shell-linux64/chrome-headless-shell`.
    const buildDir = `${path.sep}chromium-${revision}${path.sep}`;
    const fullRelative = reported.slice(reported.lastIndexOf(buildDir) + buildDir.length);
    const platformDir = fullRelative.split(path.sep)[0] ?? '';
    const shellRelative = path.join(
      platformDir.replace(/^chrome-/, 'chrome-headless-shell-'),
      process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell',
    );

    /** Lays out the builds named, each with its completion marker. */
    const lay = (...builds: readonly ('shell' | 'full')[]): void => {
      for (const build of builds) {
        const dir = build === 'shell' ? `chromium_headless_shell-${revision}` : `chromium-${revision}`;
        const exe = path.join(cache, dir, build === 'shell' ? shellRelative : fullRelative);
        mkdirSync(path.dirname(exe), { recursive: true });
        writeFileSync(exe, '');
        writeFileSync(path.join(cache, dir, 'INSTALLATION_COMPLETE'), '');
      }
    };

    beforeEach(() => {
      cache = mkdtempSync(path.join(tmpdir(), 'e2e-browsers-'));
      previous = process.env['PLAYWRIGHT_BROWSERS_PATH'];
    });

    afterEach(() => {
      if (previous === undefined) delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
      else process.env['PLAYWRIGHT_BROWSERS_PATH'] = previous;
      rmSync(cache, { recursive: true, force: true });
    });

    it('reads a shell-only cache as installed for a headless run', () => {
      // The full build executablePath() names is absent, which is what a run with
      // only the shell installed looks like.
      lay('shell');
      const direct = ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch) && !process.env['PLAYWRIGHT_HOST_PLATFORM_OVERRIDE'];
      expect(verdict(false, !direct)).toBe(true);
    });

    it('defers to Playwright when the shell download is incomplete', () => {
      lay('shell');
      rmSync(path.join(cache, `chromium_headless_shell-${revision}`, 'INSTALLATION_COMPLETE'));
      expect(verdict(false, true)).toBe(false);
    });

    it('reads a shell-only cache as missing for a headed run', () => {
      // A headed run launches the full build, and the shell is not that build.
      lay('shell');
      expect(verdict(true)).toBe(false);
    });

    it('reads a full-build-only cache as installed for a headed run', () => {
      lay('full');
      expect(verdict(true)).toBe(true);
    });

    it('reads a full-build-only cache as missing for a headless run', () => {
      // `playwright install --no-shell` leaves exactly this, and the headless
      // launch would then fail on the shell it never got.
      lay('full');
      expect(verdict(false)).toBe(false);
    });

    /** Runs the built library check in such a process with a stubbed ldd; resolves to the files it asked about and its answer. */
    const libraries = (headed: boolean): { asked: string[]; missing: string[] } => {
      const probe = path.join(cache, 'libraries.mjs');
      writeFileSync(
        probe,
        `import { missingBrowserLibraries } from ${JSON.stringify(built)};
const asked = [];
const missing = await missingBrowserLibraries('chromium', process.env, ${String(headed)}, {
  platform: 'linux',
  ldd: async (file) => { asked.push(file); return '\\tlibnss3.so => not found\\n'; },
});
console.log(JSON.stringify({ asked, missing }));
`,
      );
      const child = spawnSync(process.execPath, [probe], {
        encoding: 'utf8',
        cwd: path.dirname(path.dirname(packageDir)),
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache },
      });
      if (child.status !== 0) throw new Error(`the library probe failed: ${child.stderr}`);
      return JSON.parse(child.stdout) as { asked: string[]; missing: string[] };
    };

    it('checks the libraries of the build the run launches', () => {
      lay('shell', 'full');
      expect(libraries(false)).toEqual({ asked: [path.join(cache, `chromium_headless_shell-${revision}`, shellRelative)], missing: ['libnss3.so'] });
      expect(libraries(true)).toEqual({ asked: [path.join(cache, `chromium-${revision}`, fullRelative)], missing: ['libnss3.so'] });
    });

    it('checks no libraries of a build that is not installed', () => {
      lay('full');
      expect(libraries(false)).toEqual({ asked: [], missing: [] });
    });

    it('reads an empty cache as missing either way', () => {
      expect(verdict(false)).toBe(false);
      expect(verdict(true)).toBe(false);
    });
  });
});
