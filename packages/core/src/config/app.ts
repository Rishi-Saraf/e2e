/**
 * Per-target app resolution: the `app` a target declares, its core fields
 * checked here where an error can name the target and the rest by the
 * target's engine, then resolved on the port the run assigned when `app.url`
 * asked for a free one.
 */

import type { Engine, EngineApp, EngineAppDeclaration, EngineBasicAuth } from '../engine/index.ts';
import { ConfigurationError, errorMessage, isE2EError } from '../internal/errors.ts';
import { describeType, isRecord, obj } from '../internal/objects.ts';
import { isSecret } from '../secrets.ts';
import { rejectUnknownKeys } from '../internal/options.ts';
import { isFileBase, isImplicitTestHost, namesFile, normalizeBaseUrl, requestsFreePort, siteOf, withPort, type NormalizedBaseUrl } from '../internal/urls.ts';
import { isSecretValue, secretValueProblem } from './secrets.ts';

/** A target's `app` as checked: the core fields' shapes, and what the engine's `validate` accepted; nothing resolved yet. */
export interface TargetAppDeclaration {
  readonly url: string | undefined;
  readonly basicAuth: EngineBasicAuth | undefined;
  readonly identity: string | undefined;
  readonly environment: 'test' | 'staging' | 'production' | undefined;
  /** The identity the engine's `validate` returned for the app, if any. */
  readonly appIdentity: string | undefined;
  /** What the engine's `validate` accepted, every field but `command` and `readyUrl`, and what `EngineApp.declared` hands it back. */
  readonly declared: EngineAppDeclaration;
}

/**
 * A declared URL with port 0 asks the run for a free port on its loopback
 * host. `port` is the one the run assigned, undefined until it did: a config
 * resolved outside a run (`e2e list`, the cache CLI) keeps the `:0` URL.
 */
export interface PortRequest {
  /** The hostname to bind, as the URL spelled it. */
  readonly host: string;
  readonly port: number | undefined;
}

/**
 * The app one target drives, as the harness resolved the target's `app`
 * declaration. Navigation policy, cache and session identity, the report's
 * target record, the engine's app info, and the app process all read from
 * here; a target that declares nothing gets the empty resolution.
 */
export interface ResolvedApp {
  /** Normalized base URL on the run's port; undefined for a surface without addressable locations. */
  readonly base: NormalizedBaseUrl | undefined;
  /** The free-port request the declared URL made; undefined when it names a port or there is no URL. */
  readonly portRequest: PortRequest | undefined;
  /**
   * The site of the base URL, as `siteOf` reads it: whose child frames
   * observations read. Undefined without a URL, which is no policy at all.
   */
  readonly site: string | undefined;
  readonly environment: 'test' | 'staging' | 'production';
  /**
   * Stable identity keying cache and session entries: the declared identity,
   * else the base URL's origin and path as declared (a free port still 0),
   * else the identity the engine's `validate` returned. Undefined when there
   * is none of them, so entries key on the target and environment alone.
   */
  readonly identity: string | undefined;
  /** The identity the engine's `validate` returned: the app it pins, such as a bundle id or a build path. */
  readonly appIdentity: string | undefined;
  /** HTTP Basic credentials for the app's origin, as declared: a plain password is registered as a static secret at config load. */
  readonly basicAuth: EngineBasicAuth | undefined;
  /** What the engine's `validate` accepted, as written; `engineApp` hands it to the engine. */
  readonly declared: EngineAppDeclaration;
  readonly unreachableHint?: string;
}

const ENVIRONMENTS: ReadonlySet<unknown> = new Set(['test', 'staging', 'production']);

/** A present value that is not a non-empty string is a config error naming the field. */
export function nonEmptyString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be a non-empty string`);
  }
  return value;
}

/** Check automation settings before handing platform-specific fields to the engine. */
export function checkTargetApp(targetName: string, engine: Engine, rest: Record<string, unknown>, overrides?: object): TargetAppDeclaration {
  const where = `target "${targetName}" app`;
  const environment = rest['environment'];
  if (environment !== undefined && !isEnvironment(environment)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where}.environment must be one of test, staging, production, got ${JSON.stringify(environment)}`);
  }
  const url = nonEmptyString(rest['url'], `${where}.url`);
  const fileApp = url !== undefined && namesFile(url);
  const basicAuth = checkBasicAuth(rest['basicAuth'], url, fileApp, where);
  const identity = nonEmptyString(rest['identity'], `${where}.identity`);
  // The engine's fields pass as written; core's as checked, without the ones left unset.
  const engineDeclaration: EngineAppDeclaration = obj({ ...rest, url, basicAuth, identity, environment });
  return {
    url,
    basicAuth,
    identity,
    environment,
    appIdentity: validateApp(targetName, engine, withheldPassword(engineDeclaration), fileApp, overrides),
    declared: engineDeclaration,
  };
}

/** True for an `environment` a target's app takes. */
function isEnvironment(value: unknown): value is 'test' | 'staging' | 'production' {
  return ENVIRONMENTS.has(value);
}

/** What `validate` reads in place of `basicAuth.password`. */
const WITHHELD_PASSWORD = '<withheld>';

/**
 * The declaration as `validate` sees it: `basicAuth.password` is a
 * placeholder, so an engine's config error can never echo the credential.
 * An engine checks there whether the app sends Basic credentials at all; the
 * password itself reaches `launch`.
 */
function withheldPassword(declared: EngineAppDeclaration): EngineAppDeclaration {
  const { basicAuth } = declared;
  return basicAuth === undefined ? declared : { ...declared, basicAuth: { username: basicAuth.username, password: WITHHELD_PASSWORD } };
}

/**
 * Runs the engine's `validate` on the declaration and returns the
 * `appIdentity` it gave. A throw is rethrown as a config error prefixed with
 * the target's name, keeping a runner error's code.
 */
function validateApp(targetName: string, engine: Engine, declared: EngineAppDeclaration, fileApp: boolean, overrides?: object): string | undefined {
  let result: unknown;
  try {
    result = engine.validate?.(declared, obj({ fileApp: fileApp || undefined, overrides }));
  } catch (cause) {
    throw new ConfigurationError(isE2EError(cause) ? cause.code : 'INVALID_CONFIG', `target "${targetName}": ${errorMessage(cause)}`, { cause });
  }
  const appIdentity = isRecord(result) ? result['appIdentity'] : undefined;
  if (appIdentity !== undefined && (typeof appIdentity !== 'string' || appIdentity === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}": engine "${engine.name}" validate returned an appIdentity that is not a non-empty string`);
  }
  return appIdentity;
}

/**
 * `app.basicAuth`: a username without `:` (RFC 7617) and a password that is
 * a non-empty string or a `secrets.get()` handle, for an app whose `url` has
 * an origin to send them to. Messages never echo either value.
 */
function checkBasicAuth(value: unknown, url: string | undefined, fileApp: boolean, where: string): EngineBasicAuth | undefined {
  if (value === undefined) return undefined;
  const label = `${where}.basicAuth`;
  if (!isRecord(value)) throw new ConfigurationError('INVALID_CONFIG', `${label} must be an object of { username, password }, got ${describeType(value)}`);
  rejectUnknownKeys(label, value, ['username', 'password']);
  const { username, password } = value;
  if (typeof username !== 'string' || username === '') throw new ConfigurationError('INVALID_CONFIG', `${label}.username must be a non-empty string`);
  if (username.includes(':')) throw new ConfigurationError('INVALID_CONFIG', `${label}.username must not contain ":"`);
  if (!(typeof password === 'string' && password !== '') && !isSecret(password)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.password must be a non-empty string or secrets.get(name)`);
  }
  // Redacted wherever it shows, so a short one would rewrite ordinary text across the process.
  if (typeof password === 'string' && !isSecretValue(password)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.password ${secretValueProblem(password)}; or use secrets.get(name)`);
  }
  if (url === undefined || fileApp) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} goes to the origin of app.url, and ${url === undefined ? 'the target declares no url' : 'a file url has none'}`);
  }
  return { username, password };
}

/** Keep identity based on the declared URL when a caller binds a free port. */
function urlIdentity(base: NormalizedBaseUrl | undefined): string | undefined {
  if (base === undefined) return undefined;
  return isFileBase(base) ? base.href : `${base.origin}${base.basePath}`;
}

export function resolveApp(app: TargetAppDeclaration, port?: number): ResolvedApp {
  const declaredBase = app.url === undefined ? undefined : normalizeBaseUrl(app.url);
  const portRequest =
    declaredBase === undefined || !requestsFreePort(declaredBase) ? undefined : { host: new URL(declaredBase.href).hostname, port };
  const base = declaredBase !== undefined && portRequest?.port !== undefined ? withPort(declaredBase, portRequest.port) : declaredBase;
  // A file has no host: no site to read frames on, no origin, and nothing to poll.
  const file = isFileApp({ base });
  const hostname = base === undefined || file ? undefined : new URL(base.href).hostname;

  return {
    base,
    portRequest,
    site: hostname === undefined ? undefined : siteOf(hostname),
    environment: app.environment ?? (hostname !== undefined && !isImplicitTestHost(hostname) ? 'production' : 'test'),
    identity: app.identity ?? urlIdentity(declaredBase) ?? app.appIdentity,
    appIdentity: app.appIdentity,
    basicAuth: app.basicAuth,
    declared: app.declared,
  };
}

/** Whether the target's app is a file the browser opens from disk. */
export function isFileApp(app: Pick<ResolvedApp, 'base'>): boolean {
  return app.base !== undefined && isFileBase(app.base);
}

/**
 * The app as an engine receives it: its base URL, origin, and site policy, and the
 * declaration `validate` accepted, without `basicAuth`: the resolved
 * credentials reach `open()` alone. A free port the run has not assigned yet (`e2e doctor` assigns
 * none) leaves the origin out rather than report it on port `0`.
 */
export function engineApp(app: ResolvedApp): EngineApp {
  const { base, portRequest, site } = app;
  const { basicAuth: _basicAuth, ...declared } = app.declared;
  const unassigned = portRequest !== undefined && portRequest.port === undefined;
  const resolvable = unassigned ? undefined : base;
  // A file has no origin to scope a credential to.
  const origin = resolvable === undefined || isFileBase(resolvable) ? undefined : resolvable.origin;
  return obj({ origin, base: resolvable, site, declared });
}
