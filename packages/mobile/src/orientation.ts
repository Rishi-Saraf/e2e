/**
 * Android `DisplayRotation` workaround for `context.setOrientation`.
 *
 * When the foreground Android activity declares a sensor-driven
 * `android:screenOrientation` (`fullSensor`, `sensor`, `sensorLandscape`, or
 * `sensorPortrait`), Android's `DisplayRotation` follows the sensor and ignores
 * `settings put system user_rotation` unless WindowManager's
 * `fixed-to-user-rotation` mode is enabled (Android 12+, API 31+).
 *
 * Before rotating a local Android device, this module inspects
 * `dumpsys window displays` for `mLastOrientation`, checks whether it matches
 * the requested orientation, and enables `wm fixed-to-user-rotation` while
 * remembering the prior mode so the surface restores it on close and dispose.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { EngineError } from '@e2e-dev/core/engine';
import type { DeviceOrientation } from './device.ts';

const execFileAsync = promisify(execFile);

/** Timeout for local `adb shell` probes and `wm` toggles so a stuck adb never stalls a step. */
const ADB_SHELL_TIMEOUT_MS = 5_000;

/** Modes accepted and reported by `adb shell wm fixed-to-user-rotation` on Android 12+ (API 31+). */
export type FixedToUserRotationMode = 'default' | 'disabled' | 'enabled' | 'enabled_if_no_auto_rotation';

/** Runs one `adb -s <serial> shell <...args>` command and returns its stdout. */
export type AdbShellRunner = (serial: string, args: readonly string[], signal: AbortSignal) => Promise<string>;

/** Android `ActivityInfo.SCREEN_ORIENTATION_*` constants that follow the device sensor instead of `user_rotation`. */
type SensorOrientationName = 'sensor' | 'sensorLandscape' | 'sensorPortrait' | 'fullSensor';

const SENSOR_ORIENTATIONS: ReadonlyMap<number, SensorOrientationName> = new Map([
  [4, 'sensor'],
  [6, 'sensorLandscape'],
  [7, 'sensorPortrait'],
  [10, 'fullSensor'],
]);

const FIXED_TO_USER_ROTATION_MODES: ReadonlySet<string> = new Set<FixedToUserRotationMode>([
  'default',
  'disabled',
  'enabled',
  'enabled_if_no_auto_rotation',
]);

/** Display rotation state parsed from `adb shell dumpsys window displays`. */
interface DisplayRotationState {
  readonly lastOrientation: number | undefined;
  readonly fixedToUserRotation: boolean | undefined;
}

/** Result of preparing a local Android device before `client.command.orientation`. */
interface PreparedAndroidOrientation {
  /** Sensor-driven `screenOrientation` detected for the requested orientation, if any. */
  readonly sensorOrientation: SensorOrientationName | undefined;
  /** Prior `wm fixed-to-user-rotation` mode to restore when this call switched it to `'enabled'`. */
  readonly previousMode: FixedToUserRotationMode | undefined;
  /** Whether `wm fixed-to-user-rotation` is active (already active or enabled by this call). */
  readonly fixedToUserRotationActive: boolean;
  /** True when `dumpsys window displays` succeeded and confirmed the foreground activity does not qualify. */
  readonly ineligibleActivity: boolean;
  /** True when `dumpsys window displays` failed or timed out so eligibility could not be verified. */
  readonly probeFailed?: boolean;
  /** True when an active override masked `mLastOrientation=-1`, so the caller must restore and re-probe once. */
  readonly reprobeAfterRestore?: boolean;
}

/**
 * Locates `adb` under `ANDROID_SDK_ROOT` or `ANDROID_HOME` when set and
 * present on disk, falling back to `adb` on `PATH`.
 */
export function resolveAdbBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const binary = platform === 'win32' ? 'adb.exe' : 'adb';
  const pathImpl = platform === 'win32' ? path.win32 : path;
  for (const key of ['ANDROID_SDK_ROOT', 'ANDROID_HOME'] as const) {
    const root = env[key]?.trim();
    if (root === undefined || root === '') continue;
    const candidate = pathImpl.join(root, 'platform-tools', binary);
    if (existsSync(candidate)) return candidate;
  }
  return 'adb';
}

/** Runs `adb -s <serial> shell ...args` directly via `execFile` without invoking a host shell. */
export async function runAdbShell(serial: string, args: readonly string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(resolveAdbBinary(), ['-s', serial, 'shell', ...args], {
    signal,
    timeout: ADB_SHELL_TIMEOUT_MS,
    encoding: 'utf8',
  });
  return stdout;
}

/** Parses `mLastOrientation` and `mFixedToUserRotation` from `dumpsys window displays`. */
function parseDisplayRotation(output: string): DisplayRotationState {
  const orientationMatch = /\bmLastOrientation=(-?\d+)\b/.exec(output);
  const fixedMatch = /\bmFixedToUserRotation=(true|false)\b/.exec(output);
  return {
    lastOrientation: orientationMatch === null ? undefined : Number(orientationMatch[1]),
    fixedToUserRotation: fixedMatch === null ? undefined : fixedMatch[1] === 'true',
  };
}

/** Whether a sensor-driven `screenOrientation` allows rotating to `requested`. */
function sensorOrientationMatches(name: SensorOrientationName, requested: DeviceOrientation): boolean {
  if (name === 'sensor' || name === 'fullSensor') return true;
  const landscape = requested === 'landscape-left' || requested === 'landscape-right';
  return name === 'sensorLandscape' ? landscape : !landscape;
}

/**
 * Returns the sensor-driven `screenOrientation` name when `lastOrientation`
 * follows the device sensor for `requested`, or `undefined` when the activity
 * is not sensor-driven or constrains rotation to the opposite axis.
 */
function sensorOrientationFor(lastOrientation: number | undefined, requested: DeviceOrientation): SensorOrientationName | undefined {
  if (lastOrientation === undefined) return undefined;
  const name = SENSOR_ORIENTATIONS.get(lastOrientation);
  if (name === undefined) return undefined;
  return sensorOrientationMatches(name, requested) ? name : undefined;
}

/** Parses the mode printed by `adb shell wm fixed-to-user-rotation`, or `undefined` when unrecognized. */
function parseFixedToUserRotationMode(output: string): FixedToUserRotationMode | undefined {
  const trimmed = output.trim();
  return FIXED_TO_USER_ROTATION_MODES.has(trimmed) ? (trimmed as FixedToUserRotationMode) : undefined;
}

/** True when an Android `wm` shell command reported an error on stdout despite exiting 0. */
function reportsShellError(output: string): boolean {
  return /^\s*error\b/i.test(output);
}

/**
 * Inspects a local Android device before `context.setOrientation` and enables
 * `wm fixed-to-user-rotation` when the foreground activity is sensor-driven for
 * `orientation`. Never throws: missing `adb` or unsupported `wm` commands fall
 * through cleanly while keeping any detected `sensorOrientation` for error
 * enrichment.
 */
export async function prepareAndroidOrientation(
  serial: string,
  orientation: DeviceOrientation,
  adbShell: AdbShellRunner,
  signal: AbortSignal,
  options: {
    readonly alreadyManaged?: boolean;
    readonly beforeEnable?: (previousMode: FixedToUserRotationMode) => boolean;
  } = {},
): Promise<PreparedAndroidOrientation> {
  const managed = options.alreadyManaged === true;
  let state: DisplayRotationState;
  try {
    state = parseDisplayRotation(await adbShell(serial, ['dumpsys', 'window', 'displays'], signal));
  } catch {
    return { sensorOrientation: undefined, previousMode: undefined, fixedToUserRotationActive: managed, ineligibleActivity: false, probeFailed: true };
  }
  // On Android 12-16, DisplayContent.getOrientation() reports UNSPECIFIED (-1)
  // while fixed-to-user-rotation is active (masking both activity switches and
  // runtime setRequestedOrientation() changes). Restore the prior mode and
  // re-probe once so eligibility always reflects the live foreground activity.
  if (managed && state.fixedToUserRotation !== false && (state.lastOrientation === undefined || state.lastOrientation === -1)) {
    return {
      sensorOrientation: undefined,
      previousMode: undefined,
      fixedToUserRotationActive: true,
      ineligibleActivity: true,
      reprobeAfterRestore: true,
    };
  }
  const sensorOrientation = sensorOrientationFor(state.lastOrientation, orientation);
  if (sensorOrientation === undefined) {
    return {
      sensorOrientation: undefined,
      previousMode: undefined,
      fixedToUserRotationActive: state.fixedToUserRotation === true || managed,
      ineligibleActivity: true,
    };
  }
  if ((managed && state.fixedToUserRotation !== false) || state.fixedToUserRotation === true) {
    return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: true, ineligibleActivity: false };
  }
  let currentMode: FixedToUserRotationMode | undefined;
  try {
    currentMode = parseFixedToUserRotationMode(await adbShell(serial, ['wm', 'fixed-to-user-rotation'], signal));
  } catch {
    return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: false, ineligibleActivity: false };
  }
  if (currentMode === undefined) {
    return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: false, ineligibleActivity: false };
  }
  if (currentMode === 'enabled') {
    return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: true, ineligibleActivity: false };
  }
  try {
    // Record the prior mode before dispatching `enabled` so close/dispose still restores it if adb times out after the device applies the setting.
    if (options.beforeEnable?.(currentMode) === false) {
      return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: false, ineligibleActivity: false };
    }
    const output = await adbShell(serial, ['wm', 'fixed-to-user-rotation', 'enabled'], signal);
    if (reportsShellError(output)) throw new Error(output.trim());
    return { sensorOrientation, previousMode: currentMode, fixedToUserRotationActive: true, ineligibleActivity: false };
  } catch {
    return { sensorOrientation, previousMode: undefined, fixedToUserRotationActive: false, ineligibleActivity: false };
  }
}

/** Restores `wm fixed-to-user-rotation` on a local Android device to `mode`. */
export async function restoreFixedToUserRotation(
  serial: string,
  mode: FixedToUserRotationMode,
  adbShell: AdbShellRunner,
  signal: AbortSignal,
): Promise<void> {
  const output = await adbShell(serial, ['wm', 'fixed-to-user-rotation', mode], signal);
  if (reportsShellError(output)) throw new Error(output.trim());
}

/**
 * Enriches an Android `context.setOrientation` failure whose message says the
 * orientation did not take effect when a sensor-driven activity was detected
 * (or local `adb` was unavailable on a remote or leased device), keeping the
 * original diagnostic message and cause.
 */
export function enrichAndroidOrientationError(
  error: unknown,
  orientation: DeviceOrientation,
  context: {
    readonly sensorOrientation: SensorOrientationName | undefined;
    readonly fixedToUserRotationActive: boolean;
    readonly localAdbAvailable: boolean;
  },
): unknown {
  if (!(error instanceof EngineError) || error.code !== 'ENGINE_FAILURE') return error;
  if (!/\bdid not take effect\b/i.test(error.message)) return error;
  let explanation: string | undefined;
  if (context.sensorOrientation !== undefined) {
    explanation = context.fixedToUserRotationActive
      ? `The foreground Android activity uses screenOrientation="${context.sensorOrientation}", which follows the device sensor and still ignored user_rotation for ${orientation} even with wm fixed-to-user-rotation enabled.`
      : `The foreground Android activity uses screenOrientation="${context.sensorOrientation}", which follows the device sensor and ignores user_rotation for ${orientation} unless wm fixed-to-user-rotation enabled is set (Android 12+).`;
  } else if (!context.localAdbAvailable) {
    explanation =
      `On a remote or leased Android device, e2e cannot inspect or toggle wm fixed-to-user-rotation over local adb; a foreground activity with a sensor-driven screenOrientation (such as "fullSensor") ignores user_rotation for ${orientation}.`;
  }
  if (explanation === undefined) return error;
  return new EngineError('ENGINE_FAILURE', `${error.message} ${explanation}`, {
    retryable: error.retryable,
    cause: error.cause ?? error,
  });
}
