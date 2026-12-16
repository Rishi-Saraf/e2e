/**
 * `ChromiumSurface`: one open `EngineSessionHandle<WebExtension>` driven over
 * pure CDP, implementing the full `web()` engine contract and `WebExtension`.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppOpenOptions, JsonValue } from '@e2e-dev/core';
import {
  callAborted,
  customLocator,
  Deadline,
  EngineError,
  FIRST_SCREEN,
  keyLabel,
  LOCATOR_ACTION_KINDS,
  OperationQueue,
  POINTER_ACTION_KINDS,
  raceAbort,
  rejectUnknownOptions,
  scopeScreen,
  TestError,
  timeoutOption,
  validateJsonValue,
  type EngineActions,
  type EngineArtifacts,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineKeyboard,
  type EngineLaunchOptions,
  type EngineNavigateOptions,
  type EngineObserveOptions,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineScreens,
  type EngineScreenshotOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineStepFactory,
  type EngineStorage,
  type EngineTypeOptions,
  type Locator,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type ScreenScope,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { unreachableReason, urlPattern } from '@e2e-dev/dom';
import type { BrowserMembers, Cookie, CookieFilter, PageResponse, RouteMatcher, WebMetadata, WebRequest, WebRoute } from '../browser.ts';
import {
  clockInstallLabel,
  clockTicks,
  clockTicksLabel,
  clockTime,
  clockTimeLabel,
  pausedInThePast,
  translateClockError,
  type ClockCall,
} from '../clock.ts';
import { cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from '../cookies.ts';
import { DialogRouter, type DialogHandler } from '../dialogs.ts';
import type { FrameScreen, WebExtension, WebKeyboard, WebMouse, WebScreenMembers, WebTypeOptions } from '../fixtures.ts';
import { initScriptLabel, testInitScriptSource } from '../init-scripts.ts';
import { frameNode, selectorNode } from '../locators.ts';
import { MEDIA_KEYS, mediaLabel, mediaProblem, type WebMedia } from '../media.ts';
import { obj } from '../objects.ts';
import { withConnectionBudget, withOperationDeadline, type OperationBound } from '../operation-budget.ts';
import { contextSettings, type WebLaunchOptions } from '../options.ts';
import { navigationEvent, urlResolver } from '../page-members.ts';
import { grantedPermissions } from '../permissions.ts';
import { patternLabel } from '../route-pattern.ts';
import { ROOT_NODE_ID } from '../observation.ts';
import { BackgroundHandlers, isClassified, message } from '../support.ts';
import {
  performLocatorAction,
  performPointerAction,
  pressContractKey,
  scrollViewportToEdge,
  swipeViewport,
  typeFocusedText,
  typePacedText,
} from './actions.ts';
import { ChromiumBrowserConnection } from './browser-process.ts';
import { captureArtifactScreenshot } from './capture.ts';
import { CdpContextSession, type CdpTab } from './context-session.ts';
import { stale, translateCdpError, translateInputError, translateReadError } from './errors.ts';
import { PredicateFailure } from './network.ts';
import type { CdpPage } from './page-target.ts';
import { locateInPage, observePage } from './read.ts';
import { captureStorageEnvelope, clearCdpCookies, getCdpCookies, parseStorageEnvelope, setCdpCookies } from './storage.ts';
import { createCdpWebMcp } from './webmcp.ts';
import type { ChromiumWorker } from './worker.ts';

const OPEN_CLEANUP_MS = 30_000;

const CHROMIUM_ACTIONS: EngineActions = {
  kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'],
  modifiers: true,
};

const CHROMIUM_POINTER_ACTIONS: EnginePointerActions = {
  kinds: POINTER_ACTION_KINDS,
};

interface NavigationWatch {
  page?: CdpPage;
  abortedUrl?: string;
}

/** One open handle of the CDP chromiumEngine. */
export class ChromiumSurface implements EngineSessionHandle<WebExtension> {
  readonly actions = CHROMIUM_ACTIONS;
  readonly pointerActions = CHROMIUM_POINTER_ACTIONS;
  readonly domClasses = true;
  readonly logs = true;
  readonly errors = true;
  readonly keyboard: EngineKeyboard = {
    type: (options, call) => this.typeText(options, call),
    press: (options, call) => this.pressKey(options, call),
  };
  readonly screens: Required<EngineScreens>;
  readonly storage: EngineStorage;
  readonly artifacts: EngineArtifacts;
  readonly handlers: BackgroundHandlers;
  readonly dialogs: DialogRouter;
  readonly testIdAttribute: string;
  readonly emit: (event: EngineEvent) => void;

  private session: CdpContextSession | undefined;
  private dedicated: ChromiumBrowserConnection | undefined;
  private disposed = false;
  private readonly lifecycle = new OperationQueue();
  private readonly navigations = new Set<NavigationWatch>();
  private readonly resolveUrl: (url: string) => string;

  private constructor(
    readonly worker: ChromiumWorker,
    options: EngineLaunchOptions<WebLaunchOptions>,
    readonly dir: string,
  ) {
    this.testIdAttribute = worker.settings.testIdAttribute;
    this.resolveUrl = urlResolver(worker.app);
    this.handlers = new BackgroundHandlers((error) => this.emit({ type: 'error', error }));
    this.dialogs = new DialogRouter(this.handlers);
    const onEvent = options.onEvent;
    this.emit = (event) => {
      try {
        onEvent?.(event);
      } catch {
        // Ignore throwing listeners.
      }
    };
    this.screens = this.buildScreens();
    this.storage = this.buildStorage();
    this.artifacts = {
      screenshot: (screenshotOptions, call) => this.takeScreenshot(screenshotOptions, call),
      startVideo: (call) => this.guard(call, 'video', () => this.requireSession().video.arm(this.requireSession().shownTab()?.page ?? null)),
      stopVideo: (call) => this.guard(call, 'video', () => this.requireSession().video.stop()),
    };
  }

  /** Opens one isolated CDP handle on `worker`. */
  static async open(worker: ChromiumWorker, options: EngineLaunchOptions<WebLaunchOptions>): Promise<ChromiumSurface> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'e2e-chromium-handle-'));
    const handle = new ChromiumSurface(worker, options, dir);
    try {
      await handle.start(options);
    } catch (cause) {
      await handle.dispose({ signal: AbortSignal.timeout(OPEN_CLEANUP_MS) }).catch(() => undefined);
      throw cause;
    }
    return handle;
  }

  private async start(options: EngineLaunchOptions<WebLaunchOptions>): Promise<void> {
    const { worker } = this;
    const settings = contextSettings(worker.settings, options.overrides);
    if (settings.dedicatedProcess) this.dedicated = new ChromiumBrowserConnection();
    const permissions = worker.app.declared['permissions'];
    const granted = grantedPermissions('chromium', permissions);

    const session = new CdpContextSession({
      videoDir: this.dir,
      viewport: settings.viewport,
      deviceScaleFactor: settings.deviceScaleFactor,
      screencast: settings.screencast,
      userAgent: settings.userAgent,
      locale: settings.locale,
      timezoneId: settings.timezoneId,
      media: settings.media,
      headers: settings.headers,
      credentialScope: worker.credentialScope,
      basicAuth: options.basicAuth,
      grantedPermissions: granted,
      permissionsAll: permissions === 'all',
      initScripts: worker.configuredInitScripts(),
      dialogs: this.dialogs,
      handlers: this.handlers,
      resolveUrl: this.resolveUrl,
      projectPath: (file) => path.resolve(worker.projectRoot, file),
      emit: this.emit,
      isOwnNavigation: (page) => this.isNavigating(page),
      onRouteAbort: (page, _frameId, url) => {
        for (const watch of this.navigations) {
          if (watch.page === page) watch.abortedUrl ??= url;
        }
      },
      acquireBrowser: (signal) => worker.acquireBrowser(signal, this.dedicated),
    });
    this.session = session;
    await session.start(options.signal);
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const session = this.session;
    this.session = undefined;
    try {
      if (session !== undefined) {
        await raceAbort(session.close(), options.signal, 'closing browser context').catch(() => undefined);
      }
    } finally {
      try {
        if (this.dedicated !== undefined) {
          await raceAbort(this.dedicated.dispose(), options.signal, 'closing dedicated browser').catch(() => undefined);
        }
      } finally {
        this.worker.forget(this);
        await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  flush(call: EngineCall): Promise<void> {
    return this.handlers.flush(call);
  }

  async info(_call: EngineCall): Promise<Readonly<Record<string, string>>> {
    const version = this.session?.requireBrowser().version ?? 'unknown';
    const page = this.session?.shownTab()?.page;
    const ua =
      page === undefined || page.isClosed()
        ? undefined
        : await page.evaluateMainWorld<string>('navigator.userAgent').catch(() => undefined);
    return {
      browser: `chromium ${version}`,
      ...(ua === undefined ? {} : { userAgent: ua }),
    };
  }

  // --- Core handle methods ---

  observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    return this.guard(
      operation,
      'observe',
      async (current) => {
        const session = this.requireSession();
        const tab = session.resolveTab(current.screenId);
        const snapshot = await observePage(
          tab.page,
          tab.refs,
          { testIdAttribute: this.testIdAttribute, site: this.worker.app.site },
          current,
          options,
        );
        const open = session.openTabs();
        const active = open.indexOf(tab);
        return open.length >= 2 && active >= 0 ? { ...snapshot, screens: { count: open.length, active } } : snapshot;
      },
      translateReadError,
    );
  }

  locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    return this.guard(
      operation,
      'locate',
      (current) => {
        const tab = this.requireSession().resolveTab(current.screenId);
        return locateInPage(tab.page, tab.refs, expression, {
          testIdAttribute: this.testIdAttribute,
          site: this.worker.app.site,
        });
      },
      translateReadError,
    );
  }

  measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    return this.guard(
      operation,
      'measure viewport intersection',
      async (current) => {
        const tab = this.requireSession().resolveTab(current.screenId);
        const entry = tab.refs.get(ref.id);
        if (entry === undefined || entry.generation !== tab.page.generation) {
          throw stale(`node reference ${ref.id} is stale`);
        }
        const backendNodeId = await tab.page.backendNodeOf(entry.frameId, entry.registryId);
        const measured = await tab.page.callNodeOp(entry.frameId, backendNodeId, 'viewportIntersection');
        if (measured === 'detached') throw stale('node is detached; locate it again');
        if (measured === 'unsupported') {
          throw new EngineError('UNSUPPORTED_CAPABILITY', 'the browser has no IntersectionObserver', { retryable: false });
        }
        return measured;
      },
      translateReadError,
    );
  }

  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    return this.guard(operation, action.kind, async (current) => {
      const tab = this.requireSession().resolveTab(current.screenId);
      if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) {
        await swipeViewport(tab.page, action.direction, action.momentum ?? 'none');
        return;
      }
      if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) {
        await scrollViewportToEdge(tab.page, action.edge, current);
        return;
      }
      await performLocatorAction(tab.page, tab.refs, ref, action, current, this.worker.projectRoot);
    });
  }

  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    return this.guard(
      operation,
      `${action.kind} at point`,
      (current) => {
        const tab = this.requireSession().resolveTab(current.screenId);
        return performPointerAction(tab.page, point, action, current);
      },
      translateInputError,
    );
  }

  navigate(options: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const run = (current: EngineCall) => this.navigateTab(options, current);
    return operation.screenId === undefined || operation.screenId === FIRST_SCREEN
      ? this.mutate(operation, 'navigation', run)
      : run(operation);
  }

  private async navigateTab({ url, options }: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const waitUntil = navigationEvent(options);
    const resolved = this.resolveUrl(url);
    await this.guard(operation, 'navigation', (current) =>
      this.navigating(current, (page) => page.navigate(resolved, waitUntil, current.signal), true),
    );
  }

  back(operation: EngineCall): Promise<void> {
    return this.guard(operation, 'navigation', (current) =>
      this.navigating(current, (page) => page.traverseHistory('back', current.signal), false),
    );
  }

  resize(size: ViewportSize, operation: EngineCall): Promise<void> {
    return this.guard(operation, 'resize', async () => {
      await this.requireSession().setViewport(size);
    });
  }

  openApp(options: AppOpenOptions | undefined, call: EngineCall): Promise<void> {
    return this.mutate(call, 'app.open', async (current) => {
      rejectUnknownOptions('app.open', options, ['restart']);
      const session = this.requireSession();
      const first = session.openTabs().find((tab) => session.isFirst(tab));
      if (!options?.restart && first !== undefined && !first.needsNavigation) {
        if (first !== session.shownTab()) await this.guard(current, 'tab', () => session.showTab(first));
        return;
      }
      const url = this.worker.app.base?.href ?? this.resolveUrl('');
      const deadline = new Deadline(current.timeoutMs);
      if (options?.restart) await this.guard(current, 'close', () => session.closeAllTabs(), translateCdpError, 'mutation');
      else if (first?.needsNavigation) await this.guard(current, 'tab', () => session.closeTab(first));
      await this.navigateTab({ url }, { ...current, screenId: FIRST_SCREEN, timeoutMs: deadline.remaining() });
    });
  }

  closeApp(operation: EngineCall): Promise<void> {
    return this.mutate(operation, 'close', (current) =>
      this.guard(current, 'close', () => this.requireSession().closeAllTabs(), translateCdpError, 'mutation'),
    );
  }

  reset(operation: EngineCall): Promise<void> {
    return this.mutate(operation, 'state reset', (current) =>
      this.guard(current, 'state replacement', () => this.requireSession().replaceContext(undefined), translateCdpError, 'mutation'),
    );
  }

  // --- WebExtension (`context`, `metadata`, `app`, `screen`, `keyboard`) ---

  extend(step: EngineStepFactory): WebExtension {
    const resolveUrl = this.resolveUrl;
    const baseHref = (): string => resolveUrl('');

    const clockStep = <Args extends unknown[]>(
      method: ClockCall['method'],
      label: ((...args: Args) => string) | undefined,
      build: (...args: Args) => ClockCall,
    ) => {
      const name = `context.clock.${method}`;
      return step<Args, void>({ name, ...(label === undefined ? {} : { label }) }, (call, ...args) => {
        const clockCall = build(...args);
        return this.guard(
          call,
          name,
          async () => {
            const session = this.requireSession();
            if (clockCall.method === 'pauseAt') {
              const now = await session.readClockNow();
              if (now !== undefined && clockCall.ms < now) throw pausedInThePast(name);
            }
            await session.applyClock(clockCall);
          },
          (cause) => translateClockError(cause, name, clockCall.method),
        );
      });
    };

    const resize = step<[size: ViewportSize], void>(
      { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: this.worker.settings.deviceScaleFactor ?? 1 }) },
      (call, size) => this.guard(call, 'setViewport', () => this.requireSession().setViewport(size)),
    );

    const contextMembers: BrowserMembers = {
      addInitScript: step({ name: 'context.addInitScript', label: (script) => initScriptLabel(script) }, async (call, script: unknown, ...rest: unknown[]) => {
        const source = await testInitScriptSource(script, rest.length === 0 ? undefined : { arg: rest[0] }, (file) =>
          path.resolve(this.worker.projectRoot, file),
        );
        await this.guard(call, 'addInitScript', () => this.requireSession().addInitScript(source));
      }) as BrowserMembers['addInitScript'],
      route: step<[pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>], void>(
        { name: 'context.route', label: (pattern) => patternLabel(pattern) },
        (call, pattern, handler) => this.guard(call, 'route', (current) => this.requireSession().network.addRoute(pattern, handler, current)),
      ),
      unroute: step({ name: 'context.unroute', label: (pattern) => patternLabel(pattern) }, (call, pattern: string | RegExp | RouteMatcher) =>
        this.guard(call, 'unroute', () => this.requireSession().network.removeRoute(pattern)),
      ),
      unrouteAll: step({ name: 'context.unrouteAll' }, (call) =>
        this.guard(call, 'unrouteAll', () => this.requireSession().network.removeAllRoutes()),
      ),
      waitForResponse: step<
        [pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>), options?: { timeout?: number }],
        PageResponse
      >(
        { name: 'context.waitForResponse', label: (pattern) => patternLabel(pattern), timeout: (_p, options) => timeoutOption(options) },
        (call, pattern, options) => {
          rejectUnknownOptions('context.waitForResponse', options, ['timeout']);
          return this.guard(call, 'waitForResponse', (current) => this.requireSession().network.waitForResponse(pattern, current), translateWaitError);
        },
      ),
      waitForRequest: step<
        [pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>), options?: { timeout?: number }],
        WebRequest
      >(
        { name: 'context.waitForRequest', label: (pattern) => patternLabel(pattern), timeout: (_p, options) => timeoutOption(options) },
        (call, pattern, options) => {
          rejectUnknownOptions('context.waitForRequest', options, ['timeout']);
          return this.guard(call, 'waitForRequest', (current) => this.requireSession().network.waitForRequest(pattern, current), translateWaitError);
        },
      ),
      cookies: step({ name: 'context.cookies', label: cookieUrlsLabel }, (call, urls?: string | readonly string[]) => {
        const targets = resolveCookieUrls(urls, resolveUrl);
        return this.guard(call, 'cookies', () => {
          const session = this.requireSession();
          return getCdpCookies(session.requireBrowser().connection, session.requireContextId(), targets);
        });
      }),
      setCookies: step({ name: 'context.setCookies' }, (call, cookies: readonly Cookie[]) => {
        validateCookies(cookies);
        const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
        const params = cookies.map((cookie) => {
          const target = resolveCookieUrl(
            cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url,
            resolveUrl,
          );
          return {
            name: cookie.name,
            value: cookie.value,
            ...(cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : { url: target }),
            ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
            ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
            ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
            ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
          };
        });
        return this.guard(call, 'setCookies', () => {
          const session = this.requireSession();
          return setCdpCookies(session.requireBrowser().connection, session.requireContextId(), params);
        });
      }),
      clearCookies: step({ name: 'context.clearCookies' }, (call, options?: CookieFilter) => {
        rejectUnknownOptions('context.clearCookies', options, ['name', 'domain', 'path']);
        for (const field of ['name', 'domain', 'path'] as const) {
          const value = options?.[field];
          if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) {
            throw new TestError('INVALID_ARGUMENT', `context.clearCookies ${field} must be a string or RegExp`);
          }
        }
        return this.guard(call, 'clearCookies', () => {
          const session = this.requireSession();
          return clearCdpCookies(session.requireBrowser().connection, session.requireContextId(), options);
        });
      }),
      setViewport: (size) => resize(typeof size === 'object' && size !== null ? { width: size.width, height: size.height } : size),
      emulateMedia: step({ name: 'context.emulateMedia', label: (media) => mediaLabel(media) }, async (call, media: WebMedia) => {
        if (typeof media !== 'object' || media === null) {
          throw new TestError('INVALID_ARGUMENT', 'context.emulateMedia takes { colorScheme?, reducedMotion? }');
        }
        rejectUnknownOptions('context.emulateMedia', media, MEDIA_KEYS);
        for (const key of MEDIA_KEYS) {
          const problem = mediaProblem((name) => `context.emulateMedia({ ${name} })`, key, media[key]);
          if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', problem);
        }
        const requested = obj({ colorScheme: media.colorScheme, reducedMotion: media.reducedMotion });
        await this.guard(call, 'emulateMedia', () => this.requireSession().emulateMedia(requested));
      }),
      setNetwork: step({ name: 'context.setNetwork', label: (state) => String(state) }, async (call, state: 'online' | 'offline') => {
        if (state !== 'online' && state !== 'offline') {
          throw new TestError('INVALID_ARGUMENT', `context.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`);
        }
        await this.guard(call, 'setNetwork', () => this.requireSession().setOffline(state === 'offline'));
      }),
      onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
        const unsubscribe = this.dialogs.add(handler);
        return async () => unsubscribe();
      }),
      waitForDownload: step(
        { name: 'context.waitForDownload', timeout: (_trigger, options) => timeoutOption(options) },
        async (call, trigger: () => Promise<void>) => {
          const [file] = await this.guard(
            call,
            'download',
            (current) => this.requireSession().requireDownloads().collect(current, trigger, 1, 'context.waitForDownload'),
            undefined,
            'test-code',
          );
          return file!;
        },
      ),
      waitForDownloads: step(
        { name: 'context.waitForDownloads', timeout: (_trigger, options) => timeoutOption(options) },
        (call, trigger: () => Promise<void>, options: { count: number; timeout?: number }) => {
          rejectUnknownOptions('context.waitForDownloads', options, ['count', 'timeout']);
          const count = options?.count;
          if (!Number.isSafeInteger(count) || count < 1) {
            throw new TestError('INVALID_ARGUMENT', 'waitForDownloads: count must be a positive safe integer');
          }
          return this.guard(
            call,
            'download',
            (current) => this.requireSession().requireDownloads().collect(current, trigger, count, 'context.waitForDownloads'),
            undefined,
            'test-code',
          );
        },
      ),
      clock: {
        install: clockStep('install', (value) => clockInstallLabel(value), (options?: { time?: number | string | Date }) => {
          rejectUnknownOptions('context.clock.install', options, ['time']);
          const time = options?.time;
          return { method: 'install', ms: time === undefined ? Date.now() : clockTime('context.clock.install', time) };
        }),
        fastForward: clockStep('fastForward', (value) => clockTicksLabel(value), (ticks: number | string) => ({
          method: 'fastForward',
          ms: clockTicks('context.clock.fastForward', ticks),
        })),
        runFor: clockStep('runFor', (value) => clockTicksLabel(value), (ticks: number | string) => ({
          method: 'runFor',
          ms: clockTicks('context.clock.runFor', ticks),
        })),
        pauseAt: clockStep('pauseAt', (value) => clockTimeLabel(value), (time: number | string | Date) => ({
          method: 'pauseAt',
          ms: clockTime('context.clock.pauseAt', time),
        })),
        resume: clockStep('resume', undefined, () => ({ method: 'resume' })),
        setFixedTime: clockStep('setFixedTime', (value) => clockTimeLabel(value), (time: number | string | Date) => ({
          method: 'setFixedTime',
          ms: clockTime('context.clock.setFixedTime', time),
        })),
        setSystemTime: clockStep('setSystemTime', (value) => clockTimeLabel(value), (time: number | string | Date) => ({
          method: 'setSystemTime',
          ms: clockTime('context.clock.setSystemTime', time),
        })),
      },
    };

    const metadata: WebMetadata = {
      browser: 'chromium',
      get version() {
        return sessionRef()?.requireBrowser().version ?? 'unknown';
      },
    };
    const sessionRef = () => this.session;

    return {
      context: contextMembers,
      metadata,
      app: {
        get baseUrl() {
          return resolveUrl('').replace(/\/$/, '');
        },
      },
      screen: (screen: ScreenScope, screenStep): Omit<WebScreenMembers, 'url' | 'keyboard'> =>
        this.buildScreenMembers(screen, screenStep, resolveUrl),
      keyboard: (_core, kbStep) => this.buildTabKeyboard(kbStep),
    };
  }

  // --- Internal builders ---

  private buildScreens(): Required<EngineScreens> {
    return {
      list: (call) =>
        this.guard(call, 'screens', async () => {
          const session = this.requireSession();
          const open = session.openTabs();
          const shown = session.shownTab();
          const primary = open.find((t) => session.isFirst(t));
          const screens = await Promise.all(
            open.map(async (tab) => ({
              id: tab.id,
              title: await tab.page.title().catch(() => ''),
              url: tab.page.url(),
              focused: tab === shown,
            })),
          );
          return { screens, ...(primary === undefined ? {} : { primaryId: primary.id }) };
        }),
      focus: ({ id }, call) =>
        this.guard(call, 'focus tab', async () => {
          const session = this.requireSession();
          const tab = session.resolveTab(id);
          await session.showTab(tab);
        }),
      close: ({ id }, call) =>
        this.guard(call, 'close tab', async () => {
          const session = this.requireSession();
          const tab = session.resolveTab(id);
          await session.closeTab(tab);
        }),
      open: (call) =>
        this.guard(call, 'open tab', async () => {
          const tab = await this.requireSession().openBackgroundTab();
          return { id: tab.id, title: '', url: tab.page.url(), focused: false };
        }),
      url: (call) =>
        this.guard(call, 'url', async () => this.requireSession().resolveTab(call.screenId).page.url()),
      title: (call) =>
        this.guard(call, 'title', async () => this.requireSession().resolveTab(call.screenId).page.title(), translateReadError),
    };
  }

  private buildStorage(): EngineStorage {
    return {
      get: (call) =>
        this.guard(call, 'storage read', async () => {
          const session = this.requireSession();
          const data = await captureStorageEnvelope(
            session.requireBrowser().connection,
            session.requireContextId(),
            session.openTabs().map((t) => t.page),
          );
          return { data };
        }),
      set: (storage, call) =>
        this.mutate(call, 'storage write', async (current) => {
          const state = parseStorageEnvelope(await storage.data.text());
          await this.guard(current, 'state replacement', () => this.requireSession().replaceContext(state), translateCdpError, 'mutation');
        }),
    };
  }

  private buildScreenMembers(
    screen: ScreenScope,
    step: EngineStepFactory,
    resolveUrl: (url: string) => string,
  ): Omit<WebScreenMembers, 'url' | 'keyboard'> {
    const evaluate = step(
      { name: 'screen.evaluate' },
      async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
        validateJsonValue(arg, 'evaluate argument');
        return this.guard(call, 'evaluate', (current) => {
          const tab = this.requireSession().resolveTab(current.screenId);
          return tab.page.evaluateTestCode(fn, arg);
        });
      },
    ) as WebScreenMembers['evaluate'];

    const reload = step<[options?: { timeout?: number }], void>(
      { name: 'screen.reload', timeout: (options) => timeoutOption(options) ?? 'navigation' },
      async (call, options) => {
        rejectUnknownOptions('screen.reload', options, ['timeout']);
        await this.guard(call, 'navigation', (current) =>
          this.navigating(current, (page) => page.reload(current.signal), false),
        );
      },
    );

    const forward = step<[options?: { timeout?: number }], void>(
      { name: 'screen.forward', timeout: (options) => timeoutOption(options) ?? 'navigation' },
      async (call, options) => {
        rejectUnknownOptions('screen.forward', options, ['timeout']);
        await this.guard(call, 'navigation', (current) =>
          this.navigating(current, (page) => page.traverseHistory('forward', current.signal), false),
        );
      },
    );

    const waitForURL = step<[url: string | RegExp, options?: { timeout?: number }], void>(
      { name: 'screen.waitForURL', label: (url) => String(url), timeout: (_url, options) => timeoutOption(options) ?? 'navigation' },
      async (call, target: string | RegExp, options?: { timeout?: number }) => {
        rejectUnknownOptions('screen.waitForURL', options, ['timeout']);
        const pattern =
          typeof target === 'string'
            ? { kind: 'string' as const, value: target, exact: true }
            : { kind: 'regexp' as const, source: target.source, flags: target.flags };
        const { matches } = urlPattern(pattern, () => resolveUrl(''));
        await this.guard(call, 'waitForURL', async (current) => {
          const tab = this.requireSession().resolveTab(current.screenId);
          const { page } = tab;
          if (matches(page.url())) return;
          let off: () => void = () => undefined;
          let offClose: () => void = () => undefined;
          const waited = new Promise<void>((resolve, reject) => {
            off = page.on('framenavigated', () => {
              if (matches(page.url())) resolve();
            });
            offClose = page.on('close', () => reject(new Error('Target page has been closed')));
          });
          try {
            await raceAbort(waited, current.signal, 'waitForURL');
          } finally {
            off();
            offClose();
          }
        });
      },
    );

    const mouse: WebMouse = {
      move: step<[x: number, y: number], void>({ name: 'screen.mouse.move' }, (call, x, y) =>
        this.guard(call, 'mouse.move', (current) => this.requireSession().resolveTab(current.screenId).page.mouse.move(x, y), translateInputError),
      ),
      wheel: step<[deltaX: number, deltaY: number], void>({ name: 'screen.mouse.wheel' }, (call, dx, dy) =>
        this.guard(call, 'mouse.wheel', (current) => this.requireSession().resolveTab(current.screenId).page.mouse.wheel(dx, dy), translateInputError),
      ),
      down: step<[], void>({ name: 'screen.mouse.down' }, (call) =>
        this.guard(call, 'mouse.down', (current) => this.requireSession().resolveTab(current.screenId).page.mouse.down(), translateInputError),
      ),
      up: step<[], void>({ name: 'screen.mouse.up' }, (call) =>
        this.guard(call, 'mouse.up', (current) => this.requireSession().resolveTab(current.screenId).page.mouse.up(), translateInputError),
      ),
    };

    const webMcp = createCdpWebMcp(
      (call, label, work, translate) =>
        this.guard(call, label, (current) => work(this.requireSession().resolveTab(current.screenId).page, current), translate),
      step,
    );

    return {
      evaluate,
      reload,
      forward,
      waitForURL,
      mouse,
      webMcp,
      locator(selector: string, options?: { within?: Locator }) {
        const valid = requireSelector('screen.locator', selector);
        rejectUnknownOptions('screen.locator', options, ['within'], 'INVALID_LOCATOR');
        return customLocator(screen, selectorNode(valid), { within: options?.within, api: 'screen.locator({ within })' });
      },
      frameLocator: (selector) => createFrameScreen(screen, [requireSelector('screen.frameLocator', selector)]),
    };
  }

  private buildTabKeyboard(step: EngineStepFactory): WebKeyboard {
    const plainText = (value: unknown, method: string): void => {
      if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
    };
    const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
    return {
      press: step<[key: string, options?: { timeout?: number }], void>(
        { name: 'screen.keyboard.press', label: keyLabel, timeout: (_k, opts) => timeoutOption(opts) },
        (call, key, options) => {
          plainText(key, 'press');
          rejectUnknownOptions('screen.keyboard.press', options, ['timeout']);
          return this.guard(call, 'keyboard.press', (current) => this.requireSession().resolveTab(current.screenId).page.keyboard.press(key), translateInputError);
        },
      ),
      down: step<[key: string], void>({ name: 'screen.keyboard.down', label: keyLabel }, (call, key) => {
        plainText(key, 'down');
        return this.guard(call, 'keyboard.down', (current) => this.requireSession().resolveTab(current.screenId).page.keyboard.down(key), translateInputError);
      }),
      up: step<[key: string], void>({ name: 'screen.keyboard.up', label: keyLabel }, (call, key) => {
        plainText(key, 'up');
        return this.guard(call, 'keyboard.up', (current) => this.requireSession().resolveTab(current.screenId).page.keyboard.up(key), translateInputError);
      }),
      type: step<[text: string, options?: WebTypeOptions], void>(
        {
          name: 'screen.keyboard.type',
          label: charsLabel,
          timeout: (_text, opts) => timeoutOption(opts) ?? (typeof opts?.delay === 'number' && opts.delay > 0 ? 'test' : 'action'),
        },
        (call, text, options) => {
          plainText(text, 'type');
          rejectUnknownOptions('screen.keyboard.type', options, ['delay', 'timeout']);
          const delay = options?.delay ?? 0;
          if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) {
            throw new TestError('INVALID_ARGUMENT', 'screen.keyboard.type({ delay }) takes a number of milliseconds');
          }
          return this.guard(
            call,
            'keyboard.type',
            (current) => typePacedText(this.requireSession().resolveTab(current.screenId).page, text, delay, current.signal),
            translateInputError,
          );
        },
      ),
      insertText: step<[text: string], void>({ name: 'screen.keyboard.insertText', label: charsLabel }, (call, text) => {
        plainText(text, 'insertText');
        return this.guard(
          call,
          'keyboard.insertText',
          (current) => this.requireSession().resolveTab(current.screenId).page.keyboard.insertText(text),
          translateInputError,
        );
      }),
    };
  }

  private typeText({ text, replace }: EngineTypeOptions, operation: EngineCall): Promise<void> {
    return this.guard(
      operation,
      'keyboard.type',
      (current) => typeFocusedText(this.requireSession().resolveTab(current.screenId).page, text, replace === true, current.signal),
      translateInputError,
    );
  }

  private pressKey({ key: name, modifiers = [] }: EnginePressOptions, operation: EngineCall): Promise<void> {
    const chord = [...modifiers, name].join('+');
    return this.guard(
      operation,
      'keyboard.press',
      (current) => pressContractKey(this.requireSession().resolveTab(current.screenId).page, chord),
      translateInputError,
    );
  }

  private takeScreenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    return this.guard(operation, 'screenshot', (current) => {
      const tab = this.requireSession().resolveTab(current.screenId);
      return captureArtifactScreenshot(tab.page, options);
    });
  }

  private async navigating(operation: EngineCall, work: (page: CdpPage) => Promise<void>, openPage: boolean): Promise<void> {
    const session = this.requireSession();
    const watch: NavigationWatch = {};
    let uncommitted: CdpTab | undefined;
    this.navigations.add(watch);
    try {
      const tab = openPage ? await session.ensureTabForNavigation(operation.screenId) : session.resolveTab(operation.screenId);
      watch.page = tab.page;
      if (openPage && tab.needsNavigation) uncommitted = tab;
      await work(tab.page);
      if (uncommitted !== undefined) {
        if (operation.signal.aborted) throw callAborted(operation.signal, 'navigation');
        uncommitted.needsNavigation = false;
        uncommitted = undefined;
      }
    } catch (cause) {
      if (isClassified(cause)) throw cause;
      const reason =
        watch.abortedUrl !== undefined
          ? `a route aborted the request for ${watch.abortedUrl}`
          : session.isOffline()
            ? "the browser is offline (context.setNetwork('offline'))"
            : undefined;
      if (reason !== undefined) throw new TestError('ACTION_FAILED', `navigation failed: ${reason}: ${message(cause)}`, { cause });
      if (openPage) {
        const unreachable = unreachableReason(cause);
        if (unreachable !== undefined) throw new EngineError('APP_UNREACHABLE', unreachable, { retryable: false, cause });
      }
      throw cause;
    } finally {
      this.navigations.delete(watch);
      if (uncommitted !== undefined) await session.closeTab(uncommitted).catch(() => undefined);
    }
  }

  private isNavigating(page: CdpPage): boolean {
    for (const watch of this.navigations) {
      if (watch.page === page) return true;
    }
    return false;
  }

  private mutate(call: EngineCall, label: string, work: (current: EngineCall) => Promise<void>): Promise<void> {
    return withConnectionBudget(call, label, (remaining) =>
      this.lifecycle.run(() => work({ ...call, ...remaining() }), remaining().signal),
    );
  }

  private async guard<T>(
    operation: EngineCall,
    label: string,
    fn: (current: EngineCall) => Promise<T>,
    translate: (cause: unknown, label: string) => Error = translateCdpError,
    bound: OperationBound = 'deadline',
  ): Promise<T> {
    try {
      return await withOperationDeadline(operation, label, (remaining) => fn({ ...operation, ...remaining() }), bound);
    } catch (cause) {
      throw translate(cause, label);
    }
  }

  private requireSession(): CdpContextSession {
    if (this.session === undefined) {
      throw new EngineError('INVALID_STATE', 'the context this browser belongs to has closed', { retryable: false });
    }
    return this.session;
  }
}

function translateWaitError(cause: unknown, label: string): Error {
  if (cause instanceof PredicateFailure) throw cause.thrown;
  return translateCdpError(cause, label);
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  }
  return selector;
}

function createFrameScreen(screen: ScreenScope, frames: readonly [string, ...string[]]): FrameScreen {
  const [outermost, ...inner] = frames;
  const wrapInner = (expression: LocatorExpression): LocatorExpression =>
    inner.reduceRight<LocatorExpression>((source, selector) => frameNode(selector, source), expression);
  const scoped = scopeScreen(screen, (expression) => frameNode(outermost, wrapInner(expression)));
  return Object.assign(scoped, {
    locator: (selector: string, options?: unknown) => {
      if (options !== undefined) {
        throw new TestError(
          'INVALID_LOCATOR',
          'locator() on a frameLocator takes no options; to run a selector inside a locator in the frame, use screen.locator(selector, { within })',
        );
      }
      return customLocator(scoped, selectorNode(requireSelector('locator', selector)));
    },
    frameLocator: (selector: string) => createFrameScreen(screen, [...frames, requireSelector('frameLocator', selector)]),
  });
}
