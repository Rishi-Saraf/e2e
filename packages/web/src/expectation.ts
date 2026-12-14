/**
 * The matchers `expect(screen)` and `expect(browser)` reach on a web target:
 * `toHaveURL`, `toHaveTitle`, and `toHaveClass`, and the poll behind them
 * and `screen.waitForURL`. A screen's read its own tab, the browser's the
 * tab shown.
 */

import type { ScreenScope } from '@e2e-dev/core/engine';
import type { Locator, TextMatch } from '@e2e-dev/core';
import { timeoutOption, assertScreenLocator, describePattern, EngineError, matchesText, pollCondition, raceAbort, rejectUnknownOptions, TestError, toTextPattern, urlMatches, waitDeadline, withTimeout, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { PlaywrightSurface } from './surface.ts';
import { patternLabel } from './route-pattern.ts';
import type { Browser, BrowserExpectation } from './browser.ts';
import { isTestErrorCode } from './support.ts';
import { describeExpectedUrl, urlPattern } from '@e2e-dev/dom';

type Options = { timeout?: number } | undefined;

/** One read of a matcher poll: whether the condition holds (undefined: not evaluable yet), and what was seen. */
interface BrowserSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the heading of its failure, and whether it is negated. */
interface PollCall {
  readonly name: string;
  readonly negated: boolean;
}

/**
 * Polls one browser condition until it holds, and fails with the last read a
 * little before the call's own timeout: the loop behind `expect(browser)`
 * and `screen.waitForURL`. Every read is bounded by what is left of the
 * poll, so a page that stops answering ends it at its own timeout.
 */
async function poll(call: EngineCall, what: PollCall, label: string, read: (call: EngineCall) => Promise<BrowserSample>): Promise<void> {
  const deadline = waitDeadline(call.timeoutMs);
  // pollCondition calls onTimeout only after a read completed, so a sample is always there.
  let last: BrowserSample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: what.negated,
    evaluate: async () => {
      last = await read({ ...call, timeoutMs: Math.max(1, deadline.remaining()) });
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError(
        'ASSERTION_FAILED',
        `${what.name} failed\nexpected: ${what.negated ? 'not ' : ''}${label}\nobserved: ${last?.observed ?? 'nothing'}`,
        cause === undefined ? undefined : { cause },
      ),
  });
}

/** What the matchers read: the URL and the title of a tab, and the app's URL a relative expectation resolves against. */
export interface PageReaders {
  readonly screen?: ScreenScope;
  url(call: EngineCall): Promise<string>;
  title(call: EngineCall): Promise<string>;
  baseHref(): string;
}

/** The matchers over `readers`, each an assertion step `step` records. */
export function pageExpectation(step: EngineStepFactory, readers: PageReaders): (negated: boolean) => BrowserExpectation {
  const expectation = (negated: boolean): BrowserExpectation => {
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
          if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') {
            throw new TestError('INVALID_ARGUMENT', `${prefix}toHaveURL option ignoreCase must be a boolean`);
          }
          const target = readers.baseHref();
          await poll(call, what('toHaveURL'), `URL ${describeExpectedUrl(expected, target)}${ignoreCase === true ? ' (ignoring case)' : ''}`, async (read) => {
            const url = await readers.url(read);
            return { matches: urlMatches(url, expected, target, ignoreCase), observed: `URL ${url}` };
          });
        },
      ),
      toHaveTitle: step<[expected: TextMatch, options?: Options], void>(
        { name: `${prefix}toHaveTitle`, kind: 'assertion', label: (expected) => String(expected), timeout: (_expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, expected, options) => {
          validate('toHaveTitle', options);
          const pattern = toTextPattern(expected, { exact: true });
          await poll(call, what('toHaveTitle'), `title ${describePattern(pattern)}`, async (read) => {
            const title = await readers.title(read);
            return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
          });
        },
      ),
      toHaveClass: step<[target: Locator, expected: TextMatch, options?: Options], void>(
        { name: `${prefix}toHaveClass`, kind: 'assertion', label: (_target, expected) => String(expected), timeout: (_target, _expected, options) => timeoutOption(options) ?? 'assertion' },
        async (call, target, expected, options) => {
          validate('toHaveClass', options);
          if (readers.screen !== undefined) assertScreenLocator(readers.screen, target, 'expect(screen).toHaveClass');
          const pattern = toTextPattern(expected, { exact: true });
          await poll(call, what('toHaveClass'), `class ${describePattern(pattern)}`, async (read) => {
            let value: string | null | undefined;
            try {
              // A locator read takes the action timeout; the poll's deadline and verifier abort signal are the tighter bounds.
              value = await withTimeout(raceAbort(() => readClass(target), call.signal, 'class read'), read.timeoutMs, () => new EngineError('OPERATION_TIMEOUT', 'class read timed out', { retryable: false }));
            } catch (error) {
              if (isTestErrorCode(error, 'LOCATOR_NOT_FOUND')) return { matches: undefined, observed: 'no node' };
              throw error;
            }
            if (value === undefined) return { matches: undefined, observed: 'no node' };
            if (value === null) return { matches: false, observed: 'no class attribute' };
            return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
          });
        },
      ),
    };
  };

  return expectation;
}

/**
 * The class attribute of one match, `undefined` while nothing matches. A
 * read waits for its match until the action timeout, so the poll samples
 * absence first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}

/** Read the named tab, or the active one for the browser fixture. */
export function readUrl(surface: PlaywrightSurface, call: EngineCall): Promise<string> {
  return surface.guard(call, 'url', (operation) => surface.onTab(operation, async ({ page }) => page.url()));
}

/** A wait for the URL of the tab a call names to match, recorded as `name`: `screen.waitForURL`, and the deprecated `browser.waitForURL`. */
export function waitForUrlStep(surface: PlaywrightSurface, step: EngineStepFactory, name: string, resolveUrl: (url: string) => string): Browser['waitForURL'] {
  return step<[url: string | RegExp, options?: Options], void>(
    { name, label: (pattern) => patternLabel(pattern), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions(name, options, ['timeout']);
      // A string is a URL glob (`url-glob.ts`), printed resolved against the base URL when the wait fails.
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      await poll(call, { name, negated: false }, `URL ${label}`, async (read) => {
        const current = await readUrl(surface, read);
        return { matches: matches(current), observed: `URL ${current}` };
      });
    },
  );
}
