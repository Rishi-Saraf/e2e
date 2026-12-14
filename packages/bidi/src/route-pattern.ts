/**
 * The patterns `route`, `unroute`, `waitForResponse`, and `waitForRequest`
 * accept: a URL pattern, optionally narrowed to one HTTP method, and for
 * the two waits a predicate function.
 */

import { types } from 'node:util';
import {
  rejectUnknownKeys,
  TestError,
  toTextPattern,
  type TextMatch,
  type TextPattern,
} from '@e2e-dev/core/engine';

/** A validated route pattern: one URL pattern, optionally narrowed to one HTTP method. */
export interface NormalizedRoutePattern {
  /** Uppercased HTTP method, or `undefined` when every method matches. */
  readonly method: string | undefined;
  readonly url: TextPattern;
}

/** An HTTP method token: RFC 9110's `method = token`, extension methods included. */
const HTTP_METHOD = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  return Array.isArray(value) ? 'an array' : `a ${typeof value}`;
}

/** Validates a route pattern: a string, `RegExp`, or `{ method, url }`. */
export function toRoutePattern(api: string, pattern: unknown): NormalizedRoutePattern {
  return normalize(api, pattern, 'a string, RegExp, or { method, url }');
}

/** Validates a `waitForResponse` or `waitForRequest` pattern: a predicate or a route pattern. */
export function toWaitPattern<Predicate extends (candidate: never) => unknown>(
  api: string,
  pattern: string | RegExp | { readonly method: string; readonly url: string | RegExp } | Predicate,
): NormalizedRoutePattern | Predicate {
  if (typeof pattern === 'function') return pattern;
  return normalize(api, pattern, 'a string, RegExp, { method, url }, or a predicate function');
}

function normalize(api: string, pattern: unknown, shapes: string): NormalizedRoutePattern {
  if (typeof pattern === 'string' || types.isRegExp(pattern)) {
    return { method: undefined, url: toTextPattern(pattern as TextMatch) };
  }
  if (typeof pattern !== 'object' || pattern === null || Array.isArray(pattern)) {
    throw new TestError('INVALID_ARGUMENT', `${api} pattern must be ${shapes}; got ${describeValue(pattern)}`);
  }
  rejectUnknownKeys(`${api} pattern`, pattern, ['method', 'url'], 'INVALID_ARGUMENT');
  const { method, url } = pattern as { method?: unknown; url?: unknown };
  if (method === undefined && url === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} pattern must be ${shapes}; got ${describeValue(pattern)}`);
  }
  if (method === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} pattern requires method`);
  }
  if (typeof method !== 'string' || !HTTP_METHOD.test(method)) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `${api} pattern method must be an HTTP method such as "POST"; got ${describeValue(method)}`,
    );
  }
  if (method.includes('*') || method.includes('|')) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `${api} pattern method is one HTTP method; use a plain URL pattern to match every method`,
    );
  }
  if (url === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} pattern requires url`);
  }
  if (typeof url !== 'string' && !types.isRegExp(url)) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `${api} pattern url must be a string or RegExp, got ${describeValue(url)}`,
    );
  }
  return { method: method.toUpperCase(), url: toTextPattern(url as TextMatch) };
}

/** Step label for a route, unroute, or wait pattern. */
export function patternLabel(pattern: unknown): string {
  if (typeof pattern === 'string') return JSON.stringify(pattern);
  if (typeof pattern === 'function') return 'predicate';
  if (types.isRegExp(pattern)) return String(pattern);
  if (typeof pattern === 'object' && pattern !== null && 'method' in pattern) {
    const method = (pattern as { method?: unknown }).method;
    const url = (pattern as { url?: unknown }).url;
    if (typeof method === 'string') {
      return `${method.toUpperCase()} ${types.isRegExp(url) ? String(url) : describeValue(url)}`;
    }
  }
  return describeValue(pattern);
}

/** Matches a request method against the method half of a validated route pattern. */
export function routeMethodMatches(pattern: NormalizedRoutePattern, method: string): boolean {
  return pattern.method === undefined || pattern.method === method.toUpperCase();
}

/** Structural equality for route patterns, used by `unroute`. */
export function routePatternsEqual(a: NormalizedRoutePattern, b: NormalizedRoutePattern): boolean {
  if (a.method !== b.method) return false;
  if (a.url.kind === 'string' && b.url.kind === 'string') return a.url.value === b.url.value;
  if (a.url.kind === 'regexp' && b.url.kind === 'regexp') return a.url.source === b.url.source && a.url.flags === b.url.flags;
  return false;
}
