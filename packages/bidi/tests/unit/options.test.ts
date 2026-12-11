import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions({})).toEqual({ browser: 'chromium', args: [], viewport: { width: 1280, height: 720 }, testIdAttribute: 'data-testid', settleMs: 100, touchscreen: false });
  });

  it('keeps given values, and reads settle: false as no wait', () => {
    expect(resolveOptions({ browser: 'firefox', executablePath: '/opt/firefox', args: ['--lang=pl'], viewport: { width: 800, height: 600 }, settle: false, testIdAttribute: 'data-test', touchscreen: false })).toEqual({
      browser: 'firefox',
      executablePath: '/opt/firefox',
      args: ['--lang=pl'],
      viewport: { width: 800, height: 600 },
      testIdAttribute: 'data-test',
      settleMs: 0,
      touchscreen: false,
    });
  });

  it('refuses touchscreen: true on Firefox, which cannot emulate a touchscreen over WebDriver BiDi, and accepts it on Chromium', () => {
    expect(() => resolveOptions({ browser: 'firefox', touchscreen: true })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("Use browser: 'chromium'") }));
    expect(resolveOptions({ touchscreen: true })).toMatchObject({ browser: 'chromium', touchscreen: true });
  });

  it('accepts undefined for every option, as read from the environment', () => {
    expect(resolveOptions({ browser: undefined, executablePath: undefined, args: undefined, viewport: undefined, testIdAttribute: undefined, settle: undefined, touchscreen: undefined })).toEqual(resolveOptions({}));
  });

  it.each(['browser', 'executablePath', 'args', 'viewport', 'testIdAttribute', 'settle', 'touchscreen'])('refuses %s: null rather than taking the default', (key) => {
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
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ touchscreen: 'yes' }, /touchscreen/],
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
    expect(() => validate!({ url, permissions: { geolocation: 'grant' } }, {})).toThrow(refused(/app\.permissions/));
    expect(() => validate!({ url, linkBase: 'myapp://' }, {})).toThrow(refused(/app\.linkBase/));
    expect(() => validate!({ url, identity: 'shop', environment: 'staging' }, {})).not.toThrow();
    expect(() => validate!({ url, ulr: 'http://localhost:3001' }, {})).toThrow(refused(/app has unknown key "ulr"/));
  });

  it('refuses a file app and basic-auth credentials rather than open the one or drop the other', () => {
    expect(() => validate!({ url: 'file:///tmp/site/index.html' }, { fileApp: true })).toThrow(refused(/names a file for app\.url/));
    expect(() => validate!({ url, basicAuth: { username: 'ada', password: 'synthetic' } }, {})).toThrow(refused(/app\.basicAuth/));
  });
});
