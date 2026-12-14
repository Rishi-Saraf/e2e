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
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { consoleLevel, consoleText, exceptionText } from './console-text.ts';
import { invalidState } from './errors.ts';
import type { BidiExtension } from './fixtures.ts';
import { sessionHandle } from './handle.ts';
import { ConfiguredInitScripts } from './init-scripts.ts';
import { ensureBrowser, installedExecutable, pinnedVersion, type BrowserName } from './install/index.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { installPreloadScripts } from './page-lib.ts';
import { Foreground } from './foreground.ts';
import { BidiError } from './protocol/connection.ts';
import { BidiSurface } from './surface.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** Extra width and height reserved for Firefox's window chrome so a viewport fits inside the client window without clipping cross-origin iframe input. */
const FIREFOX_CHROME_WIDTH = 40;
const FIREFOX_CHROME_HEIGHT = 160;

/** The events the worker follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
];

/**
 * The events that tell the worker what a page logged: `log.entryAdded` on
 * Firefox, and on Chromium the DevTools events the mapper forwards
 * (`followCdpLogs`).
 */
const LOG_EVENTS: Readonly<Record<BrowserName, readonly string[]>> = {
  firefox: ['log.entryAdded'],
  chromium: [
    'goog:cdp.Runtime.consoleAPICalled',
    'goog:cdp.Runtime.exceptionThrown',
    'goog:cdp.Runtime.executionContextCreated',
    'goog:cdp.Runtime.executionContextDestroyed',
    'goog:cdp.Runtime.executionContextsCleared',
    'goog:cdp.Target.attachedToTarget',
    'goog:cdp.Target.detachedFromTarget',
  ],
};

/** What a browser may lack; each is subscribed on its own, and one it refuses leaves its feature out. */
const OPTIONAL_EVENTS: readonly (readonly [string, ...string[]])[] = [
  /** A file chooser a control opens, which `setInputFiles` waits for. */
  ['input.fileDialogOpened'],
  /** Browser downloads for `context.waitForDownload` / `waitForDownloads`. */
  ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'],
  // Network traffic for routes, request/response waits, networkidle, basic auth, and the handle's app log.
  ['network.beforeRequestSent', 'network.responseStarted', 'network.fetchError', 'network.responseCompleted', 'network.authRequired'],
];

function isCancelledRequest(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

function isMissingFavicon(url: string, status: number): boolean {
  if (status !== 404) return false;
  try {
    return new URL(url).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

function formatBidiLogEntry(entry: {
  readonly type: string;
  readonly text: string | null;
  readonly stackTrace?: { readonly callFrames: readonly { readonly url: string; readonly functionName: string; readonly lineNumber: number; readonly columnNumber: number }[] } | undefined;
}): string {
  const text = entry.text ?? '';
  const top = entry.stackTrace?.callFrames[0];
  if (top === undefined || top.url === '') return text;
  if (entry.type === 'javascript') {
    return `${text} at ${top.functionName || '<anonymous>'} (${top.url}:${String(top.lineNumber + 1)}:${String(top.columnNumber + 1)})`;
  }
  return `${text} (at ${top.url}:${String(top.lineNumber + 1)})`;
}

/** Open surfaces by the resolved options of the `bidi()` engine that created them, for `surfaceOf()`. */
const activeSurfaces = new WeakMap<ResolvedBidiOptions, Set<BidiSurface>>();

/** The currently open surfaces of a `bidi()` engine's resolved options in this process. */
export function openHandles(options: ResolvedBidiOptions): readonly BidiSurface[] {
  const set = activeSurfaces.get(options);
  return set === undefined ? [] : [...set];
}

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
  /** Largest Firefox client-window size confirmed so far; reset on relaunch. */
  private windowSize: { width: number; height: number } | undefined;
  /** Serializes Firefox client-window queries and resizes so concurrent handles never undo a larger enlargement. */
  private windowResize: Promise<void> = Promise.resolve();
  /** Ref-counted global `beforeRequestSent` intercept shared across handles that have active routes or headers. */
  private interceptRefs = 0;
  private interceptId: string | undefined;
  private interceptOp: Promise<void> = Promise.resolve();
  /** Ref-counted global `authRequired` intercept for `app.basicAuth` (and Firefox 401 cancellation). */
  private authInterceptRefs = 0;
  private authInterceptId: string | undefined;
  private authInterceptOp: Promise<void> = Promise.resolve();

  private constructor(
    readonly options: ResolvedBidiOptions,
    readonly app: EngineApp,
    readonly projectRoot: string,
    readonly initScripts: ConfiguredInitScripts,
    headed: boolean,
    private readonly launch: (signal: AbortSignal) => Promise<LaunchedBrowser>,
  ) {
    this.foreground = new Foreground(options.browser === 'firefox', headed);
  }

  /** Launches the worker's browser: the pinned build, installed first when `prepare` did not run here, or `executablePath`. */
  static async start(options: ResolvedBidiOptions, start: EngineStartOptions<undefined>): Promise<BidiWorker> {
    const initScripts = new ConfiguredInitScripts(options.initScripts);
    await initScripts.load(start.projectRoot);
    const executable =
      options.executablePath !== undefined
        ? path.resolve(start.projectRoot, options.executablePath)
        : (installedExecutable(options.browser, start.headed, process.env) ?? (await ensureBrowser(options.browser, start.headed, { env: process.env, log: (message) => start.onEvent({ type: 'notice', message }), signal: start.signal })));
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({
        browser: options.browser,
        executable,
        headed: start.headed,
        args: options.args,
        chromiumSandbox: options.chromiumSandbox,
        webmcp: options.webmcp,
        env: process.env,
        timeoutMs: LAUNCH_TIMEOUT_MS,
        signal,
      });
    const worker = new BidiWorker(options, start.app, start.projectRoot, initScripts, start.headed, launch);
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
    await raceAbort(() => this.ensureRunning(), options.signal, 'relaunching the browser');
    if (this.disposed) throw invalidState('the worker has closed');
    const surface = new BidiSurface(this, options);
    this.handles.add(surface);
    let active = activeSurfaces.get(this.options);
    if (active === undefined) {
      active = new Set();
      activeSurfaces.set(this.options, active);
    }
    active.add(surface);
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

  /**
   * Ensures Firefox's client window is large enough to hold `viewport` plus its
   * browser chrome. Firefox headless opens a 1366x768 window whose chrome leaves
   * ~683px of content height; `browsingContext.setViewport` does not grow the
   * window, so Fission drops pointer events in cross-origin iframes below the
   * window's bottom edge. Only grows, so concurrent handles never lose room.
   */
  async ensureWindowFits(viewport: ViewportSize, budget?: Budget): Promise<void> {
    if (this.options.browser !== 'firefox') return;
    if (budget !== undefined && !budget.live()) return;
    const needWidth = viewport.width + FIREFOX_CHROME_WIDTH;
    const needHeight = viewport.height + FIREFOX_CHROME_HEIGHT;
    if (this.windowSize !== undefined && this.windowSize.width >= needWidth && this.windowSize.height >= needHeight) return;
    const run = this.windowResize.then(async () => {
      if (budget !== undefined && !budget.live()) return;
      if (this.windowSize !== undefined && this.windowSize.width >= needWidth && this.windowSize.height >= needHeight) return;
      const browser = this.browser;
      if (browser === undefined || !browser.running) return;
      const { connection } = browser;
      const clientWindows = (await connection.send('browser.getClientWindows', {}).catch(() => undefined))?.clientWindows ?? [];
      if (this.browser !== browser || (budget !== undefined && !budget.live())) return;
      const win = clientWindows.find((each) => each.active) ?? clientWindows[0];
      if (win === undefined) return;
      const width = Math.max(win.width, this.windowSize?.width ?? 0, needWidth);
      const height = Math.max(win.height, this.windowSize?.height ?? 0, needHeight);
      if (width > win.width || height > win.height) {
        const state = await connection.send('browser.setClientWindowState', { clientWindow: win.clientWindow, state: 'normal', width, height }).catch(() => undefined);
        if (state === undefined || this.browser !== browser) return;
        this.windowSize = {
          width: typeof state.width === 'number' ? state.width : width,
          height: typeof state.height === 'number' ? state.height : height,
        };
        return;
      }
      this.windowSize = { width: win.width, height: win.height };
    });
    this.windowResize = run.catch(() => undefined);
    await run;
  }

  /** Forgets a handle that closed. */
  release(handle: BidiSurface): void {
    this.handles.delete(handle);
    const active = activeSurfaces.get(this.options);
    if (active !== undefined) {
      active.delete(handle);
      if (active.size === 0) activeSurfaces.delete(this.options);
    }
  }

  /** Acquires the shared `beforeRequestSent` intercept and requests HTTP cache bypass while any handle routes requests. */
  async acquireBeforeRequestIntercept(): Promise<void> {
    const run = this.interceptOp.then(async () => {
      this.interceptRefs += 1;
      if (this.interceptId !== undefined || this.browser?.running !== true) return;
      const connection = this.browser.connection;
      try {
        const { intercept } = await connection.send('network.addIntercept', { phases: ['beforeRequestSent'] });
        this.interceptId = intercept;
        await connection.send('network.setCacheBehavior', { cacheBehavior: 'bypass' }).catch(() => undefined);
      } catch (cause) {
        this.interceptRefs = Math.max(0, this.interceptRefs - 1);
        throw cause;
      }
    });
    this.interceptOp = run.catch(() => undefined);
    await run;
  }

  /** Releases one reference to the shared `beforeRequestSent` intercept, removing it when the last holder releases. */
  async releaseBeforeRequestIntercept(): Promise<void> {
    const run = this.interceptOp.then(async () => {
      this.interceptRefs = Math.max(0, this.interceptRefs - 1);
      if (this.interceptRefs > 0 || this.interceptId === undefined || this.browser?.running !== true) return;
      const id = this.interceptId;
      this.interceptId = undefined;
      const connection = this.browser.connection;
      await connection.send('network.removeIntercept', { intercept: id }).catch(() => undefined);
      await connection.send('network.setCacheBehavior', { cacheBehavior: 'default' }).catch(() => undefined);
    });
    this.interceptOp = run.catch(() => undefined);
    await run;
  }

  /** Acquires the shared `authRequired` intercept for HTTP Basic auth challenge handling. */
  async acquireAuthIntercept(): Promise<void> {
    const run = this.authInterceptOp.then(async () => {
      this.authInterceptRefs += 1;
      if (this.authInterceptId !== undefined || this.browser?.running !== true) return;
      try {
        const { intercept } = await this.browser.connection.send('network.addIntercept', { phases: ['authRequired'] });
        this.authInterceptId = intercept;
      } catch (cause) {
        this.authInterceptRefs = Math.max(0, this.authInterceptRefs - 1);
        throw cause;
      }
    });
    this.authInterceptOp = run.catch(() => undefined);
    await run;
  }

  /** Releases one reference to the shared `authRequired` intercept. */
  async releaseAuthIntercept(): Promise<void> {
    const run = this.authInterceptOp.then(async () => {
      this.authInterceptRefs = Math.max(0, this.authInterceptRefs - 1);
      if (this.authInterceptRefs > 0 || this.authInterceptId === undefined || this.browser?.running !== true) return;
      const id = this.authInterceptId;
      this.authInterceptId = undefined;
      await this.browser.connection.send('network.removeIntercept', { intercept: id }).catch(() => undefined);
    });
    this.authInterceptOp = run.catch(() => undefined);
    await run;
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
    this.windowSize = undefined;
    this.interceptId = undefined;
    this.authInterceptId = undefined;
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
    // Start Firefox client window growth alongside session setup without blocking the worker launch budget;
    // the first handle's open() awaits this queued resize within its own budget via `this.windowResize`.
    if (this.options.viewport !== null) void this.ensureWindowFits(this.options.viewport).catch(() => undefined);
    await Promise.all([
      connection.send('session.subscribe', { events: [...EVENTS, ...LOG_EVENTS[this.options.browser]] }),
      ...OPTIONAL_EVENTS.map((events) => connection.send('session.subscribe', { events: [...events] }).catch(() => undefined)),
      installPreloadScripts(connection),
    ]);
    this.stopListening.push(
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) {
          this.owner(info.parent)?.frameCreated(info.parent, info.context);
          return;
        }
        for (const handle of this.handles) {
          handle.tabCreated({
            context: info.context,
            url: info.url,
            userContext: info.userContext,
            ...(info.originalOpener === null || info.originalOpener === undefined ? {} : { originalOpener: info.originalOpener }),
          });
        }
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
      connection.on('browsingContext.downloadWillBegin', (info) => {
        this.owner(info.context)?.onDownloadWillBegin(info);
      }),
      connection.on('browsingContext.downloadEnd', (info) => {
        this.owner(info.context)?.onDownloadEnd(info);
      }),
      ...(this.options.browser === 'chromium'
        ? this.followCdpLogs(connection)
        : [
            connection.on('log.entryAdded', (entry) => {
              this.owner(entry.source.context)?.logged({ type: entry.type, level: entry.level, text: formatBidiLogEntry(entry) });
            }),
          ]),
      connection.on('network.beforeRequestSent', (event) => {
        const handle = this.owner(event.context);
        if (handle === undefined) {
          if (event.isBlocked) {
            void connection.send('network.continueRequest', { request: event.request.request }).catch(() => undefined);
          }
          return;
        }
        handle.onBeforeRequestSent(event);
      }),
      connection.on('network.responseStarted', (event) => {
        this.owner(event.context)?.onResponseStarted(event);
      }),
      connection.on('network.fetchError', (event) => {
        const handle = this.owner(event.context);
        handle?.onFetchError(event);
        if (!isCancelledRequest(event.errorText)) {
          handle?.emit({ type: 'network', method: event.request.method, url: event.request.url, error: event.errorText });
        }
      }),
      connection.on('network.responseCompleted', (event) => {
        const handle = this.owner(event.context);
        handle?.onResponseCompleted(event);
        if (event.response.status < 400 || isMissingFavicon(event.response.url, event.response.status)) return;
        const statusText = event.response.statusText;
        handle?.emit({
          type: 'network',
          method: event.request.method,
          url: event.request.url,
          status: event.response.status,
          ...(statusText === '' ? {} : { statusText }),
        });
      }),
      connection.on('network.authRequired', (event) => {
        const handle = this.owner(event.context);
        if (handle === undefined) {
          if (event.isBlocked) {
            void connection.send('network.continueWithAuth', { request: event.request.request, action: 'cancel' }).catch(() => undefined);
          }
          return;
        }
        handle.onAuthRequired(event);
      }),
      connection.onClose((reason) => {
        for (const handle of this.handles) handle.browserLost(reason);
      }),
    );
  }

  /**
   * FIXME: Follows what Chromium's pages log through the DevTools events the
   * mapper forwards, never `log.entryAdded`: the mapper builds that event's
   * text only once a client subscribes to it, and its formatter throws on
   * valid console calls, which ends the mapper and the browser with it. It
   * keeps the last 100 calls of each context unbuilt, so a subscription to
   * `log` or `log.entryAdded` made later builds those and fails the same
   * way: nothing may subscribe to either on Chromium. An event names its
   * DevTools session and execution context. A frame's context, in its tab's
   * session or an out-of-process frame's own, names the frame as it is
   * created. A dedicated worker's session logs for the frame that started
   * it, and a service worker's, attached under each page it serves, for a
   * frame of the first such page, as on `log.entryAdded`. The mapper
   * follows a service worker under that first page only, so its lines stop
   * once that page closes. A service worker's uncaught errors are dropped,
   * since `web()` reports none. A worker another worker started logs nothing,
   * here or on `log.entryAdded`, and a shared worker belongs to no frame, so
   * its lines are dropped. Each entry goes with the context, session, or
   * frame it names, and with the tab or frame that holds that frame, since
   * the frames of a closed tab are destroyed with no event of their own.
   */
  private followCdpLogs(connection: LaunchedBrowser['connection']): (() => void)[] {
    const frames = new Map<string, Map<number, string>>();
    const workers = new Map<string, { readonly frame: string; readonly type: string }>();
    const parents = new Map<string, string>();
    const within = (frame: string | undefined, context: string): boolean => frame !== undefined && (frame === context || within(parents.get(frame), context));
    const frameOf = (session: string | undefined, executionContextId: number | undefined): string | undefined => {
      if (session === undefined) return undefined;
      return (executionContextId === undefined ? undefined : frames.get(session)?.get(executionContextId)) ?? workers.get(session)?.frame;
    };

    return [
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) parents.set(info.context, info.parent);
      }),
      connection.on('goog:cdp.Runtime.executionContextCreated', ({ session, params }) => {
        const frame: unknown = params.context.auxData?.frameId;
        if (session === undefined || typeof frame !== 'string') return;
        const contexts = frames.get(session) ?? new Map<number, string>();
        frames.set(session, contexts.set(params.context.id, frame));
      }),
      connection.on('goog:cdp.Runtime.executionContextDestroyed', ({ session, params }) => {
        if (session !== undefined) frames.get(session)?.delete(params.executionContextId);
      }),
      connection.on('goog:cdp.Runtime.executionContextsCleared', ({ session }) => {
        if (session !== undefined) frames.delete(session);
      }),
      connection.on('goog:cdp.Target.attachedToTarget', ({ session, params }) => {
        const { type, parentFrameId } = params.targetInfo;
        // A service worker is also attached under a session of no page, which has no frames here.
        const frame = type === 'worker' ? parentFrameId : type === 'service_worker' && session !== undefined ? frames.get(session)?.values().next().value : undefined;
        if (frame !== undefined) workers.set(params.sessionId, { frame, type });
      }),
      connection.on('goog:cdp.Target.detachedFromTarget', ({ params }) => {
        frames.delete(params.sessionId);
        workers.delete(params.sessionId);
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        for (const [session, contexts] of frames) {
          for (const [id, frame] of contexts) {
            if (within(frame, info.context)) contexts.delete(id);
          }

          if (contexts.size === 0) frames.delete(session);
        }

        for (const [session, { frame }] of workers) {
          if (within(frame, info.context)) workers.delete(session);
        }

        const gone = [...parents.keys()].filter((frame) => within(frame, info.context));
        for (const frame of gone) parents.delete(frame);
      }),
      connection.on('goog:cdp.Runtime.consoleAPICalled', ({ session, params }) => {
        this.owner(frameOf(session, params.executionContextId))?.logged({ type: 'console', level: consoleLevel(params.type), text: consoleText(params) });
      }),
      connection.on('goog:cdp.Runtime.exceptionThrown', ({ session, params }) => {
        if (session !== undefined && workers.get(session)?.type === 'service_worker') return;
        this.owner(frameOf(session, params.exceptionDetails.executionContextId))?.logged({ type: 'javascript', level: 'error', text: exceptionText(params.exceptionDetails) });
      }),
    ];
  }
}
