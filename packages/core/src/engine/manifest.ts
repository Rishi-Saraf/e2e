/**
 * The engine manifest: `defineEngine` validates an engine at config load,
 * synchronously and loudly. A misspelled member, an operation declared on
 * the engine instead of its handle, or a hook where data belongs is
 * `INVALID_CONFIG`. What a handle can do is what it declares as it opens.
 */

import { engineBrand } from '../internal/brands.ts';
import { ConfigurationError } from '../internal/errors.ts';
import type { JsonPrimitive, JsonValue } from '../types.ts';
import type { AnyEngineExtension, Engine, EngineExtension, EngineHandle, EngineSessionHandle, EngineWorker } from './index.ts';

/** Every key an engine may declare; anything else is rejected at config load. */
const KNOWN_KEYS = ['name', 'version', 'platform', 'validate', 'doctor', 'forLaunch', 'prepare', 'start'] as const satisfies readonly (keyof Engine)[];

const FUNCTION_MEMBERS = ['validate', 'doctor', 'forLaunch', 'prepare', 'start'] as const;

/** Members of the handle `worker.open()` returns, refused on the engine with a message that says where they go. */
const HANDLE_MEMBERS: readonly string[] = [
  'observe',
  'locate',
  'perform',
  'actions',
  'performAt',
  'pointerActions',
  'measureViewportIntersection',
  'info',
  'navigate',
  'back',
  'resize',
  'openApp',
  'reset',
  'closeApp',
  'flush',
  'keyboard',
  'screens',
  'storage',
  'artifacts',
  'extend',
] satisfies readonly (keyof EngineSessionHandle)[];

/** The worker of an engine without `start`: its handles declare nothing beside `dispose`. */
async function startEmpty(): Promise<EngineWorker> {
  return { open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined };
}

function invalid(name: string, detail: string): ConfigurationError {
  return new ConfigurationError('INVALID_CONFIG', `engine "${name}": ${detail}`);
}

/**
 * `T` when every value in it survives JSON, else a type `T` fails against:
 * functions, symbols, bigints, and class instances such as `URL`, `Date`, or
 * `Map` become `never`. `defineEngine` bounds `WorkerData` by it, since a
 * `prepare` entry crosses to a worker process as JSON. `undefined` is kept for
 * an optional field (`JSON.stringify` drops it); `e2e run` refuses one set
 * anyway, and refuses a value of the wrong kind the type cannot see.
 */
type JsonShaped<T> = T extends JsonPrimitive | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends readonly unknown[]
      ? { readonly [K in keyof T]: JsonShaped<T[K]> }
      : T extends object
        ? { [K in keyof T]: JsonShaped<T[K]> }
        : never;

/**
 * Nothing when `WorkerData` is JSON or `unknown` (an engine that reads its
 * entry untyped checks it at run time), else a member no spec has, so the
 * spec fails to compile with the reason as the missing key. A bound on the
 * type parameter itself would be circular.
 */
export type JsonWorkerCheck<WorkerData> = unknown extends WorkerData
  ? unknown
  : [WorkerData] extends [JsonValue | undefined]
    ? unknown
    : [WorkerData] extends [JsonShaped<WorkerData>]
      ? unknown
      : { readonly 'WorkerData must be JSON: each prepare() entry crosses to a worker process': never };

/**
 * Validates an engine. `WorkerData` is inferred from `prepare`, `Platform`
 * from `platform`, and `Extension` from what the handles `start().open()`
 * resolves to return from `extend`.
 *
 * The engine is assembled member by member from the known keys, reading
 * through the prototype chain and binding every function to the spec, so a
 * class instance (own state fields included) is as valid a body as a literal.
 */
export function defineEngine<WorkerData = undefined, Platform extends string = string, Extension extends AnyEngineExtension = EngineExtension<{}, {}, {}>, Options extends object = object>(
  declared: Engine<WorkerData, Platform, Extension, Options> & JsonWorkerCheck<NoInfer<WorkerData>>,
): EngineHandle<WorkerData, Platform, Extension, Options> {
  const spec = declared as Engine<unknown, string, AnyEngineExtension>;
  if (typeof spec !== 'object' || spec === null) {
    throw new ConfigurationError('INVALID_CONFIG', 'defineEngine requires an engine object');
  }
  if (typeof spec.name !== 'string' || spec.name.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'engine.name must be a non-empty string');
  }
  const name = spec.name;
  if (typeof spec.version !== 'string' || spec.version.trim() === '') {
    throw invalid(name, 'version must be a non-empty string; it is recorded in reports and keys saved sessions');
  }
  if (typeof spec.platform !== 'string' || spec.platform.trim() === '') {
    throw invalid(name, 'platform must be a non-empty string: the platform label the engine drives, such as web, ios, or android');
  }
  // A literal's unknown key is a misspelling or a misplaced member; a class
  // instance's own fields are its state, so only literals are checked.
  if (Object.getPrototypeOf(spec) === Object.prototype) {
    const known: readonly string[] = KNOWN_KEYS;
    for (const key of Object.keys(spec)) {
      if (known.includes(key)) continue;
      if (HANDLE_MEMBERS.includes(key)) {
        throw invalid(name, `declares "${key}" on the engine; operations are members of the handle worker.open() returns`);
      }
      throw invalid(name, `unknown key "${key}" - tools belong on the agent or in extend().agentTools, not the engine`);
    }
  }
  for (const member of FUNCTION_MEMBERS) {
    if (spec[member] !== undefined && typeof spec[member] !== 'function') throw invalid(name, `${member} must be a function`);
  }

  const engine: Record<string, unknown> = {
    name,
    version: spec.version,
    platform: spec.platform,
  };
  for (const member of FUNCTION_MEMBERS) {
    const fn = spec[member];
    if (fn !== undefined) engine[member] = (fn as (...args: unknown[]) => unknown).bind(spec);
  }
  engine['start'] ??= startEmpty;
  // oxlint-disable-next-line e2e/no-chained-type-assertions -- assembled key by key above, so the record is an Engine by construction
  return Object.freeze({ ...engine, [engineBrand]: true as const }) as unknown as EngineHandle<WorkerData, Platform, Extension, Options>;
}

/** True for a defineEngine-branded handle, across realms. */
export function isEngineHandle(value: unknown): value is EngineHandle {
  return typeof value === 'object' && value !== null && (value as Record<PropertyKey, unknown>)[engineBrand] === true;
}
