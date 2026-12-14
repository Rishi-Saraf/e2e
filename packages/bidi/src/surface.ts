/**
 * The BiDi surface of one handle: one user context on the worker's browser,
 * made in `open` and removed in `dispose`, so every handle starts with no
 * cookies, storage, or tabs of another and runs beside the others. Its tabs
 * are the user context's top-level browsing contexts, in the order they
 * opened. A call reads and acts on the one it names (`EngineCall.screenId`),
 * else on the one shown.
 *
 * Everything goes through the engine contract of `@e2e-dev/core/engine` and
 * WebDriver BiDi itself: the engine starts the browser and speaks the
 * protocol with no automation library between.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EngineError,
  FIRST_SCREEN,
  OperationQueue,
  raceAbort,
  rejectUnknownOptions,
  resolveNavigationUrl,
  sleep,
  TestError,
  type EngineApp,
  type EngineCall,
  type EngineDisposable,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineObserveOptions,
  type EngineOpenOptions,
  type EngineScreen,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineStorageData,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type VideoSegment,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { AppOpenOptions } from '@e2e-dev/core';
import { prefersBase64Transfer } from '@e2e-dev/dom';
import { performAtPoint, performOnNode, pressKey, scrollTabTo, swipeTab, typeText, type ActionContext } from './actions.ts';
import { Budget, answerOr, answerWithin, withBudget } from './budget.ts';
import { screenshotPng, withPixels } from './capture.ts';
import { ContextClock, type ClockCall } from './clock.ts';
import { deleteCookies, storeCookies, storedCookies, type BrowserCookie } from './cookie-store.ts';
import { DialogRouter, type DialogHandler, type OpenedDialog } from './dialogs.ts';
import { DownloadTracker, type DownloadedFile } from './downloads.ts';
import type { LocalValue } from './evaluation.ts';
import { closedTab, invalidState, isGone, notActionable, stale, superseded, unreachable } from './errors.ts';
import { ensureFfmpeg } from './ffmpeg.ts';
import { traverseHistory } from './history.ts';
import { preloadDeclaration } from './init-scripts.ts';
import { toBidiMediaFeatures, type BidiMedia } from './media.ts';
import { NetworkController, type NavigationEvent } from './network.ts';
import { applyPermissions, grantedPermissions } from './permissions.ts';
import { basicAuthHeaderFor, BLOCK_SERVICE_WORKERS_SCRIPT, configuredHeadersFor, credentialOrigins } from './protected-app.ts';
import type { BidiConnection, BidiEventParams } from './protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from './read.ts';
import { captureState, readState, restoreState } from './state.ts';
import { ROOT_ID, Tab, type NodeHome } from './tab.ts';
import { NO_TAB_OPEN, TabSet } from './tab-set.ts';
import { BidiVideoRecorder } from './video.ts';
import type { BidiWorker } from './worker.ts';

/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;
/** How long a tab gets to say its document's title, as a window of `@e2e-dev/electron` does. */
const TITLE_MS = 1_000;

/** A top-level browsing context the browser reported created. */
interface CreatedTab {
  readonly context: string;
  readonly url: string;
  readonly userContext: string | undefined;
  readonly originalOpener?: string;
}

export class BidiSurface implements EngineDisposable {
  private userContext: string | undefined;
  /** Created user context whose initial `setViewport` is still in flight; tracked for teardown without exposing an unsized context to `requireUserContext()`. */
  private pendingUserContext: string | undefined;
  /** User-context replacement currently in flight (`context.storage.clear()` or `context.storage.set()`), so `resize` waits for the new context instead of failing mid-swap. */
  private replacing: Promise<void> | undefined;
  private readonly tabs = new TabSet();
  /**
   * How many tabs the engine is creating itself. The created event can come
   * before `browsingContext.create` answers, so while one is pending the
   * events wait in `heldCreations` and are judged once it answered.
   */
  private creating = 0;
  private heldCreations: CreatedTab[] = [];
  /** Tabs the engine opened for itself (a restore's storage seeding): never the handle's. */
  private readonly ownContexts = new Set<string>();
  private readonly dialogs: DialogRouter;
  private nextId = 1;
  private viewport: ViewportSize | null;
  private readonly initScripts: string[];
  private media: BidiMedia;
  private readonly clockState = new ContextClock();
  readonly network: NetworkController;
  private readonly downloads = new DownloadTracker();
  private video: BidiVideoRecorder | undefined;
  private videoCount = 0;
  private tempDir: string | undefined;
  /** HTTP(S) origins visited during this context's lifetime, so `storage.get` captures origins whose tabs later closed. */
  private readonly visitedOrigins = new Set<string>();
  /** Cached `navigator.userAgent` for `info()`, read once from an open tab when no `userAgent` option is configured. */
  private observedUserAgent: string | undefined;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly basicAuth: { readonly username: string; readonly password: string } | undefined;
  private holdingHeadersIntercept = false;
  private holdingAuthIntercept = false;
  /** Tracks `(requestId, redirectCount)` already answered with credentials so a rejected credential does not loop. */
  private readonly authAttempted = new Set<string>();
  /** Event subscriptions registered via `surfaceOf(engine).on()`, stopped when this handle closes. */
  private readonly liveListeners = new Set<() => void>();
  /**
   * Bumped whenever the handle's user context changes hands: its close and
   * every replacement. Work that outlived its budget sees a newer count and
   * changes nothing of the surface's.
   */
  private generation = 0;
  private closed = false;
  /** Why the browser went away under this handle, once it did: every call after fails with it. */
  private lostReason: string | undefined;

  constructor(
    private readonly worker: BidiWorker,
    private readonly listeners: Pick<EngineOpenOptions, 'onEvent' | 'traced' | 'basicAuth'>,
  ) {
    this.viewport = worker.options.viewport;
    this.initScripts = worker.initScripts.forContext();
    this.media = {
      ...(worker.options.colorScheme === undefined ? {} : { colorScheme: worker.options.colorScheme }),
      ...(worker.options.reducedMotion === undefined ? {} : { reducedMotion: worker.options.reducedMotion }),
    };
    this.allowedOrigins = credentialOrigins(worker.app.origin, worker.options.credentialOrigins);
    this.basicAuth = listeners.basicAuth;
    this.dialogs = new DialogRouter((error) => this.emit({ type: 'error', error }));
    this.network = new NetworkController({
      projectRoot: worker.projectRoot,
      connection: () => this.connection(),
      userContext: () => this.userContext,
      acquireIntercept: () => this.worker.acquireBeforeRequestIntercept(),
      releaseIntercept: () => this.worker.releaseBeforeRequestIntercept(),
      configuredHeaders: (url) => configuredHeadersFor(url, this.allowedOrigins, this.worker.options.headers),
      basicAuthHeader: (url) => basicAuthHeaderFor(url, this.allowedOrigins, this.basicAuth),
      emitError: (error) => this.emit({ type: 'error', error }),
      isClosed: () => this.closed,
    });
  }

  /** The app the worker was started for. */
  get app(): EngineApp {
    return this.worker.app;
  }

  /** The project root relative file paths resolve against. */
  get projectRoot(): string {
    return this.worker.projectRoot;
  }

  /** The context's device scale factor, defaulting to 1. */
  deviceScaleFactor(): number {
    return this.worker.options.deviceScaleFactor ?? 1;
  }

  // --- the handle's lifecycle ---

  /** Opens the handle's user context and activates configured header/auth intercepts. */
  async open(): Promise<void> {
    if (this.worker.options.headers !== undefined && this.allowedOrigins.size > 0) {
      this.holdingHeadersIntercept = true;
      await this.worker.acquireBeforeRequestIntercept();
    }
    if (this.basicAuth !== undefined || this.worker.options.browser === 'firefox') {
      this.holdingAuthIntercept = true;
      await this.worker.acquireAuthIntercept().catch(() => {
        this.holdingAuthIntercept = false;
      });
    }
    await this.openUserContext(this.generation);
  }

  /** Whether this context handle has been disposed. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** The currently shown tab, or `INVALID_STATE` when none is open. */
  requireShownTab(): Tab {
    const tab = this.tabs.shown;
    if (tab === undefined || tab.closed) throw invalidState(NO_TAB_OPEN);
    return tab;
  }

  /** The active user context id, for `surfaceOf()`. */
  currentUserContext(): string {
    return this.requireUserContext();
  }

  /** The live BiDi connection while this handle is open, for `surfaceOf()`. */
  liveConnection(): BidiConnection {
    if (this.closed) throw invalidState('the browser context has closed');
    return this.connection();
  }

  /** Subscribes to one BiDi event for the lifetime of this handle, stopping automatically on `dispose()`. */
  followForHandle<E extends Parameters<BidiConnection['on']>[0]>(event: E, handler: Parameters<BidiConnection['on']>[1]): () => void {
    const stop = this.liveConnection().on(event, handler as never);
    let stopped = false;
    const unsubscribe = (): void => {
      if (stopped) return;
      stopped = true;
      this.liveListeners.delete(unsubscribe);
      stop();
    };
    this.liveListeners.add(unsubscribe);
    return unsubscribe;
  }

  /** Removes the handle's user context with its tabs, and asks again for every one an earlier removal left. */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    for (const stop of this.liveListeners) stop();
    this.liveListeners.clear();
    const userContext = this.userContext ?? this.pendingUserContext;
    this.userContext = undefined;
    this.pendingUserContext = undefined;
    this.tabs.endAttempt();
    this.ownContexts.clear();
    this.dialogs.close();
    this.downloads.dispose();
    const video = this.video;
    this.video = undefined;
    await video?.abandon().catch(() => undefined);
    this.authAttempted.clear();
    await this.network.dispose().catch(() => undefined);
    if (this.holdingHeadersIntercept) {
      this.holdingHeadersIntercept = false;
      await this.worker.releaseBeforeRequestIntercept().catch(() => undefined);
    }
    if (this.holdingAuthIntercept) {
      this.holdingAuthIntercept = false;
      await this.worker.releaseAuthIntercept().catch(() => undefined);
    }
    this.worker.release(this);
    await this.worker.removeUserContexts(userContext, options.signal);
    if (this.tempDir !== undefined) {
      const dir = this.tempDir;
      this.tempDir = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private ensureTempDir(): string {
    return (this.tempDir ??= mkdtempSync(path.join(os.tmpdir(), 'e2e-bidi-ctx-')));
  }

  /** Waits for the dialog and route handlers still running, within the call's budget: what they fail with goes out as `error` events. */
  async flush(call: EngineCall): Promise<void> {
    await answerWithin(Promise.all([this.dialogs.settled(), this.network.settled()]), call.timeoutMs);
  }

  /** Facts about the browser, for the trace page. */
  async info(): Promise<Readonly<Record<string, string>>> {
    const { name, version } = this.worker.identity();
    const userAgent = this.worker.options.userAgent ?? (await this.readUserAgent());
    return {
      browser: `${name} ${version}`,
      ...(userAgent === undefined || userAgent === '' ? {} : { userAgent }),
    };
  }

  private async readUserAgent(): Promise<string | undefined> {
    if (this.observedUserAgent !== undefined) return this.observedUserAgent;
    const tab = this.tabs.shown ?? this.tabs.open[0];
    if (tab === undefined || tab.closed) return undefined;
    try {
      const answer = await answerWithin(
        this.connection().send('script.evaluate', {
          expression: 'navigator.userAgent',
          target: { context: tab.context },
          awaitPromise: false,
          resultOwnership: 'none',
        }),
        1_000,
      );
      if (answer?.type === 'success' && answer.result.type === 'string' && answer.result.value !== '') {
        this.observedUserAgent = answer.result.value;
      }
    } catch {
      // Best-effort metadata read.
    }
    return this.observedUserAgent;
  }

  private noteOrigin(url: string): void {
    if (!/^https?:\/\//.test(url)) return;
    try {
      this.visitedOrigins.add(new URL(url).origin);
    } catch {
      // Malformed URL.
    }
  }

  /** One event to the handle's listener, which never fails what reported it. */
  emit(event: EngineEvent): void {
    if (this.closed) return;
    try {
      this.listeners.onEvent?.(event);
    } catch {
      // The listener is a reader; it never fails the engine.
    }
  }

  private connection(): BidiConnection {
    if (this.lostReason !== undefined) throw invalidState(`the browser went away under this context: ${this.lostReason}`);
    return this.worker.connection();
  }

  // --- the browser's events, as the worker routes them ---

  /** Whether a browsing context is one of the handle's tabs or a frame in one. */
  holds(context: string): boolean {
    return this.topLevelOf(context) !== undefined;
  }

  /** The handle's tab a browsing context belongs to, its own or a frame's. */
  private topLevelOf(context: string): Tab | undefined {
    return this.tabs.open.find((tab) => tab.holds(context));
  }

  frameCreated(parent: string, context: string): void {
    this.topLevelOf(parent)?.addFrame(context);
  }

  /** A top-level context created in some user context: one of this handle's is held while the engine creates its own, else adopted. */
  tabCreated(info: CreatedTab): void {
    if (this.userContext === undefined || info.userContext !== this.userContext) return;
    if (this.creating > 0) this.heldCreations.push(info);
    else this.adoptPopup(info);
  }

  contextDestroyed(context: string): void {
    this.heldCreations = this.heldCreations.filter((held) => held.context !== context);
    this.ownContexts.delete(context);
    this.network.onContextDestroyed(context);
    const tab = this.tabs.open.find((each) => each.context === context);
    if (tab === undefined) {
      this.topLevelOf(context)?.dropFrame(context);
      return;
    }
    this.tabs.drop(tab);
    this.video?.follow(this.tabs.shown);
  }

  onBeforeRequestSent(event: BidiEventParams<'network.beforeRequestSent'>): void {
    this.network.onBeforeRequestSent(event);
  }

  onResponseStarted(event: BidiEventParams<'network.responseStarted'>): void {
    this.network.onResponseStarted(event);
  }

  onResponseCompleted(event: BidiEventParams<'network.responseCompleted'>): void {
    this.network.onResponseCompleted(event);
  }

  onFetchError(event: BidiEventParams<'network.fetchError'>): void {
    this.network.onFetchError(event);
  }

  onDownloadWillBegin(event: BidiEventParams<'browsingContext.downloadWillBegin'>): void {
    this.downloads.onDownloadWillBegin(event);
  }

  onDownloadEnd(event: BidiEventParams<'browsingContext.downloadEnd'>): void {
    this.downloads.onDownloadEnd(event);
  }

  onAuthRequired(event: BidiEventParams<'network.authRequired'>): void {
    if (!event.isBlocked) return;
    const requestId = event.request.request;
    const key = `${requestId}#${String(event.redirectCount)}`;
    const auth = this.basicAuth;
    const allowed = auth !== undefined && basicAuthHeaderFor(event.request.url, this.allowedOrigins, auth) !== undefined;
    if (allowed && !this.authAttempted.has(key)) {
      this.authAttempted.add(key);
      void this.connection()
        .send('network.continueWithAuth', {
          request: requestId,
          action: 'provideCredentials',
          credentials: { type: 'password', username: auth.username, password: auth.password },
        })
        .catch(() => undefined);
      return;
    }
    void this.connection()
      .send('network.continueWithAuth', { request: requestId, action: 'cancel' })
      .catch(() => undefined);
  }

  promptOpened(dialog: OpenedDialog): void {
    this.dialogs.dispatch(dialog);
  }

  navigationStarted(context: string, navigation: string | null): void {
    this.tabs.open.find((tab) => tab.context === context)?.navigationStarted(navigation);
  }

  loaded(context: string, navigation: string | null, url: string): void {
    this.noteOrigin(url);
    const tab = this.tabs.open.find((each) => each.context === context);
    if (tab === undefined) {
      // A frame's load, as @e2e-dev/web tells it; a blank or data: document is no place.
      if (url !== 'about:blank' && url !== 'about:srcdoc' && !url.startsWith('data:')) this.emit({ type: 'navigation', line: `frame loaded ${url}` });
      return;
    }
    if (!tab.loaded(navigation, url)) return;
    this.emit({ type: 'navigation', line: tab === this.tabs.shown ? `navigated to ${url}` : `a background tab navigated to ${url}` });
  }

  /** A log entry of one of the handle's documents: the console's, or an error nothing in the page caught. */
  logged(entry: { readonly type: string; readonly level: string; readonly text: string }): void {
    if (entry.type === 'javascript') {
      this.emit({ type: 'pageError', text: entry.text });
      return;
    }
    this.emit({ type: 'console', level: entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'info', text: entry.text });
  }

  /** The browser's connection closed: every call of the handle fails from now on. */
  browserLost(reason: string | undefined): void {
    this.lostReason ??= reason === undefined || reason === '' ? 'the BiDi connection closed' : reason;
    this.emit({ type: 'system', level: 'error', text: `the browser went away: ${this.lostReason}` });
  }

  /** A top-level context nothing of the engine's created: a tab the app opened (window.open, a link with a target), shown only when asked. */
  private adoptPopup(info: CreatedTab): void {
    if (info.userContext !== this.userContext || this.ownContexts.has(info.context)) return;
    if (this.tabs.open.some((tab) => tab.context === info.context)) return;
    const opener = info.originalOpener === undefined ? undefined : this.topLevelOf(info.originalOpener);
    const tab = new Tab(this.connection(), info.context, (atOrigin) => this.worker.foreground.notePointer(atOrigin), this.worker.options.browser === 'firefox');
    this.tabs.add(tab, 'app', opener);
    this.noteOrigin(info.url);
    this.emit({ type: 'navigation', line: `the app opened a new tab${info.url === '' || info.url === 'about:blank' ? '' : ` at ${info.url}`}` });
  }

  // --- the user context and its tabs ---

  /** Creates a top-level context in the handle's user context, holding the created events until it answered so it is not taken for a popup. */
  private async createContext(background: boolean): Promise<string> {
    if (this.userContext === undefined) throw invalidState('the browser context has closed');
    this.creating += 1;
    try {
      const { context } = await this.connection().send('browsingContext.create', { type: 'tab', userContext: this.userContext, background });
      this.ownContexts.add(context);
      return context;
    } finally {
      this.creating -= 1;
      if (this.creating === 0) {
        const held = this.heldCreations;
        this.heldCreations = [];
        for (const info of held) this.adoptPopup(info);
      }
    }
  }

  /**
   * Makes the handle's user context, for `generation`: once
   * a newer one took over (the handle closed, or its state was cleared again),
   * it removes what it made and changes nothing.
   */
  private async openUserContext(generation: number): Promise<void> {
    if (generation !== this.generation || this.closed) throw superseded();
    const userContext = await this.worker.createUserContext();
    if (generation !== this.generation || this.closed) {
      await this.worker.removeUserContext(userContext).catch(() => undefined);
      throw superseded();
    }
    // Tracked for teardown while setup is in flight, without exposing an unready context to `requireUserContext()`.
    this.pendingUserContext = userContext;
    try {
      await this.configureUserContext(userContext);
      if (generation !== this.generation || this.closed) throw superseded();
    } catch (cause) {
      if (this.pendingUserContext === userContext) {
        this.pendingUserContext = undefined;
        await this.worker.removeUserContext(userContext).catch(() => undefined);
      }
      throw cause;
    }
    this.pendingUserContext = undefined;
    // From here the context is ready and owned by the surface: whoever takes over removes it.
    this.userContext = userContext;
  }

  /** Applies viewport, emulation overrides, permissions, and init scripts to a newly created user context. */
  private async configureUserContext(userContext: string): Promise<void> {
    const connection = this.connection();
    const { userAgent, locale, timezoneId, browser } = this.worker.options;
    const tasks: Promise<unknown>[] = [];
    if (this.viewport !== null) tasks.push(this.sizeUserContext(userContext, this.viewport));
    if (userAgent !== undefined) tasks.push(connection.send('emulation.setUserAgentOverride', { userAgent, userContexts: [userContext] }));
    if (locale !== undefined) tasks.push(connection.send('emulation.setLocaleOverride', { locale, userContexts: [userContext] }));
    if (timezoneId !== undefined) tasks.push(connection.send('emulation.setTimezoneOverride', { timezone: timezoneId, userContexts: [userContext] }));
    const mediaFeatures = toBidiMediaFeatures(this.media);
    if (mediaFeatures !== undefined) tasks.push(connection.send('emulation.setMediaFeaturesOverride', { features: mediaFeatures, userContexts: [userContext] }));
    const declaredPermissions = this.worker.app.declared['permissions'];
    const permissions = grantedPermissions(browser, declaredPermissions);
    if (permissions.length > 0 && this.worker.app.origin !== undefined) {
      tasks.push(applyPermissions(connection, userContext, this.worker.app.origin, permissions, declaredPermissions === 'all'));
    }
    if (this.worker.options.headers !== undefined && this.allowedOrigins.size > 0) {
      tasks.push(connection.send('script.addPreloadScript', { functionDeclaration: preloadDeclaration(BLOCK_SERVICE_WORKERS_SCRIPT), userContexts: [userContext] }));
    }
    for (const source of this.initScripts) {
      tasks.push(connection.send('script.addPreloadScript', { functionDeclaration: preloadDeclaration(source), userContexts: [userContext] }));
    }
    if (this.clockState.active) {
      tasks.push(this.clockState.installOnUserContext(connection, userContext));
    }
    tasks.push(this.network.configureUserContext(connection, userContext));
    tasks.push(this.downloads.configureUserContext(connection, userContext, path.join(this.ensureTempDir(), 'browser-downloads')));
    await Promise.all(tasks);
  }

  /**
   * Opens a blank tab in the handle's user context, while `generation` holds
   * it; behind the others in the browser when `background`. One in front
   * takes the window's front, so it opens in turn with the gestures, as
   * `showTab` does: on Firefox it would take a gesture's input on any
   * handle's tab mid-way. A call whose `budget` ended while it waited its
   * turn opens none, and one that ended while the browser opened it closes
   * it and gives the front back before the next turn.
   */
  private async newTab(generation = this.generation, background = false, budget?: Budget): Promise<Tab> {
    if (background) return await this.setUpTab(generation, true, budget);
    return await this.worker.foreground.inInputTurn(async () => {
      budget?.check();
      const tab = await this.setUpTab(generation, false);
      try {
        budget?.check();
      } catch (cause) {
        this.tabs.drop(tab);
        await this.closeContext(tab).catch(() => undefined);
        const back = this.tabs.shown;
        if (back !== undefined && !back.closed) await this.connection().send('browsingContext.activate', { context: back.context }).catch(() => undefined);
        throw cause;
      }
      return tab;
    });
  }

  private async setUpTab(generation: number, background: boolean, budget?: Budget): Promise<Tab> {
    if (generation !== this.generation) throw superseded();
    budget?.check();
    const context = await this.createContext(background);
    if (generation !== this.generation || (budget !== undefined && !budget.live())) {
      // A timed-out create may answer after close, which keeps this user context alive.
      await this.connection().send('browsingContext.close', { context, promptUnload: false }).catch(() => undefined);
      budget?.check();
      throw superseded();
    }
    const tab = new Tab(this.connection(), context, (atOrigin) => this.worker.foreground.notePointer(atOrigin), this.worker.options.browser === 'firefox');
    this.tabs.add(tab, background ? 'blank' : 'attempt');
    try {
      // Firefox shares one window pointer across tabs, so a tab opened after a pointer move sees a hover where the previous tab left it. Chromium isolates each tab's pointer, and Firefox needs no reset while the pointer is still at `(0, 0)`.
      if (!background && this.worker.foreground.needsPointerReset()) await tab.mouse.move(0, 0);
    } catch (cause) {
      // A tab that could not be set up is no tab of the handle: left open it would be listed, and could be the first, with nothing shown.
      this.tabs.drop(tab);
      await this.closeContext(tab).catch(() => undefined);
      throw cause;
    }
    // A teardown while the tab was set up closed it; the handle has moved on.
    if (generation !== this.generation) throw superseded();
    return tab;
  }

  private async sizeUserContext(userContext: string, viewport: ViewportSize, budget?: Budget): Promise<void> {
    await this.worker.ensureWindowFits(viewport, budget);
    const { deviceScaleFactor } = this.worker.options;
    const send = () =>
      this.connection().send('browsingContext.setViewport', {
        userContexts: [userContext],
        viewport: { width: viewport.width, height: viewport.height },
        ...(deviceScaleFactor === undefined ? {} : { devicePixelRatio: deviceScaleFactor }),
      });
    await (budget !== undefined ? budget.send(send) : send());
  }

  /** Closes a tab, which stays one of the handle's when the browser refused: a close that did not happen is not reported as one. */
  private async closeContext(tab: Tab): Promise<void> {
    await this.connection()
      .send('browsingContext.close', { context: tab.context, promptUnload: false })
      .catch((cause: unknown) => {
        if (!closedTab(cause)) throw cause;
      });
    this.tabs.drop(tab);
    this.video?.follow(this.tabs.shown);
  }

  /** Removes the handle's user context with its tabs and opens a fresh one in its place. */
  private replaceUserContext(): Promise<void> {
    // A handle that closed opens nothing again, however long the caller waited before it asked (`setStorage` reads its Blob first).
    if (this.closed) return Promise.reject(invalidState('the browser context has closed'));
    const generation = (this.generation += 1);
    const old = this.userContext ?? this.pendingUserContext;
    this.tabs.dropAll();
    this.video?.follow(undefined);
    this.ownContexts.clear();
    this.visitedOrigins.clear();
    this.userContext = undefined;
    this.pendingUserContext = undefined;
    const work = (async () => {
      // A removal that fails stays in the worker's list, which the next teardown asks again.
      if (old !== undefined) await this.worker.removeUserContext(old).catch(() => undefined);
      await this.openUserContext(generation);
    })();
    this.replacing = work;
    void work
      .finally(() => {
        if (this.replacing === work) this.replacing = undefined;
      })
      .catch(() => undefined);
    return work;
  }

  private requireUserContext(): string {
    if (this.userContext === undefined) throw invalidState('the browser context has closed');
    return this.userContext;
  }

  // --- navigation and the app's lifecycle ---

  /** `back`: the previous history entry of the call's tab, once it loaded. */
  async back(call: EngineCall): Promise<void> {
    const tab = this.tabFor(call);
    await withBudget(call, 'back', (budget) => tab.exclusive(() => tab.navigating(() => traverseHistory(() => this.connection(), tab, -1, budget))));
    await this.traceScreen(tab);
  }

  private readonly lifecycle = new OperationQueue();

  /** The caller's budget includes queue admission. The queue retains ownership of a dispatched mutation. */
  private mutate(call: EngineCall, label: string, work: (budget: Budget) => Promise<void>): Promise<void> {
    return withBudget(call, label, (budget) => this.lifecycle.run(() => {
      budget.check();
      return work(budget);
    }, call.signal));
  }

  /** Activate the first tab or open the configured URL, keeping this user context on restart. */
  openApp(given: unknown, call: EngineCall): Promise<void> {
    return this.mutate(call, 'app.open', async (budget) => {
      const options = given as AppOpenOptions | undefined;
      rejectUnknownOptions('app.open', options, ['restart']);
      if (!options?.restart && this.tabs.firstOpen) {
        const first = this.tabs.named(FIRST_SCREEN);
        if (!first.needsNavigation) {
          if (first !== this.tabs.shown) {
            const current = { ...call, timeoutMs: budget.deadline.remaining() };
            await this.showTab(first, current);
          }
          return;
        }
        await budget.send(() => this.closeContext(first));
      }
      const url = resolveNavigationUrl(this.app.base?.href ?? '', this.app.base).url;
      if (options?.restart) await this.closeTabs(budget);
      await this.navigateTab(url, 'interactive', { ...call, screenId: FIRST_SCREEN }, budget);
      if (this.tabs.shown !== undefined) await this.traceScreen(this.tabs.shown);
    });
  }

  /** `closeApp`: closes every tab of the handle and keeps its user context, cookies and storage with it; the next navigation opens a fresh first tab. */
  closeApp(call: EngineCall): Promise<void> {
    return this.mutate(call, 'context.close', (budget) => this.closeTabs(budget));
  }

  /** Close the tabs as part of a close or restart already in the queue. */
  private async closeTabs(budget: Budget): Promise<void> {
    this.generation += 1;
    for (const each of this.tabs.open.slice()) await budget.send(() => this.closeContext(each));
  }

  /** `reset`: a fresh user context, with nothing of the handle's cookies, storage, or tabs. */
  reset(call: EngineCall): Promise<void> {
    return this.mutate(call, 'context.storage.clear', () => this.replaceUserContext());
  }

  /** `resize`: the viewport of every open tab, and of each one that opens after it. */
  async resize(size: ViewportSize, call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    await withBudget(call, 'resize', async (budget) => {
      while (this.replacing !== undefined) {
        await this.replacing.catch(() => undefined);
        budget.check();
      }
      const userContext = this.requireUserContext();
      await this.sizeUserContext(userContext, size, budget);
      budget.check();
      this.viewport = size;
    });
    if (this.tabs.shown !== undefined) await this.traceScreen(this.tabs.shown);
  }

  /** `goto()` and `navigate`: navigates the call's tab to `url` and waits for `waitUntil` (`'domcontentloaded'`, `'load'`, or `'networkidle'`). */
  navigate(url: string, waitUntil: 'complete' | 'interactive' | NavigationEvent, call: EngineCall, label: string): Promise<void> {
    const run = (budget: Budget) => this.navigateTab(url, waitUntil, call, budget);
    return call.screenId === undefined || call.screenId === FIRST_SCREEN ? this.mutate(call, label, run) : withBudget(call, label, run);
  }

  /** Navigate inside the lifecycle queue when this call can open the first tab. */
  private async navigateTab(url: string, waitUntil: 'complete' | 'interactive' | NavigationEvent, call: EngineCall, budget: Budget): Promise<void> {
    const wait: 'complete' | 'interactive' = waitUntil === 'interactive' || waitUntil === 'domcontentloaded' ? 'interactive' : 'complete';
    const tab = await this.tabToNavigate(call, budget);
    await tab.exclusive(() =>
      tab.navigating(async () => {
        // Drop an uncommitted initial tab synchronously on abort so a caller released by an outer timeout race never observes it as open.
        const dropUncommitted = (): void => {
          if (tab.needsNavigation) this.tabs.drop(tab);
        };
        if (tab.needsNavigation) call.signal.addEventListener('abort', dropUncommitted, { once: true });
        try {
          const navigate = () => budget.send(() => this.connection().send('browsingContext.navigate', { context: tab.context, url, wait }));
          await (tab.needsNavigation ? raceAbort(navigate, call.signal, 'initial navigation') : navigate());
          budget.check();
          tab.needsNavigation = false;
          this.noteOrigin(url);
          if (waitUntil === 'networkidle') {
            await this.network.waitForNetworkIdle((ctx) => tab.holds(ctx), budget);
          }
        } catch (cause) {
          if (tab.needsNavigation) {
            this.tabs.drop(tab);
            await this.closeContext(tab).catch(() => undefined);
          }
          const routeError = this.network.takeNavigationError(url);
          if (routeError !== undefined) throw routeError;
          const isAborted = cause instanceof Error && /ERR_ABORTED|NS_BINDING_ABORTED/i.test(cause.message);
          if (isAborted && (await this.downloads.waitForNavigationDownload(tab.context, url))) {
            let safeUrl = url;
            try {
              const parsed = new URL(url);
              safeUrl = `${parsed.origin}${parsed.pathname}`;
            } catch {
              // Keep as given when not a standard URL.
            }
            throw new TestError('ACTION_FAILED', `Download is starting (${safeUrl})`, { cause });
          }
          throw unreachable(cause);
        } finally {
          call.signal.removeEventListener('abort', dropUncommitted);
        }
        tab.keyboard.reset();
        tab.mouse.reset();
      }),
    );
  }

  /** `screen.reload()`: the tab's document loaded again. */
  async reload(tab: Tab, call: EngineCall): Promise<void> {
    await withBudget(call, 'screen.reload', (budget) => tab.exclusive(() => tab.navigating(() => budget.send(() => this.connection().send('browsingContext.reload', { context: tab.context, wait: 'complete' })))));
    await this.traceScreen(tab);
  }

  /** `screen.back()` and `screen.forward()`: the tab's history entry `delta` away, once it loaded. */
  async traverse(tab: Tab, delta: number, call: EngineCall): Promise<void> {
    await withBudget(call, delta < 0 ? 'screen.back' : 'screen.forward', (budget) => tab.exclusive(() => tab.navigating(() => traverseHistory(() => this.connection(), tab, delta, budget))));
    await this.traceScreen(tab);
  }

  // --- saved sessions ---

  /** `storage.get`: the handle's cookies and the `localStorage` + IndexedDB of every open tab and previously visited origin. */
  async getStorage(call: EngineCall): Promise<EngineStorageData> {
    const userContext = this.requireUserContext();
    const generation = this.generation;
    const openContexts = this.tabs.open.filter((tab) => !tab.closed).map((tab) => tab.context);
    return await withBudget(call, 'state capture', () =>
      captureState(this.connection(), userContext, openContexts, [...this.visitedOrigins], {
        open: async () => {
          if (generation !== this.generation) throw superseded();
          return await this.createContext(true);
        },
        close: async (context) => {
          await this.connection()
            .send('browsingContext.close', { context, promptUnload: false })
            .catch(() => undefined);
          this.ownContexts.delete(context);
        },
      }),
    );
  }

  /** `storage.set`: a fresh user context with the snapshot's cookies and storage, replacing everything of the handle's. */
  async setStorage(storage: EngineStorageData, call: EngineCall): Promise<void> {
    await this.mutate(call, 'state restore', async (budget) => {
      const data = readState(new Uint8Array(await storage.data.arrayBuffer()));
      budget.check();
      await this.replaceUserContext();
      const generation = this.generation;
      const userContext = this.requireUserContext();
      await restoreState(this.connection(), userContext, data, {
        // A restore that outlived its budget opens no seed tab in a context that replaced this one.
        open: async () => {
          if (generation !== this.generation) throw superseded();
          return await this.createContext(true);
        },
        close: async (context) => {
          await this.connection()
            .send('browsingContext.close', { context, promptUnload: false })
            .catch(() => undefined);
          this.ownContexts.delete(context);
        },
      });
    });
  }

  // --- reading ---

  private readContext(): ReadContext {
    return {
      testIdAttribute: this.worker.options.testIdAttribute,
      site: this.worker.app.site,
      base64Transfer: prefersBase64Transfer(this.worker.options.browser),
      reserveIds: (count) => {
        const first = this.nextId;
        this.nextId += count;
        return first;
      },
    };
  }

  /** The tab a read goes to: the one its call names, else the shown one, which may be none. */
  private readTab(call: EngineCall): Tab | undefined {
    if (call.screenId !== undefined) return this.tabs.named(call.screenId);
    return this.tabs.shown?.closed === false ? this.tabs.shown : undefined;
  }

  /** The snapshot with the open tabs, two or more, and the place of the one read, as `listScreens` orders them: no tab is asked anything. */
  private withScreens(snapshot: EngineSnapshot, tab: Tab): EngineSnapshot {
    const open = this.tabs.open.filter((each) => !each.closed);
    const active = open.indexOf(tab);
    return open.length >= 2 && active >= 0 ? { ...snapshot, screens: { count: open.length, active } } : snapshot;
  }

  /** Reads the screen of the call's tab, with its pixels when asked and `pixelFallback` on semantic capture timeout. */
  async observe(options: EngineObserveOptions, call: EngineCall): Promise<EngineSnapshot> {
    return await withBudget(call, 'observe', async (budget) => {
      const tab = this.readTab(call);
      if (tab === undefined) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: this.viewport ?? { width: 1280, height: 720 } };
      const totalDeadline = Date.now() + budget.deadline.remaining();
      const semanticDeadline =
        options.pixelFallback === true ? totalDeadline - Math.min(2_000, Math.floor((totalDeadline - Date.now()) / 4)) : totalDeadline;
      try {
        const snapshot = this.withScreens(await observeTab(tab, this.readContext(), semanticDeadline), tab);
        return options.pixels === true ? await withPixels(tab, snapshot, options.fullPage === true, options.comparable === true) : snapshot;
      } catch (cause) {
        if (options.pixelFallback !== true || !(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') throw cause;
        const locationBefore = await answerWithin(this.urlOf(tab), Math.max(1, totalDeadline - Date.now()));
        // A file-backed page may frame another local file no tree lists: never hand out pixels without a semantic read.
        if (locationBefore === undefined || locationBefore.startsWith('file:')) throw cause;
        const fallbackBase: EngineSnapshot = {
          location: locationBefore,
          root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' },
          viewport: this.viewport ?? { width: 1280, height: 720 },
          truncated: true,
          treeUnavailable: true,
        };
        const withImg = await withPixels(tab, fallbackBase, options.fullPage === true, options.comparable === true);
        if (withImg.pixels === undefined) throw cause;
        // Recheck URL after capture so a navigation to a `file:` document during capture never leaks local-file pixels.
        const locationAfter = await answerWithin(this.urlOf(tab), Math.max(1, totalDeadline - Date.now()));
        if (locationAfter === undefined || locationAfter.startsWith('file:') || locationAfter !== locationBefore) throw cause;
        return this.withScreens(withImg, tab);
      }
    });
  }

  /** Finds the nodes a locator matches in the call's tab, handing the trace the screen it read. */
  async locate(expression: LocatorExpression, call: EngineCall): Promise<readonly SemanticNode[]> {
    return await withBudget(call, 'locate', async (budget) => {
      const tab = this.readTab(call);
      if (tab === undefined) return [];
      const { nodes, screen } = await locateInTab(tab, this.readContext(), expression, Date.now() + budget.deadline.remaining());
      if (this.listeners.traced === true && screen !== undefined) this.emit({ type: 'snapshot', snapshot: screen });
      return nodes;
    });
  }

  /** Hands the trace the screen an action left: bounded to a second, and never failing the action. */
  private async traceScreen(tab: Tab): Promise<void> {
    if (this.listeners.traced !== true || tab.closed) return;
    const snapshot = await answerWithin(observeTab(tab, this.readContext(), Date.now() + TRACE_READ_MS), TRACE_READ_MS);
    if (snapshot !== undefined) this.emit({ type: 'snapshot', snapshot });
  }

  // --- acting ---

  private actions(call: EngineCall): ActionContext {
    return { projectRoot: this.worker.projectRoot, home: (ref) => this.home(ref, call) };
  }

  /**
   * Where a node lives in the tab the call goes to (`tabFor`); stale when
   * that tab does not have it. A call never acts on a node of another tab:
   * not one that names a screen, and not one that names none after the shown
   * tab changed, where a node id read earlier would reach a background tab.
   */
  private home(ref: { readonly id: string }, call: EngineCall): NodeHome {
    const tab = this.tabFor(call);
    if (ref.id !== ROOT_ID && !tab.owns(ref.id)) {
      throw stale(`node ${ref.id} is not in the tab the call ${call.screenId === undefined ? 'goes to, the shown one' : 'names'}`);
    }
    return tab.home(ref.id);
  }

  /**
   * The tab a call reads or acts on: the one it names
   * (`EngineCall.screenId`), else the shown one. Naming a tab never shows it.
   */
  tabFor(call: Pick<EngineCall, 'screenId'>): Tab {
    if (call.screenId !== undefined) return this.tabs.named(call.screenId);
    const tab = this.tabs.shown;
    if (tab === undefined) throw invalidState(NO_TAB_OPEN);
    return tab;
  }

  /** A navigation can reopen the first tab, or open an active tab when there is none. Other closed tabs stay closed. */
  private async tabToNavigate(call: Pick<EngineCall, 'screenId'>, budget: Budget): Promise<Tab> {
    const none = call.screenId === undefined ? this.tabs.shown === undefined : call.screenId === FIRST_SCREEN && !this.tabs.firstOpen;
    if (!none) return this.tabFor(call);
    const { generation } = this;
    // A late create owns its own cleanup, so a stalled browser cannot block a subsequent close.
    const tab = await budget.run(() => budget.send(() => this.newTab(generation, false, budget)));
    tab.needsNavigation = true;
    if (generation !== this.generation) throw superseded();
    if (call.screenId === FIRST_SCREEN) this.tabs.startOver(tab);
    else this.tabs.show(tab);
    this.video?.follow(this.tabs.shown);
    return tab;
  }

  /**
   * Every action goes through here: its input within the call's budget,
   * one gesture at a time per tab, with the tab in front where the browser
   * needs it there, then time for the UI to settle when an agent acts, then
   * the screen it left for the trace.
   */
  private async act(call: EngineCall, label: string, tab: Tab, input: (budget: Budget) => Promise<void>): Promise<void> {
    await withBudget(call, label, (budget) => tab.exclusive(() => this.worker.foreground.hold(tab, () => this.worker.sharesFront(), budget, () => this.tabs.shown, () => input(budget))));
    if (call.origin === 'agent' && this.worker.options.settleMs > 0) await sleep(Math.min(this.worker.options.settleMs, call.timeoutMs), call.signal).catch(() => undefined);
    await this.traceScreen(tab);
  }

  /** Runs one action on a node, or on the page for its root. */
  async perform(ref: NodeRef, action: LocatorAction, call: EngineCall): Promise<void> {
    if (ref.id === ROOT_ID) {
      const tab = this.tabFor(call);
      if (action.kind === 'scrollIntoView') return;
      if (action.kind === 'swipe') return await this.act(call, 'swipe', tab, (budget) => swipeTab(tab, action, budget));
      if (action.kind === 'scrollTo') return await this.act(call, 'scrollTo', tab, (budget) => scrollTabTo(tab, action.edge, budget));
      throw notActionable(`the page takes swipe, scrollTo, and scrollIntoView only, not ${action.kind}; act on a node`);
    }
    const home = this.home(ref, call);
    await this.act(call, action.kind, home.tab, (budget) => performOnNode(this.actions(call), home, action, budget));
  }

  /** Runs one pointer action at a point of the viewport of the call's tab. */
  async performAt(point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void> {
    const tab = this.tabFor(call);
    await this.act(call, action.kind, tab, (budget) => performAtPoint(tab, point, action, budget));
  }

  /** Types text into the focused element of the call's tab. */
  async typeText(text: string, replace: boolean, call: EngineCall): Promise<void> {
    const tab = this.tabFor(call);
    await this.act(call, 'keyboard.type', tab, (budget) => typeText(tab, text, replace, budget));
  }

  /** Presses one key chord in the call's tab. */
  async pressKey(key: string, call: EngineCall): Promise<void> {
    const tab = this.tabFor(call);
    await this.act(call, 'keyboard.press', tab, (budget) => pressKey(tab, key, budget));
  }

  /** The browser's keyboard and mouse: input to the call's tab, taking its turn after the gestures before it. */
  async input(label: string, send: (tab: Tab, budget: Budget) => Promise<void>, call: EngineCall): Promise<void> {
    const tab = this.tabFor(call);
    await this.act(call, label, tab, (budget) => send(tab, budget));
  }

  // --- reads of one node ---

  /** Measures how much of a node is inside its tab's viewport. */
  async measureViewportIntersection(ref: NodeRef, call: EngineCall): Promise<ViewportIntersection> {
    const home = this.home(ref, call);
    return await withBudget(call, 'measure viewport intersection', () => home.tab.op(home, 'viewportIntersection'));
  }

  // --- tabs and screens ---

  /** The handle's open tabs, in the order they opened. */
  openTabs(): readonly Tab[] {
    return this.tabs.open;
  }

  /** The tab a call that names no screen reads, or undefined when none is shown. */
  shownTab(): Tab | undefined {
    return this.tabs.shown;
  }

  /** Shows one of the handle's open tabs and brings it to the front. */
  async showTab(tab: Tab, call: EngineCall, name = 'the tab'): Promise<void> {
    if (tab.closed) throw new TestError('ACTION_FAILED', `${name} has closed`);
    // In turn with the gestures: one on a hidden tab gives the front back to the tab shown as it ends, which must not be decided while this is moving both.
    await withBudget(call, 'switch tab', (budget) =>
      this.worker.foreground.inTurn(async () => {
        budget.check();
        // The engine acts on a tab by its context, so one the browser could not bring to the front can still be shown; one that closed cannot.
        const fronted = await answerWithin(this.connection().send('browsingContext.activate', { context: tab.context }).then(() => true), budget.deadline.remaining());
        // A tab the browser put in front is the one shown, however late in the step it said so.
        if (fronted !== true) budget.check();
        if (tab.closed) throw new TestError('ACTION_FAILED', `${name} closed while it was being shown`);
        this.tabs.show(tab);
        this.video?.follow(this.tabs.shown);
      }),
    );
  }

  /** Opens a blank tab and shows it. */
  async openTab(call: EngineCall): Promise<Tab> {
    return await withBudget(call, 'new tab', async (budget) => {
      const { generation } = this;
      const tab = await this.newTab(generation, false, budget);
      // As in `restart`: a teardown after the tab's last check leaves nothing to show.
      if (generation !== this.generation) throw superseded();
      this.tabs.show(tab);
      this.video?.follow(this.tabs.shown);
      return tab;
    });
  }

  /** Closes one tab, any one: the shown one next is the one before it. */
  async closeOne(tab: Tab, call: EngineCall): Promise<void> {
    if (tab.closed) return;
    await withBudget(call, 'close tab', () => this.closeContext(tab));
  }

  /** `screens.list`: the open tabs as screens, in the order they opened. A tab that closes while it is read is left out. */
  async listScreens(call: EngineCall): Promise<readonly EngineScreen[]> {
    return await withBudget(call, 'screens', async () => {
      const read = await Promise.all(this.tabs.open.map((tab) => this.describe(tab, call)));
      if (call.screenId !== undefined && !read.some(Boolean)) throw invalidState(NO_TAB_OPEN);
      return read.filter((screen) => screen !== undefined);
    });
  }

  /** One tab as a screen, or undefined once it closed. A document a navigation is replacing has no title to read yet. */
  private async describe(tab: Tab, call: EngineCall): Promise<EngineScreen | undefined> {
    const id = this.tabs.idOf(tab);
    try {
      // A tab whose page is busy does not say its title, and holds back no listing of the others: its title is empty, as a window's of `@e2e-dev/electron` is.
      const said = this.readTitle(tab).catch((cause: unknown) => (isGone(cause) ? '' : Promise.reject(cause)));
      const [location, title] = await Promise.all([this.urlOf(tab), answerOr(said, Math.min(TITLE_MS, call.timeoutMs), '')]);
      if (tab.closed) return undefined;
      return { id, title, location, focused: this.tabs.shown === tab, first: this.tabs.isFirst(tab) };
    } catch (cause) {
      if (tab.closed || closedTab(cause)) return undefined;
      throw cause;
    }
  }

  /** `screens.focus`: shows the tab an id names. */
  async focusScreen(id: string, call: EngineCall): Promise<void> {
    const tab = this.tabFor({ screenId: id });
    await this.showTab(tab, call);
    await this.traceScreen(tab);
  }

  /** `screens.close`: closes the tab an id names, the last open one too. */
  async closeScreen(id: string, call: EngineCall): Promise<void> {
    await this.closeOne(this.tabFor({ screenId: id }), call);
    if (this.tabs.shown !== undefined) await this.traceScreen(this.tabs.shown);
  }

  /** Opens a background tab only while the app has a tab in front. */
  async openScreen(call: EngineCall): Promise<EngineScreen> {
    return await withBudget(call, 'new screen', async (budget) => {
      if (this.tabs.shown === undefined) throw invalidState(NO_TAB_OPEN);
      const tab = await this.newTab(this.generation, true, budget);
      return { id: this.tabs.idOf(tab), title: '', location: 'about:blank', focused: this.tabs.shown === tab, first: this.tabs.isFirst(tab) };
    });
  }

  // --- what the browser members ask ---

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    return this.worker.identity();
  }

  /** The URL a tab shows, as the browser reports it. */
  async urlOf(tab: Tab): Promise<string> {
    const { contexts } = await this.connection().send('browsingContext.getTree', { root: tab.context, maxDepth: 0 });
    return contexts[0]?.url ?? '';
  }

  /** The title of the tab's document. */
  async titleOf(tab: Tab, call: EngineCall): Promise<string> {
    return await withBudget(call, 'title', () => this.readTitle(tab));
  }

  private async readTitle(tab: Tab): Promise<string> {
    const answer = await this.connection().send('script.evaluate', { expression: 'document.title', target: { context: tab.context }, awaitPromise: false, resultOwnership: 'none' });
    return answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : '';
  }

  /** The URL the tab shows, within the call's budget. */
  async currentUrl(tab: Tab, call: EngineCall): Promise<string> {
    return await withBudget(call, 'url', () => this.urlOf(tab));
  }

  /**
   * Runs test code in the tab's page behind the boundary of
   * `evaluationDeclaration` and answers the JSON text it resolved to, which
   * `decodeEvaluation` reads. `api` names the call in its failures.
   */
  async evaluate(tab: Tab, declaration: string, arg: LocalValue, call: EngineCall, api: string): Promise<string> {
    return await withBudget(call, api, async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.callFunction', {
          functionDeclaration: declaration,
          target: { context: tab.context },
          arguments: [arg],
          awaitPromise: true,
          resultOwnership: 'none',
          userActivation: false,
        }),
      );
      if (answer.type === 'exception') throw new TestError('EVALUATE_FAILED', `${api}: ${answer.exceptionDetails.text}`);
      const { result } = answer;
      if (result.type !== 'string') throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result');
      return result.value;
    });
  }

  /** The handle's cookies, as the browser stores them for its user context. */
  async cookies(call: EngineCall): Promise<readonly BrowserCookie[]> {
    const userContext = this.requireUserContext();
    return await withBudget(call, 'context.cookies', () => storedCookies(this.connection(), userContext, this.worker.options.browser));
  }

  /** Sets cookies in the handle's user context. */
  async setCookies(cookies: readonly BrowserCookie[], call: EngineCall): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(call, 'context.setCookies', (budget) => storeCookies(this.connection(), userContext, cookies, budget));
  }

  /** Deletes cookies of the handle's user context: every one, or those listed. */
  async clearCookies(only: readonly BrowserCookie[] | undefined, call: EngineCall): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(call, 'context.clearCookies', (budget) => deleteCookies(this.connection(), userContext, only, budget));
  }

  /** `context.addInitScript`: installs a preload script on the current user context and keeps it across context replacements. */
  async addInitScript(source: string, call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    await withBudget(call, 'context.addInitScript', async (budget) => {
      while (this.replacing !== undefined) {
        await this.replacing.catch(() => undefined);
        budget.check();
      }
      const userContext = this.requireUserContext();
      await budget.send(() => this.connection().send('script.addPreloadScript', { functionDeclaration: preloadDeclaration(source), userContexts: [userContext] }));
      this.initScripts.push(source);
    });
  }

  /** `context.emulateMedia`: merges CSS media features and applies them to the current user context. */
  async emulateMedia(media: BidiMedia, call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    await withBudget(call, 'context.emulateMedia', async (budget) => {
      while (this.replacing !== undefined) {
        await this.replacing.catch(() => undefined);
        budget.check();
      }
      const userContext = this.requireUserContext();
      const next: BidiMedia = {
        ...this.media,
        ...(media.colorScheme === undefined ? {} : { colorScheme: media.colorScheme }),
        ...(media.reducedMotion === undefined ? {} : { reducedMotion: media.reducedMotion }),
      };
      const features = toBidiMediaFeatures(next);
      if (features !== undefined) {
        await budget.send(() => this.connection().send('emulation.setMediaFeaturesOverride', { features, userContexts: [userContext] }));
      }
      this.media = next;
    });
  }

  /** `context.clock.*`: applies one clock command across every open tab and frame and updates the preload script. */
  async clock(clockCall: ClockCall, label: string, call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    await withBudget(call, label, async (budget) => {
      while (this.replacing !== undefined) {
        await this.replacing.catch(() => undefined);
        budget.check();
      }
      const userContext = this.requireUserContext();
      const connection = this.connection();
      const contexts = await this.allDocumentContexts(connection);
      await budget.send(() => this.clockState.apply(connection, userContext, contexts, clockCall, label));
    });
  }

  /** Every open top-level browsing context and its descendant frames. */
  private async allDocumentContexts(connection: BidiConnection): Promise<string[]> {
    const open = this.tabs.open.filter((tab) => !tab.closed);
    if (open.length === 0) return [];
    const found: string[] = [];
    const walk = (info: { readonly context: string; readonly children?: readonly { readonly context: string; readonly children?: unknown }[] | null }): void => {
      found.push(info.context);
      for (const child of info.children ?? []) walk(child as typeof info);
    };
    for (const tab of open) {
      const tree = await connection.send('browsingContext.getTree', { root: tab.context }).catch(() => undefined);
      if (tree === undefined || tree.contexts.length === 0) {
        found.push(tab.context);
      } else {
        for (const ctx of tree.contexts) walk(ctx);
      }
    }
    return found;
  }

  /** `context.setNetwork`: takes the user context offline or back online. */
  async setNetwork(state: 'online' | 'offline', call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    await withBudget(call, 'context.setNetwork', async (budget) => {
      while (this.replacing !== undefined) {
        await this.replacing.catch(() => undefined);
        budget.check();
      }
      const userContext = this.requireUserContext();
      await this.network.setNetwork(state, this.connection(), userContext, budget);
    });
  }

  /** `context.waitForDownload` / `waitForDownloads`. */
  async waitForDownloads(
    trigger: () => Promise<void>,
    count: number,
    api: 'context.waitForDownload' | 'context.waitForDownloads',
    call: EngineCall,
  ): Promise<DownloadedFile[]> {
    if (this.closed) throw invalidState('the browser context has closed');
    return await this.downloads.collect(this.ensureTempDir(), call, trigger, count, api, (data, suggestedFilename) => {
      this.emit({ type: 'download', data, suggestedFilename });
    });
  }

  /** `context.onDialog()`: answers the page's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  // --- pixels ---

  /** The screenshot of the call's tab, as a PNG: the viewport, or the page `options` asks for. */
  async screenshot(options: EngineScreenshotOptions, call: EngineCall): Promise<Blob> {
    const tab = this.tabFor(call);
    const region = options.fullPage === true || options.clip !== undefined ? options : undefined;
    const png = await withBudget(call, 'screenshot', (budget) => screenshotPng(tab, region, budget));
    return new Blob([png], { type: 'image/png' });
  }

  /** `artifacts.startVideo`: starts recording the shown tab into a WebM file. */
  async startVideo(call: EngineCall): Promise<void> {
    if (this.closed) throw invalidState('the browser context has closed');
    if (this.video !== undefined) throw invalidState('a video recording is already in progress on this context');
    const ffmpeg = await withBudget(call, 'video start', (budget) => ensureFfmpeg(process.env, budget.call.signal));
    if (this.closed) throw invalidState('the browser context has closed');
    this.videoCount += 1;
    const relative = path.join('video', `video-${String(this.videoCount)}.webm`);
    const recorder = new BidiVideoRecorder(
      ffmpeg,
      this.worker.options.browser,
      this.ensureTempDir(),
      relative,
      this.worker.options.screencast,
      () => this.viewport ?? { width: 1280, height: 720 },
    );
    this.video = recorder;
    recorder.follow(this.tabs.shown);
  }

  /** `artifacts.stopVideo`: stops the active recording and returns its WebM segment(s). */
  async stopVideo(): Promise<readonly VideoSegment[]> {
    const recorder = this.video;
    this.video = undefined;
    if (recorder === undefined) return [];
    return await recorder.stop();
  }
}
