import { describe, expect, it } from 'vitest';
import { assertAppId, appLabel, joinLink, linkLabel, linkTarget, navigationLink } from '../../src/links.ts';

describe('links', () => {
  it('parses custom schemes and web links, keeping the query the app reads', () => {
    expect(linkTarget('myapp://orders/42?ref=mail').href).toBe('myapp://orders/42?ref=mail');
    expect(linkTarget('HTTPS://Example.com/verify').href).toBe('https://example.com/verify');
  });

  it('refuses schemes that read local content or wrap a URL that does, in any case or padding', () => {
    for (const denied of [
      'file:///etc/passwd',
      'data:text/html,hi',
      'javascript:alert(1)',
      'view-source:file:///etc/passwd',
      'VIEW-SOURCE:file:///etc/passwd',
      ' view-source:https://example.com/',
      'view-\tsource:file:///etc/passwd',
      'blob:https://example.com/0b7c4c1e',
      'filesystem:https://example.com/temporary/x',
    ]) {
      expect(() => linkTarget(denied), denied).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
      expect(() => assertAppId(denied.replace(/\s/g, '')), denied).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
    }
  });

  it('lets an app id through to openApp and refuses a link, forbidden schemes first', () => {
    for (const app of ['Settings', 'com.apple.Preferences', 'com.android.settings', 'Notes: Pro', ' Clock ']) {
      expect(() => assertAppId(app)).not.toThrow();
    }
    for (const denied of ['file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)', 'FILE:x', ' data:,x ']) {
      expect(() => assertAppId(denied)).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
    }
    for (const link of ['myapp://orders/42', 'https://example.com/verify?token=s3cret', 'myapp:orders']) {
      expect(() => assertAppId(link)).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining('s3cret') }),
      );
    }
  });

  it('refuses a malformed link without echoing it, wherever a token may sit', () => {
    for (const malformed of [
      'not-a-url?token=s3cret',
      'https://exa mple.com/?token=s3cret',
      'https://user:s3cret@exa mple.com/verify',
      'https://exa mple.com/token=s3cret',
      '://x?token=s3cret',
    ]) {
      expect(() => linkTarget(malformed)).toThrowError(
        expect.objectContaining({
          code: 'INVALID_ARGUMENT',
          message: expect.stringContaining('screen.navigate needs a path or an absolute URL'),
        }),
      );
      expect(() => linkTarget(malformed)).toThrowError(
        expect.objectContaining({ message: expect.not.stringContaining('s3cret') }),
      );
    }
  });

  it('labels a link without its userinfo, query, or fragment', () => {
    expect(linkLabel('myapp://user:secret@orders/42?code=1')).toBe('myapp://orders/42');
    expect(linkLabel('https://user:pass@example.com/verify')).toBe('https://example.com/verify');
    expect(linkLabel('https:/user:pass@example.com/verify')).toBe('https://example.com/verify');
    expect(linkLabel('https:user:pass@example.com/path')).toBe('https://example.com/path');
    expect(linkLabel('HTTPS:\\\\user:pass@example.com\\verify')).toBe('https://example.com/verify');
    expect(linkLabel('https://a@b:c@example.com/x?token=s3cret#frag')).toBe('https://example.com/x');
    expect(linkLabel('myapp://orders/42#user:secret@x')).toBe('myapp://orders/42');
    expect(linkLabel('ht\ttps://user:pass@example.com/x')).toBe('https://example.com/x');
    expect(linkLabel('https:/\t/user:pass@example.com/x')).toBe('https://example.com/x');
    expect(linkLabel('ftp://user:pass@example.com/x')).toBe('ftp://example.com/x');
    expect(linkLabel('wss://user:pass@example.com/x')).toBe('wss://example.com/x');
  });

  it('keeps an @ outside the authority', () => {
    expect(linkLabel('https://example.com/users/@me')).toBe('https://example.com/users/@me');
    expect(linkLabel('https://example.com/invite?email=a@b.com')).toBe('https://example.com/invite');
    expect(linkLabel('mailto:someone@example.com')).toBe('mailto:someone@example.com');
    expect(linkLabel('myapp:/invite@friend')).toBe('myapp:/invite@friend');
  });

  it('never echoes a link that does not parse', () => {
    for (const malformed of [
      'https://user:p/w@host/x',
      'https://user:p?w@host/x',
      'https://user:s3cret@exa mple.com/verify',
      'not-a-url?token=s3cret',
      '://user@x',
    ]) {
      expect(linkLabel(malformed)).toBe('<link>');
    }
  });

  it('labels an app id as it is, and a link-shaped one with the placeholder', () => {
    expect(appLabel('com.example.app')).toBe('com.example.app');
    expect(appLabel('Notes: Pro')).toBe('Notes: Pro');
    expect(appLabel('https://user:pass@example.com/x?t=1')).toBe('<link>');
    expect(appLabel('myapp://orders/42')).toBe('<link>');
  });
});

describe('joinLink', () => {
  it('joins a path to a base with one slash, and none after a bare scheme', () => {
    expect(joinLink('https://shop.example.com', '/orders/42')).toBe('https://shop.example.com/orders/42');
    expect(joinLink('https://shop.example.com/app/', 'orders/42')).toBe('https://shop.example.com/app/orders/42');
    expect(joinLink('shopapp://', '/orders/42')).toBe('shopapp://orders/42');
    expect(joinLink('shopapp://shop', '/orders/42')).toBe('shopapp://shop/orders/42');
  });

  it('opens an absolute link as given', () => {
    expect(joinLink('shopapp://', 'https://shop.example.com/verify?token=1')).toBe('https://shop.example.com/verify?token=1');
  });
});

describe('navigationLink', () => {
  it('joins a path on the link base, and takes http(s) or the base scheme', () => {
    expect(navigationLink('/orders/42', 'myapp://').href).toBe('myapp://orders/42');
    expect(navigationLink(' myapp://orders/42?tab=items ', 'myapp://').href).toBe('myapp://orders/42?tab=items');
    expect(navigationLink('https://shop.example.com/a', 'myapp://').href).toBe('https://shop.example.com/a');
    expect(navigationLink('/orders/42', 'https://shop.example.com/app').href).toBe('https://shop.example.com/app/orders/42');
  });

  it('refuses tel:, sms:, another app, and the schemes every link refuses, so a screen cannot have the agent dial or run anything', () => {
    for (const bad of ['tel:+15555550100', 'sms:+15555550100?body=hi', 'shortcuts://run-shortcut?name=x', 'otherapp://pay', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'view-source:file:///etc/passwd']) {
      expect(() => navigationLink(bad, 'myapp://'), bad).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
    }
  });

  it('without a link base, opens http(s) alone and needs the base for a path', () => {
    expect(navigationLink('https://shop.example.com/a', undefined).href).toBe('https://shop.example.com/a');
    expect(() => navigationLink('myapp://orders/42', undefined)).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
    expect(() => navigationLink('/orders/42', undefined)).toThrowError(expect.objectContaining({ code: 'APP_URL_REQUIRED' }));
  });

  it('refuses a link with credentials without echoing them, a path joined to a bare scheme among them', () => {
    // `user:pass@host/path` reads as a link on the scheme `user:`, which navigate refuses as it refuses any other app's.
    expect(() => navigationLink('user:pass@host/path', 'myapp://')).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED', message: expect.not.stringContaining('pass') }));
    for (const [input, base] of [
      ['/user:pass@host/path', 'myapp://'],
      ['user@host/path', 'myapp://'],
      ['myapp://user:pass@host/path', 'myapp://'],
      ['https://user:pass@shop.example.com/a', undefined],
    ] as const) {
      let thrown: unknown;
      try {
        navigationLink(input, base);
      } catch (cause) {
        thrown = cause;
      }
      expect(thrown, input).toMatchObject({ code: 'POLICY_DENIED', message: 'navigate refuses a link with credentials' });
      expect(String((thrown as Error).message), input).not.toContain('pass');
    }
  });

  it('refuses a malformed link without echoing it', () => {
    expect(() => navigationLink('https://', undefined)).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED', message: 'navigate needs a well-formed link' }));
  });
});
