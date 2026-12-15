/** Which shared libraries a Linux browser build needs that the host's loader cannot resolve, and how `--with-deps` installs them. */

import { spawn } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserName } from './install/index.ts';

const LDD_TIMEOUT_MS = 5_000;
const LISTED_LIBRARIES = 5;

/** How the probe runs; a run uses this process's platform and the host's `ldd`, and tests inject the rest. */
export interface HostLibraryProbe {
  readonly platform?: NodeJS.Platform;
  /** Kills the `ldd` runs when it aborts; they then report nothing. */
  readonly signal?: AbortSignal;
  /** How long one `ldd` run may take before it is killed. */
  readonly timeoutMs?: number;
  /** Resolves to `ldd <file>`'s stdout, or undefined when `ldd` is absent or cannot read the file. */
  readonly ldd?: (file: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
}

/**
 * `ldd <file>`'s stdout, or undefined when it failed, ran past `timeoutMs`, or `signal` aborted.
 * `ldd` is a shell script that runs the loader as its child, so it gets a
 * process group of its own and a kill takes the group: killing the script
 * alone would leave the loader running.
 */
function runLdd(file: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn('ldd', [file], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let listing = '';
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited.
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    const settle = (output: string | undefined): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve(output);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      listing += chunk;
    });
    child.once('error', () => settle(undefined));
    child.once('close', (code) => settle(code === 0 ? listing : undefined));
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted === true) kill();
  });
}

/** The library names an `ldd` listing marks `not found`. */
function unresolvedLibraries(lddOutput: string): string[] {
  return lddOutput
    .split('\n')
    .map((line) => /^\s*(\S+) => not found\s*$/.exec(line)?.[1])
    .filter((name) => name !== undefined);
}

/**
 * The shared libraries `executable` and the libraries shipped beside it link
 * against that the loader cannot resolve, in the order `ldd` reports them.
 * Empty off Linux, and when `ldd` is absent or the executable is not an ELF binary.
 */
export async function missingHostLibraries(executable: string, env: Readonly<Record<string, string | undefined>>, probe: HostLibraryProbe = {}): Promise<string[]> {
  if ((probe.platform ?? process.platform) !== 'linux') return [];
  const resolved = await realpath(executable).catch(() => executable);
  const directory = path.dirname(resolved);
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const bundled = entries.filter((entry) => entry.isFile() && /\.so(\.|$)/.test(entry.name)).map((entry) => path.join(directory, entry.name));
  // A bundled library links against its siblings, which the browser loads from its own directory.
  // The loader expands `$ORIGIN` to that directory; its literal path would split at a `:` in it.
  const searchPath = [env['LD_LIBRARY_PATH'], '$ORIGIN'].filter((part) => part !== undefined && part !== '').join(':');
  const ldd = probe.ldd ?? ((file: string, lddEnv: NodeJS.ProcessEnv) => runLdd(file, lddEnv, probe.timeoutMs ?? LDD_TIMEOUT_MS, probe.signal));
  const listings = await Promise.all([...new Set([resolved, ...bundled])].map((file) => ldd(file, { ...env, LD_LIBRARY_PATH: searchPath })));
  return [...new Set(listings.flatMap((listing) => (listing === undefined ? [] : unresolvedLibraries(listing))))];
}

/** Why `name` cannot launch with `missing` unresolved, naming the first few and the install that adds them. */
export function missingLibrariesMessage(name: string, missing: readonly string[]): string {
  const listed = missing.slice(0, LISTED_LIBRARIES).join(', ');
  const rest = missing.length > LISTED_LIBRARIES ? ` and ${String(missing.length - LISTED_LIBRARIES)} more` : '';
  const count = missing.length === 1 ? 'a system library is' : `${String(missing.length)} system libraries are`;
  return `${name} cannot launch: ${count} missing (${listed}${rest}); run "npx @e2e-dev/bidi install ${name} --with-deps" (pnpm: "pnpm exec e2e-bidi install ${name} --with-deps")`;
}

/** Debian/Ubuntu apt packages needed to run headless or headed Chromium or Firefox. */
const APT_PACKAGES: Readonly<Record<BrowserName, readonly string[]>> = {
  chromium: [
    'libasound2t64',
    'libatk-bridge2.0-0',
    'libatk1.0-0',
    'libatspi2.0-0',
    'libcairo2',
    'libcups2',
    'libdbus-1-3',
    'libdrm2',
    'libgbm1',
    'libglib2.0-0',
    'libgtk-3-0',
    'libnspr4',
    'libnss3',
    'libpango-1.0-0',
    'libx11-6',
    'libxcb1',
    'libxcomposite1',
    'libxdamage1',
    'libxext6',
    'libxfixes3',
    'libxkbcommon0',
    'libxrandr2',
    'fonts-liberation',
  ],
  firefox: [
    'libasound2t64',
    'libatk1.0-0',
    'libcairo-gobject2',
    'libcairo2',
    'libdbus-1-3',
    'libdbus-glib-1-2',
    'libfontconfig1',
    'libfreetype6',
    'libgdk-pixbuf-2.0-0',
    'libglib2.0-0',
    'libgtk-3-0',
    'libpango-1.0-0',
    'libpangocairo-1.0-0',
    'libx11-6',
    'libx11-xcb1',
    'libxcb-shm0',
    'libxcb1',
    'libxcomposite1',
    'libxcursor1',
    'libxdamage1',
    'libxext6',
    'libxfixes3',
    'libxi6',
    'libxrandr2',
    'libxrender1',
    'libxtst6',
    'fonts-liberation',
  ],
};

/** Fedora/RHEL dnf packages needed to run Chromium or Firefox. */
const DNF_PACKAGES: Readonly<Record<BrowserName, readonly string[]>> = {
  chromium: [
    'alsa-lib',
    'atk',
    'at-spi2-atk',
    'at-spi2-core',
    'cairo',
    'cups-libs',
    'dbus-libs',
    'glib2',
    'gtk3',
    'libdrm',
    'libX11',
    'libxcb',
    'libXcomposite',
    'libXdamage',
    'libXext',
    'libXfixes',
    'libxkbcommon',
    'libXrandr',
    'mesa-libgbm',
    'nspr',
    'nss',
    'pango',
  ],
  firefox: [
    'alsa-lib',
    'atk',
    'cairo',
    'cairo-gobject',
    'dbus-glib',
    'dbus-libs',
    'fontconfig',
    'freetype',
    'gdk-pixbuf2',
    'glib2',
    'gtk3',
    'libX11',
    'libX11-xcb',
    'libxcb',
    'libXcomposite',
    'libXcursor',
    'libXdamage',
    'libXext',
    'libXfixes',
    'libXi',
    'libXrandr',
    'libXrender',
    'libXtst',
    'pango',
  ],
};

/** Command runner injected by tests. */
export type CommandRunner = (command: string, args: readonly string[], signal: AbortSignal) => Promise<number>;

function spawnCommand(command: string, args: readonly string[], signal: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', signal });
    child.once('error', () => resolve(127));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

function commandExists(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', `command -v ${command} >/dev/null 2>&1`], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

/**
 * Installs Linux system libraries for `browsers` using the host's package
 * manager (`apt-get` or `dnf`). Uses `sudo` when not already running as root.
 */
export async function installLinuxDeps(
  browsers: readonly BrowserName[],
  options: {
    readonly platform?: NodeJS.Platform;
    readonly isRoot?: boolean;
    readonly hasCommand?: (command: string) => Promise<boolean>;
    readonly run?: CommandRunner;
    readonly log: (line: string) => void;
    readonly error: (line: string) => void;
    readonly signal: AbortSignal;
  },
): Promise<number> {
  if ((options.platform ?? process.platform) !== 'linux') {
    options.log('--with-deps is only needed on Linux; skipping system dependency install');
    return 0;
  }
  const has = options.hasCommand ?? commandExists;
  const run = options.run ?? spawnCommand;
  const root = options.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
  const prefix = root ? [] : (await has('sudo')) ? ['sudo'] : [];
  const exec = (cmd: string, args: readonly string[]): Promise<number> => {
    const [bin, ...rest] = [...prefix, cmd, ...args];
    return run(bin!, rest, options.signal);
  };

  if (await has('apt-get')) {
    const packages = [...new Set(browsers.flatMap((browser) => APT_PACKAGES[browser]))];
    options.log(`installing system libraries via apt-get for ${browsers.join(', ')}`);
    const updated = await exec('apt-get', ['update']);
    if (updated !== 0) return updated;
    // Older Debian/Ubuntu releases name the ALSA library `libasound2` instead of `libasound2t64`.
    const installed = await exec('apt-get', ['install', '-y', '--no-install-recommends', ...packages]);
    if (installed === 0) return 0;
    const fallback = packages.map((pkg) => (pkg === 'libasound2t64' ? 'libasound2' : pkg));
    return await exec('apt-get', ['install', '-y', '--no-install-recommends', ...fallback]);
  }
  if (await has('dnf')) {
    const packages = [...new Set(browsers.flatMap((browser) => DNF_PACKAGES[browser]))];
    options.log(`installing system libraries via dnf for ${browsers.join(', ')}`);
    return await exec('dnf', ['install', '-y', ...packages]);
  }
  options.error('unsupported Linux package manager: install browser system libraries manually (apt-get and dnf are supported)');
  return 1;
}
