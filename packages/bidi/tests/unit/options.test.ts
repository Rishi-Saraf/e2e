import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions({})).toEqual({
      browser: 'chromium',
      args: [],
      chromiumSandbox: process.platform !== 'linux',
      viewport: { width: 1280, height: 720 },
      testIdAttribute: 'data-testid',
      initScripts: [],
      webmcp: false,
      settleMs: 100,
    });
  });

  it('keeps given values, and reads settle: false as no wait', () => {
    expect(
      resolveOptions({
        browser: 'firefox',
        executablePath: '/opt/firefox',
        args: ['--lang=pl'],
        chromiumSandbox: false,
        viewport: { width: 800, height: 600 },
        deviceScaleFactor: 2,
        userAgent: 'TestAgent/1.0',
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        initScripts: ['window.__init = 1;'],
        webmcp: true,
        settle: false,
        testIdAttribute: 'data-test',
      }),
    ).toEqual({
      browser: 'firefox',
      executablePath: '/opt/firefox',
      args: ['--lang=pl'],
      chromiumSandbox: false,
      viewport: { width: 800, height: 600 },
      deviceScaleFactor: 2,
      userAgent: 'TestAgent/1.0',
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      initScripts: ['window.__init = 1;'],
      webmcp: true,
      testIdAttribute: 'data-test',
      settleMs: 0,
    });
  });

  it('accepts viewport: null and refuses deviceScaleFactor beside it', () => {
    expect(resolveOptions({ viewport: null }).viewport).toBeNull();
    expect(() => resolveOptions({ viewport: null, deviceScaleFactor: 2 })).toThrow(/deviceScaleFactor.*viewport/);
  });

  it('accepts undefined for every option, as read from the environment', () => {
    expect(resolveOptions({ browser: undefined, executablePath: undefined, args: undefined, viewport: undefined, testIdAttribute: undefined, settle: undefined })).toEqual(resolveOptions({}));
  });

  it.each(['browser', 'executablePath', 'args', 'testIdAttribute', 'settle', 'chromiumSandbox', 'userAgent', 'locale', 'timezoneId', 'colorScheme', 'reducedMotion', 'initScripts'])('refuses %s: null rather than taking the default', (key) => {
    expect(() => resolveOptions({ [key]: null } as unknown as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it.each(['-user-data-dir=/tmp/x', ' --user-data-dir=/tmp/x', '--USER-DATA-DIR=/tmp/x', '--profile', '-PROFILE', '-remote-debugging-port=9222', '--Remote-Debugging-Pipe', '-headless'])(
    'refuses the engine-owned argument %j in any spelling both browsers read',
    (argument) => {
      expect(() => resolveOptions({ args: [argument] })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    },
  );

  it('refuses a switch with the / prefix on Windows only, where Chromium reads one', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      for (const value of ['win32', 'linux'] as const) {
        Object.defineProperty(process, 'platform', { value, configurable: true });
        for (const argument of ['/user-data-dir=C:\\elsewhere', '/REMOTE-DEBUGGING-PORT=9222', '\u0085/headless']) {
          if (value === 'win32') expect(() => resolveOptions({ args: [argument] }), argument).toThrow(/must not set/);
          else expect(resolveOptions({ args: [argument] }).args, argument).toEqual([argument]);
        }
      }
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    [{ browser: 'webkit' }, /'chromium' or 'firefox'/],
    [{ executablePath: ' ' }, /executablePath/],
    [{ viewport: { width: 0, height: 10 } }, /viewport/],
    [{ deviceScaleFactor: 0 }, /deviceScaleFactor/],
    [{ userAgent: '' }, /userAgent/],
    [{ userAgent: 'Bad\nUA' }, /control character/],
    [{ locale: 'not a locale' }, /BCP 47/],
    [{ timezoneId: '+01:00' }, /IANA time zone/],
    [{ colorScheme: 'sepia' }, /colorScheme/],
    [{ reducedMotion: 'fast' }, /reducedMotion/],
    [{ initScripts: ['ok', 42] }, /initScripts/],
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ unknownOption: true }, /unknownOption/],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as unknown as BidiOptions)).toThrow(message);
  });
});

describe('bidi().validate', () => {
  const { validate } = bidi();
  const url = 'http://localhost:3000';
  const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) });

  it('takes an http(s) app.url and refuses an app it cannot open as declared', () => {
    expect(() => validate!({ url }, {})).not.toThrow();
    expect(() => validate!({}, {})).toThrow(refused(/needs app\.url/));
    expect(() => validate!({ url, bundleId: 'com.example' }, {})).toThrow(refused(/declares app\.bundleId/));
    expect(() => validate!({ url, permissions: 'all' }, {})).not.toThrow();
    expect(() => validate!({ url, permissions: { geolocation: 'grant' } }, {})).not.toThrow();
    expect(() => validate!({ url, permissions: { geolocation: 'deny' } }, {})).toThrow(refused(/only grants/));
    expect(() => validate!({ url, permissions: { bogus: 'grant' } }, {})).toThrow(refused(/app\.permissions/));
    expect(() => validate!({ url, linkBase: 'myapp://' }, {})).toThrow(refused(/app\.linkBase/));
    expect(() => validate!({ url, identity: 'shop', environment: 'staging' }, {})).not.toThrow();
    expect(() => validate!({ url, ulr: 'http://localhost:3001' }, {})).toThrow(refused(/app has unknown key "ulr"/));
  });

  it('accepts file: apps (without headers or basicAuth), basicAuth, headers, and credentialOrigins', () => {
    expect(() => validate!({ url: 'file:///tmp/site/index.html' }, { fileApp: true })).not.toThrow();
    expect(() => bidi({ headers: { 'X-Token': 'a' } }).validate!({ url: 'file:///tmp/site/index.html' }, { fileApp: true })).toThrow(refused(/file app\.url/));
    expect(() => validate!({ url: 'file:///tmp/site/index.html', basicAuth: { username: 'ada', password: 'pw' } }, { fileApp: true })).toThrow(refused(/file app\.url/));
    expect(() => validate!({ url, basicAuth: { username: 'ada', password: 'synthetic' } }, {})).not.toThrow();
    expect(() => bidi({ credentialOrigins: ['https://api.example.com'] }).validate!({ url }, {})).toThrow(refused(/requires bidi\(\{ headers \}\)/));
    expect(() => bidi({ headers: { 'X-Token': 'abc' }, credentialOrigins: ['https://api.example.com'] }).validate!({ url }, {})).not.toThrow();
    expect(() => bidi({ headers: { 'user-agent': 'a' }, userAgent: 'b' })).toThrow(/conflict/);
    expect(() => bidi({ headers: { 'accept-language': 'en' }, locale: 'de-DE' })).toThrow(/conflict/);
    expect(() => bidi({ credentialOrigins: ['https://*.example.com'] })).toThrow(/exact origin/);
  });
});
