/** The `e2e-bidi` command: installs the pinned browser builds `@e2e-dev/bidi` runs. */

import { installLinuxDeps } from './host-libraries.ts';
import { ensureBrowser, type BrowserName } from './install/index.ts';

const BROWSER_NAMES: readonly BrowserName[] = ['chromium', 'firefox'];
const BROWSER_ARGS = `[${BROWSER_NAMES.join('|')} ...] [--with-deps] [--only-shell]`;

const USAGE = `Usage: npx @e2e-dev/bidi install ${BROWSER_ARGS}
       bunx @e2e-dev/bidi install ${BROWSER_ARGS}
       pnpm exec e2e-bidi install ${BROWSER_ARGS}

Installs pinned browser builds for @e2e-dev/bidi. Installs chromium (both
chrome-headless-shell and full Chrome for Testing) when no browser is named.
--only-shell installs only chrome-headless-shell for chromium.
--with-deps also installs the system libraries the browsers need on Linux.
`;

function isBrowserName(name: string): name is BrowserName {
  return name === 'chromium' || name === 'firefox';
}

/** What `main` writes to and invokes; tests replace them. */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly ensureBrowser: (browser: BrowserName, headed: boolean, signal: AbortSignal, log: (line: string) => void) => Promise<string>;
  readonly installDeps: (browsers: readonly BrowserName[], signal: AbortSignal, log: (line: string) => void, error: (line: string) => void) => Promise<number>;
}

const PROCESS_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  ensureBrowser: (browser, headed, signal, log) => ensureBrowser(browser, headed, { env: process.env, log, signal }),
  installDeps: (browsers, signal, log, error) => installLinuxDeps(browsers, { log, error, signal }),
};

/** Runs `e2e-bidi` with the arguments after the command name and resolves to the exit code. */
export async function main(args: readonly string[], io: CliIo = PROCESS_IO): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'help' || args.some((arg) => arg === '--help' || arg === '-h')) {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== 'install') {
    io.stderr(`${command === undefined ? 'missing command' : `unknown command "${command}"`}\n\n${USAGE}`);
    return 2;
  }
  const options = rest.filter((arg) => arg.startsWith('-'));
  const names = rest.filter((arg) => !arg.startsWith('-'));
  const unknownOption = options.find((option) => option !== '--with-deps' && option !== '--only-shell');
  if (unknownOption !== undefined) {
    io.stderr(`unknown option "${unknownOption}"\n\n${USAGE}`);
    return 2;
  }
  const unknownBrowser = names.find((name) => !isBrowserName(name));
  if (unknownBrowser !== undefined) {
    io.stderr(`unknown browser "${unknownBrowser}"; expected one of ${BROWSER_NAMES.join(', ')}\n`);
    return 2;
  }
  const browsers: readonly BrowserName[] = names.length > 0 ? [...new Set(names as BrowserName[])] : ['chromium'];
  const withDeps = options.includes('--with-deps');
  const onlyShell = options.includes('--only-shell');

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);

  const log = (line: string): void => io.stdout(`${line}\n`);
  const error = (line: string): void => io.stderr(`${line}\n`);

  try {
    if (withDeps) {
      const code = await io.installDeps(browsers, controller.signal, log, error);
      if (code !== 0) return code;
    }
    for (const browser of browsers) {
      if (browser === 'chromium') {
        await io.ensureBrowser('chromium', false, controller.signal, log);
        if (!onlyShell) await io.ensureBrowser('chromium', true, controller.signal, log);
      } else {
        await io.ensureBrowser('firefox', false, controller.signal, log);
      }
    }
    return 0;
  } catch (cause) {
    io.stderr(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
