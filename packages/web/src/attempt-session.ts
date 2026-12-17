/** Owns one attempt's live binding, its tabs, recovery, references, and recordings. */
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
import { callAborted, EngineError, FIRST_SCREEN, raceAbort, TestError, withinCleanupBudget, type EngineCall, type VideoSegment, type ViewportSize } from '@e2e-dev/core/engine';
import { PageLogTracker, setContextOffline } from './app-log.ts';
import { attachPersistent, recoveryFailed, targetIdentity, type CdpEndpointResolver, type SessionBinding, type TargetIdentity } from './cdp-recovery.ts';
import { withConnectionBudget, withOperationDeadline, type ConnectionBudget, type OperationBound } from './operation-budget.ts';
import { RefIds, RefRegistry } from './refs.ts';
import type { LeaseRecording } from './provider.ts';
import { ProviderVideo } from './provider-video.ts';
import type { WebMedia } from './media.ts';
import { invalidState, translatePwError } from './support.ts';
import { restoreStorage } from './storage-state.ts';
import { closedScreen, TabSet, type TabOrigin } from './tab-set.ts';
import { NO_PAGE_OPEN, TabTarget, type OpenPage } from './tab-target.ts';
import type { WebScreencastOptions } from './options.ts';
import { VideoRecorder, type AttemptVideo } from './video.ts';

/** The most one step of `close` waits when its cleanup signal never aborts. */
const CLOSE_FALLBACK_MS = 60_000;

export type StorageState = Exclude<NonNullable<BrowserContextOptions['storageState']>, string>;

interface SessionOptions {
  /** The handle's own directory the screencast writes its segments into; core moves each one it collects. */
  readonly videoDir: string;
  /** The emulated page size, or `null` to follow the window. */
  readonly viewport: ViewportSize | null;
  /** How the engine's own screencast records, when the provider does not record. */
  readonly screencast: WebScreencastOptions;
  /** The media features every page the attempt opens emulates, until `emulateMedia` changes them. */
  readonly media: WebMedia;
  readonly contextOptions: BrowserContextOptions;
  readonly acquire: (signal: AbortSignal) => Promise<Browser>;
  readonly configure: (context: BrowserContext) => Promise<void>;
  /** Whether a test moved the page clock this attempt, which a CDP reconnect cannot carry. */
  readonly clockUsed: () => boolean;
  /** Starts the browser provider's own recording of the attempt's browser, when it records; the attempt records the screencast otherwise. */
  readonly record?: ((signal: AbortSignal) => Promise<LeaseRecording>) | undefined;
  readonly persistent?: {
    readonly provision: CdpEndpointResolver;
    readonly reconnect: CdpEndpointResolver;
    /**
     * The default contexts earlier attempts rode, for an endpoint that could
     * hand one back (a `connect` resolver). Absent for a provider's lease,
     * fresh by contract: a hosted service may restore browsers from one
     * snapshot, so a new browser can carry an earlier one's context id.
     */
    readonly usedContexts?: Set<string>;
  };
}

/**
 * One tab of the attempt: the attempt's own page, a tab the app opened from
 * one of the attempt's tabs (a `target="_blank"` link, `window.open`), or one
 * a test opened. The object outlives a CDP reconnect, which hands it the
 * page of the same target on the new connection.
 */
export interface AttemptTab {
  page: Page;
  /** A navigation created this tab but has not yet succeeded. */
  needsNavigation?: boolean;
  /** The tab it was opened from; undefined for the attempt's own page, a tab a test opened, and one whose opener closed before it loaded. */
  readonly opener: AttemptTab | undefined;
  /** The page's CDP target on a persistent browser, which a reconnect finds it by. */
  target: TargetIdentity | undefined;
  /** When the tab was last shown, in the attempt's order; 0 for never. */
  shownAt: number;
  /** The nodes located and observed on this tab, which a call on another tab never resolves. */
  readonly refs: RefRegistry;
  /** Whether the tab was observed since the last CDP recovery. */
  observed: boolean;
  /** Settles when the latest observation of the tab in line has finished; never rejects. */
  observing: Promise<void>;
}

type SessionState =
  | { readonly kind: 'empty' }
  | { readonly kind: 'ready'; readonly binding: SessionBinding }
  | { readonly kind: 'pending'; readonly binding: SessionBinding | undefined; readonly work: Promise<void> }
  | { readonly kind: 'failed'; readonly binding: SessionBinding | undefined; readonly error: Error }
  | { readonly kind: 'closed' };

export class AttemptSession {
  /** The node ids of every tab, so no two tabs give one id. */
  private readonly ids = new RefIds();
  private readonly lifetime = new AbortController();
  private readonly video: AttemptVideo;
  private state: SessionState = { kind: 'empty' };
  private generation = {};
  /** Until the attempt's first page opens: a persistent browser's own first tab can serve as that page. */
  private firstPage = true;
  private requestedViewport: { readonly width: number; readonly height: number } | undefined;
  private media: WebMedia;
  /** Whether a test took the attempt's browser offline. */
  private offline = false;
  /** The emulation each page got as it appeared, so the attempt's own page is ready before it shows. */
  private readonly emulated = new WeakMap<Page, Promise<void>>();
  /** The active page being opened for the current binding, shared by concurrent callers. */
  private pendingPage: { readonly binding: SessionBinding; readonly signal: AbortSignal | undefined; readonly work: Promise<Page> } | undefined;
  /** The attempt's tabs, their ids, and the first one; the binding's page is the one shown. */
  private readonly tabs = new TabSet();
  /** The setup of each background tab a call named, and the viewport request it was made for. */
  private readonly prepared = new WeakMap<Page, { readonly viewport: object | undefined; readonly work: Promise<void> }>();
  /** How many times a tab was shown, for `AttemptTab.shownAt`. */
  private shown = 0;
  /**
   * Tab changes in the order they happened: following a tab the app opened,
   * showing another, returning from one that closed. Settles once the last
   * has finished; never rejects. Every operation waits for it first.
   */
  private tabWork: Promise<void> = Promise.resolve();
  /** The attempt's own pages. Every other page of its context was opened by the app. */
  private readonly creating = new Set<Promise<Page>>();
  private readonly ownPages = new WeakSet<Page>();
  /** Pages the app opened that are already joining the tabs, from their opener's `popup` or as an orphan. */
  private readonly claimed = new WeakSet<Page>();
  /** Each page's target, read once (`lookUp`). */
  private readonly lookups = new WeakMap<Page, Promise<TargetIdentity>>();
  /** Those reads still running. */
  private readonly looking = new Set<Promise<TargetIdentity>>();
  /** The page of each target a read found, until the page closes and its sorting settles (`forget`). */
  private readonly targetPages = new Map<string, Page>();
  /** The targets of the attempt's tabs, kept after they close, which a tab opened as its opener closed joins by. */
  private readonly ownTargets = new Set<string>();
  /** The sorting of each page nothing claimed when it appeared (`orphaned`), settled once it is sorted. */
  private readonly deciding = new WeakMap<Page, Promise<void>>();
  /** Which screen each page's console messages and errors name. */
  private readonly pageLogs = new PageLogTracker((page) => this.options.persistent !== undefined && !this.ownPages.has(page) && !this.claimed.has(page));

  constructor(private readonly options: SessionOptions) {
    this.media = options.media;
    this.video = options.record === undefined
      ? new VideoRecorder(options.videoDir, options.screencast)
      : new ProviderVideo(options.record, options.videoDir);
  }

  /** Captures an immutable connection generation for publication after asynchronous reads. */
  token(): object { return this.generation; }

  /** Rejects work belonging to a superseded connection or an ended attempt. */
  check(token: object): void {
    if (this.generation !== token || this.state.kind !== 'ready') {
      throw new EngineError('NODE_STALE', 'the connection changed while reading the screen', { retryable: true });
    }
  }

  /** Reads the only published binding. Pending work never replaces it halfway through setup. */
  current(): SessionBinding {
    if (this.state.kind === 'failed') throw this.state.error;
    if (this.state.kind !== 'ready') throw invalidState('no attempt connection is ready');
    return this.state.binding;
  }

  /** Invalidates every asynchronous read and every tab's references at a connection transition, or when the attempt's page opens or restarts. */
  private invalidate(): void {
    this.generation = {};
    for (const tab of this.tabs.open) tab.refs.clear();
  }

  /** Opens a context for this attempt, publishing only after its handlers are installed. */
  start(signal: AbortSignal): Promise<void> {
    return withConnectionBudget({ signal: AbortSignal.any([signal, this.lifetime.signal]), timeoutMs: 60_000 }, 'connection',
      (remaining) => this.transition(undefined, remaining(), async () => {
        const persistent = this.options.persistent;
        if (persistent === undefined) {
          const browser = await this.options.acquire(remaining().signal);
          remaining();
          const context = await browser.newContext(this.options.contextOptions);
          return { browser, context, page: null };
        }
        const binding = await attachPersistent(persistent.provision, remaining());
        const { usedContexts } = persistent;
        if (usedContexts === undefined) return binding;
        const contextId = binding.identity.contextId;
        if (usedContexts.has(contextId)) {
          await binding.browser.close().catch(() => undefined);
          throw recoveryFailed('cdpEndpoint reused a browser from a previous attempt; provision a fresh browser');
        }
        usedContexts.add(contextId);
        return binding;
      }));
  }

  /** Shares one reconnect, then dispatches once with the time that remains, bounded by the operation's budget unless it runs test code. */
  async run<T>(
    operation: EngineCall,
    label: string,
    work: (operation: EngineCall) => Promise<T>,
    bound: OperationBound = 'deadline',
  ): Promise<T> {
    const signal = AbortSignal.any([operation.signal, this.lifetime.signal]);
    if (signal.aborted) throw callAborted(signal, label);
    if (this.state.kind === 'failed') throw this.state.error;
    const persistent = this.options.persistent;
    const reconnect = (
      this.state.kind === 'pending' || (this.state.kind === 'ready' && !this.state.binding.browser.isConnected())
    );
    const endsAt = Date.now() + operation.timeoutMs;
    // Recovery is the engine's own work, so the deadline bounds it whatever the operation runs.
    if (persistent !== undefined && reconnect) {
      await withConnectionBudget({ signal, timeoutMs: operation.timeoutMs }, label, async (remaining) => {
        if (this.state.kind === 'pending') {
          await raceAbort(this.state.work, remaining().signal, 'CDP recovery');
          return;
        }
        const previous = this.current();
        for (const tab of this.tabs.open) tab.observed = false;
        await this.transition(previous, remaining(), async () => {
          // The open documents keep their fake clock, but Playwright's clock
          // script and state belonged to the old connection: replaying the
          // calls would run their timers again, so the attempt fails instead.
          if (this.options.clockUsed()) throw recoveryFailed('the page clock cannot be carried across a reconnect');
          await this.video.pageClosing();
          return attachPersistent(persistent.reconnect, remaining(), previous.identity);
        }, { recover: true });
      });
    }
    // A tab change already queued (a tab that closed, one a test showed) lands
    // before the operation reads or acts on one, within the operation's own time.
    const settling = endsAt - Date.now();
    if (settling > 0) await withConnectionBudget({ signal, timeoutMs: settling }, label, () => this.tabWork);
    const left = endsAt - Date.now();
    if (left <= 0) throw new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false });
    return withOperationDeadline({ signal, timeoutMs: left }, label, (remaining) => work({ ...operation, ...remaining() }), bound);
  }

  /** Owns a candidate through configuration and recording setup, then publishes it once. */
  private async transition(
    previous: SessionBinding | undefined,
    budget: ConnectionBudget,
    open: () => Promise<SessionBinding>,
    { recover, storageState }: { recover?: boolean; storageState?: StorageState | undefined } = {},
  ): Promise<void> {
    if (budget.signal.aborted) throw callAborted(budget.signal, 'connection');
    // Only a storage restore can fall back to a live binding, including its tab references.
    const fallback = storageState === undefined ? undefined : previous;
    if (fallback === undefined) this.invalidate();
    const running = Promise.resolve().then(async () => {
      if (budget.signal.aborted) throw callAborted(budget.signal, 'connection');
      const candidate = await open();
      const close = () => { void this.release(candidate).catch(() => undefined); };
      budget.signal.addEventListener('abort', close, { once: true });
      try {
        if (budget.signal.aborted) throw callAborted(budget.signal, 'connection');
        // What a page logs before it joins the tabs waits for its screen. A page that opens while the attempt reads
        // which tabs are already open and configures the context, as another client's tab may, waits until then to
        // be sorted.
        let opening: Page[] | undefined = [];
        candidate.context.on('page', (page) => {
          this.pageLogs.hold(page);
          if (opening === undefined) {
            this.watchPage(page);
            return;
          }
          opening.push(page);
        });
        if (storageState !== undefined) await restoreStorage(candidate.context, storageState);
        if (!recover && this.options.persistent !== undefined) await this.leaveOutEarlierTabs(candidate.context);
        // So does what the pages a reconnect finds log, until `remapTabs` maps them.
        if (recover) {
          for (const page of candidate.context.pages()) this.pageLogs.hold(page);
        }
        await this.options.configure(candidate.context);
        // Offline belongs to the context and to the CDP session that set it, so a replaced context and a new transport take it again.
        if (this.offline) await setContextOffline(candidate.context, true);
        const opened = opening;
        opening = undefined;
        for (const page of opened) {
          if (!this.pageLogs.isLeftOut(page)) this.watchPage(page);
        }
        if (recover) await this.remapTabs(candidate);
        if (recover && candidate.page !== null) {
          const size = previous?.page?.viewportSize() ?? this.requestedViewport ?? this.options.viewport;
          if (size !== null) await candidate.page.setViewportSize(size);
          // Emulation belongs to the CDP session that set it, so the new transport sets it again, on the app's own tabs too.
          await this.applyMedia(candidate.page);
          await this.emulateOnOthers(candidate.context, candidate.page, (page) => this.applyMedia(page));
          await this.video.pageOpened(candidate.page);
        }
        if (fallback !== undefined && !budget.signal.aborted) await this.video.pageClosing();
        if (budget.signal.aborted) throw callAborted(budget.signal, 'connection');
        if (this.state !== pending) throw callAborted(this.lifetime.signal, 'connection');
        if (fallback !== undefined) {
          this.invalidate();
          this.tabs.dropAll();
        }
        this.state = { kind: 'ready', binding: candidate };
      } catch (cause) {
        await this.release(candidate).catch(() => undefined);
        throw cause;
      } finally {
        budget.signal.removeEventListener('abort', close);
      }
    });
    const work = raceAbort(running, budget.signal, 'connection').catch((cause: unknown) => {
      const error = budget.signal.aborted ? callAborted(budget.signal, 'connection') : translatePwError(cause, 'connection');
      if (this.state === pending) {
        this.state = fallback === undefined ? { kind: 'failed', binding: previous, error } : { kind: 'ready', binding: fallback };
      }
      throw error;
    });
    const pending: SessionState = { kind: 'pending', binding: previous, work };
    this.state = pending;
    await work;
  }

  /** Opens the active page once; concurrent callers share it. */
  async ensurePage(first = false, signal?: AbortSignal): Promise<Page> {
    const binding = this.current();
    if (binding.page !== null && !binding.page.isClosed() && (!first || this.tabs.firstOpen)) return binding.page;
    if (this.pendingPage?.binding === binding && !this.pendingPage.signal?.aborted) return await this.pendingPage.work;
    // Showing a replacement must also switch the active recording off the surviving tab.
    const work = first && this.tabs.anyOpen ? this.openFirstTab(signal).then((tab) => tab.page) : this.openPage(binding, signal);
    const pending = { binding, signal, work };
    this.pendingPage = pending;
    try {
      return await pending.work;
    } finally {
      if (this.pendingPage === pending) this.pendingPage = undefined;
    }
  }

  /** Publishes one active page after configuration, generation checks and recording setup. */
  private async openPage(binding: SessionBinding, signal?: AbortSignal): Promise<Page> {
    this.invalidate();
    const token = this.token();
    const page = await this.nextPage(binding.context);
    try {
      signal?.throwIfAborted();
      let identity = binding.identity;
      const size = this.requestedViewport ?? (identity === undefined ? null : this.options.viewport);
      if (size !== null) await page.setViewportSize(size);
      await (this.emulated.get(page) ?? this.applyMedia(page));
      if (identity !== undefined) identity = { ...identity, target: await targetIdentity(page) };
      this.check(token);
      signal?.throwIfAborted();
      await this.video.pageOpened(page);
      this.check(token);
      signal?.throwIfAborted();
      this.state = { kind: 'ready', binding: { ...binding, page, ...(identity === undefined ? {} : { identity }) } };
      const tab = this.adopt(page, undefined, identity?.target, 'attempt');
      tab.needsNavigation = signal !== undefined;
      tab.shownAt = ++this.shown;
      return page;
    } catch (cause) {
      await page.close().catch(() => undefined);
      throw cause;
    }
  }

  /**
   * Leaves out what a persistent browser's tabs log or throw before the
   * attempt, from before `configure` reports the context's console messages
   * and errors: its own tab's until the attempt's first page moves it off
   * that document (`nextPage`), and every other tab's for good, since none
   * of them is ever one of the attempt's.
   */
  private async leaveOutEarlierTabs(context: BrowserContext): Promise<void> {
    const [initial, ...others] = context.pages().filter((page) => !page.isClosed());
    for (const page of others) {
      const identity = await openTargetIdentity(page);
      if (identity !== undefined) this.pageLogs.ignore(page, identity.targetId);
    }

    if (initial === undefined) {
      return;
    }

    const identity = await openTargetIdentity(initial);
    if (identity !== undefined) this.pageLogs.leaveOutUntilTaken(initial, identity.targetId);
  }

  /**
   * The page the attempt shows next. A persistent browser is fresh for the
   * attempt, so its own first tab serves as the attempt's first page instead
   * of a second tab beside it, which a hosted browser's live view and
   * recording would show behind the test's. The tab is navigated to
   * `about:blank` first, so its document runs the context's init scripts
   * as a new tab's does, and what it logs counts from then on. Every later
   * page (or a first page when that tab closed before it opened) is a new
   * tab.
   */
  private async nextPage(context: BrowserContext): Promise<Page> {
    const first = this.firstPage;
    this.firstPage = false;
    if (first && this.options.persistent !== undefined) {
      const initial = context.pages().find((page) => !page.isClosed() && this.pageLogs.isLeftOutUntilTaken(page));
      if (initial !== undefined) {
        await initial.goto('about:blank');
        this.pageLogs.take(initial);
        return initial;
      }
    }
    return this.createPage(context);
  }

  /** Opens a page of the attempt's own, which never counts as a tab the app opened. */
  private createPage(context: BrowserContext): Promise<Page> {
    const creating = context.newPage().then((page) => {
      this.ownPages.add(page);
      return page;
    });
    this.creating.add(creating);
    creating.then(() => { this.creating.delete(creating); }, () => { this.creating.delete(creating); });
    return creating;
  }

  // --- tabs ---

  /** The attempt's open tabs, in the order they opened. */
  openTabs(): readonly AttemptTab[] {
    return this.tabs.open;
  }

  /** The tab the attempt shows, if a page is open. */
  shownTab(): AttemptTab | undefined {
    const page = this.state.kind === 'ready' ? this.state.binding.page : null;
    return page === null ? undefined : this.tabs.open.find((tab) => tab.page === page);
  }

  /** Whether `tab` is one of the attempt's tabs and its page is open. */
  isOpen(tab: AttemptTab): boolean {
    return this.tabs.has(tab) && !tab.page.isClosed();
  }

  /** Whether `FIRST_SCREEN` names `tab`. */
  isFirst(tab: AttemptTab): boolean {
    return this.tabs.isFirst(tab);
  }

  /** Names the tab in `EngineCall.screen` while it is open; never given to another tab of the attempt. */
  idOf(tab: AttemptTab): string {
    return this.tabs.idOf(tab);
  }

  /** See `PageLogTracker.isLeftOut`. */
  isLeftOut(page: Page): boolean {
    return this.pageLogs.isLeftOut(page);
  }

  /** See `PageLogTracker.withScreen`. */
  withScreen(...args: Parameters<PageLogTracker['withScreen']>): void {
    this.pageLogs.withScreen(...args);
  }

  /**
   * The tab a call reads or acts on: the tab shown when it names no screen,
   * else the tab `screen` names, which is not shown for it. A named tab that
   * has closed is `ACTION_FAILED`, never another tab in its place.
   */
  target(screen: string | undefined): TabTarget {
    const shown = this.current().page;
    if (screen === undefined) {
      const tab = shown === null || shown.isClosed() ? undefined : this.shownTab();
      if (tab === undefined) throw invalidState(NO_PAGE_OPEN);
      return new TabTarget(this, tab, false);
    }
    const tab = this.tabs.named(screen);
    // Its page closed, and the close is not read yet.
    if (this.tabClosed(tab.page)) throw closedScreen(screen);
    if (tab.page.isClosed()) throw invalidState(NO_PAGE_OPEN);
    return new TabTarget(this, tab, true);
  }

  /**
   * `target`, and for a named tab in the background the setup that makes it
   * what a shown one is, which the caller waits for. `ready` is undefined
   * for the tab shown, which needs none: a call on it runs in its caller's
   * own turn, so calls made together reach the page in the order they were
   * made.
   */
  resolved(screen: string | undefined): { readonly target: TabTarget; readonly ready: Promise<void> | undefined } {
    const target = this.target(screen);
    return { target, ready: screen === undefined || this.shownTab() === target.tab ? undefined : this.readied(target.tab) };
  }

  /**
   * `resolved`, once the tab is set up. With `openPage`, for a navigation,
   * a missing first tab is replaced only when the call names it. A call
   * that names no tab uses the active one or opens it if none remain.
   */
  async readyTarget(screen: string | undefined, options: OpenPage = {}, signal?: AbortSignal): Promise<TabTarget> {
    if (options.openPage === true && (screen === undefined || screen === FIRST_SCREEN)) await this.ensurePage(screen === FIRST_SCREEN, signal);
    const { target, ready } = this.resolved(screen);
    await ready;
    return target;
  }

  /** Sets a background tab up once for each viewport a test asked for. */
  private readied(tab: AttemptTab): Promise<void> {
    const page = tab.page;
    const known = this.prepared.get(page);
    if (known !== undefined && known.viewport === this.requestedViewport) return known.work;
    const work = this.prepare(tab, this.current());
    this.prepared.set(page, { viewport: this.requestedViewport, work });
    // A setup that failed is made again by the next call, not remembered.
    work.catch(() => { if (this.prepared.get(page)?.work === work) this.prepared.delete(page); });
    return work;
  }

  /** Shows one open tab: every read and action that names no screen is on its page from now on. */
  async showTab(tab: AttemptTab): Promise<void> {
    const open = (): void => {
      if (!this.isOpen(tab)) throw new TestError('ACTION_FAILED', 'the tab is closed');
    };
    open();
    // Checked again in turn: a change queued before this one may be the tab closing.
    await this.inTurn(async () => {
      open();
      await this.show(tab);
    }, true);
  }

  /** Reopen the first tab while other tabs are still in the context. */
  private async openFirstTab(signal?: AbortSignal): Promise<AttemptTab> {
    const tab = await this.createTab('first', signal);
    tab.needsNavigation = true;
    const { page } = tab;
    try {
      await this.inTurn(() => this.show(tab, signal), true);
    } catch (cause) {
      // An unpublished replacement must disappear even if the browser refuses to close it.
      if (this.shownTab() !== tab) this.tabs.drop(tab);
      // Closed as a tab, so a screen already moved to it moves back.
      await page.close().catch(() => undefined);
      await this.tabsSettled();
      throw cause;
    }
    return tab;
  }

  /** A page returned after close or timeout never joins the session's tabs. */
  private async createTab(origin: TabOrigin, signal?: AbortSignal): Promise<AttemptTab> {
    const token = this.token();
    const page = await this.createPage(this.current().context);
    try {
      this.check(token);
      signal?.throwIfAborted();
      return this.adopt(page, undefined, undefined, origin);
    } catch (cause) {
      await page.close().catch(() => undefined);
      throw cause;
    }
  }

  /** A background tab needs a page in front. Never create an extra blank page to serve as the first screen. */
  async openTab(signal: AbortSignal): Promise<AttemptTab> {
    const page = this.current().page;
    if (page === null || page.isClosed()) throw invalidState(NO_PAGE_OPEN);
    const tab = await this.createTab('blank', signal);
    try {
      await this.readied(tab);
      signal.throwIfAborted();
      if (!this.isOpen(tab)) throw invalidState(NO_PAGE_OPEN);
    } catch (cause) {
      await tab.page.close().catch(() => undefined);
      await this.tabsSettled();
      throw cause;
    }
    return tab;
  }

  /** Closes a tab; when it was the one shown, waits until the tab shown next is. */
  async closeTab(tab: AttemptTab): Promise<void> {
    if (!tab.page.isClosed()) await tab.page.close();
    await this.tabsSettled();
  }

  /** Whether `page` closed as a tab does, with the browser still connected, rather than with the connection. */
  tabClosed(page: Page): boolean {
    return page.isClosed() && this.state.kind === 'ready' && this.state.binding.browser.isConnected();
  }

  /** Settles once every tab change queued so far has finished. */
  tabsSettled(): Promise<void> {
    return this.tabWork;
  }

  /** Records a page as one of the attempt's tabs and watches it for the tabs it opens and for its own close. */
  private adopt(page: Page, opener: AttemptTab | undefined, target: TargetIdentity | undefined, origin: TabOrigin): AttemptTab {
    const tab: AttemptTab = {
      page, opener, target, shownAt: 0,
      refs: new RefRegistry(this.ids), observed: true, observing: Promise.resolve(),
    };
    this.tabs.add(tab, origin);
    if (target !== undefined) this.ownTargets.add(target.targetId);
    this.pageLogs.assign(page, { id: this.tabs.idOf(tab), first: this.tabs.isFirst(tab) });
    this.watchTab(tab);
    return tab;
  }

  /** Listens on the tab's current page; a page a reconnect replaced stops counting for it. */
  private watchTab(tab: AttemptTab): void {
    const page = tab.page;
    page.on('popup', (popup) => { this.follow(popup, tab, page); });
    page.once('close', () => { this.closed(tab, page); });
  }

  /** A tab the app opened from one of the attempt's tabs joins the tabs. */
  private follow(popup: Page, opener: AttemptTab, from: Page): void {
    if (opener.page !== from || !this.tabs.has(opener)) return;
    this.claimed.add(popup);
    this.join(popup, opener);
  }

  /**
   * A page of the attempt's context that neither the attempt opened nor a
   * tab heard open: one whose opener closed before Playwright reported it,
   * such as a window that opens the next one and closes itself. When the
   * browser says a page of the attempt or the app opened it, it joins the
   * tabs like any tab the app opens; a page something else opened in the
   * context does not, and on a persistent browser what it logs is dropped,
   * as it is for a page whose opener cannot be told. Read once the
   * attempt's own pages being opened are known, and a turn after the
   * `popup` event, which Playwright emits right after the context's `page`.
   */
  private orphaned(page: Page): void {
    const persistent = this.options.persistent !== undefined;
    // Started at once so that a popup whose lookup finishes first can wait for its opener's.
    if (persistent) this.lookUp(page).catch(() => undefined);
    const deciding = Promise.allSettled(this.creating)
      .then(() => new Promise<void>((done) => { setImmediate(done); }))
      .then(() => this.decideOrphan(page, persistent))
      .catch(() => undefined);
    this.deciding.set(page, deciding);
  }

  /** Sorts `page`, which nothing claimed when it appeared, into the app's tabs or another client's pages. */
  private async decideOrphan(page: Page, persistent: boolean): Promise<void> {
    const unclaimed = (): boolean => !this.ownPages.has(page) && !this.claimed.has(page);
    if (!unclaimed()) return;
    let target: TargetIdentity;
    try {
      target = await this.lookUp(page);
    } catch {
      if (!unclaimed()) return;
      if (persistent) {
        // A persistent browser's page that cannot be read, as one that closed meanwhile: nothing tells it is the app's.
        this.pageLogs.ignore(page);
        return;
      }
      // No CDP to ask (Firefox, WebKit): a page the attempt did not open is taken as the app's.
      this.claimed.add(page);
      this.join(page, undefined);
      return;
    }
    let owner: 'own' | 'other' | 'unknown';
    for (;;) {
      if (!unclaimed()) return;
      const state = this.state;
      if (state.kind === 'pending') {
        // A reconnect tells which pages another client opened while the connection was down, and this page's
        // opener may be one: it is told once the reconnect is done.
        await state.work.catch(() => undefined);
        continue;
      }
      owner = target.openerId === undefined ? 'other' : await this.ownerOf(target.openerId);
      if (!unclaimed()) return;
      // A reconnect that began meanwhile may tell more: ask again once it is done.
      if (this.state.kind !== 'pending') break;
    }
    if (owner === 'own' || (owner === 'unknown' && !persistent)) {
      this.claimed.add(page);
      this.join(page, undefined, target);
      return;
    }
    // A tab another client of a persistent browser opened, or one such a tab opened, which a reconnect finds again by its target.
    if (persistent) {
      this.pageLogs.ignore(page, target.targetId);
    } else {
      this.pageLogs.release(page);
    }
  }

  /** The target of `page`, read once; on a persistent browser, the page each target is, for `ownerOf`. */
  private lookUp(page: Page): Promise<TargetIdentity> {
    const known = this.lookups.get(page);
    if (known !== undefined) return known;
    const lookup = targetIdentity(page);
    this.lookups.set(page, lookup);
    this.looking.add(lookup);
    lookup.then(({ targetId }) => {
      this.targetPages.set(targetId, page);
      const forget = (): void => { void this.forget(page, targetId); };
      if (page.isClosed()) forget();
      else page.once('close', forget);
    }, () => undefined).finally(() => { this.looking.delete(lookup); });
    return lookup;
  }

  /**
   * Drops a closed page from `targetPages` once its sorting settles, so a
   * long-lived browser does not keep every page it closed. A page of the
   * attempt or the app is kept by its target, which `ownerOf` still reads.
   */
  private async forget(page: Page, targetId: string): Promise<void> {
    await this.deciding.get(page);
    if (this.ownPages.has(page) || this.claimed.has(page)) this.ownTargets.add(targetId);
    if (this.targetPages.get(targetId) === page) this.targetPages.delete(targetId);
  }

  /**
   * Whether the target `targetId` is a page of the attempt or the app, another
   * client's, or one that cannot be told, as a page that closed before it was
   * read. A page still being sorted is waited for, and so is every lookup
   * still running, since a popup's lookup may finish before its opener's.
   */
  private async ownerOf(targetId: string): Promise<'own' | 'other' | 'unknown'> {
    for (;;) {
      if (this.pageLogs.isForeignTarget(targetId)) return 'other';
      if (this.ownTargets.has(targetId)) return 'own';
      const page = this.targetPages.get(targetId);
      if (page !== undefined) {
        await this.deciding.get(page);
        if (this.ownPages.has(page) || this.claimed.has(page)) return 'own';
        return this.pageLogs.isLeftOut(page) ? 'other' : 'unknown';
      }
      if (this.looking.size === 0) return 'unknown';
      await Promise.allSettled(this.looking);
    }
  }

  /**
   * Adds a page the app opened to the tabs once it has a document. It stays
   * in the background until explicitly activated.
   */
  private join(popup: Page, opener: AttemptTab | undefined, target?: TargetIdentity): void {
    if (this.state.kind === 'pending') {
      // A reconnect is publishing the binding the page belongs to: join it then.
      this.state.work.then(() => { this.join(popup, opener, target); }, () => undefined);
      return;
    }
    if (this.state.kind !== 'ready' || popup.isClosed() || this.tabs.open.some((tab) => tab.page === popup)) {
      // A page that joins no tab hands on what it held, with no screen, rather than holding it until it closes.
      this.pageLogs.release(popup);
      return;
    }
    if (popup.url() === '') {
      // No document committed yet: a link whose response was a download
      // leaves its tab so, where a person's browser closes it. It joins the
      // tabs only once a document commits.
      const committed = (): void => {
        if (popup.url() === '') return;
        popup.off('framenavigated', committed);
        this.join(popup, opener, target);
      };
      popup.on('framenavigated', committed);
      return;
    }
    if (this.state.binding.identity !== undefined && target === undefined) {
      // A reconnect finds each tab by its target, a tab in the background too, so a tab joins with it.
      targetIdentity(popup).then((read) => { this.join(popup, opener, read); }, () => { this.pageLogs.release(popup); });
      return;
    }
    this.adopt(popup, opener, target, 'app');
  }

  /**
   * A tab's page closed. When it was the one shown, its opener is shown
   * next, else the open tab shown most recently. A page a dropped connection
   * closed is no tab closing: the close is read a turn later, once the
   * browser says whether it is still connected, and recovery keeps the tab.
   */
  private closed(tab: AttemptTab, page: Page): void {
    setImmediate(() => {
      const binding = this.state.kind === 'ready' ? this.state.binding : undefined;
      if (tab.page !== page || !this.tabs.has(tab) || binding === undefined || !binding.browser.isConnected()) return;
      this.tabs.drop(tab);
      if (binding.page !== page) return;
      const next = this.returnTo(tab);
      if (next === undefined) {
        this.invalidate();
        this.state = { kind: 'ready', binding: { ...binding, page: null } };
      } else {
        this.publish(binding, next);
      }
      void this.inTurn(async () => {
        await this.video.pageClosed();
        if (next === undefined || this.shownTab() !== next) return;
        if (this.requestedViewport !== undefined) await next.page.setViewportSize(this.requestedViewport);
        await this.video.pageOpened(next.page);
      });
    });
    // Queued now, so an operation that starts before the close is read waits for it.
    void this.inTurn(() => new Promise<void>((resolve) => { setImmediate(() => { setImmediate(resolve); }); }));
  }

  /** The tab shown when `closed` closes: its nearest open opener, else the open tab shown most recently. */
  private returnTo(closed: AttemptTab): AttemptTab | undefined {
    for (let opener = closed.opener; opener !== undefined; opener = opener.opener) {
      if (this.tabs.has(opener)) return opener;
    }
    return this.tabs.open.reduce<AttemptTab | undefined>((best, tab) => (best === undefined || tab.shownAt > best.shownAt ? tab : best), undefined);
  }

  /**
   * Sets a tab's page up as the attempt's own is: the viewport a test asked
   * for, the media features, its target on a persistent browser.
   */
  private async prepare(tab: AttemptTab, binding: SessionBinding): Promise<void> {
    const page = tab.page;
    const size = this.requestedViewport ?? (binding.identity === undefined ? null : this.options.viewport);
    if (size !== null) await page.setViewportSize(size);
    await (this.emulated.get(page) ?? this.applyMedia(page));
    if (binding.identity !== undefined) {
      tab.target ??= await targetIdentity(page);
      this.ownTargets.add(tab.target.targetId);
    }
  }

  /** Shows a tab once its page is set up; then the recording moves to it. */
  private async show(tab: AttemptTab, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const binding = this.current();
    if (binding.page === tab.page) return;
    const page = tab.page;
    await this.prepare(tab, binding);
    signal?.throwIfAborted();
    const now = this.state.kind === 'ready' ? this.state.binding : undefined;
    if (now?.context !== binding.context || !this.tabs.has(tab) || page.isClosed()) return;
    this.publish(now, tab);
    await this.video.pageOpened(page);
  }

  /** Makes `tab` the binding's page. Each tab keeps its references; a read in flight that named no screen fails its own check. */
  private publish(binding: SessionBinding, tab: AttemptTab): void {
    tab.shownAt = ++this.shown;
    const identity = binding.identity === undefined
      ? undefined
      : { contextId: binding.identity.contextId, ...(tab.target === undefined ? {} : { target: tab.target }) };
    this.state = { kind: 'ready', binding: { ...binding, page: tab.page, ...(identity === undefined ? {} : { identity }) } };
  }

  /**
   * Queues one tab change behind the earlier ones. The queue never rejects;
   * `rethrow` hands this change's own failure to its caller, and a change
   * nobody awaits fails quietly, as a tab the app opened cannot fail a step.
   */
  private inTurn(work: () => Promise<void>, rethrow = false): Promise<void> {
    const run = this.tabWork.then(work);
    this.tabWork = run.catch(() => undefined);
    return rethrow ? run : run.catch(() => undefined);
  }

  /**
   * After a reconnect, finds each tab's page on the new connection by its
   * target and listens there; a tab whose target is gone is closed. What the
   * pages logged since the reconnect then names each one's screen, except a
   * tab the browser had open before the attempt, whose logs are dropped.
   */
  private async remapTabs(candidate: SessionBinding): Promise<void> {
    const byTarget = new Map<string, { readonly page: Page; readonly openerId: string | undefined }>();
    for (const page of candidate.context.pages()) {
      const { targetId, openerId } = await targetIdentity(page);
      byTarget.set(targetId, { page, openerId });
    }

    const tabTargets = new Set<string>();
    // `drop` removes from the live list, so walk a copy.
    const tabs = Array.from(this.tabs.open);
    for (const tab of tabs) {
      const page = tab.target === undefined ? undefined : byTarget.get(tab.target.targetId)?.page;
      if (tab.target === undefined || page === undefined) {
        this.tabs.drop(tab);
        continue;
      }
      tabTargets.add(tab.target.targetId);
      this.pageLogs.remap(tab.page, page);
      tab.page = page;
      this.watchTab(tab);
    }

    // A page that is no tab, and that no tab of the attempt opened, is a tab another client of a persistent browser
    // opened while the connection was down, or one such a tab opened. Chromium may list a popup before its opener,
    // so each page's openers are followed up to one already known. An opener that closed meanwhile and was no tab
    // of the attempt cannot be told the app's, so its popups are left out, as a live page's are.
    const isUnowned = (targetId: string): boolean => {
      if (this.pageLogs.isForeignTarget(targetId)) return true;
      if (tabTargets.has(targetId) || this.ownTargets.has(targetId) || this.pageLogs.isEarlierTarget(targetId)) return false;
      const openerId = byTarget.get(targetId)?.openerId;
      return openerId === undefined || isUnowned(openerId);
    };
    for (const [targetId, { page }] of byTarget) {
      this.pageLogs.reconnected(page, targetId, this.options.persistent !== undefined && isUnowned(targetId));
    }
  }

  /** Sizes the open page, if any, and every page this attempt opens after it. */
  async setViewport(size: { readonly width: number; readonly height: number }): Promise<void> {
    if (typeof size !== 'object' || size === null) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }');
    const { width, height } = size;
    if (![width, height].every((side) => Number.isInteger(side) && side >= 0)) {
      throw new Error(`the viewport needs whole, non-negative pixels, got ${width}x${height}`);
    }
    const page = this.current().page;
    if (page !== null && !page.isClosed()) await page.setViewportSize({ width, height });
    this.requestedViewport = { width, height };
  }

  /**
   * Emulates media features on every open tab and every tab opened after
   * them, the app's own included; a feature `media` leaves out keeps its value.
   */
  async emulateMedia(media: WebMedia): Promise<void> {
    // Merged before the await, so a second call made meanwhile builds on this one instead of the old value.
    this.media = { ...this.media, ...media };
    const { context, page } = this.current();
    if (page !== null && !page.isClosed()) await page.emulateMedia(this.media);
    await this.emulateOnOthers(context, page, (other) => other.emulateMedia(this.media));
  }

  /**
   * Whether a navigation that just failed ran on a live browser a test holds
   * offline. A browser that dropped or a page that closed is an engine
   * fault whatever the network state.
   */
  navigatedOffline(): boolean {
    if (!this.offline || this.state.kind !== 'ready') return false;
    const { browser, page } = this.state.binding;
    return browser.isConnected() && page !== null && !page.isClosed();
  }

  /** Cuts or restores the network of every tab and service worker of the attempt's context, and of each one opened after. */
  async setOffline(offline: boolean): Promise<void> {
    // Set before the await, so a context or transport that replaces this one meanwhile takes the new state.
    this.offline = offline;
    await setContextOffline(this.current().context, offline);
  }

  /**
   * Runs `emulate` on every open tab but the attempt's own. A tab the app
   * closes meanwhile fails its own call only; an error on a tab still open
   * propagates.
   */
  private async emulateOnOthers(context: BrowserContext, own: Page | null, emulate: (page: Page) => Promise<void>): Promise<void> {
    const others = context.pages().filter((page) => page !== own && !page.isClosed());
    await Promise.all(others.map(async (page) => {
      try {
        await emulate(page);
      } catch (cause) {
        if (!page.isClosed()) throw cause;
      }
    }));
  }

  /** Sets the attempt's media features on a page before it shows anything; a page with none set keeps the browser's own. */
  private async applyMedia(page: Page): Promise<void> {
    if (Object.keys(this.media).length > 0) await page.emulateMedia(this.media);
  }

  /**
   * Emulates the attempt's media on each tab as it appears, so a tab the app
   * opens itself follows a test's change too, on a persistent context as
   * well, where the engine sets no context options. Playwright emulates per
   * page, so a test's change reaches it once it exists: its scripts may read
   * the context's configured values until then. A tab the attempt opens
   * awaits the same work in `ensurePage`; a tab the app opens is not awaited.
   */
  private watchPage(page: Page): void {
    const applied = this.applyMedia(page);
    this.emulated.set(page, applied);
    applied.catch(() => undefined);
    this.orphaned(page);
  }

  /** Closes every tab while retaining this context's storage; the next page the attempt opens is the first. */
  async closeTabs(): Promise<void> {
    const binding = this.current();
    this.invalidate();
    const token = this.token();
    this.tabs.dropAll();
    this.state = { kind: 'ready', binding: { ...binding, page: null } };
    await this.video.pageClosing();
    for (const page of binding.context.pages()) await page.close();
    this.check(token);
  }

  /** Replaces an ordinary context; persistent recovery never advertises this capability. */
  async replace(storageState: StorageState | undefined, operation: EngineCall): Promise<void> {
    const previous = this.current();
    // A reset can free the provider's context slot first. A restore must keep it until the candidate is ready.
    if (storageState === undefined) {
      await this.video.pageClosing();
      this.tabs.dropAll();
    }
    await this.transition(previous, operation, async () => {
      if (storageState === undefined) await previous.context.close();
      const context = await previous.browser.newContext(this.options.contextOptions);
      return { browser: previous.browser, context, page: null };
    }, { storageState });
    if (storageState !== undefined) await previous.context.close();
  }

  /**
   * Ends this attempt immediately; late work can only access this retired
   * owner. `signal` is the cleanup budget's; the close never waits longer
   * than `CLOSE_FALLBACK_MS` on one step of it either way.
   */
  async close(signal: AbortSignal): Promise<void> {
    const budget = { signal, timeoutMs: CLOSE_FALLBACK_MS };
    const state = this.state;
    this.state = { kind: 'closed' };
    this.lifetime.abort();
    this.generation = {};
    this.tabs.dropAll();
    if (state.kind === 'pending') await withinCleanupBudget(state.work, budget);
    const binding = 'binding' in state ? state.binding : undefined;
    if (binding === undefined) return;
    await withinCleanupBudget(this.video.abandon(budget.signal), budget);
    await withinCleanupBudget(this.release(binding), budget);
  }

  /** Ordinary contexts are engine-owned; persistent browser processes belong to the host. */
  private release(binding: SessionBinding): Promise<void> {
    return this.options.persistent === undefined ? binding.context.close() : binding.browser.close();
  }

  /** Arm without opening a tab. The first page attaches its recorder before navigation. */
  startVideo(signal: AbortSignal): Promise<void> {
    return this.video.arm(this.current().page, signal);
  }

  /** Collects this attempt's video independently of a failed connection. */
  collectVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    return this.finalize(operation, 'video', (signal) => this.video.stop(signal));
  }

  /** Terminal artifact collection needs its own budget, but no successful UI dispatch. */
  private async finalize<T>(operation: EngineCall, label: string, collect: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      return this.state.kind === 'failed' || this.state.kind === 'closed'
        ? await withConnectionBudget(operation, label, (remaining) => raceAbort(() => collect(remaining().signal), remaining().signal, label))
        : await this.run(operation, label, (current) => collect(current.signal));
    } catch (cause) {
      throw translatePwError(cause, label);
    }
  }
}

/**
 * The target of `page`, or undefined once it has closed: a tab that closes
 * while it is looked up logs nothing more, so it needs no identity, and the
 * attempt does not fail for it. A tab still open that cannot be read fails.
 */
async function openTargetIdentity(page: Page): Promise<TargetIdentity | undefined> {
  try {
    return await targetIdentity(page);
  } catch (cause) {
    if (page.isClosed()) {
      return undefined;
    }

    throw cause;
  }
}
