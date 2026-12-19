/**
 * The providers `e2e init` offers for agent steps, read from `providers.json`
 * at the package root. Each is one package and the line that constructs a
 * model or an executor with it; the runner itself knows none of them and
 * takes the constructed instance. Adding a provider is adding an entry to
 * that file, which the wizard also fetches from GitHub (see `catalog.ts`).
 *
 * A released CLI reads an entry on `main` the day it merges. An entry whose
 * import this release may lack, from `e2e/...` or an `@e2e-dev/*` package,
 * names the release that first has it in `since`.
 */

import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { packageVersion, readJson } from '@e2e-dev/core/lib/internal/package-version';
import { PROVIDER_KEY_VARIABLES } from '@e2e-dev/core/lib/run/secrecy';
import { compareVersions, parseVersion } from '../../internal/semver.ts';
import { getEnginePresets } from './engines.ts';
import { recordedSiblingRange, siblingDependency } from './versions.ts';

/** The local server an OpenAI-compatible gateway points at unless an endpoint is given. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434/v1';

/** What every model gateway needs. zod is a peer of `ai` and every provider; npm and pnpm install peers, Yarn does not. */
export const AI_DEPENDENCIES: Readonly<Record<string, string>> = { ai: '^7.0.0', zod: '^4.1.8' };

export interface GatewayPreset {
  /** The `--gateway` value, and the name telemetry reports. */
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  /** Packages besides `ai` the generated config imports from. */
  readonly dependencies: Readonly<Record<string, string>>;
  readonly import: string;
  /** The comment line above the model, naming who serves it and which variable it reads, or which sign-in it uses. */
  readonly comment: string;
  /** For a subscription: the `e2e login` provider that signs in, which init names as the next step. */
  readonly login?: string;
  /** The environment variables the provider authenticates with, any one of them enough; the first is the one to set. */
  readonly keys?: readonly string[];
  /** For a coding agent: the command that signs it in on this machine, which stands in for `keys`; only CI needs the key then. */
  readonly signIn?: string;
  /** The `provider` a model instance of this gateway reports, by which `e2e doctor` finds the `keys` it reads. */
  readonly provider?: string;
  /** True when the provider package sends an empty variable as the key, where the others read an empty one as unset. */
  readonly sendsEmptyKey?: true;
  /** The agent field the expression fills: an AI SDK `model`, or an `executor` that runs the steps itself. */
  readonly field: 'model' | 'executor';
  /** The expression written for the field. `{model}` and `{endpoint}` become quoted strings. */
  readonly expression: string;
  /** The model id for `{model}` unless one is picked. */
  readonly defaultModel?: string;
  /** An HTTPS URL that lists the provider's models without a key, in the OpenAI `/models` shape. */
  readonly models?: string;
}

/** A control character or a Unicode line or paragraph separator, each of which ends a line of JavaScript or of a prompt. */
export const LINE_BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const IMPORT_LINE = /^import \{ \w+ \} from '[^']+';$/u;
const RUNNER_VERSION = parseVersion(packageVersion(import.meta.url, '../../../package.json', '0.0.0'));

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Whether this runner is at least `since`, the release whose package first has a provider's import. */
function runsSince(since: string): boolean {
  const version = parseVersion(since);
  return version !== undefined && (RUNNER_VERSION === undefined || compareVersions(version, RUNNER_VERSION) <= 0);
}

/** The packages every scaffold pins, which a fetched entry has no say over. */
const PINNED_PACKAGE = /^(?:e2e|ai|zod)$/u;
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u;
const RANGE = /^\^?\d+\.\d+\.\d+$/u;
/** What every config names besides its engine imports: the config helper, the CI flag of an app it starts, and the global it reads the environment from. */
const SCAFFOLD_NAMES = new Set(['defineConfig', 'ci', 'process']);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
/** The words an import cannot bind, which the pattern alone would let through into a config that does not parse. */
const RESERVED = new Set(['arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield']);

/** What of a fetched entry {@link isPlainEntry} judges. */
interface FetchedEntry {
  readonly import: string;
  readonly expression: string;
  readonly dependencies: Readonly<Record<string, unknown>>;
  readonly keys: readonly string[];
  readonly since: string | undefined;
  readonly signIn: string | undefined;
  readonly login: string | undefined;
}

/**
 * Whether a fetched entry writes only what a release could not be tricked
 * into. The shipped file is reviewed with the release and is not held to this.
 *
 * - One call of the function it imports, from `ai`, this runner, or the one
 *   package it lists at a plain range. No other package but an `@e2e-dev/*`
 *   one at the version this build recorded, and beside an import of ours
 *   the one package it runs on, as a coding agent's adapter.
 * - An import from this runner or an `@e2e-dev/*` package only with `since`,
 *   or a release from before the export existed would write it.
 * - A name the config's engine imports do not bind already.
 * - No sign-in command: the closing line would tell the user to run it. No
 *   `e2e login` provider either, which this release may not have.
 * - Keys from the list this runner redacts. A new name would reach reports in
 *   the clear, and the CI pipeline as a secret of the repository's.
 */
function isPlainEntry(entry: FetchedEntry): boolean {
  const [, binding, specifier] = /^import \{ (\w+) \} from '([^']+)';$/u.exec(entry.import) ?? [];
  const call = /^(\w+)\((?:\{model\})?\)$/u.exec(entry.expression)?.[1];
  if (binding === undefined || specifier === undefined || call !== binding) return false;
  if (!IDENTIFIER.test(binding) || RESERVED.has(binding)) return false;
  if (entry.signIn !== undefined || entry.login !== undefined || SCAFFOLD_NAMES.has(binding) || getEnginePresets().some((engine) => engine.imports.some((line) => line.startsWith(`import { ${binding} }`)))) return false;
  const packages = Object.entries(entry.dependencies);
  const siblings = packages.filter(([name]) => name.startsWith('@e2e-dev/'));
  const others = packages.filter(([name]) => !name.startsWith('@e2e-dev/'));
  const ours = specifier.startsWith('e2e/') || specifier.startsWith('@e2e-dev/');
  if (ours ? entry.since === undefined : siblings.length > 0) return false;
  if (!siblings.every(([name, range]) => range === 'sibling' && recordedSiblingRange(name) !== undefined)) return false;
  if (specifier.startsWith('@e2e-dev/') && !Object.hasOwn(entry.dependencies, specifier)) return false;
  const requiredDependencies = specifier === 'ai' ? 0 : 1;
  if (ours ? others.length > 1 : others.length !== requiredDependencies) return false;
  return others.every(([name, range]) => (ours || name === specifier) && PACKAGE.test(name) && !PINNED_PACKAGE.test(name) && typeof range === 'string' && RANGE.test(range))
    && entry.keys.every((key) => PROVIDER_KEY_VARIABLES.includes(key));
}

/**
 * One `providers.json` entry, or undefined for one this CLI cannot write: a
 * field it does not know how to fill, a shape it does not read, a `since`
 * newer than this runner, whose package may lack the import, or a fetched
 * entry that is not plain (see {@link isPlainEntry}).
 */
function parsePreset(entry: unknown, fetched: boolean): GatewayPreset | undefined {
  if (!isRecord(entry)) return undefined;
  const text = (key: string): string | undefined => {
    const value = entry[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const [id, label, hint, comment, expression, importLine] = ['id', 'label', 'hint', 'comment', 'expression', 'import'].map(text);
  const { dependencies, keys } = entry;
  const field = entry['field'] ?? 'model';
  const [login, provider, defaultModel, models, since, signIn] = ['login', 'provider', 'defaultModel', 'models', 'since', 'signIn'].map(text);
  if (id === undefined || label === undefined || hint === undefined) return undefined;
  if (comment === undefined || expression === undefined || importLine === undefined) return undefined;
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(id) || id === 'none' || !IMPORT_LINE.test(importLine)) return undefined;
  // Each is written on one line: the label and hint in the prompt, the comment behind `//` in the config, the model id in a string.
  if ([label, hint, comment].some((line) => LINE_BREAK.test(line))) return undefined;
  if (defaultModel !== undefined && LINE_BREAK.test(defaultModel)) return undefined;
  if (field !== 'model' && field !== 'executor') return undefined;
  if (!isRecord(dependencies) || (keys !== undefined && !isStrings(keys))) return undefined;
  // A key is written into the CI pipeline as a variable name, a login into the `e2e login` line as an argument, and a sign-in into the closing line as a command.
  if (keys?.some((key) => !/^[A-Z_][A-Z0-9_]*$/u.test(key)) === true || (login !== undefined && !/^[a-z0-9-]+$/u.test(login))) return undefined;
  if (signIn !== undefined && !/^[a-z0-9-]+(?: [a-z0-9-]+)*$/u.test(signIn)) return undefined;
  if (fetched && !isPlainEntry({ import: importLine, expression, dependencies, keys: keys ?? [], since, signIn, login })) return undefined;
  const ranges = Object.entries(dependencies).map(([name, range]) => [name, range === 'sibling' ? siblingDependency(name)[name] : range] as const);
  if (!ranges.every((pair): pair is readonly [string, string] => typeof pair[1] === 'string')) return undefined;
  if (expression.includes('{model}') && defaultModel === undefined) return undefined;
  if (models !== undefined && !(URL.canParse(models) && new URL(models).protocol === 'https:')) return undefined;
  if (since !== undefined && !runsSince(since)) return undefined;
  return {
    id,
    label,
    hint,
    dependencies: Object.fromEntries(ranges),
    import: importLine,
    comment,
    field,
    expression,
    ...(login === undefined ? {} : { login }),
    ...(keys === undefined ? {} : { keys }),
    ...(signIn === undefined ? {} : { signIn }),
    ...(provider === undefined ? {} : { provider }),
    ...(entry['sendsEmptyKey'] === true ? { sendsEmptyKey: true } : {}),
    ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(models === undefined ? {} : { models }),
  };
}

/**
 * The entries of a `providers.json` document this CLI can write, the first
 * of each id; none for another shape. A `fetched` document did not ship with
 * this release, so its entries are held to {@link isPlainEntry}.
 */
export function parseGateways(document: unknown, fetched: boolean): GatewayPreset[] {
  if (!isRecord(document) || !Array.isArray(document['providers'])) return [];
  const presets = new Map<string, GatewayPreset>();
  for (const preset of document['providers'].flatMap((entry) => parsePreset(entry, fetched) ?? [])) {
    if (!presets.has(preset.id)) presets.set(preset.id, preset);
  }
  return [...presets.values()];
}

/** The providers this release ships, which the flags, `e2e doctor`, and a re-run on an existing config go by. */
export const GATEWAYS: readonly GatewayPreset[] = parseGateways(readJson(import.meta.url, '../../../providers.json'), false);

/** Whether the provider's expression points at a base URL the user gives. */
export function takesEndpoint(preset: GatewayPreset): boolean {
  return preset.expression.includes('{endpoint}');
}

/** Whether the provider's expression names a model id. */
export function takesModel(preset: GatewayPreset): boolean {
  return preset.expression.includes('{model}');
}

/** The provider's expression with the chosen model id and endpoint, or its defaults, written in. */
export function renderExpression(preset: GatewayPreset, choice: { readonly model?: string | undefined; readonly endpoint?: string | undefined }): string {
  // One pass, so a model id that spells a placeholder stays text.
  return preset.expression.replaceAll(/\{(model|endpoint)\}/gu, (_placeholder, name: string) =>
    quote(name === 'model' ? choice.model ?? preset.defaultModel ?? '' : choice.endpoint ?? DEFAULT_ENDPOINT));
}

/**
 * Why an OpenAI-compatible base URL is refused, by the rule config resolution
 * applies: HTTPS, or HTTP on a loopback host. Undefined when it is accepted.
 */
export function validateEndpoint(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return `Enter the base URL, e.g. ${DEFAULT_ENDPOINT}`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `Not a URL: ${trimmed}`;
  }
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) return undefined;
  return 'Must use HTTPS unless the host is loopback';
}

/** A single-quoted TypeScript string literal. */
function quote(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}
