import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { installLinuxDeps, missingHostLibraries, missingLibrariesMessage } from '../../src/host-libraries.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-libs-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('host libraries', () => {
  it('returns nothing off Linux', async () => {
    const missing = await missingHostLibraries('/usr/bin/chrome', {}, { platform: 'darwin', ldd: async () => 'libfoo.so => not found\n' });
    expect(missing).toEqual([]);
  });

  it('collects unresolved libraries from the executable and sibling .so files', async () => {
    const dir = path.join(root, 'chrome');
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, 'chrome');
    const lib = path.join(dir, 'libbundled.so.1');
    writeFileSync(bin, '');
    writeFileSync(lib, '');
    const realBin = realpathSync(bin);
    const realLib = realpathSync(lib);
    const seen: string[] = [];
    const missing = await missingHostLibraries(bin, {}, {
      platform: 'linux',
      ldd: async (file, env) => {
        seen.push(file);
        expect(env['LD_LIBRARY_PATH']).toBe('$ORIGIN');
        if (file === realBin) return '  libnss3.so => not found\n  libc.so.6 => /lib/libc.so.6\n';
        return '  libgbm.so.1 => not found\n  libnss3.so => not found\n';
      },
    });
    expect(seen).toEqual([realBin, realLib]);
    expect(missing).toEqual(['libnss3.so', 'libgbm.so.1']);
  });

  it('formats a message naming e2e-bidi install --with-deps', () => {
    expect(missingLibrariesMessage('chromium', ['libnss3.so'])).toContain('e2e-bidi install chromium --with-deps');
    expect(missingLibrariesMessage('firefox', ['a.so', 'b.so', 'c.so', 'd.so', 'e.so', 'f.so'])).toContain('and 1 more');
  });

  it('installs deps via apt-get on Linux and skips on non-Linux', async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    expect(
      await installLinuxDeps(['chromium'], {
        platform: 'darwin',
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
        signal: new AbortController().signal,
      }),
    ).toBe(0);
    expect(logs[0]).toContain('only needed on Linux');

    const calls: { command: string; args: readonly string[] }[] = [];
    expect(
      await installLinuxDeps(['chromium'], {
        platform: 'linux',
        isRoot: false,
        hasCommand: async (cmd) => cmd === 'apt-get' || cmd === 'sudo',
        run: async (command, args) => {
          calls.push({ command, args });
          return 0;
        },
        log: () => undefined,
        error: () => undefined,
        signal: new AbortController().signal,
      }),
    ).toBe(0);
    expect(calls[0]).toEqual({ command: 'sudo', args: ['apt-get', 'update'] });
    expect(calls[1]?.args.slice(0, 4)).toEqual(['apt-get', 'install', '-y', '--no-install-recommends']);
    expect(calls[1]?.args).toContain('libgtk-3-0');
  });

  it('resolves symlinked executables before scanning sibling .so libraries', async () => {
    const dir = path.join(root, 'symlink-case');
    const binDir = path.join(dir, 'bin');
    const realDir = path.join(dir, 'opt', 'firefox');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    const realExe = path.join(realDir, 'firefox');
    const siblingSo = path.join(realDir, 'libxul.so');
    const linkExe = path.join(binDir, 'firefox');
    writeFileSync(realExe, '');
    writeFileSync(siblingSo, '');
    symlinkSync(realExe, linkExe);
    const scanned: string[] = [];
    const missing = await missingHostLibraries(linkExe, {}, {
      platform: 'linux',
      ldd: async (file) => {
        scanned.push(path.basename(file));
        return file.endsWith('libxul.so') ? '\tlibgtk-3.so.0 => not found\n' : '';
      },
    });
    expect(scanned.toSorted()).toEqual(['firefox', 'libxul.so']);
    expect(missing).toEqual(['libgtk-3.so.0']);
  });
});
