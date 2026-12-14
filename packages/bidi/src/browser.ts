/**
 * The browser members on `context`: what a test asks of the browser rather than of a
 * control on the page. Each call is a `browser.<method>` step bounded by the
 * action timeout, or by the test's for a navigation.
 */

import {
  ConfigurationError,
  describePattern,
  EngineError,
  expectable,
  isSecret,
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
  type Expectable,
  type Locator,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { cookieMatchesUrl, cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import type { BrowserCookie } from './cookie-store.ts';
import type { DialogHandler } from './dialogs.ts';
import type { BidiBrowser, BidiBrowserExpectation, BidiBrowserMembers, BidiBrowserTab, BidiMetadata, Cookie, CookieFilter } from './fixtures.ts';
import { hasKey } from './input.ts';
import { unsupported } from './errors.ts';
import { isSize } from './options.ts';
import { pageMembers, timeoutOption } from './page-members.ts';
import type { BidiSurface } from './surface.ts';
import type { Tab } from './tab.ts';
import { urlPattern, describeExpectedUrl } from './url-glob.ts';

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

/** Builds the browser members on `context` for one handle. */
/** What a bidi handle adds over a context: its flat members, its metadata, and the deprecated `browser` fixture. */
export interface BidiBrowserParts {
  readonly members: BidiBrowserMembers;
  readonly metadata: BidiMetadata;
  readonly browser: BidiBrowser;
}

/** Builds what a bidi handle adds over a context: the members `context` and the deprecated `browser` share. */
export function createBrowser(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiBrowserParts {
  /** One object per tab, so the same tab is the same object for the context. */
  const handles = new WeakMap<Tab, BidiBrowserTab>();
  /** The tab a call that names no screen goes to, which a browser member never names. */
  const shown = (call: EngineCall): Tab => surface.tabFor(call);
  const handle = (tab: Tab): BidiBrowserTab => {
    const known = handles.get(tab);
    if (known !== undefined) return known;
    const made: BidiBrowserTab = {
      url: step({ name: 'tab.url' }, (call) => surface.currentUrl(tab, call)),
      title: step({ name: 'tab.title' }, (call) => surface.titleOf(tab, call)),
      isActive: () => !tab.closed && surface.openTabs().includes(tab) && surface.shownTab() === tab,
      isClosed: () => tab.closed,
      activate: step({ name: 'tab.activate' }, (call) => surface.showTab(tab, call)),
      close: step({ name: 'tab.close' }, (call) => surface.closeOne(tab, call)),
    };
    handles.set(tab, made);
    return made;
  };

  /** Relative URLs and URL matching need the configured base; resolving the empty reference yields it, or raises `APP_URL_REQUIRED`. */
  const baseHref = (): string => resolveUrl('');

  /** A read within what is left of a poll's deadline. */
  const within = (call: EngineCall, remaining: number): EngineCall => ({ ...call, timeoutMs: Math.max(1, remaining) });

  /** Polls `read` until it matches, or fails with the last read a little before the call's own timeout. */
  const poll = async (call: EngineCall, what: PollCall, label: string, read: (remaining: number) => Promise<Sample>): Promise<void> => {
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
  };

  const expectation = (negated: boolean): BidiBrowserExpectation => {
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
          await poll(call, what('toHaveURL'), `URL ${describeExpectedUrl(expected, target)}${ignoreCase === true ? ' (ignoring case)' : ''}`, async (remaining) => {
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
          await poll(call, what('toHaveTitle'), `title ${describePattern(pattern)}`, async (remaining) => {
            const title = await surface.titleOf(shown(call), within(call, remaining));
            return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
          });
        },
      ),
      toHaveClass: step<[target: Locator, expected: string | RegExp, options?: Options], void>(
        { name: `${prefix}toHaveClass`, kind: 'assertion', label: (_target, expected) => String(expected), timeout: (_target, _expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, target, expected, options) => {
          validate('toHaveClass', options);
          const pattern = toTextPattern(expected, { exact: true });
          await poll(call, what('toHaveClass'), `class ${describePattern(pattern)}`, async (remaining) => {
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

  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `context.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `context.keyboard.${method} takes a string`);
    return value;
  };
  const keyName = (value: unknown, method: string): string => {
    const name = plainText(value, method);
    if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
    return name;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `context.mouse.${call} takes two numbers`);
  };
  /** One keyboard or mouse step: input to the shown tab, in turn with the gestures before it. */
  const input = <Args extends unknown[]>(name: string, label: ((...args: Args) => string) | undefined, send: (tab: Tab, budget: Budget, ...args: Args) => Promise<void>) =>
    step<Args, void>({ name: `context.${name}`, ...(label === undefined ? {} : { label }) }, (call, ...args) => surface.input(name, (tab, budget) => send(tab, budget, ...args), call));
  /** A navigation step of the shown tab: the test's budget unless its options name one. */
  const navigation = (name: 'reload' | 'back' | 'forward', run: (tab: Tab, call: EngineCall) => Promise<void>) =>
    step<[options?: Options], void>({ name: `context.${name}`, timeout: (options) => timeoutOption(options) ?? 'test' }, async (call, options) => {
      rejectUnknownOptions(`context.${name}`, options, ['timeout']);
      await run(shown(call), call);
    });

  const resize = step<[size: ViewportSize], void>(
    { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: 1 }) },
    async (call, size) => {
      if (!isSize(size)) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }, whole CSS pixels above 0');
      await surface.resize(size, call);
    },
  );

  const members: Omit<BidiBrowser, 'name' | 'version' | keyof Expectable<BidiBrowserExpectation>> = {
    ...pageMembers(surface, step, resolveUrl, 'context'),
    reload: navigation('reload', (tab, call) => surface.reload(tab, call)),
    back: navigation('back', (tab, call) => surface.traverse(tab, -1, call)),
    forward: navigation('forward', (tab, call) => surface.traverse(tab, 1, call)),
    title: step({ name: 'context.title' }, (call) => surface.titleOf(shown(call), call)),
    waitForURL: step<[url: string | RegExp, options?: Options], void>(
      { name: 'context.waitForURL', label: (url) => String(url), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
      async (call, url, options) => {
        rejectUnknownOptions('context.waitForURL', options, ['timeout']);
        const { matches, label } = urlPattern(toTextPattern(url), baseHref);
        await poll(call, { name: 'context.waitForURL', negated: false }, `URL ${label}`, async (remaining) => {
          const current = await surface.currentUrl(shown(call), within(call, remaining));
          return { matches: matches(current), observed: `URL ${current}` };
        });
      },
    ),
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
      const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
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
    setViewport: (size) => resize(typeof size === 'object' && size !== null ? { width: size.width, height: size.height } : size),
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
    tabs: () => surface.openTabs().map(handle),
    waitForPopup: step(
      { name: 'browser.waitForPopup', timeout: (_trigger, options) => timeoutOption(options) },
      async (call, trigger: () => Promise<void>, options?: Options) => {
        rejectUnknownOptions('browser.waitForPopup', options, ['timeout']);
        if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.waitForPopup() takes the function that opens the tab');
        return handle(await surface.waitForPopup(trigger, { ...call, timeoutMs: waitDeadline(call.timeoutMs).remaining() }));
      },
    ),
    newTab: step({ name: 'browser.newTab' }, async (call) => handle(await surface.openTab(call))),
    keyboard: {
      press: step({ name: 'context.keyboard.press', label: (key) => String(key) }, (call, key: string) => surface.pressKey(plainText(key, 'press'), call)),
      down: input('keyboard.down', (key: string) => String(key), (tab, budget, key) => {
        const name = keyName(key, 'down');
        return budget.send(() => tab.keyboard.down(name));
      }),
      up: input('keyboard.up', (key: string) => String(key), (tab, budget, key) => {
        const name = keyName(key, 'up');
        return budget.send(() => tab.keyboard.up(name));
      }),
      type: input('keyboard.type', (text: string) => `${typeof text === 'string' ? [...text].length : 0} chars`, (tab, budget, text) => {
        const typed = plainText(text, 'type');
        return budget.send(() => tab.keyboard.type(typed));
      }),
    },
    mouse: {
      move: input('mouse.move', undefined, (tab, budget, x: number, y: number) => {
        numbers('move(x, y)', x, y);
        return budget.send(() => tab.mouse.move(x, y));
      }),
      wheel: input('mouse.wheel', undefined, (tab, budget, deltaX: number, deltaY: number) => {
        numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
        return budget.send(() => tab.mouse.wheel(deltaX, deltaY));
      }),
      down: input('mouse.down', undefined, (tab, budget) => budget.send(() => tab.mouse.down())),
      up: input('mouse.up', undefined, (tab, budget) => budget.send(() => tab.mouse.up())),
    },
  };
  const metadata: BidiMetadata = {
    get browser() {
      return surface.identity().name as BidiBrowser['name'];
    },
    get version() {
      return surface.identity().version;
    },
  };
  const browser = expectable(
    {
      get name() {
        return metadata.browser;
      },
      get version() {
        return metadata.version;
      },
      ...members,
    },
    () => expectation(false),
  );
  const { tabs: _tabs, newTab: _newTab, waitForPopup: _waitForPopup, ...contextMembers } = members;
  return { members: expectable(contextMembers, () => expectation(false)), metadata, browser };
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
