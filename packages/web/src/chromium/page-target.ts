/**
 * One tab (`CdpPage`) in the CDP chromiumEngine: owns its target CDP session,
 * child OOPIF sessions, frame/context registry, navigation lifecycle,
 * isolated worlds, emulation, dialogs, and app log forwarding.
 */

import type { Protocol } from 'devtools-protocol';
import { callAborted, raceAbort, TestError, type EngineEvent, type JsonValue, type ViewportSize } from '@e2e-dev/core/engine';
import { READER_INIT_SCRIPTS, REGISTRY_KEY } from '@e2e-dev/dom';
import { compileEvaluation, decodeEvaluation, pageFunctionSource } from '../evaluation.ts';
import type { WebMedia } from '../media.ts';
import type { NavigationEvent } from '../page-members.ts';
import type { CdpConnection, CdpSession } from './cdp/connection.ts';
import { CdpKeyboard, CdpMouse } from './cdp/input.ts';
import { consoleText, exceptionEvent, levelOf, locationOf } from './console-text.ts';
import { notActionable, stale } from './errors.ts';
import { activeUnder, nodeOp, type NodeOps } from './in-page/node-ops.ts';

/** Isolated world name for engine-internal page operations. */
const WORLD_NAME = '__e2e_chromium__';

/** Network-idle quiet period in milliseconds. */
const NETWORK_IDLE_MS = 500;

const CALL_DECLARATION = 'function (...args) { return this(...args); }';
const NODE_OP_SOURCE = nodeOp.toString();
const ACTIVE_UNDER_SOURCE = activeUnder.toString();

let objectGroupCounter = 0;

/** Allocates a unique CDP objectGroup id so cleanup releases only this call's handles. */
function nextObjectGroup(): string {
  objectGroupCounter += 1;
  return `${WORLD_NAME}_g${objectGroupCounter}`;
}

/** Extracts the human-readable error message from a CDP `ExceptionDetails`. */
export function formatExceptionDetails(details: { readonly text: string; readonly exception?: { readonly description?: string } }): string {
  return details.exception?.description ?? details.text;
}

/** Metadata about one frame (main or child, same-process or OOPIF). */
export interface FrameInfo {
  readonly frameId: string;
  parentId: string | undefined;
  url: string;
  session: CdpSession;
}

/** Minimal dialog shape compatible with `DialogRouter`. */
export interface CdpDialogLike {
  type(): string;
  message(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

/** Configuration applied to every new page and OOPIF session. */
export interface PageSetupConfig {
  readonly viewport: ViewportSize | null;
  readonly deviceScaleFactor: number | undefined;
  readonly userAgent: string | undefined;
  readonly locale: string | undefined;
  readonly timezoneId: string | undefined;
  readonly media: WebMedia;
  readonly offline: boolean;
  readonly bypassServiceWorker: boolean;
  readonly initScripts: readonly string[];
  readonly onDialog: (dialog: CdpDialogLike) => void;
  readonly onSessionAttached: (page: CdpPage, session: CdpSession, isMain: boolean) => Promise<void>;
  readonly onEvent: (page: CdpPage, event: EngineEvent) => void;
  readonly isOwnNavigation: (page: CdpPage) => boolean;
}

type PageLifecycleEvent = 'close' | 'crash' | 'domcontentloaded' | 'load' | 'document' | 'framenavigated';

/** One browser tab driven directly over CDP. */
export class CdpPage {
  readonly keyboard: CdpKeyboard;
  readonly mouse: CdpMouse;
  private address: string;
  private closed = false;
  private mainFrameId = '';
  private documents = 0;
  private domLoaded = false;
  private pageLoaded = false;
  private inFlightRequests = new Set<string>();
  private idleWaiters = new Set<() => void>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly frames = new Map<string, FrameInfo>();
  private readonly defaultContexts = new Map<string, number>();
  private readonly isolatedContexts = new Map<string, Promise<number>>();
  private readonly scriptCache = new Map<string, { readonly contextKey: string; readonly handle: Promise<string> }>();
  private readonly childSessions = new Map<string, CdpSession>();
  private readonly handlers = new Map<PageLifecycleEvent, Set<() => void>>();
  private readonly setupScripts: string[];
  private clockInitScriptSource: string | undefined;
  private readonly clockScriptIds = new Map<CdpSession, string>();
  private currentMedia: WebMedia;
  private currentOffline: boolean;
  private currentViewport: ViewportSize | null;
  private readonly deviceScaleFactor: number | undefined;
  private readonly userAgent: string | undefined;
  private readonly locale: string | undefined;
  private readonly timezoneId: string | undefined;
  private readonly bypassServiceWorker: boolean;
  private readonly onSessionAttached: (page: CdpPage, session: CdpSession, isMain: boolean) => Promise<void>;
  private readonly onEvent: (page: CdpPage, event: EngineEvent) => void;
  private readonly onDialog: (dialog: CdpDialogLike) => void;
  private readonly isOwnNavigation: (page: CdpPage) => boolean;
  private readonly unsubs: (() => void)[] = [];
  private nextNodeId = 1;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  private recording = false;
  private captureDrawCount = 0;

  constructor(
    readonly targetId: string,
    readonly session: CdpSession,
    readonly connection: CdpConnection,
    url: string,
    readonly openerTargetId: string | undefined,
    config: PageSetupConfig,
  ) {
    this.address = url;
    this.currentViewport = config.viewport;
    this.deviceScaleFactor = config.deviceScaleFactor;
    this.userAgent = config.userAgent;
    this.locale = config.locale;
    this.timezoneId = config.timezoneId;
    this.currentMedia = config.media;
    this.currentOffline = config.offline;
    this.bypassServiceWorker = config.bypassServiceWorker;
    this.setupScripts = [...config.initScripts];
    this.onDialog = config.onDialog;
    this.onSessionAttached = config.onSessionAttached;
    this.onEvent = config.onEvent;
    this.isOwnNavigation = config.isOwnNavigation;
    this.keyboard = new CdpKeyboard({ session });
    this.mouse = new CdpMouse({ session }, this.keyboard);
  }

  /** Initializes CDP domains, scripts, emulation, and event listeners on this page. */
  initialize(waitingForDebugger = false): Promise<void> {
    if (this.initialized) return Promise.resolve();
    this.initPromise ??= this.doInitialize(waitingForDebugger).then(() => {
      this.initialized = true;
    });
    return this.initPromise;
  }

  private async doInitialize(waitingForDebugger: boolean): Promise<void> {
    this.attachSessionListeners(this.session, true);
    const setup: Promise<unknown>[] = [
      this.session.send('Page.enable'),
      this.session.send('Runtime.enable'),
      this.session.send('Network.enable'),
      this.session.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => undefined),
      this.session.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'iframe' }],
      }).catch(() => undefined),
    ];
    for (const source of READER_INIT_SCRIPTS) {
      setup.push(this.session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }).catch(() => undefined));
    }
    for (const source of this.setupScripts) {
      setup.push(this.session.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined));
    }
    if (this.currentViewport !== null) {
      setup.push(this.applyViewportToSession(this.session, this.currentViewport));
    }
    if (Object.keys(this.currentMedia).length > 0) {
      setup.push(this.applyMediaToSession(this.session, this.currentMedia));
    }
    if (this.userAgent !== undefined || this.locale !== undefined) {
      setup.push(this.applyUserAgentAndLocale(this.session));
    }
    if (this.timezoneId !== undefined) {
      setup.push(this.session.send('Emulation.setTimezoneOverride', { timezoneId: this.timezoneId }).catch(() => undefined));
    }
    if (this.locale !== undefined) {
      setup.push(this.session.send('Emulation.setLocaleOverride', { locale: this.locale }).catch(() => undefined));
    }
    if (this.currentOffline) {
      setup.push(this.applyOfflineToSession(this.session, true));
    }
    if (this.bypassServiceWorker) {
      setup.push(this.session.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => undefined));
    }
    setup.push(this.onSessionAttached(this, this.session, true));

    // When a target is held by waitForDebuggerOnStart, resume it after queuing setup commands.
    if (waitingForDebugger) {
      void this.session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    }
    await Promise.all(setup);

    // Populate the initial frame tree.
    const { frameTree } = await this.session.send('Page.getFrameTree').catch(() => ({ frameTree: undefined }));
    if (frameTree !== undefined) {
      this.mainFrameId = frameTree.frame.id;
      this.address = frameTree.frame.url || this.address;
      this.recordFrameTree(frameTree, this.session);
    }
  }

  private recordFrameTree(tree: Protocol.Page.FrameTree, session: CdpSession): void {
    this.frames.set(tree.frame.id, {
      frameId: tree.frame.id,
      parentId: tree.frame.parentId,
      url: tree.frame.url,
      session,
    });
    for (const child of tree.childFrames ?? []) {
      this.recordFrameTree(child, session);
    }
  }

  private attachSessionListeners(session: CdpSession, isMain: boolean): void {
    const subs: (() => void)[] = [];

    subs.push(
      session.on('Target.attachedToTarget', ({ sessionId, targetInfo, waitingForDebugger }) => {
        if (targetInfo.type !== 'iframe') {
          if (waitingForDebugger) {
            const other = this.connection.session(sessionId);
            void other.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
          }
          return;
        }
        const childSession = this.connection.session(sessionId);
        this.childSessions.set(sessionId, childSession);
        // Resolve the owning parent frame from the session that emitted attachedToTarget.
        const ownerFrame = [...this.frames.values()].find((f) => f.session === session && (f.parentId === undefined || f.frameId === f.frameId))?.frameId ?? this.mainFrameId;
        this.frames.set(targetInfo.targetId, {
          frameId: targetInfo.targetId,
          parentId: ownerFrame,
          url: targetInfo.url,
          session: childSession,
        });
        void this.initializeChildSession(childSession, targetInfo.targetId, ownerFrame, waitingForDebugger);
      }),
    );

    subs.push(
      session.on('Target.detachedFromTarget', ({ sessionId }) => {
        const child = this.childSessions.get(sessionId);
        if (child === undefined) return;
        this.childSessions.delete(sessionId);
        for (const [fid, info] of this.frames) {
          if (info.session === child) {
            this.frames.delete(fid);
            this.defaultContexts.delete(fid);
            this.isolatedContexts.delete(fid);
          }
        }
      }),
    );

    subs.push(
      session.on('Runtime.executionContextCreated', ({ context }) => {
        const aux = context.auxData as { frameId?: string; isDefault?: boolean } | undefined;
        if (aux?.isDefault === true && typeof aux.frameId === 'string') {
          this.defaultContexts.set(aux.frameId, context.id);
        }
      }),
    );

    subs.push(
      session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
        for (const [fid, cid] of this.defaultContexts) {
          if (cid === executionContextId) this.defaultContexts.delete(fid);
        }
      }),
    );

    subs.push(
      session.on('Runtime.executionContextsCleared', () => {
        for (const [fid, info] of this.frames) {
          if (info.session === session) {
            this.defaultContexts.delete(fid);
            this.isolatedContexts.delete(fid);
          }
        }
        if (isMain) {
          this.scriptCache.clear();
        }
      }),
    );

    subs.push(
      session.on('Page.frameNavigated', ({ frame }) => {
        this.frames.set(frame.id, {
          frameId: frame.id,
          parentId: frame.parentId,
          url: frame.url,
          session,
        });
        this.isolatedContexts.delete(frame.id);
        if (isMain && frame.parentId === undefined) {
          const previousUrl = this.address;
          this.mainFrameId = frame.id;
          this.address = frame.url;
          this.documents += 1;
          this.domLoaded = false;
          this.pageLoaded = false;
          this.scriptCache.clear();
          // Drop stale child frames belonging to the previous document.
          for (const [fid] of this.frames) {
            if (fid !== frame.id) {
              this.frames.delete(fid);
              this.defaultContexts.delete(fid);
              this.isolatedContexts.delete(fid);
            }
          }
          this.emit('document');
          this.emit('framenavigated');
          if (!this.isOwnNavigation(this) && frame.url !== '' && frame.url !== 'about:blank' && frame.url !== previousUrl) {
            this.onEvent(this, { type: 'navigation', line: frame.url });
          }
        }
      }),
    );

    subs.push(
      session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        const existing = this.frames.get(frameId);
        if (existing !== undefined) existing.url = url;
        if (isMain && frameId === this.mainFrameId) {
          const previousUrl = this.address;
          this.address = url;
          this.emit('framenavigated');
          if (!this.isOwnNavigation(this) && url !== previousUrl) {
            this.onEvent(this, { type: 'navigation', line: url });
          }
        }
      }),
    );

    subs.push(
      session.on('Page.frameDetached', ({ frameId }) => {
        this.frames.delete(frameId);
        this.defaultContexts.delete(frameId);
        this.isolatedContexts.delete(frameId);
      }),
    );

    if (isMain) {
      subs.push(
        session.on('Page.domContentEventFired', () => {
          this.domLoaded = true;
          this.emit('domcontentloaded');
        }),
      );
      subs.push(
        session.on('Page.loadEventFired', () => {
          this.domLoaded = true;
          this.pageLoaded = true;
          this.emit('load');
        }),
      );
      subs.push(
        session.on('Page.javascriptDialogOpening', (event) => {
          let handled = false;
          const respond = async (accept: boolean, promptText?: string): Promise<void> => {
            if (handled) return;
            handled = true;
            await session.send('Page.handleJavaScriptDialog', {
              accept,
              ...(promptText === undefined ? {} : { promptText }),
            });
          };
          this.onDialog({
            type: () => event.type,
            message: () => event.message,
            accept: (text) => respond(true, text),
            dismiss: () => respond(false),
          });
        }),
      );
      subs.push(
        session.on('Inspector.targetCrashed', () => {
          this.documents += 1;
          this.scriptCache.clear();
          this.isolatedContexts.clear();
          this.keyboard.reset();
          this.mouse.reset();
          this.emit('crash');
          this.onEvent(this, {
            type: 'pageError',
            error: { name: 'Crash', message: 'Page crashed', stack: '' },
          });
        }),
      );
    }

    // Track in-flight network requests for networkidle and report failed requests to app log.
    const requestUrls = new Map<string, { readonly method: string; readonly url: string }>();
    subs.push(
      session.on('Network.requestWillBeSent', (event) => {
        requestUrls.set(event.requestId, { method: event.request.method, url: event.request.url });
        if (event.type !== 'EventSource' && event.type !== 'WebSocket') {
          this.inFlightRequests.add(event.requestId);
          this.cancelIdleTimer();
        }
      }),
    );
    subs.push(
      session.on('Network.responseReceived', (event) => {
        const { status, statusText, url } = event.response;
        if (status >= 400 && !(status === 404 && isFaviconUrl(url))) {
          const info = requestUrls.get(event.requestId);
          const method = info?.method ?? 'GET';
          this.onEvent(this, {
            type: 'network',
            method,
            url,
            status,
            ...(statusText === '' ? {} : { statusText }),
          });
        }
      }),
    );
    subs.push(
      session.on('Network.loadingFinished', (event) => {
        requestUrls.delete(event.requestId);
        this.finishRequest(event.requestId);
      }),
    );
    subs.push(
      session.on('Network.loadingFailed', (event) => {
        requestUrls.delete(event.requestId);
        this.finishRequest(event.requestId);
      }),
    );

    // Console & uncaught exception events.
    subs.push(
      session.on('Runtime.consoleAPICalled', (event) => {
        const text = consoleText(event.args);
        const location = locationOf(event.stackTrace);
        this.onEvent(this, {
          type: 'console',
          level: levelOf(event.type),
          text,
          ...(location === undefined ? {} : { location }),
        });
      }),
    );
    subs.push(
      session.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
        this.onEvent(this, exceptionEvent(exceptionDetails));
      }),
    );

    this.unsubs.push(...subs);
  }

  private async initializeChildSession(childSession: CdpSession, frameId: string, parentFrameId: string, waitingForDebugger: boolean): Promise<void> {
    this.attachSessionListeners(childSession, false);
    const tasks: Promise<unknown>[] = [
      childSession.send('Page.enable').catch(() => undefined),
      childSession.send('Runtime.enable').catch(() => undefined),
      childSession.send('Network.enable').catch(() => undefined),
      childSession.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'iframe' }],
      }).catch(() => undefined),
    ];
    for (const source of READER_INIT_SCRIPTS) {
      tasks.push(childSession.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }).catch(() => undefined));
    }
    for (const source of this.setupScripts) {
      tasks.push(childSession.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined));
    }
    if (this.clockInitScriptSource !== undefined) {
      tasks.push(
        childSession
          .send('Page.addScriptToEvaluateOnNewDocument', { source: this.clockInitScriptSource })
          .then(({ identifier }) => void this.clockScriptIds.set(childSession, identifier))
          .catch(() => undefined),
      );
    }
    if (Object.keys(this.currentMedia).length > 0) {
      tasks.push(this.applyMediaToSession(childSession, this.currentMedia));
    }
    if (this.userAgent !== undefined || this.locale !== undefined) {
      tasks.push(this.applyUserAgentAndLocale(childSession));
    }
    if (this.timezoneId !== undefined) {
      tasks.push(childSession.send('Emulation.setTimezoneOverride', { timezoneId: this.timezoneId }).catch(() => undefined));
    }
    if (this.locale !== undefined) {
      tasks.push(childSession.send('Emulation.setLocaleOverride', { locale: this.locale }).catch(() => undefined));
    }
    if (this.currentOffline) {
      tasks.push(this.applyOfflineToSession(childSession, true));
    }
    if (this.bypassServiceWorker) {
      tasks.push(childSession.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => undefined));
    }
    tasks.push(this.onSessionAttached(this, childSession, false).catch(() => undefined));
    if (waitingForDebugger) {
      void childSession.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    }
    await Promise.all(tasks);
    const { frameTree } = await childSession.send('Page.getFrameTree').catch(() => ({ frameTree: undefined }));
    if (frameTree !== undefined) {
      this.recordFrameTree(frameTree, childSession);
      const rootInfo = this.frames.get(frameTree.frame.id);
      if (rootInfo !== undefined && rootInfo.parentId === undefined) rootInfo.parentId = parentFrameId;
    } else if (!this.frames.has(frameId)) {
      this.frames.set(frameId, { frameId, parentId: parentFrameId, url: '', session: childSession });
    }
  }

  private finishRequest(requestId: string): void {
    this.inFlightRequests.delete(requestId);
    if (this.inFlightRequests.size === 0 && this.idleWaiters.size > 0) {
      this.scheduleIdleTimer();
    }
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleTimer(): void {
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlightRequests.size === 0) {
        const waiters = [...this.idleWaiters];
        this.idleWaiters.clear();
        for (const resolve of waiters) resolve();
      }
    }, NETWORK_IDLE_MS);
  }

  // --- Accessors & lifecycle ---

  url(): string {
    return this.address;
  }

  mainFrame(): string {
    return this.mainFrameId;
  }

  allFrames(): readonly FrameInfo[] {
    return [...this.frames.values()];
  }

  frameInfo(frameId: string): FrameInfo | undefined {
    return this.frames.get(frameId);
  }

  allSessions(): readonly CdpSession[] {
    return [this.session, ...this.childSessions.values()];
  }

  isClosed(): boolean {
    return this.closed || !this.session.isAttached();
  }

  get generation(): number {
    return this.documents;
  }

  reserveIds(count: number): number {
    const start = this.nextNodeId;
    this.nextNodeId += count;
    return start;
  }

  on(event: PageLifecycleEvent, handler: () => void): () => void {
    let set = this.handlers.get(event);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => void set.delete(handler);
  }

  private emit(event: PageLifecycleEvent): void {
    for (const handler of this.handlers.get(event) ?? []) handler();
  }

  /** Marks this page closed and cleans up listeners. */
  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelIdleTimer();
    this.keyboard.reset();
    this.mouse.reset();
    for (const off of this.unsubs) off();
    this.unsubs.length = 0;
    this.emit('close');
    this.handlers.clear();
  }

  /** Closes the target tab in Chromium. */
  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.connection.root.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      // Target may already be closed.
    }
    this.markClosed();
  }

  async title(): Promise<string> {
    const { result } = await this.session.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    return typeof result.value === 'string' ? result.value : '';
  }

  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  // --- Emulation & init scripts ---

  async setViewport(size: ViewportSize | null): Promise<void> {
    this.currentViewport = size;
    await this.applyViewportToSession(this.session, size);
  }

  private async applyViewportToSession(session: CdpSession, size: ViewportSize | null): Promise<void> {
    if (size === null) {
      await session.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      return;
    }
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: this.deviceScaleFactor ?? 1,
      mobile: false,
    });
  }

  async emulateMedia(media: WebMedia): Promise<void> {
    this.currentMedia = { ...this.currentMedia, ...media };
    await Promise.all(this.allSessions().map((s) => this.applyMediaToSession(s, this.currentMedia)));
  }

  private async applyMediaToSession(session: CdpSession, media: WebMedia): Promise<void> {
    const features: { name: string; value: string }[] = [];
    if (media.colorScheme !== undefined) {
      features.push({ name: 'prefers-color-scheme', value: media.colorScheme === 'no-preference' ? '' : media.colorScheme });
    }
    if (media.reducedMotion !== undefined) {
      features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion === 'no-preference' ? '' : media.reducedMotion });
    }
    if (features.length > 0) {
      await session.send('Emulation.setEmulatedMedia', { features }).catch(() => undefined);
    }
  }

  private async applyUserAgentAndLocale(session: CdpSession): Promise<void> {
    let ua = this.userAgent;
    if (ua === undefined) {
      const info = await this.connection.root.send('Browser.getVersion').catch(() => ({ userAgent: '' }));
      ua = info.userAgent;
    }
    await session.send('Emulation.setUserAgentOverride', {
      userAgent: ua,
      ...(this.locale === undefined ? {} : { acceptLanguage: this.locale }),
    }).catch(() => undefined);
  }

  async setOffline(offline: boolean): Promise<void> {
    this.currentOffline = offline;
    await Promise.all(this.allSessions().map((s) => this.applyOfflineToSession(s, offline)));
  }

  private async applyOfflineToSession(session: CdpSession, offline: boolean): Promise<void> {
    await session.send('Network.emulateNetworkConditions', {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    }).catch(() => undefined);
  }

  async addInitScript(source: string): Promise<void> {
    this.setupScripts.push(source);
    await Promise.all(
      this.allSessions().map((s) => s.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined)),
    );
  }

  /** Replaces the clock init script on all sessions of this page so repeated clock calls never replay O(N^2) times on navigation. */
  async setClockInitScript(source: string): Promise<void> {
    this.clockInitScriptSource = source;
    await Promise.all(
      this.allSessions().map(async (s) => {
        const previousId = this.clockScriptIds.get(s);
        if (previousId !== undefined) {
          this.clockScriptIds.delete(s);
          await s.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: previousId }).catch(() => undefined);
        }
        const added = await s.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined);
        if (added !== undefined) this.clockScriptIds.set(s, added.identifier);
      }),
    );
  }

  // --- Navigation ---

  /** Navigates the page to `url` and waits for the requested `waitUntil` lifecycle event. */
  async navigate(url: string, waitUntil: NavigationEvent, signal: AbortSignal): Promise<void> {
    const beforeDoc = this.documents;
    const sameDocTarget = isSameDocumentHash(this.address, url);
    let settled = false;
    let resolveNav!: () => void;
    let rejectNav!: (err: Error) => void;
    const navDone = new Promise<void>((resolve, reject) => {
      resolveNav = resolve;
      rejectNav = reject;
    });

    const offs: (() => void)[] = [];
    const cleanup = (): void => {
      for (const off of offs) off();
      offs.length = 0;
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveNav();
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectNav(err);
    };

    offs.push(this.on('close', () => fail(new Error('Target page has been closed'))));
    offs.push(this.on('crash', () => fail(new Error('Page crashed'))));

    if (sameDocTarget) {
      offs.push(this.on('framenavigated', finish));
    } else if (waitUntil === 'domcontentloaded') {
      offs.push(this.on('domcontentloaded', () => {
        if (this.documents > beforeDoc) finish();
      }));
    } else if (waitUntil === 'load') {
      offs.push(this.on('load', () => {
        if (this.documents > beforeDoc) finish();
      }));
    } else {
      // networkidle: wait for load first, then 500ms with 0 in-flight requests.
      offs.push(this.on('load', () => {
        if (this.documents > beforeDoc) {
          void this.waitForNetworkIdle(signal).then(finish, (e: unknown) => fail(e instanceof Error ? e : new Error(String(e))));
        }
      }));
    }

    try {
      const response = await raceAbort(this.session.send('Page.navigate', { url }), signal, 'navigation');
      if (response.errorText !== undefined && response.errorText !== '') {
        cleanup();
        throw new Error(`${response.errorText} at ${url}`);
      }
      if (response.loaderId === undefined) {
        // Same-document navigation (e.g. hash change or already at URL).
        cleanup();
        return;
      }
      if (waitUntil === 'domcontentloaded' && this.documents > beforeDoc && this.domLoaded) {
        cleanup();
        return;
      }
      if (waitUntil === 'load' && this.documents > beforeDoc && this.pageLoaded) {
        cleanup();
        return;
      }
      if (waitUntil === 'networkidle' && this.documents > beforeDoc && this.pageLoaded) {
        cleanup();
        await this.waitForNetworkIdle(signal);
        return;
      }
      await raceAbort(navDone, signal, 'navigation');
    } finally {
      cleanup();
    }
  }

  /** Waits until no network requests are in flight for 500ms. */
  async waitForNetworkIdle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw callAborted(signal, 'networkidle');
    let resolveWait!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    this.idleWaiters.add(resolveWait);
    if (this.inFlightRequests.size === 0) this.scheduleIdleTimer();
    try {
      await raceAbort(done, signal, 'networkidle');
    } finally {
      this.idleWaiters.delete(resolveWait);
    }
  }

  /** Best-effort wait for `domcontentloaded` if a navigation is still loading. */
  async waitForDomContentLoaded(signal: AbortSignal): Promise<void> {
    if (this.domLoaded || this.address === '' || this.address === 'about:blank') return;
    const ready = await this.session
      .send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })
      .then((r) => r.result.value === 'interactive' || r.result.value === 'complete')
      .catch(() => false);
    if (ready) {
      this.domLoaded = true;
      return;
    }
    let off: () => void = () => undefined;
    const p = new Promise<void>((resolve) => {
      off = this.on('domcontentloaded', () => {
        off();
        resolve();
      });
    });
    try {
      await raceAbort(p, signal, 'domcontentloaded');
    } finally {
      off();
    }
  }

  /** Reloads the page and waits for the new document's `load` event. */
  async reload(signal: AbortSignal): Promise<void> {
    const before = this.documents;
    let offLoad: () => void = () => undefined;
    let offClose: () => void = () => undefined;
    let offCrash: () => void = () => undefined;
    const loaded = new Promise<void>((resolve, reject) => {
      const done = (): void => {
        if (this.documents > before && this.pageLoaded) resolve();
      };
      offLoad = this.on('load', done);
      offClose = this.on('close', () => reject(new Error('Target page has been closed')));
      offCrash = this.on('crash', () => reject(new Error('Page crashed')));
    });
    try {
      await raceAbort(this.session.send('Page.reload'), signal, 'reload');
      if (!(this.documents > before && this.pageLoaded)) {
        await raceAbort(loaded, signal, 'reload');
      }
    } finally {
      offLoad();
      offClose();
      offCrash();
    }
  }

  /** Navigates back or forward one entry in session history. */
  async traverseHistory(direction: 'back' | 'forward', signal: AbortSignal): Promise<void> {
    const { currentIndex, entries } = await raceAbort(this.session.send('Page.getNavigationHistory'), signal, direction);
    const targetIndex = direction === 'back' ? currentIndex - 1 : currentIndex + 1;
    const entry = entries[targetIndex];
    if (entry === undefined) {
      throw notActionable(`the tab has no page to go ${direction} to`);
    }
    const beforeDoc = this.documents;
    let offWithin: () => void = () => undefined;
    let offLoad: () => void = () => undefined;
    let offClose: () => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      // Resolves for same-document pushState/hash entries as well as cross-document loads.
      offWithin = this.session.on('Page.navigatedWithinDocument', ({ frameId }) => {
        if (frameId === this.mainFrameId) resolve();
      });
      offLoad = this.on('domcontentloaded', () => {
        if (this.documents > beforeDoc) resolve();
      });
      offClose = this.on('close', () => reject(new Error('Target page has been closed')));
    });
    try {
      await raceAbort(this.session.send('Page.navigateToHistoryEntry', { entryId: entry.id }), signal, direction);
      if (!(this.documents > beforeDoc && this.domLoaded)) {
        await raceAbort(done, signal, direction);
      }
    } finally {
      offWithin();
      offLoad();
      offClose();
    }
  }

  // --- Worlds, scripts, evaluation, node operations ---

  /** Resolves the session owning `frameId` (main session for same-process frames, child session for OOPIFs). */
  sessionForFrame(frameId?: string): CdpSession {
    if (frameId === undefined || frameId === '' || frameId === this.mainFrameId) return this.session;
    return this.frames.get(frameId)?.session ?? this.session;
  }

  /** Returns (or creates) the isolated world executionContextId for `frameId`. */
  isolatedWorld(frameId = this.mainFrameId): Promise<number> {
    const targetFrame = frameId === '' ? this.mainFrameId : frameId;
    const existing = this.isolatedContexts.get(targetFrame);
    if (existing !== undefined) return existing;
    const session = this.sessionForFrame(targetFrame);
    const created = (async () => {
      let fid = targetFrame;
      if (fid === '') {
        const { frameTree } = await session.send('Page.getFrameTree');
        fid = frameTree.frame.id;
        this.mainFrameId = fid;
      }
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: fid,
        worldName: WORLD_NAME,
        grantUniveralAccess: false,
      });
      return executionContextId;
    })();
    this.isolatedContexts.set(targetFrame, created);
    created.catch(() => {
      if (this.isolatedContexts.get(targetFrame) === created) this.isolatedContexts.delete(targetFrame);
    });
    return created;
  }

  /** Returns the main-world executionContextId for `frameId`, if known. */
  defaultWorld(frameId = this.mainFrameId): number | undefined {
    const targetFrame = frameId === '' ? this.mainFrameId : frameId;
    return this.defaultContexts.get(targetFrame);
  }

  /** Evaluates a self-contained function in the isolated world of `frameId`. */
  async evaluateIsolated<A extends readonly unknown[], R>(
    fn: (...args: A) => R | Promise<R>,
    args: A,
    frameId = this.mainFrameId,
  ): Promise<R> {
    const session = this.sessionForFrame(frameId);
    const contextId = await this.isolatedWorld(frameId);
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails !== undefined) throw new Error(formatExceptionDetails(exceptionDetails));
    return result.value as R;
  }

  /** Evaluates a JS expression in the main world of `frameId` (returning JSON value). */
  async evaluateMainWorld<T = unknown>(expression: string, frameId = this.mainFrameId): Promise<T> {
    const session = this.sessionForFrame(frameId);
    const contextId = this.defaultWorld(frameId);
    if (frameId !== '' && frameId !== this.mainFrameId && session === this.session && contextId === undefined) {
      throw stale(`frame ${frameId} execution context is not ready yet`);
    }
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression,
      ...(contextId === undefined ? {} : { contextId }),
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails !== undefined) throw new Error(formatExceptionDetails(exceptionDetails));
    return result.value as T;
  }

  /** Evaluates trusted test code (`screen.evaluate`) through the shared error/JSON boundary. */
  async evaluateTestCode(fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> {
    const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
    const compiled = compileEvaluation(source, arg !== undefined);
    const expression = `(${compiled.toString()})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})`;
    const { result, exceptionDetails } = await this.session.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (exceptionDetails !== undefined) {
      throw new TestError('EVALUATE_FAILED', formatExceptionDetails(exceptionDetails));
    }
    return decodeEvaluation(String(result.value)) as JsonValue;
  }

  /** Installs and caches a constant function handle in `(session, contextId)`. */
  private cachedScript(session: CdpSession, source: string, contextId?: number): Promise<string> {
    const contextKey = `${session.id}:${contextId ?? 'default'}`;
    const cacheKey = `${contextKey}:${source.slice(0, 64)}:${source.length}`;
    const cached = this.scriptCache.get(cacheKey);
    if (cached !== undefined && cached.contextKey === contextKey) return cached.handle;
    const handle = session
      .send('Runtime.evaluate', {
        expression: `(${source})`,
        ...(contextId === undefined ? {} : { contextId }),
      })
      .then(({ result, exceptionDetails }) => {
        if (exceptionDetails !== undefined) throw new Error(formatExceptionDetails(exceptionDetails));
        if (result.objectId === undefined) throw new Error('failed to install page helper function');
        return result.objectId;
      });
    this.scriptCache.set(cacheKey, { contextKey, handle });
    handle.catch(() => {
      if (this.scriptCache.get(cacheKey)?.handle === handle) this.scriptCache.delete(cacheKey);
    });
    return handle;
  }

  /** Runs one `NodeOps` method on `backendNodeId` inside `frameId`'s isolated world. */
  async callNodeOp<K extends keyof NodeOps>(
    frameId: string,
    backendNodeId: number,
    name: K,
    ...args: Parameters<NodeOps[K]>
  ): Promise<ReturnType<NodeOps[K]>> {
    const session = this.sessionForFrame(frameId);
    const contextId = await this.isolatedWorld(frameId);
    const objectGroup = nextObjectGroup();
    try {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId: contextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the document`);
      const fnObjectId = await this.cachedScript(session, NODE_OP_SOURCE, contextId);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: fnObjectId,
        functionDeclaration: CALL_DECLARATION,
        objectGroup,
        arguments: [{ objectId: object.objectId }, { value: name }, { value: args }],
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails !== undefined) throw new Error(formatExceptionDetails(exceptionDetails));
      return result.value as ReturnType<NodeOps[K]>;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** Follows a `<label>` to its control's backendNodeId, or returns `backendNodeId` unchanged. */
  async followLabel(frameId: string, backendNodeId: number): Promise<number> {
    const session = this.sessionForFrame(frameId);
    const contextId = await this.isolatedWorld(frameId);
    const objectGroup = nextObjectGroup();
    try {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId: contextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the document`);
      const fnObjectId = await this.cachedScript(session, NODE_OP_SOURCE, contextId);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: fnObjectId,
        functionDeclaration: CALL_DECLARATION,
        objectGroup,
        arguments: [{ objectId: object.objectId }, { value: 'followLabel' satisfies keyof NodeOps }, { value: [] }],
      });
      if (exceptionDetails !== undefined) throw new Error(formatExceptionDetails(exceptionDetails));
      if (result.objectId === undefined) return backendNodeId;
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** Resolves a reader-stamped registry id in `frameId` to its CDP `backendNodeId`. */
  async backendNodeOf(frameId: string, registryId: string): Promise<number> {
    const session = this.sessionForFrame(frameId);
    const contextId = this.defaultWorld(frameId);
    const objectGroup = nextObjectGroup();
    try {
      const { result } = await session.send('Runtime.evaluate', {
        expression: `globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(registryId)})?.deref()`,
        ...(contextId === undefined ? {} : { contextId }),
        objectGroup,
      });
      if (result.objectId === undefined) throw stale(`node ${registryId} is no longer in the document`);
      const { node } = await session.send('DOM.describeNode', { objectId: result.objectId });
      return node.backendNodeId;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** Checks whether any frame of this page currently holds editable keyboard focus (piercing closed shadow roots via CDP). */
  async hasEditableFocus(): Promise<boolean> {
    const frames = this.frames.size > 0 ? [...this.frames.keys()] : [this.mainFrameId];
    const checks = await Promise.all(frames.map((fid) => this.frameFocusedTakesText(fid).catch(() => false)));
    return checks.some(Boolean);
  }

  private async frameFocusedTakesText(frameId: string): Promise<boolean> {
    const session = this.sessionForFrame(frameId);
    const contextId = await this.isolatedWorld(frameId);
    const objectGroup = nextObjectGroup();
    try {
      const focusedUnder = async (objectId: string): Promise<string | undefined> =>
        (
          await session.send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: ACTIVE_UNDER_SOURCE,
            arguments: [{ objectId }],
            objectGroup,
          })
        ).result.objectId;
      const { result: doc } = await session.send('Runtime.evaluate', { expression: 'document', contextId, objectGroup });
      const first = doc.objectId === undefined ? undefined : await focusedUnder(doc.objectId);
      if (first === undefined) return false;
      let active = first;
      for (;;) {
        const { node } = await session.send('DOM.describeNode', { objectId: active, depth: 1, pierce: true });
        const closed = node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (closed === undefined) break;
        const { object: root } = await session.send('DOM.resolveNode', {
          backendNodeId: closed.backendNodeId,
          executionContextId: contextId,
          objectGroup,
        });
        const inner = root.objectId === undefined ? undefined : await focusedUnder(root.objectId);
        if (inner === undefined) break;
        active = inner;
      }
      const fnObjectId = await this.cachedScript(session, NODE_OP_SOURCE, contextId);
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: fnObjectId,
        functionDeclaration: CALL_DECLARATION,
        objectGroup,
        arguments: [{ objectId: active }, { value: 'takesText' satisfies keyof NodeOps }, { value: [] }],
        returnByValue: true,
      });
      return result.value === true;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** Computes the top-level viewport offset (in CSS pixels) of a child frame by walking enclosing iframes. */
  async frameViewportOffset(frameId: string): Promise<{ readonly x: number; readonly y: number }> {
    if (frameId === '' || frameId === this.mainFrameId) return { x: 0, y: 0 };
    let totalX = 0;
    let totalY = 0;
    let currentId: string | undefined = frameId;
    const seen = new Set<string>();
    while (currentId !== undefined && currentId !== this.mainFrameId && !seen.has(currentId)) {
      seen.add(currentId);
      const info = this.frames.get(currentId);
      const parentId: string = info?.parentId ?? this.mainFrameId;
      const parentSession = this.sessionForFrame(parentId);
      try {
        const owner = await parentSession.send('DOM.getFrameOwner', { frameId: currentId });
        const offset = await this.elementContentOrigin(parentSession, parentId, owner.backendNodeId);
        totalX += offset.x;
        totalY += offset.y;
      } catch {
        break;
      }
      currentId = parentId;
    }
    return { x: totalX, y: totalY };
  }

  private async elementContentOrigin(
    session: CdpSession,
    frameId: string,
    backendNodeId: number,
  ): Promise<{ readonly x: number; readonly y: number }> {
    const contextId = await this.isolatedWorld(frameId);
    const objectGroup = nextObjectGroup();
    try {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId: contextId, objectGroup });
      if (object.objectId === undefined) return { x: 0, y: 0 };
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          const r = this.getBoundingClientRect();
          const s = getComputedStyle(this);
          return {
            x: r.left + (parseFloat(s.borderLeftWidth) || 0) + (parseFloat(s.paddingLeft) || 0),
            y: r.top + (parseFloat(s.borderTopWidth) || 0) + (parseFloat(s.paddingTop) || 0),
          };
        }`,
        returnByValue: true,
      });
      const val = result.value as { x: number; y: number } | undefined;
      return val ?? { x: 0, y: 0 };
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** Keeps headless compositor ticking during screenshots if video is not recording. */
  setRecording(active: boolean): void {
    this.recording = active;
    if (this.captureDrawCount > 0) this.toggleDummyScreencast(!active);
  }

  async captured<T>(work: () => Promise<T>): Promise<T> {
    this.captureDrawCount += 1;
    if (!this.recording && this.captureDrawCount === 1) this.toggleDummyScreencast(true);
    try {
      return await work();
    } finally {
      this.captureDrawCount -= 1;
      if (!this.recording && this.captureDrawCount === 0) this.toggleDummyScreencast(false);
    }
  }

  private toggleDummyScreencast(active: boolean): void {
    const cmd = active
      ? this.session.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 2 ** 31 - 1 })
      : this.session.send('Page.stopScreencast');
    void cmd.catch(() => undefined);
  }

  /** Refreshes the frame tree from Chromium so newly added frames are indexed and detached ones removed. */
  async refreshFrames(): Promise<void> {
    const sessions = this.allSessions();
    const liveIds = new Set<string>();
    const collect = (tree: Protocol.Page.FrameTree, session: CdpSession): void => {
      liveIds.add(tree.frame.id);
      this.frames.set(tree.frame.id, {
        frameId: tree.frame.id,
        parentId: tree.frame.parentId ?? this.frames.get(tree.frame.id)?.parentId,
        url: tree.frame.url,
        session,
      });
      for (const child of tree.childFrames ?? []) collect(child, session);
    };
    await Promise.all(
      sessions.map(async (s) => {
        const { frameTree } = await s.send('Page.getFrameTree').catch(() => ({ frameTree: undefined }));
        if (frameTree !== undefined) collect(frameTree, s);
      }),
    );
    if (liveIds.size > 0) {
      for (const fid of Array.from(this.frames.keys())) {
        if (!liveIds.has(fid)) {
          this.frames.delete(fid);
          this.defaultContexts.delete(fid);
          this.isolatedContexts.delete(fid);
        }
      }
    }
  }

  /** Returns the current viewport CSS dimensions. */
  async viewport(): Promise<{ readonly width: number; readonly height: number }> {
    if (this.currentViewport !== null) return this.currentViewport;
    const { cssVisualViewport } = await this.session.send('Page.getLayoutMetrics');
    return { width: Math.round(cssVisualViewport.clientWidth), height: Math.round(cssVisualViewport.clientHeight) };
  }

  /** Returns the child frameId for an iframe element's `backendNodeId` inside `parentFrameId`. */
  async contentFrameId(parentFrameId: string, backendNodeId: number): Promise<string | undefined> {
    const session = this.sessionForFrame(parentFrameId);
    try {
      const { node } = await session.send('DOM.describeNode', { backendNodeId, depth: 0 });
      return node.frameId;
    } catch {
      return undefined;
    }
  }
}

function isFaviconUrl(url: string): boolean {
  try {
    return new URL(url).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

/** True when `from` and `to` differ only in their URL fragment (same-document hash navigation). */
function isSameDocumentHash(from: string, to: string): boolean {
  if (from === '' || to === '') return false;
  try {
    const a = new URL(from);
    const b = new URL(to);
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search && a.hash !== b.hash;
  } catch {
    return false;
  }
}
