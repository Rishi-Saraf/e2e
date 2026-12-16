/**
 * Local Chromium process lifecycle over `--remote-debugging-pipe`: spawns
 * headless shell or full Chromium, connects CDP over fd 3/4 with no open TCP
 * port, tracks browser version, and cleans up the process and temp profile.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { EngineError } from '@e2e-dev/core/engine';
import type { BrowserLaunchOptions } from '../browser-connection.ts';
import { chromiumExecutablePath } from '../install.ts';
import { message } from '../support.ts';
import { CdpConnection, pipeTransport } from './cdp/connection.ts';

/** How long `Browser.close` waits before escalating to SIGKILL. */
const CLOSE_GRACE_MS = 5_000;

/** Max stderr tail retained for launch failure diagnostics. */
const STDERR_LIMIT = 8_000;

/** Arguments shared across every local Chromium launch. */
const BASE_ARGS: readonly string[] = [
  '--disable-field-trial-config',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-back-forward-cache',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--force-color-profile=srgb',
  '--metrics-recording-only',
  '--no-first-run',
  '--password-store=basic',
  '--use-mock-keychain',
  '--no-service-autorun',
  '--export-tagged-pdf',
  '--disable-search-engine-choice-screen',
  '--unsafely-disable-devtools-self-xss-warnings',
  '--enable-automation',
  '--mute-audio',
  '--allow-pre-commit-input',
];

/** Options for launching one local Chromium process. */
export interface ChromiumLaunchOptions {
  readonly headed: boolean;
  readonly timeoutMs: number;
  readonly chromiumSandbox: boolean;
  readonly launch?: BrowserLaunchOptions | undefined;
}

/** Handler invoked when a browser context receives an auto-attached page target. */
export type ContextTargetHandler = (
  sessionId: string,
  targetId: string,
  url: string,
  openerId: string | undefined,
  waitingForDebugger: boolean,
) => Promise<void>;

/** One running local Chromium browser process and its CDP connection. */
export class ChromiumBrowser {
  private closed = false;
  private readonly exited: Promise<void>;
  private readonly contextHandlers = new Map<string, ContextTargetHandler>();
  private autoAttachReady: Promise<void> | undefined;

  constructor(
    readonly connection: CdpConnection,
    readonly version: string,
    private readonly child: ChildProcess,
    private readonly userDataDir: string,
  ) {
    this.exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    this.exited.then(() => {
      connection.close();
      void rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    });
    connection.root.on('Target.attachedToTarget', ({ sessionId, targetInfo, waitingForDebugger }) => {
      if (targetInfo.type !== 'page') {
        if (waitingForDebugger) {
          void connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        }
        return;
      }
      const ctxId = targetInfo.browserContextId;
      const handler = ctxId === undefined ? undefined : this.contextHandlers.get(ctxId);
      if (handler === undefined) {
        if (waitingForDebugger) {
          void connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        }
        return;
      }
      void handler(sessionId, targetInfo.targetId, targetInfo.url, targetInfo.openerId, waitingForDebugger);
    });
  }

  /** Registers an auto-attach handler for page targets created in `browserContextId`, pausing popups before scripts run. */
  async registerContext(browserContextId: string, handler: ContextTargetHandler): Promise<() => void> {
    this.contextHandlers.set(browserContextId, handler);
    this.autoAttachReady ??= this.connection.root
      .send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'page' }],
      })
      .catch(() => undefined);
    await this.autoAttachReady;
    return () => {
      if (this.contextHandlers.get(browserContextId) === handler) {
        this.contextHandlers.delete(browserContextId);
      }
    };
  }

  /** Whether the Chromium process is still alive and its CDP pipe is open. */
  isConnected(): boolean {
    return !this.closed && this.connection.isConnected() && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Gracefully closes Chromium via `Browser.close`, escalating to SIGKILL if needed. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.connection.isConnected()) {
        await Promise.race([
          this.connection.root.send('Browser.close').catch(() => undefined),
          this.exited,
          delay(CLOSE_GRACE_MS),
        ]);
      }
      await Promise.race([this.exited, delay(CLOSE_GRACE_MS)]);
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.killProcess('SIGKILL');
        await Promise.race([this.exited, delay(2_000)]);
      }
    } finally {
      this.connection.close();
      await rm(this.userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private killProcess(signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && this.child.pid !== undefined) {
        process.kill(-this.child.pid, signal);
      } else {
        this.child.kill(signal);
      }
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        // Already exited.
      }
    }
  }
}

/** Launches a local Chromium process and returns its connected `ChromiumBrowser`. */
async function launchChromium(options: ChromiumLaunchOptions): Promise<ChromiumBrowser> {
  const { executablePath, isHeadlessShell } = await chromiumExecutablePath(options.headed);
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'e2e-chromium-'));
  const args: string[] = [
    ...BASE_ARGS,
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-pipe',
  ];
  if (!options.headed && !isHeadlessShell) args.push('--headless=new');
  if (!options.chromiumSandbox) args.push('--no-sandbox', '--disable-setuid-sandbox');
  if (options.launch?.args !== undefined) args.push(...options.launch.args);
  args.push('about:blank');

  let stderr = '';
  const child = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: process.env,
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT);
  });

  const pipeWrite = child.stdio[3] as Writable | null;
  const pipeRead = child.stdio[4] as Readable | null;
  if (pipeWrite === null || pipeRead === null) {
    child.kill('SIGKILL');
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    throw new EngineError('ENGINE_FAILURE', 'Chromium failed to open remote debugging pipes (fd 3/4)', { retryable: false });
  }

  const transport = pipeTransport(pipeWrite, pipeRead);
  const connection = new CdpConnection(transport);

  const exitError = new Promise<never>((_resolve, reject) => {
    child.once('error', (cause) => reject(cause));
    child.once('exit', (code, signal) => {
      reject(
        new Error(
          `Chromium exited before CDP handshake (code=${String(code)}, signal=${String(signal)})${stderr.trim() === '' ? '' : `\n${stderr.trim()}`}`,
        ),
      );
    });
  });
  exitError.catch(() => undefined);

  try {
    const versionInfo = await Promise.race([
      connection.root.send('Browser.getVersion'),
      exitError,
      timeoutReject(options.timeoutMs, 'Chromium launch timed out waiting for CDP handshake'),
    ]);
    const version = parseBrowserVersion(versionInfo.product);
    return new ChromiumBrowser(connection, version, child, userDataDir);
  } catch (cause) {
    connection.close();
    try {
      if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      // Ignore kill failure.
    }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    const combined = `${message(cause)}\n${stderr}`;
    if (options.chromiumSandbox && /No usable sandbox|SUID sandbox|user namespaces|Chromium sandboxing failed/i.test(combined)) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'Chromium failed to launch because its sandbox cannot start on this host. Pass web({ chromiumSandbox: false }) to launch without the sandbox.',
        { retryable: false },
      );
    }
    throw cause;
  }
}

/** Extracts the dotted browser version from `Browser.getVersion().product` (e.g. `HeadlessChrome/134.0.6998.35`). */
function parseBrowserVersion(product: string): string {
  const slash = product.indexOf('/');
  return slash === -1 ? product : product.slice(slash + 1);
}

/** Shares one local Chromium process across a worker's handles, relaunching if it exits. */
export class ChromiumBrowserConnection {
  private pending: Promise<ChromiumBrowser> | undefined;
  private disposed = false;

  /** Returns a connected Chromium browser, launching or relaunching as needed. */
  async acquire(options: ChromiumLaunchOptions): Promise<ChromiumBrowser> {
    if (this.disposed) throw closedError();
    const cached = this.pending;
    if (cached !== undefined) {
      const browser = await cached.catch(() => null);
      if (this.disposed) throw closedError();
      if (browser !== null && browser.isConnected()) return browser;
      if (this.pending !== cached) return this.acquire(options);
      this.pending = undefined;
    }
    const launching = launchChromium(options);
    this.pending = launching;
    try {
      const browser = await launching;
      if (this.disposed) {
        await browser.close().catch(() => undefined);
        throw closedError();
      }
      return browser;
    } catch (cause) {
      if (this.pending === launching) this.pending = undefined;
      throw cause;
    }
  }

  /** Closes the browser process (including a launch still in flight); idempotent. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = this.pending;
    this.pending = undefined;
    const browser = await pending?.catch(() => undefined);
    await browser?.close();
  }
}

function closedError(): EngineError {
  return new EngineError('INVALID_STATE', 'the worker closed its browser', { retryable: false });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function timeoutReject(ms: number, text: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new EngineError('OPERATION_TIMEOUT', text, { retryable: false })), ms);
    timer.unref();
  });
}
