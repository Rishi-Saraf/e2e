/**
 * What the BiDi engine is given: its options, checked once at config load.
 * The app under test is the target's `app` (`url`, `permissions`); these
 * options say which browser the engine launches and how it emulates and reads pages.
 */

import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { validateInitScripts, type BidiInitScript } from './init-scripts.ts';
import type { BrowserName } from './install/index.ts';
import { MEDIA_KEYS, mediaProblem, type BidiMedia } from './media.ts';
import { normalizeConfiguredHeaders, originProblem } from './protected-app.ts';
import { headerProblem } from './route-options.ts';

/** A viewport size in CSS pixels. */
export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/** Frame size and JPEG quality for video recordings. */
export interface BidiScreencastOptions {
  /** Frame size in whole pixels; defaults to the tab's viewport size. */
  readonly size?: ViewportSize | undefined;
  /** JPEG quality of each captured frame, integer 0 through 100. */
  readonly quality?: number | undefined;
}

/** Control characters forbidden in HTTP header field values (RFC 9110) and User-Agent strings. */
// oxlint-disable-next-line no-control-regex -- RFC 9110 field-value control characters
const FIELD_VALUE_CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

/**
 * Options of the BiDi engine. Every optional value also accepts `undefined`,
 * so values read straight from `process.env` need no conditional spread.
 */
export interface BidiOptions {
  /** The browser to launch: `'chromium'` (Chrome for Testing, through the chromium-bidi mapper) or `'firefox'`. Default `'chromium'`. */
  readonly browser?: BrowserName | undefined;
  /**
   * The browser executable to launch instead of the pinned build the engine
   * downloads: absolute, or relative to the project root.
   */
  readonly executablePath?: string | undefined;
  /** Extra command-line arguments for the browser. */
  readonly args?: readonly string[] | undefined;
  /**
   * Whether a locally launched Chromium runs with its OS sandbox on; default
   * `true` on macOS and Windows, `false` on Linux.
   */
  readonly chromiumSandbox?: boolean | undefined;
  /**
   * The viewport of every context's tabs, in CSS pixels. Default 1280 by 720.
   * `null` emulates no size: the page fills the browser window until `context.setViewport` sets one.
   */
  readonly viewport?: ViewportSize | null | undefined;
  /**
   * Device pixels per CSS pixel on every context's tabs (`window.devicePixelRatio`).
   * Requires a viewport size (`viewport: null` refuses it).
   */
  readonly deviceScaleFactor?: number | undefined;
  /** Frame size and JPEG quality for video recordings (`config.video` / `screen.startRecording`). */
  readonly screencast?: BidiScreencastOptions | undefined;
  /** The attribute `getByTestId` reads. Default `data-testid`. */
  readonly testIdAttribute?: string | undefined;
  /** HTTP headers added to every request bound for `app.url`'s origin or one listed in `credentialOrigins`. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Additional exact `http:`/`https:` origins that receive configured `headers` and `app.basicAuth`. */
  readonly credentialOrigins?: readonly string[] | undefined;
  /** The `User-Agent` every context sends and `navigator.userAgent` reports. */
  readonly userAgent?: string | undefined;
  /** The BCP 47 locale tag every context runs in, such as `'de-DE'`. */
  readonly locale?: string | undefined;
  /** The IANA time zone every context runs in, such as `'Europe/Berlin'`. */
  readonly timezoneId?: string | undefined;
  /** The `prefers-color-scheme` emulated from first paint: `'light'`, `'dark'`, or `'no-preference'`. */
  readonly colorScheme?: BidiMedia['colorScheme'] | undefined;
  /** The `prefers-reduced-motion` emulated from first paint: `'reduce'` or `'no-preference'`. */
  readonly reducedMotion?: BidiMedia['reducedMotion'] | undefined;
  /**
   * Scripts every document runs before the page's own, in every tab and frame:
   * JavaScript source, a `{ path }` relative to the project root, or a function.
   */
  readonly initScripts?: readonly BidiInitScript[] | undefined;
  /**
   * Launches the browser with WebMCP enabled (`--enable-features=WebMCP` on Chromium,
   * `dom.modelcontext.*` preferences on Firefox), so `context.webmcp` can list and call tools.
   */
  readonly webmcp?: boolean | undefined;
  /**
   * How long the engine waits after an action the agent took before the
   * agent observes again, in milliseconds; `false` skips the wait. A test's
   * own steps never wait: `expect` polls their outcome. Default 100.
   */
  readonly settle?: number | false | undefined;
}

const OPTION_KEYS = Object.keys({
  browser: true,
  executablePath: true,
  args: true,
  chromiumSandbox: true,
  viewport: true,
  deviceScaleFactor: true,
  screencast: true,
  testIdAttribute: true,
  headers: true,
  credentialOrigins: true,
  userAgent: true,
  locale: true,
  timezoneId: true,
  colorScheme: true,
  reducedMotion: true,
  initScripts: true,
  webmcp: true,
  settle: true,
} satisfies Record<keyof BidiOptions, true>);

/** The options with defaults applied. */
export interface ResolvedBidiOptions {
  readonly browser: BrowserName;
  readonly executablePath?: string;
  readonly args: readonly string[];
  readonly chromiumSandbox: boolean;
  readonly viewport: ViewportSize | null;
  readonly deviceScaleFactor?: number;
  readonly screencast?: BidiScreencastOptions;
  readonly testIdAttribute: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentialOrigins?: readonly string[];
  readonly userAgent?: string;
  readonly locale?: string;
  readonly timezoneId?: string;
  readonly colorScheme?: BidiMedia['colorScheme'];
  readonly reducedMotion?: BidiMedia['reducedMotion'];
  readonly initScripts: readonly BidiInitScript[];
  readonly webmcp: boolean;
  readonly settleMs: number;
}

const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 720 };
const DEFAULT_SETTLE_MS = 100;

/**
 * Why the engine refuses an argument it owns, or undefined: the profile every
 * launch gets fresh, the endpoint it drives the browser through, and headless
 * mode. Both browsers read a switch after one dash or two, Firefox in any
 * case; on Windows Chromium also reads `/` as the prefix and folds the case,
 * and trims U+0085 (NEXT LINE), which `trim()` keeps.
 */
function ownedArgument(argument: string): string | undefined {
  const trimmed = process.platform === 'win32' ? windowsTrim(argument).replace(/^\//, '-') : argument.trim();
  if (/^--?(user-data-dir|profile)(=|$)/i.test(trimmed)) return `must not set ${argument}: the engine launches every browser on a fresh profile of its own`;
  if (/^--?remote-debugging-(port|pipe)(=|$)/i.test(trimmed)) return `must not set ${argument}: the engine opens the endpoint it drives the browser through itself`;
  if (/^--?(headless|no-headless)(=|$)/i.test(trimmed)) return `must not set ${argument}: run with --headed to see the browser`;
  return undefined;
}

/** Trims whitespace and U+0085 from both ends, by index: a regex with an end anchor retries from every position of a long run inside the argument. */
function windowsTrim(argument: string): string {
  const blank = (character: string | undefined): boolean => character !== undefined && (character === '\u0085' || character.trim() === '');
  let start = 0;
  let end = argument.length;
  while (start < end && blank(argument[start])) start += 1;
  while (end > start && blank(argument[end - 1])) end -= 1;
  return argument.slice(start, end);
}

function isLanguageTag(tag: string): boolean {
  try {
    const { language } = new Intl.Locale(tag);
    return language !== undefined && language !== 'und';
  } catch {
    return false;
  }
}

function isTimeZone(timeZone: string): boolean {
  if (/^[+-]/.test(timeZone)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    return resolved === timeZone || resolved.toLowerCase() !== timeZone.toLowerCase();
  } catch {
    return false;
  }
}

/** Checks the options and applies the defaults. */
export function resolveOptions(options: BidiOptions): ResolvedBidiOptions {
  if (typeof options !== 'object' || options === null) throw new ConfigurationError('INVALID_CONFIG', 'bidi() takes an options object');
  rejectUnknownKeys('bidi()', options, OPTION_KEYS);
  // Only a missing value defaults: a null one (from JSON an agent wrote for e2e mcp) is a config error.
  const browser = options.browser === undefined ? 'chromium' : options.browser;
  if (browser !== 'chromium' && browser !== 'firefox') throw new ConfigurationError('INVALID_CONFIG', `bidi({ browser }) is 'chromium' or 'firefox', not ${JSON.stringify(browser)}`);
  if (options.executablePath !== undefined && (typeof options.executablePath !== 'string' || options.executablePath.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'bidi({ executablePath }) takes the path of a browser executable');
  }
  const args = options.args === undefined ? [] : options.args;
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ args }) takes an array of strings');
  const owned = args.map(ownedArgument).find((reason) => reason !== undefined);
  if (owned !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ args }) ${owned}`);
  if (options.chromiumSandbox !== undefined && typeof options.chromiumSandbox !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ chromiumSandbox }) must be a boolean, got ${JSON.stringify(options.chromiumSandbox)}`);
  }
  const chromiumSandbox = options.chromiumSandbox ?? process.platform !== 'linux';
  const viewport = options.viewport === undefined ? DEFAULT_VIEWPORT : options.viewport;
  if (viewport !== null && !isSize(viewport)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ viewport }) takes { width, height }, whole CSS pixels above 0, or null');
  if (options.deviceScaleFactor !== undefined) {
    if (typeof options.deviceScaleFactor !== 'number' || !Number.isFinite(options.deviceScaleFactor) || options.deviceScaleFactor <= 0) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ deviceScaleFactor }) must be a number above 0');
    }
    if (viewport === null) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ deviceScaleFactor }) needs a viewport size; viewport: null leaves the window at its own scale');
    }
  }
  let screencast: BidiScreencastOptions | undefined;
  if (options.screencast !== undefined) {
    if (typeof options.screencast !== 'object' || options.screencast === null || Array.isArray(options.screencast)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ screencast }) must be a plain object: { size?, quality? }');
    }
    rejectUnknownKeys('bidi({ screencast })', options.screencast, ['size', 'quality']);
    const { size, quality } = options.screencast;
    if (size !== undefined && !isSize(size)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ screencast: { size } }) must be { width, height } in whole pixels, each at least 1');
    }
    if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ screencast: { quality } }) must be an integer from 0 through 100');
    }
    screencast = {
      ...(size === undefined ? {} : { size: { width: size.width, height: size.height } }),
      ...(quality === undefined ? {} : { quality }),
    };
  }
  const testIdAttribute = options.testIdAttribute === undefined ? 'data-testid' : options.testIdAttribute;
  if (typeof testIdAttribute !== 'string' || !/^[A-Za-z_:][-A-Za-z0-9_:.]*$/.test(testIdAttribute)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ testIdAttribute }) takes an attribute name, such as "data-testid"');
  let headers: Readonly<Record<string, string>> | undefined;
  if (options.headers !== undefined) {
    if (typeof options.headers !== 'object' || options.headers === null || Array.isArray(options.headers)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ headers }) must be an object of header name to value');
    }
    for (const [name, value] of Object.entries(options.headers)) {
      const problem = headerProblem(name, value);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ headers }) ${problem}`);
    }
    headers = normalizeConfiguredHeaders(options.headers);
  }
  let credentialOriginsList: readonly string[] | undefined;
  if (options.credentialOrigins !== undefined) {
    if (!Array.isArray(options.credentialOrigins)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ credentialOrigins }) must be an array of origins such as "https://preview.example.com"');
    }
    for (const [index, origin] of options.credentialOrigins.entries()) {
      const problem = originProblem(origin);
      if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `bidi({ credentialOrigins })[${index}] ${problem}`);
    }
    credentialOriginsList = [...options.credentialOrigins];
  }
  if (options.userAgent !== undefined) {
    if (typeof options.userAgent !== 'string' || options.userAgent === '') {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) must be a non-empty string');
    }
    if (FIELD_VALUE_CONTROL.test(options.userAgent)) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) must not contain a control character');
    }
    if (headers !== undefined && 'user-agent' in headers) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ userAgent }) and a user-agent header in bidi({ headers }) conflict; set userAgent only');
    }
  }
  if (options.locale !== undefined) {
    if (typeof options.locale !== 'string' || options.locale === '' || !isLanguageTag(options.locale)) {
      throw new ConfigurationError('INVALID_CONFIG', `bidi({ locale }) must be a BCP 47 language tag such as "de-DE", got ${JSON.stringify(options.locale)}`);
    }
    if (headers !== undefined && 'accept-language' in headers) {
      throw new ConfigurationError('INVALID_CONFIG', 'bidi({ locale }) and an accept-language header in bidi({ headers }) conflict; set locale only');
    }
  }
  if (options.timezoneId !== undefined && (typeof options.timezoneId !== 'string' || options.timezoneId === '' || !isTimeZone(options.timezoneId))) {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ timezoneId }) must be an IANA time zone such as "Europe/Berlin", got ${JSON.stringify(options.timezoneId)}`);
  }
  for (const key of MEDIA_KEYS) {
    const problem = mediaProblem((name) => `bidi({ ${name} })`, key, options[key]);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  }
  if (options.initScripts !== undefined) validateInitScripts(options.initScripts);
  if (options.webmcp !== undefined && typeof options.webmcp !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `bidi({ webmcp }) must be true or false, got ${JSON.stringify(options.webmcp)}`);
  }
  const settle = options.settle === undefined ? DEFAULT_SETTLE_MS : options.settle;
  if (settle !== false && (typeof settle !== 'number' || !Number.isFinite(settle) || settle < 0)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ settle }) takes milliseconds, or false');
  return {
    browser,
    ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
    args: [...args],
    chromiumSandbox,
    viewport: viewport === null ? null : { width: viewport.width, height: viewport.height },
    ...(options.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: options.deviceScaleFactor }),
    ...(screencast === undefined ? {} : { screencast }),
    testIdAttribute,
    ...(headers === undefined ? {} : { headers }),
    ...(credentialOriginsList === undefined ? {} : { credentialOrigins: credentialOriginsList }),
    ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
    ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
    ...(options.colorScheme === undefined ? {} : { colorScheme: options.colorScheme }),
    ...(options.reducedMotion === undefined ? {} : { reducedMotion: options.reducedMotion }),
    initScripts: options.initScripts === undefined ? [] : [...options.initScripts],
    webmcp: options.webmcp === true,
    settleMs: settle === false ? 0 : settle,
  };
}

/** Whether a value is a size of whole CSS pixels above 0. */
export function isSize(value: unknown): value is ViewportSize {
  if (typeof value !== 'object' || value === null) return false;
  const { width, height } = value as Record<string, unknown>;
  return Number.isInteger(width) && Number.isInteger(height) && (width as number) > 0 && (height as number) > 0;
}
