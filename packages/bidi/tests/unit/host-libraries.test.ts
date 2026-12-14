import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    const seen: string[] = [];
    const missing = await missingHostLibraries(bin, {}, {
      platform: 'linux',
      ldd: async (file, env) => {
        seen.push(file);
        expect(env['LD_LIBRARY_PATH']).toBe('$ORIGIN');
        if (file === bin) return '  libnss3.so => not found\n  libc.so.6 => /lib/libc.so.6\n';
        return '  libgbm.so.1 => not found\n  libnss3.so => not found\n';
      },
    });
    expect(seen).toEqual([bin, lib]);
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
  });
});
