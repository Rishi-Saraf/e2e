/**
 * Isolated CDP browser context and multi-tab manager (`CdpContextSession`):
 * owns one `Target.createBrowserContext`, its open `CdpTab`s (`FIRST_SCREEN`,
 * popups, opener return on close), network routes, downloads, media/offline/
 * viewport/clock state, and clean context replacement (`reset` / `storage.set`).
 */

import { EngineError, FIRST_SCREEN, TestError, type EngineEvent, type ViewportSize } from '@e2e-dev/core/engine';
import type { ClockCall } from '../clock.ts';
import type { DialogRouter } from '../dialogs.ts';
import type { WebMedia } from '../media.ts';
import { invalidState, type BackgroundHandlers } from '../support.ts';
import { NO_PAGE_OPEN } from '../tab-target.ts';
import type { ChromiumBrowser } from './browser-process.ts';
import type { CdpSession } from './cdp/connection.ts';
import { CdpDownloadManager } from './downloads.ts';
import { clockCallExpression, clockInitScript } from './in-page/fake-clock.ts';
import { CdpNetworkManager, type BasicAuthConfig } from './network.ts';
import { CdpPage, type CdpDialogLike } from './page-target.ts';
import { CdpRefStore } from './read.ts';
import { grantCdpPermissions, restoreStorageIntoContext, type CdpStorageState } from './storage.ts';
import { CdpVideoRecorder } from './video.ts';

/** One tab tracked by `CdpContextSession`. */
export interface CdpTab {
  readonly id: string;
  readonly page: CdpPage;
  readonly refs: CdpRefStore;
  readonly opener: CdpTab | undefined;
  shownAt: number;
  needsNavigation: boolean;
}

/** Configuration for one CDP context session. */
export interface ContextSessionOptions {
  readonly videoDir: string;
  readonly viewport: ViewportSize | null;
  readonly deviceScaleFactor: number | undefined;
  readonly screencast: { readonly size?: ViewportSize; readonly quality?: number };
  readonly userAgent: string | undefined;
  readonly locale: string | undefined;
  readonly timezoneId: string | undefined;
  readonly media: WebMedia;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly credentialScope: ReadonlySet<string>;
  readonly basicAuth: BasicAuthConfig | undefined;
  readonly grantedPermissions: readonly string[];
  readonly permissionsAll: boolean;
  readonly initScripts: readonly string[];
  readonly dialogs: DialogRouter;
  readonly handlers: BackgroundHandlers;
  readonly resolveUrl: (url: string) => string;
  readonly projectPath: (file: string) => string;
  readonly emit: (event: EngineEvent) => void;
  readonly isOwnNavigation: (page: CdpPage) => boolean;
  readonly onRouteAbort: (page: CdpPage, frameId: string | undefined, url: string) => void;
  readonly acquireBrowser: (signal: AbortSignal) => Promise<ChromiumBrowser>;
}

/** Failure message when addressing a closed screen id. */
function closedScreenError(screen: string): TestError {
  return new TestError(
    'ACTION_FAILED',
    `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`,
  );
}

/** Owns the live `browserContextId`, its tabs, network manager, downloads, and video recorder. */
export class CdpContextSession {
  readonly video: CdpVideoRecorder;
  readonly network: CdpNetworkManager;
  private browser: ChromiumBrowser | undefined;
  private browserContextId: string | undefined;
  private downloads: CdpDownloadManager | undefined;
  private readonly tabs: CdpTab[] = [];
  private readonly byId = new Map<string, CdpTab>();
  private readonly byTarget = new Map<string, CdpTab>();
  private firstTab: CdpTab | undefined;
  private activeTab: CdpTab | undefined;
  private ordinal = 0;
  private shownCounter = 0;
  private requestedViewport: ViewportSize | null;
  private media: WebMedia;
  private offline = false;
  private readonly initScripts: string[];
  private readonly clockCalls: ClockCall[] = [];
  private readonly ownTargetIds = new Set<string>();
  private readonly ownAttached = new Map<string, { readonly sessionId: string; readonly waitingForDebugger: boolean }>();
  private readonly pendingOwnAttach = new Map<string, (attached: { readonly sessionId: string; readonly waitingForDebugger: boolean }) => void>();
  private creatingOwnCount = 0;
  private unsubs: (() => void)[] = [];
  private closed = false;

  constructor(private readonly options: ContextSessionOptions) {
    this.requestedViewport = options.viewport;
    this.media = options.media;
    this.initScripts = [...options.initScripts];
    this.video = new CdpVideoRecorder(options.videoDir, options.screencast);
    this.network = new CdpNetworkManager(
      options.credentialScope,
      options.headers,
      options.basicAuth,
      options.handlers,
      options.resolveUrl,
      options.projectPath,
      options.onRouteAbort,
    );
  }

  /** Acquires the browser and creates the initial isolated `browserContextId`. */
  async start(signal: AbortSignal): Promise<void> {
    this.browser = await this.options.acquireBrowser(signal);
    const created = await this.createCandidateContext(undefined);
    await this.activateContext(created);
  }

  /** Returns the running `ChromiumBrowser` or throws `INVALID_STATE`. */
  requireBrowser(): ChromiumBrowser {
    if (this.closed || this.browser === undefined || !this.browser.isConnected()) {
      throw invalidState('the browser this context belongs to has closed');
    }
    return this.browser;
  }

  /** Returns the active `browserContextId` or throws `INVALID_STATE`. */
  requireContextId(): string {
    if (this.closed || this.browserContextId === undefined) {
      throw invalidState('the context this browser belongs to has closed');
    }
    return this.browserContextId;
  }

  /** Returns the active `CdpDownloadManager` or throws `INVALID_STATE`. */
  requireDownloads(): CdpDownloadManager {
    if (this.closed || this.downloads === undefined) {
      throw invalidState('the context this browser belongs to has closed');
    }
    return this.downloads;
  }

  /** All currently open tabs in creation order. */
  openTabs(): readonly CdpTab[] {
    return this.tabs.filter((t) => !t.page.isClosed());
  }

  /** The currently focused tab, if any. */
  shownTab(): CdpTab | undefined {
    return this.activeTab !== undefined && !this.activeTab.page.isClosed() ? this.activeTab : undefined;
  }

  /** True if `tab` is the `FIRST_SCREEN`. */
  isFirst(tab: CdpTab): boolean {
    return this.firstTab === tab;
  }

  /** True if the attempt's network is currently held offline. */
  isOffline(): boolean {
    return this.offline;
  }

  /** Resolves a `screenId` (`undefined`, `FIRST_SCREEN`, or `tab-N`) to its open `CdpTab`. */
  resolveTab(screenId: string | undefined): CdpTab {
    if (screenId === undefined) {
      const tab = this.shownTab();
      if (tab === undefined) throw invalidState(NO_PAGE_OPEN);
      return tab;
    }
    if (screenId === FIRST_SCREEN) {
      if (this.firstTab === undefined && this.openTabs().length === 0) throw invalidState(NO_PAGE_OPEN);
      if (this.firstTab === undefined || this.firstTab.page.isClosed() || !this.byId.has(this.firstTab.id)) {
        throw closedScreenError(FIRST_SCREEN);
      }
      return this.firstTab;
    }
    const tab = this.byId.get(screenId);
    if (tab === undefined || tab.page.isClosed()) throw closedScreenError(screenId);
    return tab;
  }

  /** Ensures a tab exists for navigation (creating the first tab if none or if `FIRST_SCREEN` was closed). */
  async ensureTabForNavigation(screenId: string | undefined): Promise<CdpTab> {
    if (screenId === undefined) {
      const existing = this.shownTab();
      if (existing !== undefined) return existing;
      return this.createOwnTab('attempt', true);
    }
    if (screenId === FIRST_SCREEN) {
      if (this.firstTab !== undefined && !this.firstTab.page.isClosed() && this.byId.has(this.firstTab.id)) {
        return this.firstTab;
      }
      return this.createOwnTab('first', true);
    }
    return this.resolveTab(screenId);
  }

  /** Opens a new background tab (for `context.newScreen()` / `screens.open`). */
  async openBackgroundTab(): Promise<CdpTab> {
    if (this.shownTab() === undefined) throw invalidState(NO_PAGE_OPEN);
    return this.createOwnTab('blank', false);
  }

  /** Brings `tab` to the foreground and moves video recording onto it. */
  async showTab(tab: CdpTab): Promise<void> {
    if (tab.page.isClosed() || !this.byId.has(tab.id)) {
      throw new TestError('ACTION_FAILED', 'the tab is closed');
    }
    if (this.activeTab === tab) return;
    if (this.requestedViewport !== null) await tab.page.setViewport(this.requestedViewport).catch(() => undefined);
    this.activeTab = tab;
    tab.shownAt = ++this.shownCounter;
    await tab.page.bringToFront().catch(() => undefined);
    await this.video.pageOpened(tab.page).catch(() => undefined);
  }

  /** Closes one tab; if it was active, returns focus to its opener or most recently shown tab. */
  async closeTab(tab: CdpTab): Promise<void> {
    if (!tab.page.isClosed()) {
      await tab.page.close();
    }
    this.handleTabClosed(tab);
  }

  /** Closes every open tab while keeping the browser context and its storage/routes intact. */
  async closeAllTabs(): Promise<void> {
    await this.video.pageClosing();
    const list = [...this.tabs];
    this.tabs.length = 0;
    this.byId.clear();
    this.byTarget.clear();
    this.firstTab = undefined;
    this.activeTab = undefined;
    for (const tab of list) {
      this.network.detachPage(tab.page);
      await tab.page.close().catch(() => undefined);
    }
  }

  /**
   * Replaces the browser context with a fresh one (optionally seeded with `storageState`).
   * For `storage.set`, the candidate context is created and seeded BEFORE closing existing
   * tabs or disposing the previous context so a rejected storage state leaves the live
   * context intact.
   */
  async replaceContext(storageState: CdpStorageState | undefined): Promise<void> {
    const previousId = this.browserContextId;
    if (storageState === undefined) {
      await this.closeAllTabs();
      this.disposeContextListeners();
      this.browserContextId = undefined;
      if (previousId !== undefined) await this.disposeBrowserContext(previousId);
      const created = await this.createCandidateContext(undefined);
      await this.activateContext(created);
      return;
    }
    const candidate = await this.createCandidateContext(storageState);
    try {
      await this.closeAllTabs();
      this.disposeContextListeners();
      await this.activateContext(candidate);
    } catch (cause) {
      candidate.downloads.dispose();
      await this.disposeBrowserContext(candidate.browserContextId);
      throw cause;
    }
    if (previousId !== undefined) {
      await this.disposeBrowserContext(previousId);
    }
  }

  // --- Context-wide mutations ---

  async setViewport(size: ViewportSize): Promise<void> {
    if (typeof size !== 'object' || size === null) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }');
    const { width, height } = size;
    if (![width, height].every((side) => Number.isInteger(side) && side >= 0)) {
      throw new Error(`the viewport needs whole, non-negative pixels, got ${width}x${height}`);
    }
    this.requestedViewport = { width, height };
    const shown = this.shownTab();
    if (shown !== undefined) await shown.page.setViewport(this.requestedViewport);
  }

  async emulateMedia(media: WebMedia): Promise<void> {
    this.media = { ...this.media, ...media };
    await Promise.all(this.openTabs().map((t) => t.page.emulateMedia(this.media).catch(() => undefined)));
  }

  async setOffline(offline: boolean): Promise<void> {
    this.offline = offline;
    await Promise.all(this.openTabs().map((t) => t.page.setOffline(offline).catch(() => undefined)));
  }

  async addInitScript(source: string): Promise<void> {
    this.initScripts.push(source);
    await Promise.all(this.openTabs().map((t) => t.page.addInitScript(source).catch(() => undefined)));
  }

  async applyClock(call: ClockCall): Promise<void> {
    this.clockCalls.push(call);
    const expr = clockCallExpression(call);
    const initSource = clockInitScript(this.clockCalls);
    await Promise.all(
      this.openTabs().map(async (tab) => {
        await tab.page.setClockInitScript(initSource);
        for (const frame of tab.page.allFrames()) {
          try {
            await tab.page.evaluateMainWorld(expr, frame.frameId);
          } catch (cause) {
            // Skip child frames whose execution context has not arrived or was detached.
            if (cause instanceof EngineError && cause.code === 'NODE_STALE' && frame.frameId !== tab.page.mainFrame()) {
              continue;
            }
            throw cause;
          }
        }
      }),
    );
  }

  async readClockNow(): Promise<number | undefined> {
    const times: number[] = [];
    for (const tab of this.openTabs()) {
      for (const frame of tab.page.allFrames()) {
        const value = await tab.page
          .evaluateMainWorld<unknown>('globalThis.__pwClock?.controller?.now?.()', frame.frameId)
          .catch(() => undefined);
        if (typeof value === 'number') times.push(value);
      }
    }
    return times.length === 0 ? undefined : Math.max(...times);
  }

  /** Closes the session, its video recorder, tabs, and `browserContextId`. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.video.abandon().catch(() => undefined);
    await this.closeAllTabs().catch(() => undefined);
    this.disposeContextListeners();
    const ctxId = this.browserContextId;
    this.browserContextId = undefined;
    if (ctxId !== undefined) {
      await this.disposeBrowserContext(ctxId);
    }
  }

  // --- Internal context setup & popup tracking ---

  private async createCandidateContext(
    storageState: CdpStorageState | undefined,
  ): Promise<{ readonly browserContextId: string; readonly downloads: CdpDownloadManager }> {
    const browser = this.requireBrowser();
    const { browserContextId } = await browser.connection.root.send('Target.createBrowserContext', {
      disposeOnDetach: true,
    });
    const ownsFrame = (frameId: string): boolean =>
      this.openTabs().some((t) => t.page.mainFrame() === frameId || t.page.frameInfo(frameId) !== undefined);
    const downloads = new CdpDownloadManager(browser.connection, browserContextId, this.options.videoDir, this.options.emit, ownsFrame);
    try {
      if (this.options.grantedPermissions.length > 0) {
        await grantCdpPermissions(browser.connection, browserContextId, this.options.grantedPermissions, this.options.permissionsAll);
      }
      if (storageState !== undefined) {
        await restoreStorageIntoContext(browser.connection, browserContextId, storageState);
      }
      await downloads.start();
      return { browserContextId, downloads };
    } catch (cause) {
      downloads.dispose();
      await this.disposeBrowserContext(browserContextId);
      throw cause;
    }
  }

  private async activateContext(candidate: { readonly browserContextId: string; readonly downloads: CdpDownloadManager }): Promise<void> {
    const browser = this.requireBrowser();
    const { browserContextId, downloads } = candidate;
    this.browserContextId = browserContextId;
    this.downloads = downloads;

    const unregister = await browser.registerContext(browserContextId, async (sessionId, targetId, url, openerId, waitingForDebugger) => {
      const waiter = this.pendingOwnAttach.get(targetId);
      if (waiter !== undefined) {
        this.pendingOwnAttach.delete(targetId);
        waiter({ sessionId, waitingForDebugger });
        return;
      }
      // `Target.attachedToTarget` can arrive before `Target.createTarget` resolves; hold it for `createOwnTab` to claim.
      if (this.creatingOwnCount > 0 && openerId === undefined) {
        this.ownAttached.set(targetId, { sessionId, waitingForDebugger });
        return;
      }
      if (this.ownTargetIds.has(targetId) || this.byTarget.has(targetId)) {
        if (waitingForDebugger) {
          void browser.connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        }
        return;
      }
      await this.attachPopupSession(sessionId, targetId, url, openerId, waitingForDebugger);
    });
    this.unsubs.push(unregister);

    this.unsubs.push(
      browser.connection.root.on('Target.targetDestroyed', ({ targetId }) => {
        const tab = this.byTarget.get(targetId);
        if (tab !== undefined) {
          tab.page.markClosed();
          this.handleTabClosed(tab);
        }
      }),
    );
  }

  private async createOwnTab(origin: 'attempt' | 'first' | 'blank', activate: boolean): Promise<CdpTab> {
    const browser = this.requireBrowser();
    const browserContextId = this.requireContextId();
    this.creatingOwnCount += 1;
    let targetId: string;
    try {
      const created = await browser.connection.root.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
        ...(this.requestedViewport === null ? {} : { width: this.requestedViewport.width, height: this.requestedViewport.height }),
      });
      targetId = created.targetId;
      this.ownTargetIds.add(targetId);
    } finally {
      this.creatingOwnCount -= 1;
    }
    const already = this.ownAttached.get(targetId);
    let sessionId: string;
    let waitingForDebugger: boolean;
    if (already !== undefined) {
      this.ownAttached.delete(targetId);
      sessionId = already.sessionId;
      waitingForDebugger = already.waitingForDebugger;
    } else {
      const attached = await browser.connection.root.send('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.sessionId;
      waitingForDebugger = false;
    }
    const session = browser.connection.session(sessionId);
    const page = this.buildPage(targetId, session, 'about:blank', undefined);
    await page.initialize(waitingForDebugger);
    if (this.clockCalls.length > 0) {
      await page.setClockInitScript(clockInitScript(this.clockCalls));
    }
    const tab = this.registerTab(page, undefined, origin);
    if (activate) {
      this.activeTab = tab;
      tab.shownAt = ++this.shownCounter;
      await this.video.pageOpened(page).catch(() => undefined);
    }
    return tab;
  }

  private async attachPopupSession(
    sessionId: string,
    targetId: string,
    url: string,
    openerId: string | undefined,
    waitingForDebugger: boolean,
  ): Promise<void> {
    if (this.closed || this.browser === undefined || !this.browser.isConnected()) {
      if (waitingForDebugger && this.browser !== undefined) {
        void this.browser.connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
      }
      return;
    }
    try {
      if (this.byTarget.has(targetId) || this.ownTargetIds.has(targetId)) {
        if (waitingForDebugger) {
          void this.browser.connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        }
        return;
      }
      const session = this.browser.connection.session(sessionId);
      const opener = openerId === undefined ? undefined : this.byTarget.get(openerId);
      const page = this.buildPage(targetId, session, url, openerId);
      if (this.clockCalls.length > 0) {
        await page.setClockInitScript(clockInitScript(this.clockCalls));
      }
      await page.initialize(waitingForDebugger);
      this.registerTab(page, opener, 'app');
    } catch {
      if (waitingForDebugger) {
        void this.browser.connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
      }
    }
  }

  private buildPage(targetId: string, session: CdpSession, url: string, openerTargetId: string | undefined): CdpPage {
    const browser = this.requireBrowser();
    return new CdpPage(targetId, session, browser.connection, url, openerTargetId, {
      viewport: this.requestedViewport,
      deviceScaleFactor: this.options.deviceScaleFactor,
      userAgent: this.options.userAgent,
      locale: this.options.locale,
      timezoneId: this.options.timezoneId,
      media: this.media,
      offline: this.offline,
      bypassServiceWorker: this.options.headers !== undefined,
      initScripts: this.initScripts,
      onDialog: (dialog: CdpDialogLike) => {
        void this.options.dialogs.dispatch(dialog as never);
      },
      onSessionAttached: (page, attachedSession) => this.network.attachSession(page, attachedSession),
      onEvent: (page, event) => {
        const tab = this.byTarget.get(page.targetId);
        const enriched =
          tab !== undefined && (event.type === 'console' || event.type === 'pageError')
            ? { ...event, screenId: tab.id, firstScreen: this.firstTab === tab }
            : event;
        this.options.emit(enriched);
      },
      isOwnNavigation: this.options.isOwnNavigation,
    });
  }

  private registerTab(page: CdpPage, opener: CdpTab | undefined, origin: 'attempt' | 'first' | 'app' | 'blank'): CdpTab {
    this.ordinal += 1;
    const id = `tab-${String(this.ordinal)}`;
    const tab: CdpTab = {
      id,
      page,
      refs: new CdpRefStore(),
      opener,
      shownAt: 0,
      needsNavigation: origin === 'attempt' || origin === 'first',
    };
    if (origin === 'first' || (origin === 'attempt' && (this.firstTab === undefined || this.openTabs().length === 0))) {
      this.firstTab = tab;
    }
    this.tabs.push(tab);
    this.byId.set(id, tab);
    this.byTarget.set(page.targetId, tab);
    return tab;
  }

  private handleTabClosed(tab: CdpTab): void {
    if (!this.byId.has(tab.id)) return;
    tab.refs.clear();
    this.network.detachPage(tab.page);
    this.byId.delete(tab.id);
    this.byTarget.delete(tab.page.targetId);
    const idx = this.tabs.indexOf(tab);
    if (idx !== -1) this.tabs.splice(idx, 1);
    if (this.activeTab !== tab) return;

    // Pick opener if still open, else most recently shown tab.
    let next: CdpTab | undefined;
    for (let op = tab.opener; op !== undefined; op = op.opener) {
      if (this.byId.has(op.id) && !op.page.isClosed()) {
        next = op;
        break;
      }
    }
    if (next === undefined) {
      for (const candidate of this.openTabs()) {
        if (next === undefined || candidate.shownAt > next.shownAt) next = candidate;
      }
    }
    this.activeTab = next;
    void this.video.pageClosed().then(async () => {
      if (next !== undefined && this.activeTab === next && !next.page.isClosed()) {
        if (this.requestedViewport !== null) await next.page.setViewport(this.requestedViewport).catch(() => undefined);
        await this.video.pageOpened(next.page).catch(() => undefined);
      }
    });
  }

  private disposeContextListeners(): void {
    for (const off of this.unsubs) off();
    this.unsubs = [];
    this.downloads?.dispose();
    this.downloads = undefined;
  }

  private async disposeBrowserContext(browserContextId: string): Promise<void> {
    if (this.browser === undefined || !this.browser.isConnected()) return;
    await this.browser.connection.root
      .send('Target.disposeBrowserContext', { browserContextId })
      .catch(() => undefined);
  }
}
