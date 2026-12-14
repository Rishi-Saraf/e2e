/**
 * The links a device opens: `app.linkBase` as a target declares it, the
 * link `navigate` (the agent's `navigate` verb) opens, the
 * scheme rule `screen.navigate` applies, the label a link enters the report
 * under, and the guard that keeps a link out of `app.open`.
 *
 * A device link may be any app's custom scheme. Every one of them refuses
 * the schemes that read local content or inline a document, and the browser
 * wrappers (`view-source:file:...`, `blob:`, `filesystem:`) that carry one
 * inside; `navigate` narrows that further (`navigationLink`).
 */

import { ConfigurationError, TestError } from '@e2e-dev/core/engine';

/** The schemes a device link may not take: the ones that read local content or inline a document, and the browser wrappers that carry one inside. */
const REFUSED_LINK_SCHEMES: ReadonlySet<string> = new Set(['file:', 'data:', 'javascript:', 'view-source:', 'blob:', 'filesystem:']);

/** Whether a link's scheme (`URL.protocol`, with its colon) is one no app link may take. */
function isRefusedLinkScheme(protocol: string): boolean {
  return REFUSED_LINK_SCHEMES.has(protocol.toLowerCase());
}

/**
 * What agent-device opens as a URL instead of resolving as an app: a
 * `scheme:rest` string with no whitespace. Every string the device would
 * route as a link matches; a display name with a space (`Notes: Pro`) does
 * not.
 */
const LINK_SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*):\S+$/;

/** Whether agent-device would open this string as a URL rather than resolve it as an app. */
export function isLink(value: string): boolean {
  return LINK_SHAPE.test(value.trim());
}

/** Android's own content and intent links: either can reach another app's data or start any activity, so no test link opens one. */
const DEVICE_REFUSED_SCHEMES: ReadonlySet<string> = new Set(['intent:', 'content:']);

function denyForbiddenScheme(protocol: string): void {
  if (isRefusedLinkScheme(protocol) || DEVICE_REFUSED_SCHEMES.has(protocol.toLowerCase())) {
    throw new ConfigurationError('POLICY_DENIED', `forbidden URL scheme: ${protocol}`);
  }
}

/**
 * Parses a link a test asked to open. A string that is not an absolute URL
 * is `INVALID_ARGUMENT`; a `file:`, `data:`, `javascript:`, `view-source:`,
 * `blob:`, `filesystem:`, `intent:`, or `content:` link is `POLICY_DENIED`. The message never echoes the input: a malformed link can carry
 * a magic-link token in its query, path, or userinfo, and nothing about a
 * string that failed to parse says which part is safe to repeat.
 */
export function linkTarget(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TestError(
      'INVALID_ARGUMENT',
      'screen.navigate needs a path or an absolute URL such as myapp://orders/42 or https://example.com/verify',
    );
  }
  denyForbiddenScheme(url.protocol);
  return url;
}

/**
 * Refuses a link handed to `openApp`, which opens an app by bundle id,
 * package, or display name. agent-device opens any `scheme:rest` string as
 * a URL, so the check runs before the device sees it: a link with a
 * forbidden scheme is `POLICY_DENIED` as it is for `screen.navigate`, any
 * other link is `INVALID_ARGUMENT` pointing at `screen.navigate`. The message
 * never echoes the link, whose query may carry a magic-link token.
 */
export function assertAppId(app: string): void {
  const link = LINK_SHAPE.exec(app.trim());
  if (link === null) return;
  denyForbiddenScheme(`${(link[1] ?? '').toLowerCase()}:`);
  throw new TestError(
    'INVALID_ARGUMENT',
    'an app opens by bundle id, package, or display name; open a deep link or web link with screen.navigate',
  );
}

/** What the report shows for a link that did not parse, or an app id that looks like a link. */
const LINK_PLACEHOLDER = '<link>';

/**
 * The link as the report shows it: parsed with the parser `screen.navigate` opens
 * it with, then without its userinfo, query, or fragment, any of which may
 * carry a credential (a magic link's one-time token, a `user:password@`
 * login), as `printableUrl` does on the web. A step label is kept for as long
 * as the report is. A string that fails to parse is never echoed, as
 * `linkTarget` never echoes it, and the label is a placeholder.
 */
export function linkLabel(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return LINK_PLACEHOLDER;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

/**
 * The label of an `openApp` step: the app id as it is. `assertAppId` refuses
 * a link, but the step is labeled before it runs, so a string shaped like a
 * link gets the placeholder instead of whatever userinfo it carries.
 */
export function appLabel(app: string): string {
  return isLink(app) ? LINK_PLACEHOLDER : app;
}

/** An absolute link: `scheme:` and the rest. */
const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * `app.linkBase` as a target declares it: an absolute URL, or a bare custom
 * scheme (`shopapp://`), with no query or fragment for a path to land after.
 * The message never echoes the value: it may carry a token.
 */
export function checkLinkBase(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase must be a non-empty string');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase must be an absolute URL such as https://shop.example.com or a scheme such as shopapp://');
  }
  if (isRefusedLinkScheme(url.protocol)) throw new ConfigurationError('INVALID_CONFIG', `app.linkBase names a refused scheme, ${url.protocol}`);
  // Checked on the raw string, which a path joins as written: the URL parser trims whitespace and drops an empty `?` or `#`.
  if (/[?#]/.test(value)) throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase must have no query or fragment: a path joins its end');
  if (value.trim() !== value) throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase must have no surrounding whitespace');
  return value;
}

/**
 * The link a path opens under a link base: an absolute link as given, else
 * the path joined to the base with one slash, none after a bare scheme
 * (`shopapp://` and `/orders/42` join to `shopapp://orders/42`).
 */
export function joinLink(linkBase: string, link: string): string {
  if (HAS_SCHEME.test(link)) return link;
  const tail = link.replace(/^\/+/, '');
  if (linkBase.endsWith('://')) return `${linkBase}${tail}`;
  return `${linkBase.replace(/\/+$/, '')}/${tail}`;
}

const WEB_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * The link `navigate` opens for `input`, as the agent wrote it. With a link base, a path joins it, and a link may take http(s)
 * or the base's own scheme; without one, a path is `APP_URL_REQUIRED` and a
 * link may take http(s) alone. A link with credentials is refused: they
 * would reach the report and the cache. The agent names the link and a screen can
 * tell it to, so any other scheme (`tel:`, `sms:`, another app's) would let
 * app content dial, text, or run something on the device; a test opens one
 * with `screen.navigate`.
 */
export function navigationLink(input: string, linkBase: string | undefined): URL {
  const trimmed = input.trim();
  if (linkBase === undefined && !HAS_SCHEME.test(trimmed)) {
    throw new ConfigurationError('APP_URL_REQUIRED', `navigation needs app.linkBase to join a path to; the target declares none`);
  }
  let url: URL;
  try {
    url = new URL(linkBase === undefined ? trimmed : joinLink(linkBase, trimmed));
  } catch {
    // Never echoed: a link that failed to parse may carry a token anywhere.
    throw new ConfigurationError('POLICY_DENIED', 'navigate needs a well-formed link');
  }
  denyForbiddenScheme(url.protocol);
  // A path joined to a bare scheme reads its first segment as the authority, so `user:pass@host/path` would become userinfo.
  if (url.username !== '' || url.password !== '') throw new ConfigurationError('POLICY_DENIED', 'navigate refuses a link with credentials');
  const own = linkBase === undefined ? undefined : new URL(linkBase).protocol;
  if (!WEB_SCHEMES.has(url.protocol) && url.protocol !== own) {
    const allowed = own === undefined ? 'http(s); declare app.linkBase to open a path or a link on its scheme' : `http(s) or the link base's ${own}`;
    throw new ConfigurationError('POLICY_DENIED', `forbidden URL scheme: ${url.protocol}; navigate takes ${allowed}`);
  }
  return url;
}

/**
 * The link `screen.navigate` opens for `input`: a link of any scheme but a
 * refused one, as `linkTarget` parses it, or a path joined to `app.linkBase`
 * (`APP_URL_REQUIRED` without one).
 */
export function screenLink(input: string, linkBase: string | undefined): URL {
  if (typeof input !== 'string') throw new TestError('INVALID_ARGUMENT', 'screen.navigate takes the link or path to open, as a string');
  const trimmed = input.trim();
  if (HAS_SCHEME.test(trimmed)) return linkTarget(trimmed);
  if (linkBase === undefined) {
    throw new ConfigurationError('APP_URL_REQUIRED', `screen.navigate() needs app.linkBase to join a path to; the target declares none`);
  }
  return linkTarget(joinLink(linkBase, trimmed));
}

/** Resolve first: joining a path to a bare scheme can turn its first segment into userinfo. */
export function screenLinkLabel(input: string, linkBase?: string): string {
  if (typeof input !== 'string') return typeof input;
  const trimmed = input.trim();
  return linkLabel(linkBase === undefined ? trimmed : joinLink(linkBase, trimmed));
}
