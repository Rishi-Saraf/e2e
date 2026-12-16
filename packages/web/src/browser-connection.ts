/** Shares one browser process connection across a worker's attempts. */

import type { Browser, BrowserType, ConnectOverCDPOptions } from 'playwright-core';
import { EngineError } from '@e2e-dev/core/engine';
import { SELECTOR_ENGINES } from './selector-engines.ts';
import { message } from './support.ts';

/**
 * Playwright, imported the first time a browser is looked up, launched, or
 * attached to. A process that only reads the config (`e2e list`, a run whose
 * browsers come from a provider) never loads it.
 */
const loadPlaywright = () => import('playwright-core');

/** Every browser the engine launches, in the order the CLI lists them. */
export const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'] as const;

export type BrowserName = (typeof BROWSER_NAMES)[number];

/** A CDP connection endpoint and its handshake headers, resolved together. */
export interface CdpTarget {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/** What a feature adds to the launch of a browser. */
export interface BrowserLaunchOptions {
  /** Command-line arguments, after the browser's own. */
  readonly args?: readonly string[];
  /** Firefox preferences, as `about:config` names them. */
  readonly preferences?: Readonly<Record<string, string | number | boolean>>;
}

/** Whether `name` is a browser the engine launches. */
export function isBrowserName(name: string): name is BrowserName {
  return (BROWSER_NAMES as readonly string[]).includes(name);
}

/**
 * Playwright's default SIGINT handler closes the browser and exits the
 * process, and its SIGTERM handler closes the browser. A terminal Ctrl-C
 * reaches the worker's whole process group, so they would end the test
 * mid-step before the runner's interrupt reports it. The runner owns those
 * interrupts; the browser runs in its own process group, so the signal never
 * reaches it, and the engine's `close` closes it. SIGHUP stays Playwright's:
 * the runner does not handle a hangup, and its handler is what closes the
 * browser when the terminal goes away.
 */
const RUNNER_OWNS_SIGNALS = { handleSIGINT: false, handleSIGTERM: false } as const;

/**
 * Chromium's sandbox is on where it starts out of the box. On Linux it needs
 * unprivileged user namespaces, which root, most containers, and Ubuntu
 * 23.10+ refuse, so there it is opt-in.
 */
export function defaultChromiumSandbox(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'linux';
}

/** What `BrowserConnection.acquire` launches or attaches to. */
export interface BrowserAcquireOptions {
  /** Which browser to launch. */
  readonly name: BrowserName;
  /** Whether the browser opens headed. */
  readonly headed: boolean;
  /** How long a launch or attach may take. */
  readonly timeoutMs: number;
  /** Whether a Chromium launch keeps its OS sandbox on; other browsers ignore it. */
  readonly chromiumSandbox: boolean;
  /** What the engine's options add to a launch; a browser `connect` attaches to was started elsewhere and takes none. */
  readonly launch?: BrowserLaunchOptions | undefined;
  /** Attaches to a remote browser instead of launching one, when given. */
  readonly connect?: (() => Promise<Browser>) | undefined;
}

/**
 * Launching a browser process costs hundreds of milliseconds; per-attempt
 * isolation lives in browser contexts, so every attempt a worker runs can
 * share the process. The connection relaunches a browser that crashed or
 * disconnected and is emptied by `dispose` (wired to the engine `close`
 * hook).
 */
export class BrowserConnection {
  private pending: Promise<Browser> | undefined;
  /** Set by `dispose`: a launch or relaunch after it, or one that settles after it, closes its browser at once. */
  private disposed = false;

  /**
   * Returns a connected shared browser, launching or relaunching as needed.
   * When `connect` is given the connection attaches to a remote browser through it
   * instead of launching a local one; `connect` is re-invoked on a relaunch,
   * so a caller that resolves a fresh per-run endpoint reconnects cleanly
   * after a dropped session.
   */
  async acquire(options: BrowserAcquireOptions): Promise<Browser> {
    const { connect } = options;
    if (this.disposed) throw closed();
    const cached = this.pending;
    if (cached !== undefined) {
      const browser = await cached.catch(() => null);
      if (this.disposed) throw closed();
      if (browser !== null && browser.isConnected()) return browser;
      if (this.pending !== cached) return this.acquire(options);
      this.pending = undefined;
    }
    // Set before anything awaits: the first call loads Playwright, and a `dispose`
    // that arrives meanwhile must close the browser this launch produces, while a
    // second caller waits for it instead of launching another.
    const launching = registerSelectorEngines().then(() =>
      connect !== undefined ? connect() : this.launchLocal(options),
    );
    this.pending = launching;
    try {
      const browser = await launching;
      // `dispose` closes the launch it found pending; this caller must not use it.
      if (this.disposed) throw closed();
      return browser;
    } catch (cause) {
      if (this.pending === launching) this.pending = undefined;
      throw cause;
    }
  }

  /**
   * A sandbox that cannot start fails with Playwright's whole launch call
   * log; the engine error names the option instead.
   */
  private async launchLocal(options: BrowserAcquireOptions): Promise<Browser> {
    const { name, headed, timeoutMs, chromiumSandbox, launch } = options;
    const type = await browserType(name);
    try {
      return await type.launch({
        headless: !headed,
        timeout: timeoutMs,
        ...(launch?.args === undefined ? {} : { args: [...launch.args] }),
        ...(launch?.preferences === undefined ? {} : { firefoxUserPrefs: { ...launch.preferences } }),
        ...RUNNER_OWNS_SIGNALS,
        ...(name === 'chromium' ? { chromiumSandbox } : {}),
      });
    } catch (cause) {
      if (name === 'chromium' && chromiumSandbox && message(cause).includes('Chromium sandboxing failed!')) {
        // No `cause`: the runner follows the chain into the surfaced
        // message, which would put the call log back.
        throw new EngineError(
          'ENGINE_FAILURE',
          'Chromium failed to launch because its sandbox cannot start on this host. Pass web({ chromiumSandbox: false }) to launch without the sandbox.',
          { retryable: false },
        );
      }
      throw cause;
    }
  }

  /** Closes the connection, including a launch still in flight; idempotent. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = this.pending;
    this.pending = undefined;
    // Acquisition reports a failed launch. A browser we did acquire must report its own cleanup failure.
    const browser = await pending?.catch(() => undefined);
    await browser?.close();
  }
}

/** What a launch or relaunch after `dispose` fails with. */
function closed(): EngineError {
  return new EngineError('INVALID_STATE', 'the worker closed its browser', { retryable: false });
}

/** Maps a browser name to its Playwright BrowserType. */
export async function browserType(name: BrowserName): Promise<BrowserType> {
  const { chromium, firefox, webkit } = await loadPlaywright();
  if (name === 'firefox') return firefox;
  if (name === 'webkit') return webkit;
  return chromium;
}

/**
 * Attaches to a remote browser over the Chrome DevTools Protocol. CDP attach
 * is chromium-only; a hosted-browser engine (a per-run cloud session) resolves
 * the endpoint itself and hands it here. `browser.close()` on the result
 * detaches the CDP session without killing the remote process the host owns.
 */
export async function connectCdp({ endpoint, headers }: CdpTarget, timeoutMs: number): Promise<Browser> {
  await registerSelectorEngines();
  const { chromium } = await loadPlaywright();
  const options: ConnectOverCDPOptions = { timeout: timeoutMs };
  if (headers !== undefined) options.headers = { ...headers };
  try {
    return await chromium.connectOverCDP(endpoint, options);
  } catch (cause) {
    if (headers === undefined) throw cause;
    // Connection errors can echo credentials in altered forms, so retain only their type.
    // oxlint-disable-next-line preserve-caught-error -- the original message, stack, and cause may contain CDP credentials
    const error = new Error('CDP connection failed; check the endpoint, handshake headers, and connection timeout');
    if (cause instanceof Error) error.name = cause.name;
    throw error;
  }
}

/** Registration is process-wide and rejected twice; one shared promise serves every connection. */
let selectorEngines: Promise<void> | undefined;

/**
 * Registers the engine's selector engines. Playwright requires it before the
 * first page of the process exists, and a name registers once, so every
 * acquire awaits the same registration.
 */
function registerSelectorEngines(): Promise<void> {
  // Playwright serializes a function argument with `toString()` and invokes it
  // in the page, so each factory is materialized from its source here to keep
  // the in-page code self-contained, the same way the reader is assembled.
  selectorEngines ??= loadPlaywright()
    .then(({ selectors }) =>
      Promise.all(
        SELECTOR_ENGINES.map(({ name, source }) =>
          selectors.register(name, new Function(`return ${source};`)() as () => unknown),
        ),
      ),
    )
    .then(() => undefined);
  return selectorEngines;
}
