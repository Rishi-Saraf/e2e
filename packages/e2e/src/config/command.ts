/**
 * The command a target's `app.command` is declared with: its shape checked
 * once, where it is declared, so the rest of the resolution only ever sees
 * strings.
 */

import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isRecord, obj } from '@e2e-dev/core/lib/internal/objects';
import { rejectUnknownKeys } from '@e2e-dev/core/lib/internal/options';
import { insideProjectRoot } from '@e2e-dev/core/lib/internal/paths';
import { isSecret } from '@e2e-dev/core/lib/secrets';
import type { CommandConfig } from '../types/project.ts';
import { describeValue, timerMs } from '@e2e-dev/core/lib/config/validate';

/**
 * How a spawned process counts as ready: a URL that answers, or the process
 * itself exiting with code 0.
 */
export type Readiness = { readonly readyUrl: string } | { readonly waitForExit: true };

/** A command ready to spawn, with any `env` function already resolved to a plain object. */
export type SpawnedCommand = Omit<CommandConfig, 'env'> & { readonly env?: Readonly<Record<string, string>> | undefined };

/** The keys of a `CommandConfig`, kept equal to the type by the compiler. */
const COMMAND_KEYS: readonly string[] = Object.keys({
  executable: true,
  args: true,
  cwd: true,
  env: true,
  inheritEnv: true,
  startupTimeout: true,
  shutdownTimeout: true,
  log: true,
  reuseExisting: true,
} satisfies Record<keyof CommandConfig, true>);

/**
 * A config value that must be a string. A `secrets.get()` handle is named as
 * one: the process would receive `[object Object]`, and only an engine option
 * that declares secrets resolves a handle to its value.
 */
function commandString(value: unknown, label: string): string {
  if (typeof value === 'string') return value;
  if (isSecret(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a string, got secrets.get(${JSON.stringify(value.name)}): only a target's app.basicAuth.password accepts a handle; pass the value itself, read from process.env`,
    );
  }
  throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
}

/**
 * One `inheritEnv` entry: a variable name, or a prefix ending in `*`. A `*`
 * anywhere else, an `=` or whitespace, and a bare `*` are `INVALID_CONFIG`;
 * a bare `*` would pass every variable, model keys included.
 */
function inheritPattern(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
  if (value === '*') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} cannot be "*": it would pass every variable to the app, model keys included; list the names or prefixes it needs`,
    );
  }
  if (!/^[^*=\s]+\*?$/.test(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a variable name or a prefix ending in * (such as "STRIPE_*"), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Checks the shape of one command and returns a frozen copy: only the keys a
 * command takes, a non-empty executable, string args and env values,
 * `inheritEnv` names and trailing-`*` prefixes, when set positive integer
 * timeouts, a non-empty `log`, and a boolean `reuseExisting`. A misspelled
 * key would otherwise be dropped without a word; a NaN or infinite budget
 * would make the readiness loop spin without a deadline. An `env` entry
 * whose value is `undefined` is dropped, as `spawn` drops it:
 * `env: { KEY: process.env.KEY }` with the variable unset starts the process
 * without it. An `env` function is kept as is. The run calls it before
 * app commands start and validates the returned object then.
 */
export function normalizeCommand(command: CommandConfig, label: string): CommandConfig {
  if (!isRecord(command)) throw new ConfigurationError('INVALID_CONFIG', `${label} must be an object`);
  rejectUnknownKeys(label, command, COMMAND_KEYS);
  const { executable, args, cwd, env, inheritEnv, startupTimeout, shutdownTimeout, log, reuseExisting } = command;
  if (typeof executable !== 'string' || executable.trim().length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.executable is required`);
  }
  if (args !== undefined && !Array.isArray(args)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.args must be an array of strings`);
  }
  const strings = args?.map((arg: unknown, index) => commandString(arg, `${label}.args[${index}]`));

  if (env !== undefined && typeof env !== 'function' && !isRecord(env)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.env must be an object of variable names to strings, like { PORT: '3000' }, or a function that returns one`);
  }

  const variables = env === undefined || typeof env === 'function' ? env : envVariables(env, `${label}.env`);

  if (inheritEnv !== undefined && !Array.isArray(inheritEnv)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.inheritEnv must be an array of variable names`);
  }
  const inherit = inheritEnv?.map((entry: unknown, index) => inheritPattern(entry, `${label}.inheritEnv[${index}]`));
  if (cwd !== undefined && typeof cwd !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label}.cwd must be a string`);
  timerMs(startupTimeout, `${label}.startupTimeout`);
  timerMs(shutdownTimeout, `${label}.shutdownTimeout`);
  if (log !== undefined && (typeof log !== 'string' || log.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a non-empty path`);
  }
  if (reuseExisting !== undefined && typeof reuseExisting !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.reuseExisting must be a boolean`);
  }
  return Object.freeze(
    obj({
      executable,
      args: strings === undefined ? undefined : Object.freeze(strings),
      cwd,
      env: variables,
      inheritEnv: inherit === undefined ? undefined : Object.freeze(inherit),
      startupTimeout,
      shutdownTimeout,
      log,
      reuseExisting,
    }),
  );
}

/**
 * Validates an `env` object and returns a frozen copy with every `undefined`
 * entry dropped. Every remaining value must be a string.
 */
export function envVariables(env: Readonly<Record<string, unknown>>, label: string): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(env)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, commandString(entry, `${label}.${key}`)]),
    ),
  );
}

/** A `log` must be a file inside the project root: a log outside it would let config write anywhere. */
export function checkLog(command: CommandConfig, label: string, projectRoot: string): void {
  if (command.log !== undefined && !insideProjectRoot(projectRoot, path.resolve(projectRoot, command.log))) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label}.log must be a file inside the project root, got ${JSON.stringify(command.log)}`,
    );
  }
}

/**
 * A command as it enters the config digest: env values reduced to their
 * names. An `env` function is omitted because its variable names aren't
 * known before the run calls it.
 */
export function digestCommand(command: CommandConfig) {
  const { env, ...rest } = command;

  return obj({
    ...rest,
    env: env === undefined || typeof env === 'function' ? undefined : Object.fromEntries(Object.keys(env).map((key) => [key, { envName: key }])),
  });
}
