/**
 * Target resolution: each target's name, platform, engine, and app, resolved
 * once without the run's ports; `bindTargets` puts a run's assigned ports in
 * afterwards, and nothing else.
 */

import type { EngineHandle } from '../engine/index.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import { ConfigurationError } from '../internal/errors.ts';
import type { ResolvedRecording } from '../internal/recording-modes.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { Target } from '../types.ts';
import { checkTargetApp, digestTargetApp, resolveTargetApp, TARGET_KEYS, unknownTargetKey, type ResolvedApp, type TargetAppDeclaration } from './app.ts';
import { isRecord } from '../internal/objects.ts';
import { describeValue } from './validate.ts';

/** The free port the run assigned to each target whose URL asked for one, by target name. */
export type PortAssignments = Readonly<Record<string, number>>;

export interface ResolvedTarget {
  readonly name: string;
  readonly index: number;
  readonly platform: string;
  /** The engine that drives the target, as the config declared it. */
  readonly engine: EngineHandle;
  /** The app under test, on the run's port once it was assigned. */
  readonly app: ResolvedApp;
  /** The app as declared and checked: what `bindTargets` resolves again on the run's port, and what the digest reads. */
  readonly declaredApp: TargetAppDeclaration;
  /** Which attempts on the target record a trace: `--trace`, else the target's `trace`, else the config's, else `on` (`on-first-retry` in CI). A test's own `trace` wins over it. */
  readonly trace: ResolvedRecording;
  /** Which attempts on the target record a video: `--video`, else the target's `video`, else the config's, else `off`. A test's own `video` wins over it. */
  readonly video: ResolvedRecording;
  /** Whether the target runs the tests of one file in parallel: `--fully-parallel`, else the target's `fullyParallel`, else the config's, else false. */
  readonly fullyParallel: boolean;
}

/** A safe artifact path segment: the filename alphabet, and never `.` or `..`, which would name a directory's self or parent. */
export const TARGET_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]+$/;

/**
 * Resolves `targets`: each target's name, platform, engine, recordings,
 * `fullyParallel`, and app, without the run's ports.
 */
export function resolveTargets(
  declared: unknown,
  projectRoot: string,
  settings: (target: Pick<Target, 'trace' | 'video' | 'fullyParallel'>, where: string) => Pick<ResolvedTarget, 'trace' | 'video' | 'fullyParallel'>,
): readonly ResolvedTarget[] {
  if (declared === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'targets is required: declare at least one target and the engine that drives it, e.g. targets: [{ engine }]',
    );
  }
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'targets must be a non-empty array');
  }
  const seen = new Set<string>();
  const defaulted = new Set<string>();
  return (declared as readonly unknown[]).map((entry, index): ResolvedTarget => {
    if (!isRecord(entry)) throw new ConfigurationError('INVALID_CONFIG', `targets[${index}] must be an object, got ${describeValue(entry)}`);
    const target = entry as Partial<Target>;
    // Errors raised before the name settles point at the entry itself.
    const where = typeof target.name === 'string' ? `target "${target.name}"` : `targets[${index}]`;
    // What `e2e init --engine none` wrote, `{ platform }` and no engine: one error that says where the platform goes.
    if ('platform' in entry && target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine, and the engine sets the platform. For tests that do not drive a UI, use engine: defineEngine({ name: 'empty', version: '1.0.0', platform: ${describeValue(entry['platform'])} }) from e2e/engine`,
      );
    }
    for (const key of Object.keys(target)) {
      if (!TARGET_KEYS.has(key)) throw unknownTargetKey(where, key);
    }
    if (target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine: name the one that drives it, such as web() from @e2e-dev/web, mobile({ platform }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    if (!isEngineHandle(target.engine)) {
      const got = typeof target.engine === 'string' ? `the string ${JSON.stringify(target.engine)}` : `a ${typeof target.engine}`;
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} engine must be an engine handle, got ${got}; call the engine's factory: web() from @e2e-dev/web, mobile({ platform }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    const { platform } = target.engine;
    const name = targetName(target, platform);
    if (typeof name !== 'string' || !TARGET_NAME_PATTERN.test(name)) {
      const source = target.name === undefined ? " (defaulted from the engine's platform)" : '';
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `invalid target name ${JSON.stringify(name)}${source}; target names are limited to ASCII letters, numbers, "_", "-", and ".", and cannot be only dots`,
      );
    }
    if (seen.has(name)) {
      const hint =
        target.name === undefined || defaulted.has(name)
          ? "; a target without a name is named after its engine's platform, so name one of them"
          : '';
      throw new ConfigurationError('INVALID_CONFIG', `duplicate target name "${name}"${hint}`);
    }
    seen.add(name);
    if (target.name === undefined) defaulted.add(name);
    const { engine } = target;
    const declaredApp = checkTargetApp(name, engine, target.app);
    return {
      name,
      index,
      platform,
      engine,
      app: resolveTargetApp(name, declaredApp, projectRoot),
      declaredApp,
      ...settings(target, where),
    };
  });
}

/**
 * The targets on the run's `ports`: each target's app resolved again on the
 * port assigned to it. Identities, digests, and every check were settled
 * without them.
 */
export function bindTargets(targets: readonly ResolvedTarget[], projectRoot: string, ports: PortAssignments): readonly ResolvedTarget[] {
  return targets.map((target) => ({ ...target, app: resolveTargetApp(target.name, target.declaredApp, projectRoot, Object.hasOwn(ports, target.name) ? ports[target.name] : undefined) }));
}

/**
 * Whether `app.open()` on the target launches a pinned app instead of
 * opening a URL: the target has no app URL, the session's handle relaunches
 * an app in `restart`, and there is an app to relaunch. That is one the
 * engine's `validate` named (`appIdentity`), as on a device, or, on a handle
 * that cannot navigate, the one it launches itself. A browser restarts too,
 * but with no URL it has nothing to open. Explore and an MCP session launch
 * the app before their first observation, the way a test does.
 */
export function launchesPinnedApp(target: Pick<ResolvedTarget, 'app'>, session: Pick<TargetSession, 'app' | 'verbs'>): boolean {
  const { app } = target;
  if (app.base !== undefined || session.app.restart === undefined) return false;
  return app.appIdentity !== undefined || !session.verbs.has('navigate');
}

/**
 * The targets as they enter the config digest. An engine handle holds live
 * functions; its digest identity is the declaration - name, version, and
 * the platform it drives (a named target inherits it, so
 * two workers whose engines declare different platforms must not agree on
 * the digest). The app enters as declared, env values
 * reduced to their names and the run's port never.
 */
export function digestTargets(targets: readonly ResolvedTarget[]) {
  return targets.map(({ name, platform, engine, declaredApp }) => ({
    name,
    platform,
    app: digestTargetApp(declaredApp),
    engine: {
      name: engine.name,
      ...(engine.version === undefined ? {} : { version: engine.version }),
      platform: engine.platform,
    },
  }));
}

/** A target's name: its own, else its engine's platform, so one unnamed target per platform needs none. */
export function targetName(target: { readonly name?: unknown }, platform: string): unknown {
  return target.name === undefined ? platform : target.name;
}
