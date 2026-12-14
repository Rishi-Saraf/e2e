/**
 * The browser members on `context`: what a test asks of the browser rather
 * than of a control on the page. Each call is a `context.<method>` step
 * bounded by the action timeout, or by the test's for a wait.
 */

import path from 'node:path';
import {
  timeoutOption,
  describePattern,
  EngineError,
  assertScreenLocator,
  type ScreenScope,
  matchesText,
  pollCondition,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  toTextPattern,
  urlMatches,
  waitDeadline,
  withTimeout,
  type EngineCall,
  type EngineStepFactory,
  type Locator,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { cookieMatchesUrl, cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import {
  clockInstallLabel,
  clockTicks,
  clockTicksLabel,
  clockTime,
  clockTimeLabel,
  type BrowserClock,
  type ClockCall,
  type ClockTicks,
  type ClockTime,
} from './clock.ts';
import type { BrowserCookie } from './cookie-store.ts';
import type { DialogHandler } from './dialogs.ts';
import type { DownloadedFile } from './downloads.ts';
import type { BidiExpectation, BidiContextMembers, BidiScreenMembers, BidiMetadata, Cookie, CookieFilter } from './fixtures.ts';
import { initScriptLabel, testInitScriptSource } from './init-scripts.ts';
import { MEDIA_KEYS, mediaLabel, mediaProblem, type BidiMedia } from './media.ts';
import type { PageResponse, RouteMatcher, WebRequest, WebRoute } from './network.ts';
import { isSize } from './options.ts';
import { patternLabel, toRoutePattern, toWaitPattern } from './route-pattern.ts';
import type { BidiSurface } from './surface.ts';
import type { Tab } from './tab.ts';
import { createWebMcp } from './webmcp.ts';
import { urlPattern, describeExpectedUrl } from '@e2e-dev/dom';

/** One read of a matcher poll: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the heading of its failure, and whether it is negated. */
interface PollCall {
  readonly name: string;
  readonly negated: boolean;
}

type Options = { timeout?: number } | undefined;

/** What a bidi handle adds over a context: its flat members and its metadata. */
export interface BidiContextParts {
  readonly members: BidiContextMembers;
  readonly metadata: BidiMetadata;
}

/** A read within what is left of a poll's deadline. */
function within(call: EngineCall, remaining: number): EngineCall {
  return { ...call, timeoutMs: Math.max(1, remaining) };
}


/** Polls `read` until it matches, or fails with the last read a little before the call's own timeout. */
async function pollBrowser(call: EngineCall, what: PollCall, label: string, read: (remaining: number) => Promise<Sample>): Promise<void> {
  const deadline = waitDeadline(call.timeoutMs);
  let last: Sample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: what.negated,
    evaluate: async () => {
      try {
        last = await read(deadline.remaining());
      } catch (cause) {
        // A read under a navigation finds no document: the next one reads the page that replaced it.
        if (!(cause instanceof EngineError && cause.retryable)) throw cause;
        last = { matches: undefined, observed: last?.observed ?? 'nothing: the page was loading' };
      }
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError('ASSERTION_FAILED', `${what.name} failed\nexpected: ${what.negated ? 'not ' : ''}${label}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
  });
}

/** `screen.waitForURL`: waits for the URL of the tab the call names to match, a string as a URL glob resolved against the base URL. */
export function waitForUrlStep(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiScreenMembers['waitForURL'] {
  return step<[url: string | RegExp, options?: Options], void>(
    { name: 'screen.waitForURL', label: (url) => String(url), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions('screen.waitForURL', options, ['timeout']);
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      await pollBrowser(call, { name: 'screen.waitForURL', negated: false }, `URL ${label}`, async (remaining) => {
        const current = await surface.currentUrl(surface.tabFor(call), within(call, remaining));
        return { matches: matches(current), observed: `URL ${current}` };
      });
    },
  );
}

/**
 * `toHaveURL`, `toHaveTitle`, and `toHaveClass` over the tab each call
 * names through `expect(screen)`.
 */
export function browserExpectation(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string, screen: ScreenScope): (negated: boolean) => BidiExpectation {
  /** The tab the call names: the screen's, or the one shown for a call that names none. */
  const shown = (call: EngineCall): Tab => surface.tabFor(call);
  /** Relative URLs and URL matching need the configured base; resolving the empty reference yields it, or raises `APP_URL_REQUIRED`. */
  const baseHref = (): string => resolveUrl('');

  const expectation = (negated: boolean): BidiExpectation => {
    const prefix = `expect.${negated ? 'not.' : ''}`;
    const what = (api: string): PollCall => ({ name: `${prefix}${api}`, negated });
    const validate = (api: string, options: object | undefined, keys: readonly string[] = ['timeout']): void => rejectUnknownOptions(`${prefix}${api}`, options, keys);
    return {
      get not() {
        return expectation(!negated);
      },
      toHaveURL: step<[expected: string | RegExp, options?: { ignoreCase?: boolean; timeout?: number }], void>(
        { name: `${prefix}toHaveURL`, kind: 'assertion', label: (expected) => String(expected), timeout: (_expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, expected, options) => {
          validate('toHaveURL', options, ['ignoreCase', 'timeout']);
          const ignoreCase = options?.ignoreCase;
          if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new TestError('INVALID_ARGUMENT', `${prefix}toHaveURL option ignoreCase must be a boolean`);
          const target = baseHref();
          await pollBrowser(call, what('toHaveURL'), `URL ${describeExpectedUrl(expected, target)}${ignoreCase === true ? ' (ignoring case)' : ''}`, async (remaining) => {
            const url = await surface.currentUrl(shown(call), within(call, remaining));
            return { matches: urlMatches(url, expected, target, ignoreCase), observed: `URL ${url}` };
          });
        },
      ),
      toHaveTitle: step<[expected: string | RegExp, options?: Options], void>(
        { name: `${prefix}toHaveTitle`, kind: 'assertion', label: (expected) => String(expected), timeout: (_expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, expected, options) => {
          validate('toHaveTitle', options);
          const pattern = toTextPattern(expected, { exact: true });
          await pollBrowser(call, what('toHaveTitle'), `title ${describePattern(pattern)}`, async (remaining) => {
            const title = await surface.titleOf(shown(call), within(call, remaining));
            return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
          });
        },
      ),
      toHaveClass: step<[target: Locator, expected: string | RegExp, options?: Options], void>(
        { name: `${prefix}toHaveClass`, kind: 'assertion', label: (_target, expected) => String(expected), timeout: (_target, _expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, target, expected, options) => {
          validate('toHaveClass', options);
          assertScreenLocator(screen, target, 'expect(screen).toHaveClass');
          const pattern = toTextPattern(expected, { exact: true });
          await pollBrowser(call, what('toHaveClass'), `class ${describePattern(pattern)}`, async (remaining) => {
            let value: string | null | undefined;
            try {
              // A locator read takes the action timeout; the poll's deadline and verifier abort signal are the tighter bounds.
              value = await withTimeout(raceAbort(() => readClass(target), call.signal, 'class read'), remaining, () => new EngineError('OPERATION_TIMEOUT', 'class read timed out', { retryable: false }));
            } catch (cause) {
              if ((cause as { readonly code?: unknown }).code === 'LOCATOR_NOT_FOUND') return { matches: undefined, observed: 'no node' };
              throw cause;
            }
            if (value === undefined) return { matches: undefined, observed: 'no node' };
            // An absent attribute is no class list at all, which '' does not match.
            if (value === null) return { matches: false, observed: 'no class attribute' };
            return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
          });
        },
      ),
    };
  };

  return expectation;
}

/** Builds what a bidi handle adds over a context. */
export function contextMembers(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiContextParts {
  const resize = step<[size: ViewportSize], void>(
    { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: surface.deviceScaleFactor() }) },
    async (call, size) => {
      if (!isSize(size)) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }, whole CSS pixels above 0');
      await surface.resize(size, call);
    },
  );

  const addInitScript = step<[script: unknown, ...rest: unknown[]], void>(
    { name: 'context.addInitScript', label: initScriptLabel },
    async (call, script, ...rest) => {
      const source = await testInitScriptSource(
        script,
        rest.length > 0 ? { arg: rest[0] } : undefined,
        (file) => path.resolve(surface.projectRoot, file),
      );
      await surface.addInitScript(source, call);
    },
  ) as BidiContextMembers['addInitScript'];

  const emulateMedia = step<[media: BidiMedia], void>(
    { name: 'context.emulateMedia', label: mediaLabel },
    async (call, media) => {
      if (typeof media !== 'object' || media === null || Array.isArray(media)) {
        throw new TestError('INVALID_ARGUMENT', 'context.emulateMedia takes an object of media features: { colorScheme?, reducedMotion? }');
      }
      rejectUnknownOptions('context.emulateMedia', media, MEDIA_KEYS);
      for (const key of MEDIA_KEYS) {
        const problem = mediaProblem((name) => `context.emulateMedia({ ${name} })`, key, media[key]);
        if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', problem);
      }
      await surface.emulateMedia(media, call);
    },
  );

  const clockStep = <Args extends unknown[]>(method: ClockCall['method'], label: ((...args: Args) => string) | undefined, build: (...args: Args) => ClockCall) => {
    const name = `context.clock.${method}`;
    return step<Args, void>({ name, ...(label === undefined ? {} : { label }) }, async (call, ...args) => {
      const clockCall = build(...args);
      await surface.clock(clockCall, name, call);
    });
  };

  const clock: BrowserClock = {
    install: clockStep<[options?: { time?: ClockTime }]>('install', clockInstallLabel, (options) => {
      if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
        throw new TestError('INVALID_ARGUMENT', 'context.clock.install takes an options object: { time? }');
      }
      rejectUnknownOptions('context.clock.install', options, ['time']);
      return { method: 'install', ms: options?.time === undefined ? Date.now() : clockTime('context.clock.install', options.time) };
    }),
    fastForward: clockStep<[ticks: ClockTicks]>('fastForward', clockTicksLabel, (ticks) => ({
      method: 'fastForward',
      ms: clockTicks('context.clock.fastForward', ticks),
    })),
    runFor: clockStep<[ticks: ClockTicks]>('runFor', clockTicksLabel, (ticks) => ({
      method: 'runFor',
      ms: clockTicks('context.clock.runFor', ticks),
    })),
    pauseAt: clockStep<[time: ClockTime]>('pauseAt', clockTimeLabel, (time) => ({
      method: 'pauseAt',
      ms: clockTime('context.clock.pauseAt', time),
    })),
    resume: clockStep<[]>('resume', undefined, (...args: unknown[]) => {
      if (args.length > 0) throw new TestError('INVALID_ARGUMENT', 'context.clock.resume takes no arguments');
      return { method: 'resume' };
    }),
    setFixedTime: clockStep<[time: ClockTime]>('setFixedTime', clockTimeLabel, (time) => ({
      method: 'setFixedTime',
      ms: clockTime('context.clock.setFixedTime', time),
    })),
    setSystemTime: clockStep<[time: ClockTime]>('setSystemTime', clockTimeLabel, (time) => ({
      method: 'setSystemTime',
      ms: clockTime('context.clock.setSystemTime', time),
    })),
  };

  const readBodyStep = step<[start: () => Promise<() => Promise<Buffer>>], () => Promise<Buffer>>(
    { name: 'context.waitForResponse.body' },
    (call, start) => {
      const waitMs = Math.round(waitDeadline(call.timeoutMs).remaining());
      return raceAbort(
        withTimeout(start(), waitMs, () => new TestError('ACTION_FAILED', `waitForResponse: response body did not finish within ${waitMs}ms`)),
        call.signal,
        'waitForResponse body',
      );
    },
  );

  const members: BidiContextMembers = {
    addInitScript,
    route: step<[pattern: string | RegExp | RouteMatcher, handler: (route: WebRoute) => void | Promise<void>], void>(
      { name: 'context.route', label: patternLabel },
      async (call, pattern, handler) => {
        const normalized = toRoutePattern('context.route', pattern);
        if (typeof handler !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.route requires a handler function');
        await surface.network.addRoute(normalized, handler, resolveUrl, call.timeoutMs);
      },
    ),
    unroute: step<[pattern: string | RegExp | RouteMatcher], void>(
      { name: 'context.unroute', label: patternLabel },
      async (_call, pattern) => {
        const normalized = toRoutePattern('context.unroute', pattern);
        await surface.network.removeRoutes(normalized);
      },
    ),
    unrouteAll: step({ name: 'context.unrouteAll' }, async () => {
      await surface.network.removeAllRoutes();
    }),
    waitForResponse: step<[pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>), options?: Options], PageResponse>(
      { name: 'context.waitForResponse', label: patternLabel, timeout: (_pattern, options) => timeoutOption(options) },
      async (call, pattern, options) => {
        rejectUnknownOptions('context.waitForResponse', options, ['timeout']);
        const wanted = toWaitPattern('context.waitForResponse', pattern);
        return await surface.network.waitForResponse(wanted, () => resolveUrl(''), patternLabel(pattern), call, readBodyStep);
      },
    ),
    waitForRequest: step<[pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>), options?: Options], WebRequest>(
      { name: 'context.waitForRequest', label: patternLabel, timeout: (_pattern, options) => timeoutOption(options) },
      async (call, pattern, options) => {
        rejectUnknownOptions('context.waitForRequest', options, ['timeout']);
        const wanted = toWaitPattern('context.waitForRequest', pattern);
        return await surface.network.waitForRequest(wanted, () => resolveUrl(''), patternLabel(pattern), call);
      },
    ),
    setNetwork: step<[state: 'online' | 'offline'], void>(
      { name: 'context.setNetwork', label: (state) => String(state) },
      async (call, state) => {
        if (state !== 'online' && state !== 'offline') {
          throw new TestError('INVALID_ARGUMENT', `context.setNetwork takes 'online' or 'offline', got ${JSON.stringify(state)}`);
        }
        await surface.setNetwork(state, call);
      },
    ),
    clock,
    cookies: step({ name: 'context.cookies', label: cookieUrlsLabel }, async (call, urls?: string | readonly string[]) => {
      const targets = resolveCookieUrls(urls, resolveUrl);
      const all = await surface.cookies(call);
      const kept = targets === undefined ? all : all.filter((cookie) => targets.some((url) => cookieMatchesUrl({ domain: cookie.domain, path: cookie.path ?? '/', secure: cookie.secure === true }, url)));
      return kept.map(
        (cookie): Cookie => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path ?? '/',
          ...(cookie.expires === undefined || cookie.expires < 0 ? {} : { expires: Math.floor(cookie.expires) }),
          httpOnly: cookie.httpOnly === true,
          secure: cookie.secure === true,
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        }),
      );
    }),
    setCookies: step({ name: 'context.setCookies' }, async (call, cookies: readonly Cookie[]) => {
      validateCookies(cookies);
      const scheme = new URL(resolveUrl('')).protocol === 'https:' ? 'https' : 'http';
      // The harness's URL rule decides which cookie targets are admitted; a domain cookie is checked as the origin it would be sent to.
      const stored = cookies.map((cookie): BrowserCookie => {
        const target = resolveCookieUrl(cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url, resolveUrl);
        const where = cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : urlCookieScope(target);
        return {
          name: cookie.name,
          value: cookie.value,
          ...where,
          ...(cookie.expires === undefined || cookie.expires === -1 ? {} : { expires: cookie.expires }),
          ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
          ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        };
      });
      await surface.setCookies(stored, call);
    }),
    clearCookies: step({ name: 'context.clearCookies' }, async (call, options?: CookieFilter) => {
      rejectUnknownOptions('context.clearCookies', options, ['name', 'domain', 'path']);
      for (const field of ['name', 'domain', 'path'] as const) {
        const value = options?.[field];
        if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) throw new TestError('INVALID_ARGUMENT', `context.clearCookies ${field} must be a string or RegExp`);
      }
      if (options === undefined || (options.name === undefined && options.domain === undefined && options.path === undefined)) {
        await surface.clearCookies(undefined, call);
        return;
      }
      const all = await surface.cookies(call);
      await surface.clearCookies(all.filter((cookie) => cookieFilterMatches(options, cookie)), call);
    }),
    setViewport: (size: ViewportSize) => resize(typeof size === 'object' && size !== null ? { width: size.width, height: size.height } : size),
    emulateMedia,
    waitForDownload: step<[trigger: () => Promise<void>, options?: Options], DownloadedFile>(
      { name: 'context.waitForDownload', timeout: (_trigger, options) => timeoutOption(options) },
      async (call, trigger, options) => {
        if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.waitForDownload requires a trigger function');
        rejectUnknownOptions('context.waitForDownload', options, ['timeout']);
        const [first] = await surface.waitForDownloads(trigger, 1, 'context.waitForDownload', call);
        return first!;
      },
    ),
    waitForDownloads: step<[trigger: () => Promise<void>, options: { count: number; timeout?: number }], readonly DownloadedFile[]>(
      { name: 'context.waitForDownloads', timeout: (_trigger, options) => timeoutOption(options) },
      async (call, trigger, options) => {
        if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.waitForDownloads requires a trigger function');
        if (typeof options !== 'object' || options === null || Array.isArray(options)) {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForDownloads requires { count }');
        }
        rejectUnknownOptions('context.waitForDownloads', options, ['count', 'timeout']);
        const { count } = options;
        if (!Number.isInteger(count) || count < 1) {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForDownloads({ count }) must be a whole number of at least 1');
        }
        return await surface.waitForDownloads(trigger, count, 'context.waitForDownloads', call);
      },
    ),
    webmcp: createWebMcp(surface, step),
    // A step, so the registration is recorded as `context.onDialog`.
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "context.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
  };
  const metadata: BidiMetadata = {
    get browser() {
      return surface.identity().name as BidiMetadata['browser'];
    },
    get version() {
      return surface.identity().version;
    },
  };
  return { members, metadata };
}

/**
 * The class attribute of one match, undefined while nothing matches. A read
 * waits for its match until the action timeout, so the poll samples absence
 * first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}

/** Where a cookie set for a URL applies: the URL's host, and its path up to the last slash. */
function urlCookieScope(url: string): { readonly domain: string; readonly path: string } {
  const parsed = new URL(url);
  const slash = parsed.pathname.lastIndexOf('/');
  return { domain: parsed.hostname, path: slash <= 0 ? '/' : parsed.pathname.slice(0, slash) };
}

/** Whether a cookie matches every field of a `clearCookies` filter: a string exactly, a RegExp by test. */
function cookieFilterMatches(filter: CookieFilter, cookie: BrowserCookie): boolean {
  const field = (wanted: string | RegExp | undefined, value: string): boolean => wanted === undefined || (typeof wanted === 'string' ? wanted === value : new RegExp(wanted.source, wanted.flags.replace(/[gy]/g, '')).test(value));
  return field(filter.name, cookie.name) && field(filter.domain, cookie.domain) && field(filter.path, cookie.path ?? '/');
}
