/**
 * Compile-time assertions for `context.clearCookies`, the filters it takes,
 * each a string or RegExp, and for the URLs `context.cookies` takes.
 */
import type { WebContext, Cookie, CookieFilter } from '../../src/index.ts';

declare const context: WebContext;
const filter: CookieFilter = { name: /session/, domain: 'localhost', path: '/' };
void (context.clearCookies(filter) satisfies Promise<void>);
void context.clearCookies();
// @ts-expect-error filter values are strings or RegExps.
void context.clearCookies({ name: 1 });
// @ts-expect-error `url` is not a filter.
void context.clearCookies({ url: 'http://localhost' });

void (context.cookies() satisfies Promise<Cookie[]>);
void context.cookies('/account');
const urls: readonly string[] = ['https://example.com', '/account'];
void context.cookies(urls);
// @ts-expect-error a URL is a string.
void context.cookies(new URL('https://example.com'));
// @ts-expect-error cookies are filtered by URL, not by fields.
void context.cookies({ name: 'session' });
