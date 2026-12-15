/**
 * The secrets a target's `app.basicAuth` brings: a plain-string password is
 * registered as a static secret so redaction covers it, and a
 * `secrets.get()` handle must name a configured secret.
 */

import { ConfigurationError } from '../internal/errors.ts';
import { isRecord } from '../internal/objects.ts';
import { didYouMean } from '../internal/suggest.ts';
import type { ResolvedSecret } from './resolve.ts';
import { credentialNamed, isSecretValue, secretValueProblem } from './secrets.ts';
import { targetName, type ResolvedTarget } from './targets.ts';

/** One target's plain-string basic-auth password. */
export interface BasicAuthPassword {
  readonly target: string;
  readonly password: string;
}

/** The secret a plain-string `app.basicAuth.password` registers as: `web.basicAuth.password` on target `web`. */
function basicAuthSecretName(target: string): string {
  return `${target}.basicAuth.password`;
}

/** The plain-string basic-auth passwords of resolved targets. */
export function basicAuthPasswords(targets: readonly ResolvedTarget[]): readonly BasicAuthPassword[] {
  return targets.flatMap(({ name, app }) => (typeof app.basicAuth?.password === 'string' ? [{ target: name, password: app.basicAuth.password }] : []));
}

/** A raw password can need redaction even when the target has no usable name or engine. */
export function declaredBasicAuthPassword(target: unknown): string | undefined {
  if (!isRecord(target) || !isRecord(target['app'])) return undefined;
  const basicAuth = target['app']['basicAuth'];
  const password = isRecord(basicAuth) ? basicAuth['password'] : undefined;
  return typeof password === 'string' ? password : undefined;
}

/**
 * The plain-string basic-auth passwords of targets not resolved, read
 * leniently: what a publisher redacts without checking the config. A target
 * without a name takes its engine's platform, as resolution names it.
 */
export function declaredBasicAuthPasswords(targets: unknown): readonly BasicAuthPassword[] {
  if (!Array.isArray(targets)) return [];
  return targets.flatMap((target: unknown) => {
    const password = declaredBasicAuthPassword(target);
    if (password === undefined || !isRecord(target)) return [];
    const engine = target['engine'];
    const platform = isRecord(engine) && typeof engine['platform'] === 'string' ? engine['platform'] : undefined;
    const name = platform === undefined ? target['name'] : targetName(target, platform);
    return typeof name === 'string' ? [{ target: name, password }] : [];
  });
}

/**
 * Adds each plain-string password to `allSecrets` as a static `password`
 * secret named by `basicAuthSecretName`. One too short to redact, or a name
 * another secret holds, is `INVALID_CONFIG`; the message names the target,
 * never the value.
 */
export function registerBasicAuthPasswords(
  allSecrets: Map<string, ResolvedSecret>,
  passwords: readonly BasicAuthPassword[],
): void {
  for (const { target, password } of passwords) {
    const name = basicAuthSecretName(target);
    if (!isSecretValue(password)) {
      throw new ConfigurationError('INVALID_CONFIG', `target "${target}" app.basicAuth.password ${secretValueProblem(password)}; or use secrets.get(name)`);
    }
    if (allSecrets.has(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `target "${target}" app.basicAuth.password is redacted as ${JSON.stringify(name)}, which another secret is named; rename that secret`);
    }
    allSecrets.set(name, { name, purpose: 'password', value: password });
  }
}

/**
 * Every `secrets.get()` handle a target's `app.basicAuth.password` holds
 * names a `config.secrets` entry, so a typo fails the config load instead of
 * the first attempt that resolves it.
 */
export function checkBasicAuthSecrets(
  targets: readonly ResolvedTarget[],
  secrets: ReadonlyMap<string, unknown>,
  credentials: ReadonlyMap<string, { readonly name: string; readonly password: { readonly name: string } }>,
): void {
  for (const { name: target, app } of targets) {
    const password = app.basicAuth?.password;
    if (password === undefined || typeof password === 'string' || secrets.has(password.name)) continue;
    const credential = credentialNamed(password.name, credentials);
    const hint = credential === undefined
      ? didYouMean(password.name, [...secrets.keys()])
      : `; credential "${credential.name}" is not a secrets entry, and basicAuth takes one: declare the value under config.secrets`;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `target "${target}" app.basicAuth.password uses secrets.get(${JSON.stringify(password.name)}), which is not configured; add it to config.secrets${hint}`,
    );
  }
}
