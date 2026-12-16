/**
 * Testing-only DOM matcher semantics shared by browser-backed engines (web
 * and Electron) and consumed only by the `e2e` test runner. Kept out of
 * the main `@e2e-dev/dom` automation entry and out of `@e2e-dev/core`.
 */

import {
  ConfigurationError,
  TestError,
  describePattern,
  toTextPattern,
  urlMatches,
  type TextMatch,
} from '@e2e-dev/core/engine';

/** One evaluated read of a DOM matcher: whether the positive condition holds and what was seen. */
export interface DomMatcherResult {
  readonly matches: boolean;
  readonly observed: string;
}

/** Prepared DOM `toHaveURL` matcher: expected label for failures and per-read evaluation. */
export interface DomUrlMatcher {
  readonly expected: string;
  evaluate(url: string): DomMatcherResult;
}

/** Context needed to prepare a `toHaveURL` expectation. */
export interface DomUrlMatcherOptions {
  /** Base URL to resolve relative expected strings against, when the target has one. */
  readonly appBase?: string | undefined;
  /** Whether the screen supports navigation (decides `APP_URL_REQUIRED` vs `INVALID_ARGUMENT` without `appBase`). */
  readonly navigable: boolean;
  /** Case-insensitive comparison flag from `toHaveURL(..., { ignoreCase })`. */
  readonly ignoreCase?: unknown;
}

/** Prepared DOM `toHaveClass` matcher: expected label for failures and per-read evaluation. */
export interface DomClassMatcher {
  readonly expected: string;
  evaluate(classAttribute: string | null): DomMatcherResult;
}

/**
 * Prepares a `toHaveURL` expectation before polling: validates `ignoreCase`
 * and `expected`, resolves a relative string against `appBase` (or refuses it
 * when no base URL exists), and uses the SDK URL comparison for each read.
 */
export function createUrlMatcher(
  api: string,
  expected: string | RegExp,
  options: DomUrlMatcherOptions,
): DomUrlMatcher {
  const { appBase, navigable, ignoreCase } = options;
  if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') {
    throw new TestError('INVALID_ARGUMENT', `${api} option ignoreCase must be a boolean`);
  }
  const pattern = toTextPattern(expected);
  const suffix = ignoreCase === true ? ' (ignoring case)' : '';

  const resolved = pattern.kind === 'string' ? URL.parse(pattern.value, appBase) : undefined;
  if (resolved === null && appBase === undefined) {
    if (navigable) {
      throw new ConfigurationError('APP_URL_REQUIRED', `${api} needs an app URL to resolve ${JSON.stringify(expected)}`);
    }
    throw new TestError('INVALID_ARGUMENT', `${api} takes an absolute URL or a RegExp, not ${JSON.stringify(expected)}`);
  }
  return {
    expected: `URL ${resolved?.href ?? String(expected)}${suffix}`,
    evaluate(url: string) {
      return { matches: urlMatches(url, expected, appBase, ignoreCase), observed: `URL ${url}` };
    },
  };
}

/**
 * Prepares a DOM `toHaveClass` expectation before polling: validates `expected`
 * and evaluates a node's `class` attribute with whitespace-collapsed whole-list
 * string matching or RegExp testing. An absent `class` attribute (`null`) is
 * distinct from an empty `class=""` attribute and matches no pattern.
 */
export function createClassMatcher(expected: TextMatch): DomClassMatcher {
  const pattern = toTextPattern(expected, { exact: true });
  let test: ((input: string) => boolean) | undefined;
  if (pattern.kind === 'string') {
    const expectedClasses = pattern.value.trim().split(/\s+/).join(' ');
    test = (input: string) => input === expectedClasses;
  }
  return {
    expected: `class ${describePattern(pattern)}`,
    evaluate(classAttribute: string | null): DomMatcherResult {
      // An absent attribute is no class list at all, which '' does not match.
      if (classAttribute === null) return { matches: false, observed: 'no class attribute' };
      const normalized = classAttribute.trim().split(/\s+/).join(' ');
      if (test === undefined && pattern.kind === 'regexp') {
        const regexp = new RegExp(pattern.source, pattern.flags);
        test = (input: string) => {
          regexp.lastIndex = 0;
          return regexp.test(input);
        };
      }
      return {
        matches: test!(normalized),
        observed: `class ${JSON.stringify(classAttribute)}`,
      };
    },
  };
}
