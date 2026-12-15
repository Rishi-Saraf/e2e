import { describe, expect, it } from 'vitest';
import { normalizeBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { urlResolver } from '../../src/page-members.ts';

function resolverFor(url: string): (url: string) => string {
  return urlResolver({ declared: { url }, base: normalizeBaseUrl(url) });
}

describe('urlResolver', () => {
  it('keeps an app.url path that starts with // on the app origin, never reading it as a host', () => {
    const origin = 'http://localhost:3000';
    expect(resolverFor('http://localhost:3000//')('/page')).toBe(`${origin}/page`);
    expect(resolverFor('http://localhost:3000//')('page')).toBe(`${origin}//page`);
    expect(resolverFor('http://localhost:3000//evil.test/app/')('next')).toBe(`${origin}//evil.test/app/next`);
  });

  it('reads app.url the way the config does, trimmed, keeping its trailing slash', () => {
    expect(resolverFor(' https://example.test/cart/ ')('item')).toBe('https://example.test/cart/item');
  });

  it('refuses a relative URL when the app has no base', () => {
    expect(() => urlResolver({ declared: {} })('item')).toThrow(expect.objectContaining({ code: 'APP_URL_REQUIRED' }));
  });
});
