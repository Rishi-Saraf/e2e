/**
 * The worker scope of the BiDi engine: one browser, launched in `start` and
 * shared by every handle `open` makes, each a user context of its own with
 * no cookies, storage, or tabs of another. The browser reports every user
 * context's events on its one connection; the worker routes each to the
 * handle whose user context or tab it names.
 */

import path from 'node:path';
import {
  EngineError,
  raceAbort,
  type EngineApp,
  type EngineDisposeOptions,
  type EngineOpenOptions,
  type EngineSessionHandle,
  type EngineStartOptions,
  type EngineWorker,
} from '@e2e-dev/core/engine';
import { invalidState, unsupported } from './errors.ts';
import type { BidiExtension } from './fixtures.ts';
import { sessionHandle } from './handle.ts';
import { ensureBrowser, installedExecutable, pinnedVersion } from './install/index.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { installPreloadScripts } from './page-lib.ts';
import { Foreground } from './foreground.ts';
import { BidiError } from './protocol/connection.ts';
import { BidiSurface } from './surface.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;

/** The events the worker follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'log.entryAdded',
];

/** What a browser may lack; each is subscribed on its own, and one it refuses leaves its feature out. */
const OPTIONAL_EVENTS: readonly (readonly [string, ...string[]])[] = [
  // A file chooser a control opens, which `setInputFiles` waits for.
  ['input.fileDialogOpened'],
  // A request that failed or was answered with an error status, for the handle's log.
  ['network.fetchError', 'network.responseCompleted'],
];

export class BidiWorker implements EngineWorker<BidiExtension> {
  private browser: LaunchedBrowser | undefined;
  private relaunching: Promise<void> | undefined;
  private stopListening: (() => void)[] = [];
  private readonly handles = new Set<BidiSurface>();
  /** User contexts asked to go that the browser has not confirmed gone: their tabs may still run, so every teardown asks again. */
  private readonly unremoved = new Set<string>();
  private disposed = false;
  /** Aborted by `dispose`, so a relaunch under way stops rather than outlive the worker. */
  private readonly closing = new AbortController();
  /**
   * The front of the browser's window, one for every handle: the tabs of
   * all user contexts share it, so a gesture on one handle's tab and a call
   * that shows another's take turns across handles.
   */
  readonly foreground: Foreground;

  private constructor(
    readonly options: ResolvedBidiOptions,
    readonly app: EngineApp,
    readonly projectRoot: string,
    headed: boolean,
    private readonly launch: (signal: AbortSignal) => Promise<LaunchedBrowser>,
  ) {
    this.foreground = new Foreground(options.browser === 'firefox', headed);
  }

  /** Launches the worker's browser: the pinned build, installed first when `prepare` did not run here, or `executablePath`. */
  static async start(options: ResolvedBidiOptions, start: EngineStartOptions<undefined>): Promise<BidiWorker> {
    const executable =
      options.executablePath !== undefined
        ? path.resolve(start.projectRoot, options.executablePath)
        : (installedExecutable(options.browser, start.headed, process.env) ?? (await ensureBrowser(options.browser, start.headed, { env: process.env, log: (message) => start.onEvent({ type: 'notice', message }), signal: start.signal })));
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({ browser: options.browser, executable, headed: start.headed, args: options.args, env: process.env, timeoutMs: LAUNCH_TIMEOUT_MS, signal });
    const worker = new BidiWorker(options, start.app, start.projectRoot, start.headed, launch);
    const browser = await worker.run(launch, start.signal);
    if (options.executablePath === undefined && !browser.version.startsWith(pinnedVersion(options.browser).split('.')[0]!)) {
      start.onEvent({ type: 'notice', message: `${options.browser} reports version ${browser.version}` });
    }
    return worker;
  }

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    if (this.browser === undefined) throw invalidState('the browser is not running');
    return { name: this.browser.name, version: this.browser.version };
  }

  /** The browser's connection, while it runs. */
  connection(): LaunchedBrowser['connection'] {
    if (this.browser === undefined) throw invalidState('the browser is not running');
    if (!this.browser.running) throw new EngineError('INVALID_STATE', `the browser is no longer running${this.browser.lostReason === undefined ? '' : `: ${this.browser.lostReason}`}`, { retryable: false });
    return this.browser.connection;
  }

  /** Opens one handle over a fresh surface (`openSurface`). */
  async open(options: EngineOpenOptions): Promise<EngineSessionHandle<BidiExtension>> {
    return sessionHandle(await this.openSurface(options));
  }

  /**
   * Opens one surface: a fresh user context with its first tab. A browser
   * that went away (it crashed, or its connection closed) is launched again
   * first; the handles it took down stay failed.
   */
  async openSurface(options: EngineOpenOptions): Promise<BidiSurface> {
    if (this.disposed) throw invalidState('the worker has closed');
    if (options.basicAuth !== undefined) throw unsupported('a bidi() target sends no HTTP Basic credentials yet: remove app.basicAuth');
    await raceAbort(() => this.ensureRunning(), options.signal, 'relaunching the browser');
    if (this.disposed) throw invalidState('the worker has closed');
    const surface = new BidiSurface(this, options);
    this.handles.add(surface);
    try {
      await raceAbort(() => surface.open(), options.signal, 'opening a browser context');
      // A dispose that ran while this opened has closed the browser under it: nothing to hand out.
      if (this.disposed) throw invalidState('the worker has closed');
    } catch (cause) {
      // Bumps the handle's generation, so an open still under way removes what it made.
      await surface.dispose({ signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      throw cause;
    }
    return surface;
  }

  /** Closes every handle still open, then the browser. */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.closing.abort(invalidState('the worker has closed'));
    // A relaunch that launched anyway closes its own browser (`run`); this waits for that, within the dispose's signal.
    const relaunching = this.relaunching;
    if (relaunching !== undefined) await raceAbort(relaunching, options.signal, 'stopping a browser relaunch').catch(() => undefined);
    await Promise.allSettled([...this.handles].map((handle) => handle.dispose(options)));
    this.stopFollowing();
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close();
  }

  /**
   * Whether a gesture must bring its tab to the front first: on Firefox,
   * which sends pointer input to the tab in front, once the worker's
   * handles hold more than one tab between them.
   */
  sharesFront(): boolean {
    if (this.options.browser !== 'firefox') return false;
    let tabs = 0;
    for (const handle of this.handles) {
      tabs += handle.openTabs().length;
      if (tabs > 1) return true;
    }
    return false;
  }

  /** Forgets a handle that closed. */
  release(handle: BidiSurface): void {
    this.handles.delete(handle);
  }

  /** Makes a user context. */
  async createUserContext(): Promise<string> {
    const { userContext } = await this.connection().send('browser.createUserContext', {});
    return userContext;
  }

  /**
   * Removes a user context with its tabs. It stays in `unremoved` until the
   * browser confirms, so a removal that failed or timed out is asked again at
   * the next teardown instead of leaving its tabs running unseen.
   */
  async removeUserContext(userContext: string): Promise<void> {
    this.unremoved.add(userContext);
    try {
      await this.connection().send('browser.removeUserContext', { userContext });
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such user context')) throw cause;
    }
    this.unremoved.delete(userContext);
  }

  /** Asks again for every user context an earlier removal left, and for `userContext`, within `signal`. */
  async removeUserContexts(userContext: string | undefined, signal: AbortSignal): Promise<void> {
    if (userContext !== undefined) this.unremoved.add(userContext);
    if (this.unremoved.size === 0 || this.browser?.running !== true) return;
    const removals = Promise.allSettled([...this.unremoved].map((each) => this.removeUserContext(each)));
    await raceAbort(removals, signal, 'removing the user context').catch(() => undefined);
  }

  /** Launches a browser and follows its events within `signal`; a browser whose session cannot be initialized is closed again. */
  private async run(launch: (signal: AbortSignal) => Promise<LaunchedBrowser>, signal: AbortSignal): Promise<LaunchedBrowser> {
    const browser = await launch(signal);
    // A launch or relaunch that finished after the worker was disposed: its browser is no one's to close but this.
    if (this.disposed) {
      await browser.close();
      throw invalidState('the worker has closed');
    }
    this.browser = browser;
    this.foreground.resetPointer();
    try {
      await raceAbort(() => this.follow(browser), signal, 'initializing the browser session');
      if (this.disposed) throw invalidState('the worker has closed');
    } catch (cause) {
      this.stopFollowing();
      await browser.close();
      this.browser = undefined;
      throw cause;
    }
    return browser;
  }

  /**
   * Launches the browser again when it went away, once for every caller that
   * finds it gone. A relaunch under way is awaited before the browser is
   * read: it runs as soon as it is launched, before its events are followed,
   * and a handle opened then would miss its first tab's.
   */
  private async ensureRunning(): Promise<void> {
    if (this.relaunching !== undefined) await this.relaunching;
    if (this.browser?.running === true) return;
    this.relaunching ??= (async () => {
      const gone = this.browser;
      this.stopFollowing();
      await gone?.close();
      this.browser = undefined;
      // The user contexts of the browser that went away went with it.
      this.unremoved.clear();
      // The launch has its own timeout, and this bounds it as a whole.
      await this.run(this.launch, AbortSignal.any([this.closing.signal, AbortSignal.timeout(LAUNCH_TIMEOUT_MS * 2)]));
    })().finally(() => {
      this.relaunching = undefined;
    });
    await this.relaunching;
  }

  private stopFollowing(): void {
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
  }

  /** The open handle a browsing context belongs to: a tab of its own, or a frame in one. */
  private owner(context: string | null | undefined): BidiSurface | undefined {
    if (context === null || context === undefined) return undefined;
    for (const handle of this.handles) if (handle.holds(context)) return handle;
    return undefined;
  }

  /** Subscribes to the events the worker follows and routes each to the handle it concerns. */
  private async follow(browser: LaunchedBrowser): Promise<void> {
    const { connection } = browser;
    await connection.send('session.subscribe', { events: EVENTS });
    for (const events of OPTIONAL_EVENTS) await connection.send('session.subscribe', { events: [...events] }).catch(() => undefined);
    await installPreloadScripts(connection);
    this.stopListening.push(
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) {
          this.owner(info.parent)?.frameCreated(info.parent, info.context);
          return;
        }
        for (const handle of this.handles) handle.tabCreated({ context: info.context, url: info.url, userContext: info.userContext });
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        for (const handle of this.handles) handle.contextDestroyed(info.context);
      }),
      connection.on('browsingContext.userPromptOpened', (info) => {
        this.owner(info.context)?.promptOpened({
          type: info.type,
          message: info.message,
          defaultValue: info.defaultValue ?? '',
          answer: async (accept, text) => {
            await connection.send('browsingContext.handleUserPrompt', { context: info.context, accept, ...(text === undefined ? {} : { userText: text }) });
          },
        });
      }),
      connection.on('browsingContext.navigationStarted', (info) => {
        this.owner(info.context)?.navigationStarted(info.context, info.navigation);
      }),
      connection.on('browsingContext.load', (info) => {
        this.owner(info.context)?.loaded(info.context, info.navigation, info.url);
      }),
      connection.on('log.entryAdded', (entry) => {
        this.owner(entry.source.context)?.logged({ type: entry.type, level: entry.level, text: entry.text ?? '' });
      }),
      connection.on('network.fetchError', (event) => {
        this.owner(event.context)?.emit({ type: 'network', method: event.request.method, url: event.request.url, error: event.errorText });
      }),
      connection.on('network.responseCompleted', (event) => {
        if (event.response.status < 400) return;
        this.owner(event.context)?.emit({ type: 'network', method: event.request.method, url: event.request.url, status: event.response.status });
      }),
      connection.onClose((reason) => {
        for (const handle of this.handles) handle.browserLost(reason);
      }),
    );
  }
}
