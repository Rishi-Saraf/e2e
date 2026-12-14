import { describe, expect, it } from 'vitest';
import { main, type CliIo } from '../../src/cli.ts';
import type { BrowserName } from '../../src/install/index.ts';

function fakeIo(overrides: Partial<CliIo> = {}) {
  let stdout = '';
  let stderr = '';
  const installed: { browser: BrowserName; headed: boolean }[] = [];
  const deps: (readonly BrowserName[])[] = [];
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ensureBrowser: async (browser, headed) => {
      installed.push({ browser, headed });
      return `/cache/${browser}${headed ? '-headed' : '-shell'}`;
    },
    installDeps: async (browsers) => {
      deps.push(browsers);
      return 0;
    },
    ...overrides,
  };
  return { io, output: () => ({ stdout, stderr, installed, deps }) };
}

describe('e2e-bidi CLI', () => {
  it('prints usage on help and --help', async () => {
    const a = fakeIo();
    expect(await main(['help'], a.io)).toBe(0);
    expect(a.output().stdout).toContain('e2e-bidi install');

    const b = fakeIo();
    expect(await main(['install', '--help'], b.io)).toBe(0);
    expect(b.output().stdout).toContain('--only-shell');
  });

  it('rejects missing or unknown commands, options, and browsers', async () => {
    const a = fakeIo();
    expect(await main([], a.io)).toBe(2);
    expect(a.output().stderr).toContain('missing command');

    const b = fakeIo();
    expect(await main(['uninstall'], b.io)).toBe(2);
    expect(b.output().stderr).toContain('unknown command');

    const c = fakeIo();
    expect(await main(['install', '--bogus'], c.io)).toBe(2);
    expect(c.output().stderr).toContain('unknown option');

    const d = fakeIo();
    expect(await main(['install', 'webkit'], d.io)).toBe(2);
    expect(d.output().stderr).toContain('unknown browser "webkit"');
  });

  it('installs both chromium shell and full build by default, and shell only with --only-shell', async () => {
    const a = fakeIo();
    expect(await main(['install'], a.io)).toBe(0);
    expect(a.output().installed).toEqual([
      { browser: 'chromium', headed: false },
      { browser: 'chromium', headed: true },
    ]);

    const b = fakeIo();
    expect(await main(['install', '--only-shell'], b.io)).toBe(0);
    expect(b.output().installed).toEqual([{ browser: 'chromium', headed: false }]);
  });

  it('installs named browsers and runs --with-deps first', async () => {
    const a = fakeIo();
    expect(await main(['install', 'chromium', 'firefox', '--with-deps', '--only-shell'], a.io)).toBe(0);
    expect(a.output().deps).toEqual([['chromium', 'firefox']]);
    expect(a.output().installed).toEqual([
      { browser: 'chromium', headed: false },
      { browser: 'firefox', headed: false },
    ]);
  });

  it('stops when --with-deps fails', async () => {
    const a = fakeIo({ installDeps: async () => 1 });
    expect(await main(['install', '--with-deps'], a.io)).toBe(1);
    expect(a.output().installed).toEqual([]);
  });
});
