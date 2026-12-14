import { describe, expect, it } from 'vitest';
import {
  patternLabel,
  routeMethodMatches,
  routePatternsEqual,
  toRoutePattern,
  toWaitPattern,
} from '../../src/route-pattern.ts';
import { urlPattern } from '../../src/url-glob.ts';

/** Whether a validated pattern's URL half matches, as `route` and `waitForResponse` read it. */
function routeUrlMatches(pattern: ReturnType<typeof toRoutePattern>, url: string): boolean {
  return urlPattern(pattern.url, () => 'http://x.test/').matches(url);
}

describe('routeUrlMatches and routeMethodMatches', () => {
  it('supports regexp wire patterns', () => {
    expect(
      routeUrlMatches(toRoutePattern('route', /api\/\w+$/), 'http://x.test/api/flags'),
    ).toBe(true);
  });

  it('matches a method case-insensitively, and any method without one', () => {
    const post = toRoutePattern('route', { method: 'post', url: '**/api/flags' });
    expect(routeUrlMatches(post, 'http://x.test/api/flags')).toBe(true);
    expect(routeMethodMatches(post, 'POST')).toBe(true);
    expect(routeMethodMatches(post, 'post')).toBe(true);
    expect(routeMethodMatches(post, 'GET')).toBe(false);
    const any = toRoutePattern('route', '**/api/flags');
    expect(routeUrlMatches(any, 'http://x.test/api/flags')).toBe(true);
    expect(routeMethodMatches(any, 'DELETE')).toBe(true);
  });

  it('accepts a class instance with method and url', () => {
    class Matcher {
      readonly method = 'POST';
      readonly url = '**/api/flags';
    }
    const matcher = toRoutePattern('route', new Matcher());
    expect(routeUrlMatches(matcher, 'http://x.test/api/flags')).toBe(true);
    expect(routeMethodMatches(matcher, 'POST')).toBe(true);
  });

  it('rejects a malformed method-narrowed pattern', () => {
    expect(() => toRoutePattern('context.route', { method: 'PO ST', url: '**/a' })).toThrow('must be an HTTP method');
    expect(() => toRoutePattern('context.route', { url: '**/a' })).toThrow('requires method');
    expect(() => toRoutePattern('context.route', { method: 'POST' })).toThrow('requires url');
    expect(() => toRoutePattern('context.route', { method: 'POST', url: '**/a', times: 1 })).toThrow('has unknown key "times"');
    expect(() => toRoutePattern('context.route', ['POST', '**/a'])).toThrow('must be a string, RegExp, or { method, url }');
    expect(() => toRoutePattern('context.route', () => true)).toThrow('must be a string, RegExp, or { method, url }; got function');
    expect(() => toRoutePattern('context.route', {})).toThrow('must be a string, RegExp, or { method, url }; got an object');
    expect(() => toRoutePattern('context.route', new URL('https://x.test/api'))).toThrow('must be a string, RegExp, or { method, url }; got an object');
    expect(() => toRoutePattern('context.route', { method: ['GET'], url: '**/a' })).toThrow('got an array');
    expect(() => toRoutePattern('context.route', null)).toThrow('got null');
    expect(() => toRoutePattern('context.route', { method: '*', url: '**/a' })).toThrow('one HTTP method');
    expect(() => toRoutePattern('context.route', { method: 'GET|POST', url: '**/a' })).toThrow('one HTTP method');
    expect(() => toRoutePattern('context.route', { method: 'M-SEARCH', url: '**/a' })).not.toThrow();
  });
});

describe('toWaitPattern', () => {
  it('names the predicate among the shapes it takes', () => {
    expect(() => toWaitPattern('context.waitForRequest', 42 as unknown as string)).toThrow(
      'context.waitForRequest pattern must be a string, RegExp, { method, url }, or a predicate function; got 42',
    );
  });
});

describe('patternLabel', () => {
  it('names a predicate without its source', () => {
    expect(patternLabel((response: { status: number }) => response.status === 201)).toBe('predicate');
  });

  it('names a string and a regexp', () => {
    expect(patternLabel('**/api/orders')).toBe('"**/api/orders"');
    expect(patternLabel(/api\/orders$/)).toBe('/api\\/orders$/');
  });

  it('never throws on a value without a usable toString', () => {
    expect(patternLabel(Object.create(null))).toBe('an object');
    expect(patternLabel({ method: 'POST' })).toBe('POST undefined');
    expect(patternLabel(null)).toBe('null');
    expect(patternLabel({ method: 42, url: '**/a' })).toBe('an object');
  });
});

describe('routePatternsEqual', () => {
  it('compares string and regexp forms structurally', () => {
    expect(routePatternsEqual(toRoutePattern('unroute', '**/a'), toRoutePattern('unroute', '**/a'))).toBe(true);
    expect(routePatternsEqual(toRoutePattern('unroute', /a/i), toRoutePattern('unroute', /a/i))).toBe(true);
    expect(routePatternsEqual(toRoutePattern('unroute', /a/i), toRoutePattern('unroute', /a/g))).toBe(false);
    expect(routePatternsEqual(toRoutePattern('unroute', 'a'), toRoutePattern('unroute', /a/))).toBe(false);
  });

  it('compares methods too', () => {
    expect(routePatternsEqual(
      toRoutePattern('unroute', { method: 'POST', url: '**/a' }),
      toRoutePattern('unroute', { method: 'post', url: '**/a' }),
    )).toBe(true);
    expect(routePatternsEqual(
      toRoutePattern('unroute', { method: 'POST', url: /a/ }),
      toRoutePattern('unroute', { method: 'post', url: /a/ }),
    )).toBe(true);
    expect(routePatternsEqual(
      toRoutePattern('unroute', { method: 'POST', url: '**/a' }),
      toRoutePattern('unroute', '**/a'),
    )).toBe(false);
    expect(routePatternsEqual(
      toRoutePattern('unroute', { method: 'GET', url: '**/a' }),
      toRoutePattern('unroute', { method: 'POST', url: '**/a' }),
    )).toBe(false);
  });
});
