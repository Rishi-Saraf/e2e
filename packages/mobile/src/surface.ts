/**
 * The agent-device surface: one simulator or emulator session, driven through
 * agent-device's typed client, exposed to the runner as the contract's
 * observe/locate/perform members. It owns the id space (one fresh generation
 * per observation), the open handle's state (trace sink, video), and every
 * translation between the contract's vocabulary and agent-device's
 * commands. Its device and session come from the worker data the target's
 * `DevicePool` prepared. The runner owns everything else.
 *
 * Every observation is reported under one root of a stable id (`ROOT_ID`)
 * wrapping the device's top-level elements; a `swipe` performed on that root
 * scrolls the whole screen.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatPinnedRef, type CaptureSnapshotResult } from 'agent-device';
import type { LaunchArguments } from '@e2e-dev/core';
import {
  EngineError,
  OperationQueue,
  raceAbort,
  rejectUnknownKeys,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineObserveOptions,
  type EngineScreenshotOptions,
  type EngineOpenOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type ScrollEdge,
  type VideoSegment,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
  ConfigurationError,
  TestError,
} from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import type { MobileAppDeclaration } from './app.ts';
import { appNotInstalled, isAppNotRunning, isSnapshotPresentationFailure, isUnreadableCapture, ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING, refusedSwipePath, runCommand, staleOr } from './errors.ts';
import { pointerInteraction, DEFAULT_LONG_PRESS_MS, MAX_TAP_COUNT } from './actions.ts';
import { resolveExpression } from './locate.ts';
import { stopProviderRecording, type ProviderRecording } from './provider-recording.ts';
import { launchArgumentList, launchArgumentsForOpen, type ResolvedLaunchArguments } from './launch-arguments.ts';
import {
  isWithin,
  keyboardElementsTop,
  keyboardBand,
  mayTakeText,
  projectSnapshot,
  ROOT_ID,
  screenRoot,
  screenTitle,
  withEmptyState,
  type ProjectedNode,
  type ProjectedSnapshot,
} from './nodes.ts';
import { deletesFromNode, describeField, keyboardDragStart, keyboardShownIn, sendSoftKey, softKey, typesIntoNode, type KeyboardUnknown, type SoftKey } from './keyboard.ts';
import type { AgentDeviceClient, ClientFactory, DevicePermission, LaunchPermissions, MobileOptions, MobilePlatform, PermissionState } from './options.ts';
import { assertPermission, assertPermissions } from './permissions.ts';
import { maskPng } from './png.ts';
import { above, clipTo, dragToEdge, EDGE_DIRECTION, regionSignature } from './scroll-to.ts';
import { deviceKey, deviceLabel, deviceSelection, pinnedApp, type DeviceSelection, type MobileWorkerData, type SlotBinding } from './bindings.ts';
import { assertAppId, linkLabel } from './links.ts';
import { previousLocale, requireLocale } from './locale.ts';
import type { DevicePool } from './pool.ts';
import { bootRequest, untilAborted } from './warm.ts';
import { recordLease, travelledLease, type DeviceLease, type RecordingDeviceProvider } from './provider.ts';
import {
  installedIdentity,
  invalidState,
  notActionable,
  logicalScreenSize,
  screenLocation,
  type RawScreenshotResult,
  swipeWithin,
  unsupported,
  type Rect,
  InputBudget,
  type InstallIdentity,
} from './support.ts';

/** Hinge poses `context.fold` accepts: `closed` lights the outer display, `half-open` and `open` the inner one. */
export type FoldPose = 'closed' | 'half-open' | 'open';

/** How `installApp` puts a build on the device. */
export interface InstallAppOptions {
  /**
   * Bundle id or package of the build. `reinstall` needs one: agent-device
   * removes that app before installing. Defaults to the pinned app.
   */
  readonly app?: string;
  /** Remove the installed app first so the build starts with no data. */
  readonly reinstall?: boolean;
}

/** What an install put on the device, as agent-device identified it. */
export interface InstalledApp {
  /** The bundle id or package to open the app by. */
  readonly app: string;
  readonly bundleId?: string;
}

/** Why nothing is pinned with `appPath` alone: the install is the suite's. */
const UNINSTALLED_BUILD = "the build the target's `app.appPath` names installed first with `app.install()`";

/** What `app.open()` takes on a device, beside its timeout. */
export interface AppLaunchOptions {
  /** An installed app to open in place of the pinned app for this call. */
  readonly app?: string;
  /** Relaunch the app when it runs, keeping its data. */
  readonly restart?: boolean | undefined;
  /** Arguments a fresh launch hands the app, in place of the target's `app.launchArguments`. */
  readonly launchArguments?: LaunchArguments | undefined;
  /** Permissions the app holds before a fresh launch, in place of the target's `app.permissions`. */
  readonly permissions?: LaunchPermissions | undefined;
}

/** How the deprecated `device.openApp` launches an app. */
export interface OpenAppOptions {
  /** Terminate the app first, so it starts fresh; without it a running app is brought forward as it is. */
  readonly relaunch?: boolean;
  /**
   * Arguments this launch hands the app, a list or an object like
   * `app.launchArguments`: its process arguments on iOS, `am start`
   * arguments on Android. Replaces the target's `app.launchArguments` for a
   * relaunch of the pinned app.
   */
  readonly launchArguments?: LaunchArguments;
  /**
   * Permissions the app holds before this launch, each granted, denied, or
   * reset, or `'all'` to grant every one the platform can. Replaces the
   * target's `app.permissions` for a relaunch of the pinned app.
   */
  readonly permissions?: LaunchPermissions;
}

/**
 * The snapshot fields this engine reads off agent-device's response. `keyboard`
 * is the band the capture's producer measured: `visible` with its frame,
 * `absent`, or that it could not look. `refsGeneration` is the capture its
 * refs were issued from. `warnings` is read for `ORIGIN_WARNING` only.
 */
type RawSnapshot = Partial<Pick<CaptureSnapshotResult, 'nodes' | 'viewport' | 'truncated' | 'appName' | 'appBundleId' | 'snapshotQuality' | 'keyboard' | 'refsGeneration' | 'warnings'>>;

/** A snapshot with when it was requested, how long it took, and how many actions this surface had sent by then. */
type Capture = RawSnapshot & { readonly startedAt: number; readonly durationMs: number; readonly action: number };

/**
 * How far the dismissing drag travels, as a share of the viewport: short
 * enough that a list under the finger barely moves, long enough for a scroll
 * view to read it as a drag and let go of the keyboard. The same ratio
 * Maestro's `hideKeyboard` uses.
 */
const KEYBOARD_DRAG_RATIO = 0.03;

/** What a test does instead when the engine cannot send the keyboard away. */
const KEYBOARD_ALTERNATIVES = 'Tap the app\'s own Done or close control, or press Enter on the field when submitting is what you want.';

/**
 * Whether one line of agent-device's app list names `app`. A line reads
 * `Name (id)`, the bundle id or package in the parentheses, or carries the
 * id alone; either the id or the whole name matches.
 */
function listsApp(entry: string, app: string): boolean {
  if (entry === app) return true;
  const named = /^(.*) \(([^()]+)\)$/.exec(entry);
  return named !== null && (named[2] === app || named[1] === app);
}

/**
 * The top edge of the soft keyboard: the higher of the band the capture's
 * producer measured and the highest keyboard element drawn on screen (a key,
 * the keyboard, or the suggestion strip above it, which a frame derived from
 * the keys leaves out). Undefined when the capture says the keyboard is up
 * but bounds it nowhere, as a visibility probe alone does: the keyboard
 * could reach anywhere, so no point is known to be above it.
 */
function keyboardTop(raw: RawSnapshot, viewport: ViewportSize): number | undefined {
  const elements = keyboardElementsTop(raw.nodes ?? [], raw.viewport ?? viewport);
  const frame = raw.keyboard?.kind === 'visible' || raw.keyboard?.kind === 'derived' ? raw.keyboard.frame.y : undefined;
  const tops = [frame, elements].filter((top) => top !== undefined);
  return tops.length === 0 ? undefined : Math.min(viewport.height, ...tops);
}

/**
 * What the transition and rest checks know of one capture, kept with every
 * projection and binding made from it: when it was requested and how long
 * it took, how many actions this surface had sent by then, whether it lists
 * every node on screen (see {@link isTruncated}), its layout (see
 * {@link layoutOf}), and the soft keyboard in it, with the keyboard's top
 * edge where the capture bounds it.
 */
interface ScreenRead {
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly complete: boolean;
  readonly layout: string;
  readonly keyboardVisible: boolean;
  readonly keyboardTop: number | undefined;
}

/**
 * One projection and what its capture read, kept together across an action.
 * `originUnknown` is set when the capture could not place its window on the
 * screen, so its rects may be window-local.
 */
type ProjectedScreen = ProjectedSnapshot & { readonly originUnknown: boolean; readonly read: ScreenRead };

/**
 * Where a screen's controls are, as a short digest two captures of the same
 * layout share, small enough for every binding to keep: the role, test id
 * and rounded rect of every node but static text and the soft keyboard's,
 * sorted. Names, text and values are left out, so a counter or a spinner
 * changing its label is no transition; a label's rect goes too, since a
 * label sized to its text changes width with it. The keyboard's keys and
 * suggestion bar change with every field it types into, and keyboard
 * visibility is compared on its own.
 */
function layoutOf(index: readonly ProjectedNode[]): string {
  const rects = index
    .flatMap(({ onKeyboard, node: { role, testId, rect } }) =>
      onKeyboard || role === 'text' || rect === undefined
        ? []
        : [`${role ?? ''} ${testId ?? ''} ${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`])
    .toSorted()
    .join('\n');
  return createHash('sha1').update(rects).digest('base64');
}

/**
 * Whether the capture's producer measured the soft keyboard on screen:
 * undefined when it did not look or could not.
 */
function measuredKeyboard(raw: RawSnapshot): boolean | undefined {
  if (raw.keyboard?.kind === 'visible') return true;
  if (raw.keyboard?.kind === 'absent') return false;
  return undefined;
}

/**
 * agent-device lease providers whose Android devices take text through the
 * provider's own backend, not agent-device's adb, so a typed `\b` never
 * becomes the delete key: BrowserStack and TestMu AI type over WebDriver,
 * and Revyl enters text only at a point.
 */
const NO_ADB_TEXT_PROVIDERS: ReadonlySet<string> = new Set(['browserstack', 'testmu', 'revyl']);

/**
 * Whether a capture shows the soft keyboard, by {@link keyboardShownIn}: a
 * capture that cannot answer counts as no keyboard here, since a drag on a
 * guess costs more than a keyboard a later tap refuses against by name.
 */
function keyboardShowing(raw: RawSnapshot): boolean {
  return keyboardShownIn(raw, isTruncated(raw)) === true;
}

/**
 * Whether a snapshot leaves out nodes that are on screen: agent-device says
 * it cut the tree, or the tree is still sparse after the retries (one
 * application node while the app publishes its tree). The harness never
 * calls such a screen unchanged, and the trace cache records the flag.
 */
function isTruncated(raw: RawSnapshot): boolean {
  return raw.truncated === true || raw.snapshotQuality?.state === 'sparse';
}

/** Action data only: located references never retain a projected snapshot through parent links. */
interface NodeBinding {
  readonly id: string;
  readonly ref: string;
  readonly node: SemanticNode;
  readonly controlRef: string;
  /** The capture `ref` and `controlRef` came from, pinned on every action so agent-device refuses them once a newer capture supersedes it. */
  readonly refsGeneration: number | undefined;
  /** Whether the capture `node.rect` came from could not place its window on the screen. */
  readonly originUnknown: boolean;
  /** The size that capture read off its own tree, which `viewportFor` checks against the screen. */
  readonly captureViewport: ViewportSize | undefined;
  /** Whether `fill` and `clear` may type into the node, judged with the children `node` leaves out. */
  readonly takesText: boolean;
  /** What the capture the node came from read. */
  readonly read: ScreenRead;
  /** Every node of that capture, so a later one can tell whether alike controls moved. */
  readonly index: readonly ProjectedNode[];
}

/**
 * How long a control that appeared or moved with the last action is given to
 * finish arriving before a test acts on it. The tree cannot tell a sliding
 * control from a landed one: iOS reports the final frame the moment a
 * transition starts, Android the frame in flight, so a modal or pushed screen
 * keeps sliding for about half a second after the action that opened it and
 * a tap aimed from either frame lands on whatever is behind the control.
 * Once the budget has passed the control is found again in a fresh
 * snapshot. Since iOS shows a pushed or dismissed screen in its final frames
 * at once, a control that did not move says nothing about the rest of the
 * screen: a tab bar under a push stays put while the push slides in. So a
 * control is immediate only when the whole screen's layout is the one
 * before the action, and keyboard state also stayed the same; a visible
 * keyboard can precede the app's relayout.
 */
const DEFAULT_TRANSITION_MS = 500;

/**
 * How long after an action a capture must start to count as a read of the
 * screen the action left. A push starts a frame or more after the tap that
 * asked for it: a read right after the tap can still list the old screen
 * with only the header title gone, so an unchanged layout from that read
 * says nothing yet. The same holds for the read an action is aimed from,
 * which the next action compares against.
 */
const SAME_SCREEN_READ_MS = 100;

/**
 * How long a test's action on a control reads the screen until two reads
 * agree on its layout and the control's bounds, when the screen may still
 * move on its own: after a test's swipe or scroll skipped agent-device's
 * stabilization wait (counted from the gesture; a list still coasting
 * swallows a tap to stop itself, so the press would report success and
 * change nothing), and for the first action on a control after an Android
 * launch other than a fill or a clear (counted from the check's start;
 * Android reports frames in flight, so a list still sliding in reads as
 * moving). An app may animate for as long as it likes, so at this cap the
 * action goes ahead on the latest read.
 */
const STEADY_MS = 2_000;

/** Pause between the reads that confirm the screen stopped moving. */
const STEADY_POLL_MS = 100;

/** How one screenshot is taken. */
interface ScreenshotCapture {
  /** The status bar in a fixed state (time, battery, signal), for a screenshot compared against a stored one (`comparable`). */
  readonly normalizeStatusBar?: boolean;
}

/** Whether two viewports are one screen, in the same orientation or rotated; rects from the tree carry fractions. */
function sameScreen(a: ViewportSize, b: ViewportSize): boolean {
  const near = (x: number, y: number): boolean => Math.abs(x - y) < 1;
  return (near(a.width, b.width) && near(a.height, b.height)) || (near(a.width, b.height) && near(a.height, b.width));
}

/** The centre of a rect in logical pixels. */
function centreOf(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/** Whether two rects are the same to the pixel; a missing rect never matches, so a target must be measurable to be stable. */
function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

const MAX_LOCATED_REFS = 2048;

/** What one open handle on the surface carries: the events it reports and where its video lands. */
interface OpenHandle {
  /** The attempt's id, or an opaque one: names the handle to a device provider's recording. */
  readonly attemptId: string;
  /** The handle keeps a trace: a locate's capture is reported as a `snapshot` event. */
  readonly traced: boolean;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly onTiming: EngineOpenOptions['onTiming'];
  /** Where this handle's recordings are written, made on the first one; it goes when the handle closes. */
  videoDir: string | undefined;
  /** Every recording started on the handle, whose stops the close waits for before it removes the directory. */
  readonly recordings: Recording[];
  /** Each name and id the driver reported maps to the same running app. */
  readonly launched: Map<string, string>;
  /** Closing the driver session need not terminate every process we launched. */
  session: { readonly id: string | undefined } | undefined;
}

/** One recording of the device: agent-device's screen recording, or the device provider's own. */
type Recording = ScreenRecording | LeaseRecording;

/**
 * Removes a closed handle's video directory once every stop started on it
 * has settled, so a stop every caller gave up on still lands its file there
 * first. Never rejects: a close goes on to restore the locale.
 */
async function discardVideos(directory: string | undefined, recordings: readonly Recording[]): Promise<void> {
  if (directory === undefined) return;
  await Promise.allSettled(recordings.map((recording) => recording.stopping));
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Left for the system's temp cleanup.
  }
}

/** agent-device's screen recording: where its file lands, and when the device confirmed it was on. */
interface ScreenRecording {
  readonly kind: 'screen';
  readonly absolute: string;
  startedAt: string;
  /** The file the stop wrote, once it settled; set even when every caller gave up on it. */
  written?: string;
  /** Whether the start made a session of its own, which the stop ends: a stop after an Android reboot does not say so. */
  recordOnlySession?: boolean;
  /** Shared finalization survives a caller's cancelled wait, including its successful result. */
  stopping?: Promise<void> | undefined;
}

/** The device provider's recording of the leased device, as its `record` is starting it or started it. */
interface LeaseRecording {
  readonly kind: 'lease';
  /** The directory a recording the provider writes as a file goes into. */
  readonly dir: string;
  readonly recorder: LeaseRecorder;
  readonly started: Promise<ProviderRecording>;
  /** The stop in flight, shared: a retry while a stop that ran out of budget is still running waits for it instead of stopping twice. */
  stopping?: Promise<VideoSegment> | undefined;
}

/** What a worker records its device through when its provider records: the provider, and the lease the slot rides. */
interface LeaseRecorder {
  readonly provider: RecordingDeviceProvider;
  readonly lease: DeviceLease;
  readonly runId: string;
  readonly targetName: string;
}

/**
 * The Apple runner defers a full snapshot after slow accessibility work and
 * returns a sparse one-node tree. Retrying device-side costs under a second;
 * returning the sparse tree costs the model a confused turn.
 */
const SPARSE_RETRY_BACKOFF_MS = [0, 1_200, 3_000] as const;

/**
 * Waits between captures while the keyboard reads as moving
 * ({@link KeyboardUnknown.settling}): an iPhone keyboard slides in or out in
 * about a third of a second, longer on a loaded simulator, and a reading
 * taken mid-slide can say neither way.
 */
const KEYBOARD_SETTLE_BACKOFF_MS = [0, 250, 500, 1_000] as const;

/** Number of parent hops from `entry` up to `ancestor`. */
function depthBelow(entry: ProjectedNode, ancestor: ProjectedNode): number {
  let hops = 0;
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    hops += 1;
    if (current === ancestor) return hops;
  }
  return hops;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** What agent-device is told about settling after an action. */
type SettleOptions = { readonly settle: true; readonly settleQuietMs: number } | Record<never, never>;

/**
 * Whether agent-device holds the next read after a scroll or swipe until the
 * tree stops moving. A test's gesture opts out: its `expect` polls the screen
 * itself, and agent-device otherwise waits up to 3.5 s for a swipe that left
 * the tree unchanged. An agent keeps the wait, since it reads the screen next.
 */
type GestureStabilizationOptions = { readonly postGestureStabilization: false } | Record<never, never>;

const DEFAULT_SETTLE_QUIET_MS = 150;

/** Every option `mobile()` takes, kept equal to `MobileOptions` by the compiler. */
const MOBILE_OPTION_KEYS: readonly string[] = Object.keys({
  platform: true,
  device: true,
  session: true,
  snapshot: true,
  settle: true,
  transition: true,
  videoTouches: true,
} satisfies Record<keyof MobileOptions, true>);

/** Every `snapshot` value, kept equal to `MobileOptions['snapshot']` by the compiler. */
const SNAPSHOT_MODES: readonly string[] = Object.keys({ full: true, interactive: true } satisfies Record<NonNullable<MobileOptions['snapshot']>, true>);

/** Resolves the `transition` option: the default budget or a custom one. */
function transitionMs(transition: MobileOptions['transition']): number {
  const budget = transition ?? DEFAULT_TRANSITION_MS;
  if (!Number.isInteger(budget) || budget < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `transition` must be a non-negative integer of milliseconds');
  }
  return budget;
}

/** The stabilization wait a gesture carries: none for a test's own step, agent-device's default for the agent. */
function gestureStabilization(operation: EngineCall): GestureStabilizationOptions {
  return operation.origin === 'test' ? { postGestureStabilization: false } : {};
}

/** Resolves the `settle` option: the default window, a custom one, or no wait at all. */
function settleOptions(settle: MobileOptions['settle']): SettleOptions {
  if (settle === false) return {};
  const quietMs = settle ?? DEFAULT_SETTLE_QUIET_MS;
  if (!Number.isInteger(quietMs) || quietMs < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `settle` must be a non-negative integer of milliseconds, or false');
  }
  return { settle: true, settleQuietMs: quietMs };
}

/**
 * Resolves the `snapshot` option to whether captures keep interactive nodes
 * only; `'Interactive'` used to capture the full tree as if unset.
 */
function interactiveSnapshots(snapshot: MobileOptions['snapshot']): boolean {
  if (snapshot !== undefined && !SNAPSHOT_MODES.includes(snapshot)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`snapshot\` must be ${SNAPSHOT_MODES.map((mode) => `'${mode}'`).join(' or ')}, got ${JSON.stringify(snapshot)}`);
  }
  return snapshot === 'interactive';
}

/**
 * Resolves the `videoTouches` option to whether recordings hide the touch
 * overlay, which they do unless it is `true`. Anything but a boolean is
 * refused: `'true'` would otherwise read as unset.
 */
function hideTouches(videoTouches: MobileOptions['videoTouches']): boolean {
  if (videoTouches !== undefined && typeof videoTouches !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`videoTouches\` must be true or false, got ${JSON.stringify(videoTouches)}`);
  }
  return videoTouches !== true;
}

/** Calls the harness's event hook; a hook that throws never fails the device's work. */
function tellHarness(call: () => void): void {
  try {
    call();
  } catch {
    // The trace is a reader of the test, never a reason it fails.
  }
}

/** The agent-device session a worker drives, and the device agent-device booted for it. */
export interface BoundDevice {
  readonly session: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

/** The settings `mobile()` resolves from its options once, at config load: every surface of the engine shares them. */
export interface SurfaceSettings {
  /** The settle wait every action carries: quiet window from the `settle` option, or nothing when it is `false`. */
  readonly settleOptions: SettleOptions;
  /** Budget a control that came with the last action gets to finish arriving; see DEFAULT_TRANSITION_MS. */
  readonly transitionMs: number;
  /** Whether snapshots keep interactive nodes only, from the `snapshot` option. */
  readonly interactiveSnapshots: boolean;
  /** Whether recordings hide the touch overlay, from the `videoTouches` option. */
  readonly hideTouches: boolean;
}

/** Checks `mobile()`'s options and resolves the settings its surfaces share; `INVALID_CONFIG` for a bad one. */
export function surfaceSettings(options: MobileOptions): SurfaceSettings {
  rejectUnknownKeys('mobile()', options, MOBILE_OPTION_KEYS);
  return {
    settleOptions: settleOptions(options.settle),
    transitionMs: transitionMs(options.transition),
    interactiveSnapshots: interactiveSnapshots(options.snapshot),
    hideTouches: hideTouches(options.videoTouches),
  };
}

/** What a surface starts on: the device and the session it drives. */
export interface SurfaceStart {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  /** The device and session, from `prepare` or from the pool's `acquire`. */
  readonly worker: MobileWorkerData;
  readonly signal: AbortSignal;
}

export class AgentDeviceSurface<Platform extends MobilePlatform = MobilePlatform> {
  private client: AgentDeviceClient | undefined;
  /** The handle open on this surface; undefined between handles. */
  private handle: OpenHandle | undefined;
  private readonly appOperations = new OperationQueue();
  /** Retained across handle cleanup until a stop or native session reset is confirmed. */
  private recording: Recording | undefined;
  /** The device this surface drives, the pool's binding for it; undefined leaves the choice to agent-device. */
  private device: SlotBinding | undefined;
  private generation = new Map<string, NodeBinding>();
  private readonly located = new Map<string, NodeBinding>();
  private idCounter = 0;
  private appIdentity: string | undefined;
  /** True from a launch until a snapshot succeeds: an app iOS reports not running in between is still starting, not gone. */
  private launching = false;
  /**
   * On Android, from a launch until the next action is sent, when a test's
   * action on a control stops reading until the screen rests: unbounded
   * until the first such action starts the check, so a retry of it keeps
   * the check's deadline; see STEADY_MS. Undefined when there is no check.
   */
  private launchRestUntil: number | undefined;
  /** The app the build `appPath` installed, once `start` has, itself or through a lease. */
  private installedApp: string | undefined;
  /** The target's app, as `start` received it. */
  private app: MobileAppDeclaration = {};
  /** Where relative build paths resolve; the run's project root once `start` has told us. */
  private projectRoot = process.cwd();
  /** The session and device this surface drives, for the error messages whose recovery is per device; set in `start`. */
  private where: string | undefined;
  /** The agent-device session this surface drives and the device `start` booted under it. */
  private bound: BoundDevice | undefined;
  /** The session `start` was handed and the device keys it drives: the binding's, then the id its boot reported. */
  private driving: { readonly session: string; readonly devices: string[] } | undefined;
  /** How this surface's device records through its provider: set in `start` when the pool's provider records and the device rides one of its leases. */
  private leaseRecorder: LeaseRecorder | undefined;
  /**
   * The device locale to put back when the attempt ends, from the first
   * `context.setLocale` that changed it: what agent-device reported the
   * device held before, `null` for none. Kept until a restore succeeds, so
   * a failed one is tried again before the next attempt starts.
   */
  private localeToRestore: { readonly locale: string | null } | undefined;
  /** `settings locale` changes still pending, including one its caller abandoned past its budget. */
  private readonly localeChanges = new Set<Promise<unknown>>();
  /**
   * SDK requests still pending, including uncancelled commands abandoned
   * by their caller. Cancelled press promises can settle before native
   * work ends; agent-device owns its bounded drain and device-request ordering.
   */
  private readonly inflight = new Set<Promise<unknown>>();

  /** The settle wait every action carries: quiet window from the `settle` option, or nothing when it is `false`. */
  readonly settleOptions: SettleOptions;
  /** When this surface last acted on the device (an input or an app launch); the screen may be in transition for a while after. */
  private lastActionAt = 0;
  /** How many actions this surface has sent, so a capture tells which screen it can have read. */
  private actions = 0;
  /** When a test's swipe or scroll last went out without agent-device's stabilization wait; 0 when nothing is pending. */
  private skippedStabilizationAt = 0;
  /** The screen the last action was aimed from, when it was read late enough after the one before (see SAME_SCREEN_READ_MS), to tell controls that were already there from ones that came with the action. */
  private screenBeforeAction: ProjectedScreen | undefined;
  /** The most recent projection of the screen, from any observe or locate. */
  private latestScreen: ProjectedScreen | undefined;
  /** Budget a control that came with the last action gets to finish arriving; see DEFAULT_TRANSITION_MS. */
  private readonly transitionMs: number;
  /** Whether snapshots keep interactive nodes only, from the `snapshot` option. */
  private readonly interactiveSnapshots: boolean;
  /** Whether recordings hide the touch overlay, from the `videoTouches` option. */
  private readonly hideTouches: boolean;
  /**
   * The screen's logical size as last learned from a snapshot with geometry
   * or from the device itself, so a snapshot without geometry (an empty
   * screen before any app is open, a sparse tree) or with an app drawn
   * smaller than the screen still reports the viewport every observation
   * must carry. A rotation replaces it; any other size needs the device's
   * screen to agree, see `viewportFor`.
   */
  private knownViewport: ViewportSize | undefined;

  constructor(
    readonly options: MobileOptions<Platform>,
    private readonly createClient: ClientFactory,
    /** The target's devices; the worker's surface records through its provider. */
    readonly pool: DevicePool,
    settings: SurfaceSettings = surfaceSettings(options),
  ) {
    this.settleOptions = settings.settleOptions;
    this.transitionMs = settings.transitionMs;
    this.interactiveSnapshots = settings.interactiveSnapshots;
    this.hideTouches = settings.hideTouches;
  }

  /** Whether the target pins an app to launch or reset. */
  private get managesApp(): boolean {
    return this.app.bundleId !== undefined || this.app.appPath !== undefined;
  }

  /** The app `app.open()` launches: the target's `bundleId`, else the app its build `appPath` installed. */
  get pinnedApp(): string | undefined {
    return pinnedApp(this.app, this.installedApp);
  }

  /** The build the target's `app.appPath` names, as declared. */
  get appPath(): string | undefined {
    return this.app.appPath;
  }

  /** The link base the target's `app.linkBase` names, which a path `navigate` opens joins. */
  get linkBase(): string | undefined {
    return this.app.linkBase;
  }

  /** The agent-device session and the device it runs on; INVALID_STATE before `start` or after dispose. */
  get boundDevice(): BoundDevice {
    if (this.bound === undefined) throw invalidState('the agent-device engine is not started');
    return this.bound;
  }

  /** The session and devices this surface drives from the moment `start` began, until dispose; `undefined` otherwise. */
  get drives(): { readonly session: string; readonly devices: readonly string[] } | undefined {
    return this.driving;
  }

  /** The live client; INVALID_STATE before `start` or after dispose. */
  requireClient(): AgentDeviceClient {
    if (this.client === undefined) throw invalidState('the agent-device engine is not started');
    return this.client;
  }

  /**
   * Runs one agent-device command under an operation budget and translates
   * its failure. The device members on `context` route through here too, so the
   * device never carries its own error mapping.
   */
  async command<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.requireClient();
    return runCommand(label, () => this.track(run(client)), signal ?? new AbortController().signal, this.where);
  }

  /**
   * Runs a device command that changes the screen (a back, the home screen,
   * a dismissed alert or keyboard, a rotation) and records it as an action,
   * so a control that arrives with the change waits out the transition
   * budget before a test acts on it, as it does after a tap. Without this a
   * `context.back()` followed by a tap lands where the returning screen has
   * not yet arrived.
   */
  async screenCommand<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal: AbortSignal): Promise<T> {
    const before = this.latestScreen;
    const result = await this.command(label, run, signal);
    this.markAction(before);
    return result;
  }

  /** The budget and cancellation signal shared by one operation's inputs. */
  inputBudget(label: string, operation: Pick<EngineCall, 'timeoutMs' | 'signal'>): InputBudget {
    return new InputBudget(label, operation.timeoutMs, (pending, kind) => {
      if (kind !== 'read') this.timed(kind, pending);
      return this.track(pending);
    }, operation.signal);
  }

  /** Observe the original promise so timing cannot change input deadlines or swallow device failures. */
  private timed<T>(
    phase: 'launch' | 'snapshot' | 'wait.transition' | 'wait.stability' | 'relocate' | 'input' | 'swipe',
    pending: Promise<T>,
  ): Promise<T> {
    const report = this.handle?.onTiming;
    if (report === undefined) return pending;
    const start = Date.now();
    const finish = () => {
      try {
        report(`mobile.${phase}`, Date.now() - start);
      } catch {
        // A diagnostic callback cannot fail the action it observes.
      }
    };
    void pending.then(finish, finish);
    return pending;
  }

  /** Registers one device command as in flight until it settles. */
  private track<T>(pending: Promise<T>): Promise<T> {
    this.inflight.add(pending);
    pending.then(
      () => this.inflight.delete(pending),
      () => this.inflight.delete(pending),
    );
    return pending;
  }

  /**
   * Waits for every abandoned command to settle, within the caller's
   * budget. A command that never settles fails the launch instead of
   * racing it: the launch timeout is the honest bound on a stuck device.
   */
  private async settleInflight(signal: AbortSignal): Promise<void> {
    while (this.inflight.size > 0) {
      await raceAbort(Promise.allSettled(this.inflight), signal, 'settling in-flight device commands');
    }
  }

  /**
   * The device selection this worker's commands take. A command that can
   * run with no app open (before `app.open()`, after `closeApp()` ends the
   * session) carries it: the daemon then resolves the device from it and
   * not from every booted one. With a session open it names the session's
   * own device, which agent-device accepts.
   */
  selection(): DeviceSelection {
    return deviceSelection(this.options.platform, this.device);
  }

  /**
   * Binds the surface to its device and session and boots the device: the
   * worker's own, which `prepare` warmed, or another the pool acquired.
   * Nothing is installed here: a device provider that installed the build
   * from `appPath` says so on the binding, and otherwise the suite installs
   * it where it wants to, with `app.install()`.
   */
  async start({ app, projectRoot, worker, signal }: SurfaceStart): Promise<void> {
    this.projectRoot = projectRoot;
    this.app = app;
    const { binding, session } = worker;
    const key = deviceKey(binding);
    this.driving = { session, devices: key === undefined ? [] : [key] };
    this.device = binding;
    const label = deviceLabel(binding);
    this.where = `session ${session}${label === undefined ? '' : ` on ${label}`}`;
    this.client ??= this.createClient(session, binding);
    const provider = this.pool.recorder;
    const lease = travelledLease(binding);
    this.leaseRecorder = provider === undefined || lease === undefined ? undefined : { provider, lease, runId: worker.runId, targetName: worker.targetName };
    let boot: Promise<unknown> | undefined;
    let booted: Awaited<ReturnType<AgentDeviceClient['devices']['boot']>>;
    try {
      booted = await this.command('boot', (client) => (boot = client.devices.boot(bootRequest(this.selection()))), signal);
    } catch (cause) {
      // A boot cancelled before it settled can claim the device for the session as it lands or fails late, under this
      // live process, which no later run reclaims and the dispose that follows has already closed: it is closed again then.
      const client = this.client;
      if (signal.aborted && boot !== undefined && client !== undefined) {
        const close = (): Promise<unknown> => client.sessions.close().catch(() => undefined);
        void boot.then(close, close);
      }
      throw cause;
    }
    this.bound = { session, deviceId: booted.id, deviceName: booted.device };
    if (typeof booted.id === 'string' && booted.id !== '') this.driving.devices.push(booted.id);
    this.installedApp = binding.installedApp;
  }

  /**
   * Opens a handle on the surface. Nothing is launched here: the app is
   * where the last handle left it, or not open yet on a fresh device, and a
   * test that wants it fresh calls `app.open()`, which is `restart` below. The bindings
   * are forgotten, the screen is not, so a control still in place is acted
   * on at once. A recording a closed handle could not stop is reset first,
   * so the device never records into this one.
   */
  async open(options: EngineOpenOptions): Promise<void> {
    if (this.handle !== undefined) throw invalidState('a handle is already open on this agent-device session');
    await this.settleInflight(options.signal);
    // A restore the last handle's close could not make is made before this
    // handle opens: a failure here fails the launch, not a test that never
    // asked for another locale.
    await this.restoreLocale(options.signal);
    const recording = this.recording;
    if (recording?.kind === 'screen') {
      await this.command('reset video recording', (client) => client.sessions.close(), options.signal);
      if (this.recording === recording) this.recording = undefined;
      this.screenReplaced();
    } else if (recording?.kind === 'lease') {
      await this.stopLeaseRecording(recording, options.signal);
    }
    this.handle = {
      attemptId: options.attemptId ?? randomUUID(),
      traced: options.traced === true,
      onEvent: options.onEvent,
      onTiming: options.onTiming,
      videoDir: undefined,
      recordings: [],
      launched: new Map(),
      session: undefined,
    };
    this.generation = new Map();
    this.located.clear();
  }

  /**
   * Closes the open handle. The harness stops the video before it disposes
   * the handle; a recording still marked here belongs to a handle cut short,
   * or to a stop that failed, and the device must not keep recording into
   * the next one. A start that outlived its budget may still be landing: it
   * settles first, so the stop cannot overtake it.
   */
  async close(signal: AbortSignal): Promise<void> {
    const dangling = this.recording;
    const videoDir = this.handle?.videoDir;
    const recordings = this.handle?.recordings ?? [];
    this.handle = undefined;
    this.generation = new Map();
    this.located.clear();
    if (dangling?.kind === 'lease') {
      await this.stopLeaseRecording(dangling, signal).catch(() => undefined);
    } else if (dangling !== undefined) {
      await this.settleInflight(signal).catch(() => undefined);
      await this.stopScreenRecording(dangling, signal).catch(() => undefined);
    }
    await untilAborted(discardVideos(videoDir, recordings), signal);
    await this.restoreLocale(signal);
  }

  /**
   * Sets the whole device's language and region through agent-device's
   * `settings locale`. The locale it replaced is kept for `restoreLocale`
   * the first time, inside the tracked request, so a change that lands
   * after its caller gave up is still put back. It counts as an action:
   * Android redraws a running app in the new language at once.
   */
  async setLocale(locale: unknown, signal: AbortSignal): Promise<void> {
    const tag = requireLocale(locale);
    await this.screenCommand(
      'context.setLocale',
      (client) => {
        const change = client.settings.update({ ...this.selection(), setting: 'locale', state: tag }).then((result) => {
          this.localeToRestore ??= { locale: previousLocale(result) };
          return result;
        });
        this.localeChanges.add(change);
        const settled = (): void => {
          this.localeChanges.delete(change);
        };
        change.then(settled, settled);
        return change;
      },
      signal,
    );
  }

  /**
   * Puts back the locale the device held before the first `context.setLocale`
   * since the last restore; `reset` when agent-device reported none. A
   * change still pending settles first, so it cannot land after the
   * restore, and its locale is the one kept.
   */
  private async restoreLocale(signal: AbortSignal): Promise<void> {
    if (this.localeChanges.size > 0) {
      await raceAbort(Promise.allSettled(this.localeChanges), signal, 'settling a device locale change');
    }
    const restore = this.localeToRestore;
    if (restore === undefined || this.client === undefined) return;
    await this.command(
      'restore the device locale',
      (client) => client.settings.update({ ...this.selection(), setting: 'locale', state: restore.locale ?? 'reset' }),
      signal,
    );
    if (this.localeToRestore === restore) this.localeToRestore = undefined;
  }

  /** What the trace page shows about the device a handle drives. */
  info(): Readonly<Record<string, string>> {
    const device = this.bound?.deviceName ?? deviceLabel(this.device);
    return { platform: this.options.platform, ...(device === undefined ? {} : { device }) };
  }

  // --- video ---

  /** A new handle must never read or drive the screen the previous test left behind. */
  private requireApp(): void {
    if (this.handle?.session === undefined) throw invalidState('the app is not open; call app.open() or screen.navigate() first');
  }

  /** The open handle; INVALID_STATE outside one. */
  private openHandle(what: string): OpenHandle {
    if (this.handle === undefined) throw invalidState(`${what} outside an open handle`);
    return this.handle;
  }

  /** The directory the open handle's recordings go into, made on the first one. */
  private videoDir(handle: OpenHandle): string {
    handle.videoDir ??= mkdtempSync(path.join(tmpdir(), 'e2e-agent-device-video-'));
    return handle.videoDir;
  }

  /**
   * Asks the device to record its screen into a file of the handle's own.
   * The recording is the plain screen unless `videoTouches` is `true`:
   * agent-device draws its touch indicator while the recording stops, a pass
   * that counts against the cleanup budget and is wasted on a video the run
   * then discards. A device provider that records its devices records the
   * handle instead, when the device rides one of its leases.
   */
  async startVideo(operation: EngineCall): Promise<void> {
    const handle = this.openHandle('startVideo');
    if (this.recording !== undefined) throw invalidState('a video is already recording');
    if (this.leaseRecorder !== undefined) {
      await this.startLeaseRecording(handle, this.leaseRecorder, operation.signal);
      return;
    }
    const absolute = path.join(this.videoDir(handle), `video-${randomUUID().slice(0, 8)}.mp4`);
    // Marked before the device is asked: a start that outlives its budget
    // still records, and `close` must be able to stop it.
    const recording: ScreenRecording = { kind: 'screen', absolute, startedAt: new Date().toISOString() };
    this.recording = recording;
    handle.recordings.push(recording);
    const started = await this.command(
      'start video recording',
      // The whole screen: an app scope refuses to start while no app is open, before `app.open()` and after `closeApp()`.
      (client) =>
        client.recording.record({
          ...this.selection(),
          action: 'start',
          path: absolute,
          quality: 'medium',
          recordingScope: 'device',
          ...(this.hideTouches ? { hideTouches: true } : {}),
        }),
      operation.signal,
    );
    // The device confirmed: it is recording from about now.
    recording.startedAt = new Date().toISOString();
    recording.recordOnlySession = 'recordOnlySession' in started && started.recordOnlySession === true;
  }

  /**
   * Stops the recording and returns its one segment, or none when the device
   * wrote nothing. The file stays in the handle's video directory until the
   * handle closes, so core streams it out first.
   */
  async stopVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    this.openHandle('stopVideo');
    const video = this.recording;
    if (video === undefined) return [];
    if (video.kind === 'lease') return [await this.stopLeaseRecording(video, operation.signal)];
    await this.stopScreenRecording(video, operation.signal);
    // The device may finalize the file under a path of its own choosing; the
    // segment reads the file the recording was started for.
    if (video.written !== undefined && video.written !== video.absolute && existsSync(video.written)) renameSync(video.written, video.absolute);
    if (!existsSync(video.absolute)) return [];
    return [{ data: await openAsBlob(video.absolute, { type: 'video/mp4' }), startedAt: video.startedAt }];
  }

  /**
   * Stops the device's screen recording. A device-scope recording started
   * with no session made one of its own, and stopping it ends that session,
   * whatever the test opened in it since, so the session is then as
   * `closeApp` leaves it.
   */
  private async stopScreenRecording(video: ScreenRecording, signal: AbortSignal): Promise<void> {
    return raceAbort(() => {
      // Cleanup must wait for this bookkeeping as well as the SDK request.
      video.stopping ??= this.track(this.command('stop video recording', (client) => client.recording.record({ ...this.selection(), action: 'stop' })).then((result) => {
        // A stop after an Android reboot ended the recording carries no `outPath`: there is no video to read.
        const exported = 'outPath' in result ? result : undefined;
        video.written = exported?.outPath ?? video.absolute;
        if (this.recording === video) this.recording = undefined;
        if (video.recordOnlySession === true || exported?.recordOnlySession === true) this.screenReplaced();
      }, (cause: unknown) => {
        video.stopping = undefined;
        throw cause;
      }));
      return video.stopping;
    }, signal, 'stop video recording');
  }

  /**
   * Starts the device provider's recording of the leased device. Marked
   * the moment `record` is called, before it settles, as the screen
   * recording is before its start command: a start that outlives its budget
   * may still come up, and `close` then stops it.
   */
  private async startLeaseRecording(handle: OpenHandle, recorder: LeaseRecorder, signal: AbortSignal): Promise<void> {
    const { provider, lease, runId, targetName } = recorder;
    const started = recordLease(provider, lease, { runId, targetName, attemptId: handle.attemptId, env: process.env, signal });
    // A directory of its own, removed with the handle: a later recording's file must not overwrite the one an earlier segment's Blob reads.
    const video: LeaseRecording = { kind: 'lease', recorder, started, dir: path.join(this.videoDir(handle), randomUUID().slice(0, 8)) };
    this.recording = video;
    handle.recordings.push(video);
    void started.catch(() => {
      if (this.recording === video) this.recording = undefined;
    });
    await raceAbort(started, signal, 'start video recording');
  }

  /** Ends the provider's recording as the handle's one segment, a file read from the handle's video directory or a link. */
  private async stopLeaseRecording(video: LeaseRecording, signal: AbortSignal): Promise<VideoSegment> {
    const { provider, lease } = video.recorder;
    video.stopping ??= (async () => {
      const recording = await video.started;
      return stopProviderRecording({
        startedAt: recording.startedAt,
        stop: async (context) => {
          const result = await recording.stop(context);
          if (this.recording === video) this.recording = undefined;
          return result;
        },
      }, { dir: video.dir, provider: `device provider "${provider.name}"`, leaseId: lease.id, signal });
    })().finally(() => {
      video.stopping = undefined;
    });
    return raceAbort(video.stopping, signal, 'stop video recording');
  }

  /**
   * Ends the surface: closes its session, and removes the video directory of
   * a handle still open on it. A leased device's session stays open when the worker is recycled for a
   * replacement (a live `reuseSignal`) and no screen recording needs the
   * session reset, so the replacement resumes it; the run's end closes it.
   * A permission revoked before the dispose settles (a forced interrupt, the
   * parent gone) closes the kept session after all.
   */
  async dispose({ signal, timeoutMs, reuseSignal }: EngineDisposeOptions): Promise<void> {
    // The last chance to put back a locale a failed restore left set: the
    // next worker on this device would start in it. Half the budget, so the
    // session still gets time to close. A replacement worker cannot take the
    // restore over, so a failure keeps no session for one and is the
    // worker's run error once the session is closed.
    let restoreFailure: { readonly cause: unknown } | undefined;
    if (this.localeToRestore !== undefined || this.localeChanges.size > 0) {
      const half = timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.floor(timeoutMs / 2)))]);
      await this.restoreLocale(half).catch((cause: unknown) => {
        restoreFailure = { cause };
      });
    }
    const client = this.client;
    const recording = this.recording;
    const handle = this.handle;
    const keepSession = restoreFailure === undefined && reuseSignal !== undefined && !reuseSignal.aborted && this.device?.leaseId !== undefined && recording?.kind !== 'screen';
    this.client = undefined;
    this.bound = undefined;
    this.driving = undefined;
    this.handle = undefined;
    this.generation = new Map();
    this.located.clear();
    this.appIdentity = undefined;
    this.installedApp = undefined;
    this.knownViewport = undefined;
    // A restore that failed above is thrown below; the next start may bind another device.
    this.localeToRestore = undefined;
    let closing: Promise<void> | undefined;
    const close = (): void => {
      if (client === undefined) return;
      closing ??= client.sessions.close().then(() => {
        if (recording?.kind === 'screen' && this.recording === recording) this.recording = undefined;
      }).catch(() => undefined);
    };
    if (keepSession) reuseSignal.addEventListener('abort', close, { once: true });
    else close();
    try {
      const stopping = recording?.kind === 'lease' ? this.stopLeaseRecording(recording, signal).catch(() => undefined) : undefined;
      const videos = discardVideos(handle?.videoDir, handle?.recordings ?? []);
      await untilAborted(Promise.all([stopping, videos]), signal);
      // Revocation may have started a close while the recording was stopping.
      if (closing !== undefined) await untilAborted(closing, signal);
    } finally {
      reuseSignal?.removeEventListener('abort', close);
    }
    if (restoreFailure !== undefined) throw restoreFailure.cause;
  }

  /**
   * Opens an app in the session, remembering its identity for the path
   * anchor. A link is refused before the device sees it: agent-device would
   * open it as a URL, and `screen.navigate` is the path that carries the
   * navigation rule.
   */
  openApp(app: string, options: OpenAppOptions, signal: AbortSignal, api = 'app.open'): Promise<void> {
    return this.lifecycle(signal, () => this.startApp(app, options, signal, api));
  }

  /** Queued work belongs to this handle even when the worker reuses the surface. */
  private async lifecycle<T>(signal: AbortSignal, work: () => Promise<T>, beforeOpen = false): Promise<T> {
    const handle = beforeOpen ? this.handle : this.openHandle('app operation');
    return this.appOperations.run(async () => {
      if (handle !== undefined && this.handle !== handle) throw invalidState('the handle has closed');
      return work();
    }, signal);
  }

  /** Once sent, let a lifecycle command settle and reconcile its result before the next mutation. */
  private async appCommand<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const handle = this.handle;
    const result = await this.command(label, run);
    if (this.handle !== handle) throw invalidState('the handle has closed');
    return result;
  }

  /** Apply launch options and permissions in the caller's lifecycle operation. */
  private async startApp(app: string, options: OpenAppOptions, signal: AbortSignal, api = 'app.open'): Promise<void> {
    assertAppId(app);
    if (options.permissions !== undefined) assertPermissions(`${api}({ permissions })`, options.permissions, 'INVALID_ARGUMENT');
    const relaunch = options.relaunch === true;
    // The engine's own launch options belong to a fresh launch of the pinned
    // app. A foreground-only open of a running app takes no arguments, and a
    // permission change there would terminate the app it means to keep.
    const configured = relaunch && app === this.pinnedApp;
    const launchArguments = launchArgumentsForOpen(this.options.platform, options.launchArguments, api) ?? (configured ? this.app.launchArguments : undefined);
    const permissions = options.permissions ?? (configured ? this.app.permissions : undefined);
    if (permissions !== undefined) await this.presetPermissions(app, permissions, signal);
    await this.timed('launch', this.launchApp(app, relaunch, launchArguments, signal));
  }

  /** One `open` of an app, remembered as the session's app and as the screen's replacement. */
  private async launchApp(app: string, relaunch: boolean, launchArguments: ResolvedLaunchArguments | undefined, signal: AbortSignal): Promise<void> {
    const launchArgs = launchArgumentList(this.options.platform, launchArguments);
    const result = await this.appCommand(
      `open ${app}`,
      (client) =>
        client.apps.open({
          app,
          ...this.selection(),
          // The next read observes the launched screen as it arrives, so the open captures none.
          snapshot: false,
          ...(relaunch ? { relaunch: true } : {}),
          ...(launchArgs === undefined ? {} : { launchArgs: [...launchArgs] }),
        }),
      signal,
    ).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.where);
    });
    this.rememberApp(app, result.appBundleId, result.appName);
    this.launched(result.appBundleId ?? result.appName ?? app);
  }

  /**
   * Puts an app's permissions in place before it launches, never after: iOS
   * terminates a running app whose permission changed, and Android one whose
   * permission was revoked, so a change after the launch would leave the
   * test on no screen. `'all'` is one agent-device `all` grant on either
   * platform; `LaunchPermissions` says what it grants on each.
   */
  private async presetPermissions(app: string, permissions: LaunchPermissions, signal: AbortSignal): Promise<void> {
    if (permissions === 'all') {
      await this.permission('all', 'grant', app, signal);
      return;
    }
    const entries = Object.entries(permissions).filter(
      (entry): entry is [DevicePermission, PermissionState] => entry[1] !== undefined,
    );
    for (const [permission, state] of entries) await this.permission(permission, state, app, signal);
  }

  /**
   * One permission change for `context.setPermission`: on the pinned app, else
   * on the app agent-device's session is on. The name and state are checked
   * before any device command, a missing state refused rather than skipped.
   */
  async setPermission(permission: DevicePermission, state: PermissionState, signal: AbortSignal): Promise<void> {
    assertPermission('context.setPermission', permission, state, 'INVALID_ARGUMENT');
    await this.permission(permission, state, this.pinnedApp, signal);
  }

  /** One permission change on `app`, which needs no running app and no open in the session. */
  private async permission(permission: DevicePermission | 'all', state: PermissionState, app: string | undefined, signal: AbortSignal): Promise<void> {
    await this.command(
      `permission ${permission} ${state}`,
      (client) => client.settings.update({ setting: 'permission', permission, state, ...this.selection(), ...(app === undefined ? {} : { app }) }),
      signal,
    ).catch((error: unknown) => {
      throw app === undefined ? error : appNotInstalled(error, app, this.where, `permission ${permission} ${state} for`);
    });
  }

  /**
   * Opens a link on the device, into `app` (the pinned app when none is
   * named). Bound to an app, agent-device hands the link to it and the
   * session observes that app afterwards: iOS launches the app first for a
   * web link and then opens the URL, Android starts a VIEW intent on the
   * package. Without an app the OS routes the link to the scheme's app, a
   * verified app link owner, or the browser. iOS needs the app: an unbound
   * `open <url>` there leaves no app session, so the next snapshot would
   * fail, and agent-device refuses a deep link without one on a physical
   * device anyway. An unbound open reports the URL as its app name, which is
   * no identity, and the package that took the link as its bundle id when
   * the OS told it; the next snapshot names the foreground app either way.
   */
  private async deliverLink(url: URL, app: string | undefined, signal: AbortSignal): Promise<void> {
    const target = app ?? this.pinnedApp;
    if (target === undefined && this.options.platform === 'ios') {
      throw new TestError(
        'INVALID_ARGUMENT',
        "screen.navigate() needs an app on iOS: pass { app }, or pin one with the target's app.bundleId or app.appPath; the session observes the app a link is opened into",
      );
    }
    const result = await this.appCommand(
      'screen.navigate',
      (client) => client.apps.open({
        ...this.selection(),
        snapshot: false,
        ...(target === undefined ? { app: url.href } : { app: target, url: url.href }),
      }),
      signal,
    ).catch((cause: unknown) => {
      if (target !== undefined) {
        const failure = appNotInstalled(cause, target, this.where);
        if (failure !== cause && failure instanceof ConfigurationError) throw new ConfigurationError('TEST_SETUP_FAILED', failure.message);
      }
      // A device can echo the full link in both its message and its nested cause.
      if (!(cause instanceof EngineError)) throw new EngineError('ENGINE_FAILURE', 'screen.navigate failed to open the link', { retryable: false });
      const label = linkLabel(url.href);
      let message = cause.message.replaceAll(url.href, () => label);
      // A driver may echo only the path joined onto a scheme-only link base.
      if (url.username || url.password) message = message.replaceAll(url.href.slice(url.protocol.length + 1), () => label);
      if (url.search) message = message.replaceAll(url.search, '');
      if (url.hash) message = message.replaceAll(url.hash, '');
      throw new EngineError(cause.code, message, { retryable: cause.retryable });
    });
    this.rememberApp(target, result.appBundleId, result.appName);
    this.launched(result.appBundleId ?? (target === undefined ? undefined : (result.appName ?? target)));
  }

  /** Associate the launch argument and display name with the canonical bundle id. */
  private rememberApp(target: string | undefined, bundle: string | undefined, name: string | undefined): void {
    const handle = this.openHandle('launch');
    const { launched } = handle;
    const id = bundle ?? (target === undefined ? undefined : launched.get(target) ?? target);
    handle.session = { id };
    if (id === undefined || target === undefined) return;
    launched.set(id, id);
    launched.set(target, id);
    if (name !== undefined) launched.set(name, id);
  }

  /**
   * What a launch leaves behind. The identity is the app agent-device named;
   * a link the OS routed keeps the last known one until the next snapshot
   * reports the foreground app.
   */
  private launched(identity: string | undefined): void {
    if (identity !== undefined) this.appIdentity = identity;
    this.launching = true;
    this.screenReplaced();
    this.launchRestUntil = this.options.platform === 'android' ? Number.POSITIVE_INFINITY : undefined;
  }

  /**
   * Forgets the screen after a launch or a close. There is no screen before
   * it worth matching against: every control of whatever shows next is
   * arriving, whatever the previous screen looked like, and none of its
   * bindings names a node that still exists.
   */
  private screenReplaced(): void {
    this.markAction(undefined);
    this.generation = new Map();
    this.located.clear();
  }

  /**
   * Terminates the session's app, then ends the session. agent-device's bare
   * `close` ends the session and leaves the app running, so the next
   * `openApp` would resume it mid-flow; a close that names the app
   * terminates it first. Only the deprecated device.closeApp() targets the
   * foreground app instead of the one pinned by the test.
   */
  closeApp(signal: AbortSignal, foreground = false): Promise<void> {
    return this.lifecycle(signal, async () => {
      const app = foreground ? this.appIdentity ?? this.handle?.session?.id ?? this.pinnedApp : this.pinnedApp;
      if (!foreground && (app === undefined || !this.handle?.launched.has(app))) {
        if (this.handle?.session === undefined) return;
        // A link may have opened a session on another app. Leave that process running.
        await this.appCommand('app.close', (client) => client.sessions.close(), signal);
        this.forgetRemovedApp(undefined, undefined, true);
        return;
      }
      await this.appCommand(foreground ? 'device.closeApp' : 'app.close', (client) => client.apps.close({ ...this.selection(), ...(app === undefined ? {} : { app }) }), signal);
      this.forgetRemovedApp(app, app, true);
    });
  }

  /**
   * `app.open()`: starts the requested app fresh unless this handle launched it
   * and has not closed it since, else brings it forward as it is, as after
   * `context.home()`; `restart` relaunches it either way, keeping its data.
   * A fresh launch of the pinned app carries the target's launch arguments and permissions
   * unless the call gives its own; a running app takes none.
   */
  openRequestedApp(options: AppLaunchOptions, signal: AbortSignal): Promise<void> {
    return this.lifecycle(signal, async () => {
      const app = options.app ?? this.pinnedApp;
      if (app === undefined) throw unsupported(`app.open() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const running = this.handle?.launched.has(app) === true;
      if (running && options.restart !== true && (options.launchArguments !== undefined || options.permissions !== undefined)) {
        const hint = app === this.pinnedApp ? ' or call app.close() first' : '';
        throw new TestError('INVALID_ARGUMENT', `the app is already running; pass { restart: true }${hint}`);
      }
      await this.startApp(app, obj({ relaunch: !running || options.restart === true, launchArguments: options.launchArguments, permissions: options.permissions }), signal);
    });
  }

  /**
   * `screen.navigate()`: opens `url` into `app` (the pinned one by default).
   * A pinned app this handle has not launched yet starts fresh first, with
   * the target's permissions and launch arguments, so the link reaches a
   * clean process rather than one an earlier test left behind.
   */
  navigate(url: URL, app: string | undefined, signal: AbortSignal, input?: InputBudget): Promise<void> {
    const timeout = new AbortController();
    return this.lifecycle(AbortSignal.any([signal, timeout.signal]), async () => {
      const target = app ?? this.pinnedApp;
      if (target !== undefined && target === this.pinnedApp && this.handle?.launched.has(target) !== true) await this.startApp(target, { relaunch: true }, signal);
      const deliver = () => this.deliverLink(url, app, signal);
      if (input === undefined) return deliver();

      // A timeout releases the caller, but the queue still owns the launch and its session update.
      let pending: Promise<void> | undefined;
      try {
        await input.send(() => (pending = deliver()));
      } catch (cause) {
        if (pending === undefined || !(cause instanceof EngineError) || cause.code !== 'ACTION_MAY_HAVE_COMMITTED') throw cause;
        timeout.abort(cause);
        await pending;
      }
    });
  }

  /**
   * Installs a build on the session's device. `reinstall` removes the app
   * named by `options.app` (else the pinned app) first, so the build starts
   * with no data; a plain install replaces the binary and keeps its data.
   * A leased daemon can resolve an absolute path on its own filesystem.
   * Other explicit paths must exist on the runner.
   */
  installApp(appPath: string | undefined, options: InstallAppOptions, signal: AbortSignal): Promise<InstalledApp> {
    return this.lifecycle(signal, () => this.install(appPath, options, signal), true);
  }

  /** Resolve the build and its pinned identity when the install reaches the device. */
  private async install(appPath: string | undefined, options: InstallAppOptions, signal: AbortSignal): Promise<InstalledApp> {
    const build = appPath ?? this.app.appPath;
    if (build === undefined) throw invalidState("installApp needs a build: pass a path, or name one with the target's app.appPath");
    const resolved = path.resolve(this.projectRoot, build);
    // The remote client uploads a runner-visible build and forwards an absent
    // path to the leased daemon. Relative paths belong to the project root.
    const daemonCanResolve = this.device?.daemon !== undefined && path.isAbsolute(build);
    if (appPath !== undefined && (appPath.trim() === '' || (!daemonCanResolve && !existsSync(resolved)))) {
      throw new TestError('INVALID_ARGUMENT', `app.install(${JSON.stringify(appPath)}): no build at ${resolved}; the path resolves against the project root`);
    }
    const selection = this.selection();
    const engineBuild = appPath === undefined || (this.app.appPath !== undefined && resolved === path.resolve(this.projectRoot, this.app.appPath));
    const app = options.app ?? (engineBuild ? this.app.bundleId : undefined) ?? (options.reinstall === true ? this.pinnedApp : undefined);
    if (options.reinstall === true && app === undefined) {
      throw invalidState("reinstall needs an app: pass `app`, or pin one with the target's app.bundleId or app.appPath");
    }
    const result: InstallIdentity = await this.appCommand(
      `install ${resolved}`,
      (client) =>
        options.reinstall === true && app !== undefined
          ? client.apps.reinstall({ ...selection, app, appPath: resolved })
          : client.apps.install({ ...selection, ...(app === undefined ? {} : { app }), appPath: resolved }),
      signal,
    );
    const installed: InstalledApp = installedIdentity(result, app, resolved, "the target's `app.bundleId` or installApp's `app` option");
    if (options.reinstall === true && app !== undefined) this.forgetRemovedApp(app, installed.app);
    // The engine's own build, installed: without `app`, this is what `app.open()` launches from here on.
    if (engineBuild) this.installedApp = installed.app;
    return installed;
  }

  /** Forget just the terminated process. A driver close also ends the active session. */
  private forgetRemovedApp(target: string | undefined, removed: string | undefined, closed = false): void {
    const handle = this.handle;
    if (handle === undefined) return;
    const { launched } = handle;
    const canonical = (name: string | undefined) => name === undefined ? undefined : launched.get(name) ?? name;
    const ids = new Set([canonical(target), canonical(removed)]);
    if (closed || ids.has(handle.session?.id)) handle.session = undefined;
    // A snapshot may know only a display name, so invalidate the old screen even without an id match.
    this.appIdentity = undefined;
    this.launching = false;
    this.screenReplaced();
    for (const [alias, id] of launched) {
      if (ids.has(id)) launched.delete(alias);
    }
  }

  /**
   * Removes an app (default: the pinned one) from the session's device and
   * resolves to whether it was installed; an app named by id that is not
   * there is no error (a missing display name is `APP_NOT_INSTALLED`).
   * Removing an app drops the nodes read from the session's screen, and
   * removing the build `installApp` pinned without an `app.bundleId` unpins it, so
   * `app.open()` asks for an install instead of launching an app that is gone.
   */
  uninstallApp(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    return this.lifecycle(signal, () => this.uninstall(app, signal));
  }

  /** Resolve the target after earlier installs and launches have settled. */
  private async uninstall(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    const target = this.appArgument('uninstallApp', app);
    const result = await this.appCommand(`uninstall ${target}`, (client) => client.apps.uninstall({ ...this.selection(), app: target }), signal);
    // agent-device resolves display names too: compare the id it removed, not only the string the caller passed.
    const removed = typeof result['appId'] === 'string' ? result['appId'] : target;
    this.forgetRemovedApp(target, removed);
    if (target === this.installedApp || removed === this.installedApp) this.installedApp = undefined;
    return result['wasInstalled'] === true;
  }

  /**
   * Whether an app (default: the pinned one) is on the session's device,
   * system apps included. `app` is a bundle id or package, or the exact
   * name agent-device lists the app under.
   */
  async isAppInstalled(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    const target = this.appArgument('isAppInstalled', app);
    const apps = await this.command('list apps', (client) => client.apps.list({ ...this.selection(), appsFilter: 'all' }), signal);
    return apps.some((entry) => listsApp(entry, target));
  }

  /** The app a `device` method names, else the pinned one; neither is `INVALID_STATE`. */
  private appArgument(method: string, app: string | undefined): string {
    const target = app ?? this.pinnedApp;
    if (target === undefined) {
      throw invalidState(`${method} needs an app: pass a bundle id or package, pin one with the target's app.bundleId, or ${UNINSTALLED_BUILD}`);
    }
    return target;
  }

  private async snapshot(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget): Promise<Capture> {
    let last: Capture = { startedAt: Date.now(), durationMs: 0, action: this.actions };
    for (const backoffMs of SPARSE_RETRY_BACKOFF_MS) {
      if (backoffMs > 0) {
        // A sparse capture is still the screen: a retry the budget cannot fit returns it instead of timing out.
        if (budget !== undefined && budget.remainingMs() <= backoffMs + last.durationMs) return last;
        await sleep(backoffMs, signal);
      }
      if (signal.aborted) throw new EngineError('CANCELLED', 'snapshot cancelled', { retryable: false });
      const startedAt = Date.now();
      const action = this.actions;
      last = { ...(await this.capture(signal, interactiveOnly, budget)), startedAt, durationMs: Date.now() - startedAt, action };
      this.launching = false;
      if (last.appBundleId !== undefined || last.appName !== undefined) {
        this.appIdentity = last.appBundleId ?? last.appName;
      }
      if (last.snapshotQuality?.state !== 'sparse') return last;
    }
    return last;
  }

  /**
   * One capture, taken again once when the iOS runner acquired the tree but
   * failed its own presentation check on it (a viewport it could not read, a
   * malformed graph). The check is per capture and a capture is a read, so
   * the retry is safe; a second failure is the runner's and propagates. Each
   * capture runs under `budget`, so one the budget abandoned is not retried.
   */
  private async capture(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget): Promise<RawSnapshot> {
    const take = (): Promise<RawSnapshot> =>
      budget.read(() => this.timed('snapshot', this.command('snapshot', (client) => client.capture.snapshot({ interactiveOnly }), signal)));
    try {
      return await take();
    } catch (cause) {
      if (signal.aborted || !isSnapshotPresentationFailure(cause)) throw cause;
      return take();
    }
  }

  /**
   * Snapshot for an observation. Without a pinned app, an observation before
   * anything is open is an empty screen rather than a fault: the model's next
   * move is the open tool, and failing the step would take that move away.
   */
  private async snapshotOrEmpty(operation: EngineCall, interactiveOnly: boolean, budget: InputBudget): Promise<Capture> {
    try {
      return await this.snapshot(operation.signal, interactiveOnly, budget);
    } catch (cause) {
      if (!this.managesApp && cause instanceof EngineError && cause.code === 'INVALID_STATE') return { nodes: [], startedAt: Date.now(), durationMs: 0, action: this.actions };
      throw cause;
    }
  }

  /**
   * Snapshot for a locate; undefined for a screen agent-device could not read
   * yet (an app still on its splash, or one iOS does not report running yet
   * after a launch). The harness polls a locate until its deadline, so that
   * screen matches nothing and the poll waits for it to render. When what is
   * left of the budget cannot fit another capture as long as this one, the
   * locate fails with the reason instead: the budget bounds every capture, so
   * an unreadable one never outlasts it, and the wait that ends on an
   * unreadable screen says so.
   */
  private async locateSnapshot(operation: EngineCall, budget: InputBudget): Promise<Capture | undefined> {
    const startedMs = Date.now();
    try {
      return await this.snapshotOrEmpty(operation, false, budget);
    } catch (cause) {
      const arriving = isUnreadableCapture(cause) || (this.launching && isAppNotRunning(cause));
      if (operation.signal.aborted || !arriving || budget.remainingMs() < Date.now() - startedMs) throw cause;
      return undefined;
    }
  }

  /**
   * Projects a snapshot and learns its viewport when it is plainly the
   * screen's: the first one the session reads, the one it knows, or that one
   * rotated. A tree of any other size may be an app drawn smaller than the
   * screen (behind Notification Center, iOS shrinks it to a third), so an
   * observation's `viewportFor` checks it against the device before it
   * replaces the known one.
   */
  private project(raw: Capture): ProjectedScreen {
    const snapshot = projectSnapshot(raw.nodes ?? [], {
      mintId: () => {
        this.idCounter += 1;
        return `n${this.idCounter}`;
      },
      viewport: raw.viewport,
      refsGeneration: raw.refsGeneration,
      keyboard: keyboardBand(raw.nodes ?? [], raw.keyboard, raw.viewport),
    });
    const viewport = snapshot.viewport;
    if (viewport !== undefined && (this.knownViewport === undefined || sameScreen(viewport, this.knownViewport))) this.knownViewport = viewport;
    const keyboardOn = viewport ?? this.knownViewport;
    const projected = {
      ...snapshot,
      originUnknown: raw.warnings?.includes(ORIGIN_WARNING) === true,
      read: {
        startedAt: raw.startedAt,
        durationMs: raw.durationMs,
        action: raw.action,
        complete: !isTruncated(raw),
        layout: layoutOf(snapshot.index),
        keyboardVisible: keyboardShowing(raw),
        keyboardTop: keyboardOn === undefined ? undefined : keyboardTop(raw, keyboardOn),
      },
    };
    this.latestScreen = projected;
    return projected;
  }

  /**
   * The viewport of a snapshot: its own geometry when that is the screen,
   * else the last one this session learned, else the device's logical screen
   * size read off one screenshot. A tree whose size is neither the known one
   * nor that one rotated replaces it only when the screenshot's size, in
   * either orientation, agrees: a screenshot reports the portrait size even
   * in landscape, so it confirms a size but cannot pick the orientation. Only
   * a simulator's screenshot reports a logical size; on a real device the
   * tree's size is taken as it comes. A device whose size cannot be learned
   * at all fails the observation: the harness
   * measures every rect and point against the viewport, so an invented one
   * would misplace every tap.
   */
  private async viewportFor(read: ViewportSize | undefined, signal: AbortSignal, budget: InputBudget): Promise<ViewportSize> {
    const known = this.knownViewport;
    if (known !== undefined) {
      if (read === undefined) return known;
      if (!sameScreen(read, known)) {
        const probed = await this.probeViewport(signal, budget);
        if (probed !== undefined && !sameScreen(read, probed)) return known;
      }
      this.knownViewport = read;
      return read;
    }
    const probed = await this.probeViewport(signal, budget);
    if (probed === undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'the device reported no screen geometry: the snapshot has no bounds and the screenshot no logical size, so the viewport is unknown',
        { retryable: false },
      );
    }
    this.knownViewport = probed;
    return probed;
  }

  /** The device's logical screen size as its screenshot reports it; undefined when it reports none. */
  private async probeViewport(signal: AbortSignal, budget: InputBudget): Promise<ViewportSize | undefined> {
    const result = await this.captureScreenshot(signal, async (shot) => shot, {}, budget);
    return logicalScreenSize(result);
  }

  /** Reads the screen size in the coordinate space of screen taps. */
  async viewport(operation: EngineCall, budget: InputBudget): Promise<ViewportSize> {
    const raw = await this.snapshotOrEmpty(operation, this.interactiveSnapshots, budget);
    const projected = this.project(raw);
    const { width, height } = await this.viewportFor(projected.viewport, operation.signal, budget);
    return { width, height };
  }

  async observe(operation: EngineCall, options: EngineObserveOptions | undefined, budget: InputBudget): Promise<EngineSnapshot> {
    this.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported('a device observation captures the screen; there is no page beyond it to capture');
    const raw = await this.snapshotOrEmpty(operation, this.interactiveSnapshots, budget);
    const projected = this.project(raw);
    this.generation = new Map(projected.index.map((entry) => [entry.id, this.bind(entry, projected)]));
    const viewport = await this.viewportFor(projected.viewport, operation.signal, budget);
    const location = screenLocation(raw.appBundleId ?? raw.appName ?? this.appIdentity, screenTitle(projected));
    const capture = options?.pixels === true ? await this.capturePixels(operation, projected, viewport, { normalizeStatusBar: options.comparable === true }, budget) : undefined;
    const keyboardVisible = measuredKeyboard(raw);
    return {
      root: screenRoot(projected.roots, viewport),
      viewport,
      ...(isTruncated(raw) ? { truncated: true } : {}),
      ...(keyboardVisible === undefined ? {} : { keyboardVisible }),
      ...(location === undefined ? {} : { location }),
      ...(capture?.pixels === undefined ? {} : { pixels: capture.pixels }),
      ...(capture === undefined ? {} : { maskedRegionCount: capture.masked }),
    };
  }

  /** Retains only action bindings for matches, independently of the observation generation. */
  async locate(expression: LocatorExpression, operation: EngineCall, budget: InputBudget): Promise<readonly SemanticNode[]> {
    this.requireApp();
    const raw = await this.locateSnapshot(operation, budget);
    if (raw === undefined) return [];
    const projected = this.project(raw);
    this.traceScreen(raw, projected);
    const matches = resolveExpression(expression, projected.index, this.options.platform);
    for (const entry of matches) this.located.set(entry.id, this.bind(entry, projected));
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
    return matches.map((entry) => withEmptyState(entry.node));
  }

  /**
   * Hands a traced handle the capture a locate matched against, as a
   * `snapshot` event: the screen the step acted on, at no cost of another
   * snapshot. A screen whose viewport is not known yet is skipped rather
   * than probed.
   */
  private traceScreen(raw: RawSnapshot, projected: ProjectedSnapshot): void {
    const handle = this.handle;
    const viewport = this.knownViewport;
    const onEvent = handle?.onEvent;
    if (handle?.traced !== true || onEvent === undefined || viewport === undefined) return;
    const location = screenLocation(raw.appBundleId ?? raw.appName ?? this.appIdentity, screenTitle(projected));
    const snapshot: EngineSnapshot = {
      root: screenRoot(projected.roots, viewport),
      viewport,
      ...(isTruncated(raw) ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
    tellHarness(() => onEvent({ type: 'snapshot', snapshot }));
  }

  /**
   * Whether a positive area of a node is on the screen, read off the capture
   * that located it. agent-device clips each rect to the window and to its
   * scrolling ancestors, and leaves out a node with nothing on screen, so a
   * rect is only the visible part of a box: the share of the whole is
   * unknown, and the answer carries no `ratio`. The screen is the one
   * `viewportFor` confirms, as `observe` does: a capture whose size is not
   * the known screen's asks the device, since an app drawn smaller than the
   * screen shrinks it and a resized screen (a foldable, Split View) grows it.
   * A rect whose window could not be placed on the screen is refused rather
   * than guessed at.
   */
  async viewportIntersection(ref: NodeRef, operation: EngineCall, budget: InputBudget): Promise<ViewportIntersection> {
    this.requireApp();
    const entry = this.resolveRef(ref);
    const rect = entry.node.rect;
    if (entry.originUnknown) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `whether node ${ref.id} is in the viewport is unknown: the ${ORIGIN_UNKNOWN_BOUNDS}`, {
        retryable: false,
      });
    }
    if (rect === undefined) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `node ${ref.id} has no bounds on the screen, so whether it is in the viewport is unknown`, {
        retryable: false,
      });
    }
    const screen = await this.viewportFor(entry.captureViewport, operation.signal, budget);
    const width = Math.min(rect.x + rect.width, screen.width) - Math.max(rect.x, 0);
    const height = Math.min(rect.y + rect.height, screen.height) - Math.max(rect.y, 0);
    return { intersects: width > 0 && height > 0 };
  }

  private resolveRef(ref: NodeRef): NodeBinding {
    const entry = this.located.get(ref.id) ?? this.generation.get(ref.id);
    if (entry === undefined) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is not part of the newest observation`, { retryable: true });
    }
    return entry;
  }

  private actionTarget(entry: NodeBinding, control = false): { ref: string } {
    const ref = control ? entry.controlRef : entry.ref;
    if (ref === '') throw notActionable(`node ${entry.id} has no agent-device ref to act on`);
    return { ref: entry.refsGeneration === undefined ? `@${ref}` : formatPinnedRef(ref, entry.refsGeneration) };
  }

  /**
   * The node a toggle press must land on. UIKit reports a settings row as a
   * labelled `Switch` spanning the whole row with the real control as an
   * unlabelled `Switch` child at its trailing edge; a press at the row's
   * centre hits the label and changes nothing. The innermost same-role
   * descendant with a ref is the control; a node without one is its own.
   */
  private controlOf(entry: ProjectedNode, snapshot: readonly ProjectedNode[]): ProjectedNode {
    const role = entry.node.role;
    if (role !== 'switch' && role !== 'checkbox') return entry;
    let control = entry;
    let depth = 0;
    for (const candidate of snapshot) {
      if (candidate.ref === '' || candidate.node.role !== role || !isWithin(candidate, entry)) continue;
      const candidateDepth = depthBelow(candidate, entry);
      if (candidateDepth > depth) {
        control = candidate;
        depth = candidateDepth;
      }
    }
    return control;
  }

  /** Copies the fields actions use and pre-resolves a toggle's inner control. */
  private bind(entry: ProjectedNode, snapshot: ProjectedScreen): NodeBinding {
    const { children: _children, ...node } = entry.node;
    const control = this.controlOf(entry, snapshot.index);
    return {
      id: entry.id,
      ref: entry.ref,
      node,
      controlRef: control.ref,
      originUnknown: snapshot.originUnknown,
      captureViewport: snapshot.viewport,
      takesText: mayTakeText(entry.node),
      refsGeneration: snapshot.refsGeneration,
      read: snapshot.read,
      index: snapshot.index,
    };
  }

  /** The same control in the newest capture: the binding itself when it came from that capture, else found there again where it was. */
  private current(entry: NodeBinding): NodeBinding {
    const latest = this.latestScreen;
    if (latest === undefined || entry.refsGeneration === latest.refsGeneration) return entry;
    const found = this.samePlace(entry, latest.index);
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed since it was located; re-resolve`, { retryable: true });
    }
    return this.bind(found, latest);
  }

  /** The node a binding stands for in a snapshot, when it is still where it was. */
  private samePlace(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
    const found = this.refind(entry, index);
    return found !== undefined && sameRect(found.node.rect, entry.node.rect) ? found : undefined;
  }

  /**
   * The node a binding stands for, in a fresh snapshot: same role, same test
   * id, same name and text, and of those the one closest to where it was. A
   * node listed inside an alike one, as iOS lists a text inside its own
   * StaticText and Android nests unnamed wrappers, is the same control.
   * Which one it is is unknown, so none is returned, when two separate ones
   * are about as close, or, with `strict`, when there are separate ones at
   * all and the alike controls are not where they were in the capture the
   * binding came from: another one may have taken its place.
   */
  private refind(entry: NodeBinding, index: readonly ProjectedNode[], strict = false): ProjectedNode | undefined {
    const alike = (nodes: readonly ProjectedNode[]): ProjectedNode[] =>
      nodes.filter(
        (candidate) =>
          candidate.node.role === entry.node.role &&
          candidate.node.testId === entry.node.testId &&
          candidate.node.name === entry.node.name &&
          candidate.node.text === entry.node.text,
      );
    const places = (nodes: readonly ProjectedNode[]): string =>
      nodes.map(({ node: { rect } }) => (rect === undefined ? '' : `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`)).toSorted().join(' ');
    const candidates = alike(index);
    const nested = (a: ProjectedNode, b: ProjectedNode): boolean => a === b || isWithin(a, b) || isWithin(b, a);
    const moved = strict && places(candidates) !== places(alike(entry.index));
    if (moved && !candidates.every((a) => candidates.every((b) => nested(a, b)))) return undefined;
    if (candidates.length <= 1 || entry.node.rect === undefined) return candidates[0];
    const was = centreOf(entry.node.rect);
    const distance = ({ node: { rect } }: ProjectedNode): number =>
      rect === undefined ? Number.POSITIVE_INFINITY : Math.hypot(centreOf(rect).x - was.x, centreOf(rect).y - was.y);
    const sorted = candidates.toSorted((a, b) => distance(a) - distance(b));
    const nearest = sorted[0];
    if (nearest === undefined) return undefined;
    const tied = sorted.filter((candidate) => distance(candidate) - distance(nearest) < 1);
    if (!tied.every((a) => tied.every((b) => nested(a, b)))) return undefined;
    return tied.find((candidate) => sameRect(candidate.node.rect, entry.node.rect)) ?? nearest;
  }

  /** Waits for the transition without exceeding the action's remaining budget. */
  private async waitOutTransition(operation: EngineCall, budget: InputBudget, interval = this.transitionMs): Promise<void> {
    await raceAbort(async () => {
      const remaining = interval - (Date.now() - this.lastActionAt);
      if (remaining <= 0) return;
      const available = budget.remainingMs();
      if (available > 0) await this.timed('wait.transition', sleep(Math.min(remaining, available), operation.signal));
      // A capped timer can wake before the clock reaches the deadline. It
      // still could not fit the transition, so it must never send input.
      if (available < remaining) {
        throw new EngineError('OPERATION_TIMEOUT', 'transition could not finish within the action budget', { retryable: false });
      }
    }, operation.signal, 'transition wait');
  }

  /** Whether a capture started SAME_SCREEN_READ_MS or more after the last action, so it shows the screen the action left. */
  private readsLastAction(read: ScreenRead): boolean {
    return read.action === this.actions && read.startedAt - this.lastActionAt >= SAME_SCREEN_READ_MS;
  }

  /**
   * How long after the last action a test's input aimed from `entry`'s
   * capture must wait: nothing once the transition budget has passed, or
   * when the capture reads the screen the action left (see
   * SAME_SCREEN_READ_MS) and it is the screen the action was aimed from, with
   * the same layout and keyboard visibility and the control in the same
   * place. A capture taken sooner waits until SAME_SCREEN_READ_MS for a read
   * to compare; anything else waits out the budget. With the `snapshot:
   * 'interactive'` option an agent's observation keeps interactive nodes
   * only, so it never matches a test's full capture and the next tap waits,
   * never early.
   */
  private transitionWait(entry: NodeBinding): number {
    if (Date.now() - this.lastActionAt >= this.transitionMs) return 0;
    const before = this.screenBeforeAction;
    if (before === undefined) return this.transitionMs;
    if (!this.readsLastAction(entry.read)) return Math.min(SAME_SCREEN_READ_MS, this.transitionMs);
    const unchanged =
      before.read.complete &&
      entry.read.complete &&
      before.read.keyboardVisible === entry.read.keyboardVisible &&
      before.read.layout === entry.read.layout &&
      this.samePlace(entry, before.index) !== undefined;
    return unchanged ? 0 : this.transitionMs;
  }

  /** Records that a test's gesture skipped the stabilization wait, so the next action on a control checks it stopped moving. */
  private noteGesture(operation: EngineCall): void {
    if (operation.origin === 'test') this.skippedStabilizationAt = Date.now();
  }

  /**
   * The control as a test's input is aimed at it: found again in a fresh
   * capture after each transition wait (see {@link transitionWait}) until
   * the capture it comes from needs none. `read` asks for a capture of this
   * action's own even when none is needed, as a fill's checks and a swipe's
   * region do; the wait is decided on that capture too, so a control that
   * arrived while it was taken is not missed.
   */
  private async settled(entry: NodeBinding, operation: EngineCall, budget: InputBudget, input: boolean, read: boolean): Promise<NodeBinding> {
    let current = entry;
    let fresh = !read;
    for (;;) {
      const wait = this.transitionWait(current);
      if (wait === 0 && fresh) return current;
      await this.waitOutTransition(operation, budget, wait);
      // After the short wait the control is expected where it was: when
      // alike controls moved, another one may have taken its place.
      current = await this.relocated(current, operation, budget, input, wait > 0 && wait < this.transitionMs);
      fresh = true;
    }
  }

  /**
   * Reads the control's screen again until two complete reads at least
   * STEADY_POLL_MS apart agree on the screen's layout and the control's
   * measured bounds; see STEADY_MS for when. A read starts only while the
   * pause and a read as long as the last one fit before `deadline` and
   * before the action's budget ends. When `deadline` comes first the action
   * goes ahead on the latest read; when the budget does, it fails with
   * nothing sent. A read that finds alike controls moved, the last one
   * too, is a retryable NODE_STALE when they are listed apart (see
   * {@link refind}): the nearest one may be another that moved into its
   * place. An input action keeps the checks `relocated` makes on every read.
   */
  private async steadied(entry: NodeBinding, operation: EngineCall, budget: InputBudget, input: boolean, deadline: number): Promise<NodeBinding> {
    let current = entry;
    for (;;) {
      const needed = STEADY_POLL_MS + current.read.durationMs;
      const budgetEnd = Date.now() + budget.remainingMs();
      if (Date.now() + needed >= Math.min(deadline, budgetEnd)) {
        if (deadline <= budgetEnd) return current;
        throw new EngineError('OPERATION_TIMEOUT', 'the action budget cannot fit the check that the screen stopped moving', { retryable: false });
      }
      await this.timed('wait.stability', sleep(STEADY_POLL_MS, operation.signal));
      if (operation.signal.aborted) throw new EngineError('CANCELLED', 'stability wait cancelled', { retryable: false });
      const next = await this.relocated(current, operation, budget, input, true);
      const steady =
        current.read.complete &&
        next.read.complete &&
        next.read.layout === current.read.layout &&
        sameRect(current.node.rect, next.node.rect);
      current = next;
      if (steady) return current;
    }
  }

  /**
   * The same control in a fresh snapshot. A snapshot that no longer lists it
   * is a retryable NODE_STALE, so the locator resolves again, and so is one
   * where {@link refind} cannot tell which alike control it is, `strict`
   * when alike controls moved; input mutations also
   * refuse a truncated snapshot or changed security facts.
   */
  private relocated(entry: NodeBinding, operation: EngineCall, budget: InputBudget, input = false, strict = false): Promise<NodeBinding> {
    return this.timed('relocate', this.refreshBinding(entry, operation, budget, input, strict));
  }

  /** Resolves the binding against a fresh device snapshot, including the checks before mutation. */
  private async refreshBinding(entry: NodeBinding, operation: EngineCall, budget: InputBudget, input: boolean, strict: boolean): Promise<NodeBinding> {
    const raw = await this.snapshotOrEmpty(operation, false, budget);
    const projected = this.project(raw);
    const found = this.refind(entry, projected.index, strict);
    if (input && (isTruncated(raw) || found === undefined ||
      entry.node.inputPurpose !== found.node.inputPurpose ||
      entry.node.states?.disabled !== found.node.states?.disabled ||
      entry.node.states?.secure !== found.node.states?.secure ||
      entry.node.states?.hidden !== found.node.states?.hidden)) {
      throw new EngineError('NODE_STALE', `input node ${entry.id} changed before mutation; observe and authorize it again`, { retryable: true });
    }
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed during transition; re-resolve`, { retryable: true });
    }
    return this.bind(found, projected);
  }

  /**
   * Records an action the device received: the screen it was aimed from, and
   * when it returned. The transition budget counts from the return, since
   * the input lands late in the command's own round trip. A `before` that
   * does not read the screen the previous action left (see
   * SAME_SCREEN_READ_MS) may show the screen from before that one, which may
   * have changed it unseen (a tap that opened an alert, then a dismiss), so
   * there is no screen to compare against. An action also ends the Android
   * launch check: the screen after it is the action's, not the launch's.
   */
  private markAction(before: ProjectedScreen | undefined): void {
    this.screenBeforeAction = before !== undefined && this.readsLastAction(before.read) ? before : undefined;
    this.actions += 1;
    this.lastActionAt = Date.now();
    this.launchRestUntil = undefined;
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    // A test's step verifies its outcome with `expect`, so it never waits for
    // the screen to settle afterwards; it only lets a control that came with
    // the last action finish arriving. The agent reads the screen right after
    // acting, so its actions settle first.
    const deterministic = operation.origin === 'test';
    const settle = deterministic ? {} : this.settleOptions;
    // The observation root is the screen: a swipe on it scrolls the whole
    // viewport, which is the one action a screen takes. It sends no `amount`
    // and keeps agent-device's default for every momentum and every origin:
    // agent-device centres the gesture on the viewport, so the finger starts
    // at `0.5 + amount / 2` of the height, and a larger amount lands it in
    // bottom chrome (a sticky footer, a tab bar) that swallows the drag. A
    // live iOS run lost every `slow` scroll of the mobile benchmark's sticky
    // chrome flow that way.
    if (ref.id === ROOT_ID) {
      if (action.kind !== 'swipe' && action.kind !== 'scrollTo') {
        throw notActionable(`the screen root takes swipe and scrollTo only, not ${action.kind}; act on a node`);
      }
      if (deterministic) {
        // The search just checked the viewport again. Keep the full budget for a new gesture or a tap.
        const interval = action.kind === 'swipe' && action.continuation
          ? Math.min(this.transitionMs, DEFAULT_TRANSITION_MS)
          : this.transitionMs;
        await this.waitOutTransition(operation, input, interval);
      }
      const before = this.latestScreen;
      if (action.kind === 'scrollTo') {
        try {
          await raceAbort(() => this.track(this.scrollToEdge(undefined, action.edge, operation, input)), operation.signal, 'perform scrollTo');
        } catch (cause) {
          throw staleOr(cause, 'perform scrollTo', this.where);
        }
      } else {
        const stabilization = gestureStabilization(operation);
        await this.command(
          'swipe',
          (client) => input.swipe(() => client.interactions.scroll({ direction: action.direction, ...settle, ...stabilization })),
          operation.signal,
        );
        this.noteGesture(operation);
      }
      this.markAction(before);
      return;
    }
    const entry = this.resolveRef(ref);
    const filling = action.kind === 'fill' || action.kind === 'clear';
    const refuseFill = (binding: NodeBinding): EngineError =>
      unsupported(`agent-device can only ${action.kind} editable fields; node ${binding.id} is ${binding.node.role ?? 'unknown'}`);
    if (filling && !entry.takesText) throw refuseFill(entry);
    if (action.kind === 'multiTap' && action.count > MAX_TAP_COUNT) {
      throw unsupported(`agent-device presses at most ${MAX_TAP_COUNT} times in a row; got a count of ${action.count}`);
    }
    const label = `perform ${action.kind}`;
    const client = this.requireClient();
    // A toggle already in the wanted state sends nothing, so it neither waits
    // for a transition nor counts as an action the next control must wait on.
    if ((action.kind === 'check' || action.kind === 'uncheck') && entry.node.states?.checked === (action.kind === 'check')) {
      return;
    }
    let before = this.latestScreen;
    let dispatched = true;
    const refuseUnknownOrigin = (): never => {
      throw notActionable(
        `${label} failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Swipe the screen with screen.swipe({ direction }), or between screen points with screen.swipe({ from, to }) not taken from those bounds.`,
      );
    };
    // A swipe's node is found again by its bounds, which mean nothing next
    // to a capture whose window was placed.
    if (action.kind === 'swipe' && entry.originUnknown) refuseUnknownOrigin();
    const run = async (): Promise<unknown> => {
      // A fill checks the field in a capture of its own, and a swipe reads
      // its region off one.
      const reads = filling || action.kind === 'swipe';
      // A drag takes both of its refs from the newest capture, so the wait
      // is decided on that one.
      let target = action.kind === 'dragTo' ? this.current(entry) : entry;
      if (deterministic) target = await this.settled(target, operation, input, filling, reads);
      else if (reads) target = await this.relocated(target, operation, input, filling);
      if (filling && !target.takesText) throw refuseFill(target);
      if (deterministic) {
        if (this.launchRestUntil !== undefined && !filling) this.launchRestUntil = Math.min(this.launchRestUntil, Date.now() + STEADY_MS);
        const afterGesture = this.skippedStabilizationAt === 0 ? 0 : this.skippedStabilizationAt + STEADY_MS;
        const deadline = Math.max(afterGesture, filling ? 0 : this.launchRestUntil ?? 0);
        if (deadline > Date.now()) {
          // The reads that confirm the screen rests may show it changed since
          // the transition check, so the check runs again on the last one.
          target = await this.settled(await this.steadied(target, operation, input, filling, deadline), operation, input, filling, false);
          if (filling && !target.takesText) throw refuseFill(target);
        }
        this.skippedStabilizationAt = 0;
      }
      // The screen the action is aimed from, after any read above, is the
      // one the next action compares against.
      before = this.latestScreen;
      switch (action.kind) {
        case 'tap':
          return input.press(client, { ...this.actionTarget(target, true), ...settle });
        case 'focus':
          // A touch surface focuses by tapping, and a tap on anything but an
          // editable field activates it; focus is offered for fields only.
          if (target.node.role !== 'textbox') {
            throw unsupported(`agent-device can only focus editable fields; node ${target.id} is ${target.node.role ?? 'unknown'}`);
          }
          return input.press(client, { ...this.actionTarget(target), ...settle });
        case 'doubleTap':
          return input.press(client, { ...this.actionTarget(target), count: 2, ...settle });
        case 'multiTap':
          return input.press(client, { ...this.actionTarget(target), count: action.count, ...settle });
        case 'longPress':
          return input.send(
            () => client.interactions.longPress({ ...this.actionTarget(target), ...settle, durationMs: action.durationMs ?? DEFAULT_LONG_PRESS_MS }),
            action.durationMs ?? DEFAULT_LONG_PRESS_MS,
          );
        case 'hover':
          return input.send(() => client.interactions.hover(this.actionTarget(target)));
        case 'fill':
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- agent-device fill, not Array#fill
          return input.send(() => client.interactions.fill({ ...this.actionTarget(target), text: action.value, ...settle }));
        case 'clear':
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- agent-device fill, not Array#fill
          return input.send(() => client.interactions.fill({ ...this.actionTarget(target), text: '', ...settle }));
        case 'check':
        case 'uncheck': {
          const wanted = action.kind === 'check';
          const checked = target.node.states?.checked;
          // A toggle whose state the tree does not expose (a radio or checkbox
          // the app gives no checked state)
          // cannot be set, only flipped; flipping blind could undo a correct state.
          if (checked === undefined) {
            throw unsupported(`agent-device cannot read whether node ${target.id} is checked; tap it instead`);
          }
          if (checked === wanted) {
            dispatched = false;
            return undefined;
          }
          return input.press(client, { ...this.actionTarget(target, true), ...settle });
        }
        case 'press':
          return this.pressKey(client, target, action.key, settle, input);
        case 'swipe': {
          const rect = target.node.rect;
          if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
          // The gesture runs inside the node's box cut off above the soft
          // keyboard, as scrollTo does: agent-device cuts its swipe viewport
          // at the keyboard's top edge on iOS, so a gesture built from the
          // full rect ends under the keyboard and fails there. The keyboard
          // is the one in the capture the node was just found in, and a
          // capture that lost the window origin is refused with this swipe's
          // message, not scrollTo's.
          if (target.originUnknown) refuseUnknownOrigin();
          const region = this.scrollRegion(rect, target.captureViewport ?? this.knownViewport, target.read, `node ${target.id}`);
          const stabilization = gestureStabilization(operation);
          const sent = await input.swipe(() => client.interactions.swipe({ ...swipeWithin(region, action.direction, action.momentum), ...stabilization }));
          this.noteGesture(operation);
          return sent;
        }
        case 'scrollTo':
          // A wait skipped within the transition budget was decided on the
          // control's own read, so the first drag needs that screen still.
          return this.scrollToEdge(target, action.edge, operation, input, deterministic && Date.now() - this.lastActionAt < this.transitionMs);
        case 'dragTo': {
          // A test locates the drop target in a capture of its own, after the
          // source's; agent-device takes both refs from the newest one only.
          const source = this.current(target);
          const destination = this.current(this.resolveRef(action.target));
          return input.send(() =>
            client.interactions.drag({
              source: this.actionTarget(source).ref,
              destination: this.actionTarget(destination).ref,
            }),
          );
        }
        case 'scrollIntoView':
        case 'selectOption':
        case 'setInputFiles':
        case 'setInputFilePayloads':
        case 'blur':
          // Not in DEVICE_ACTIONS (actions.ts), so the harness never sends them; kept exhaustive.
          throw unsupported(`agent-device cannot perform "${action.kind}" on a device surface`);
      }
    };
    try {
      await raceAbort(() => this.track(run()), operation.signal, label);
    } catch (cause) {
      throw staleOr(cause, label, this.where);
    }
    // A toggle the transition wait found already in the wanted state sent nothing.
    if (dispatched) this.markAction(before);
  }

  /**
   * `scrollTo` on a device: drags toward `edge` inside a region (the node's
   * box, else the screen, clipped to the screen and cut off above the soft
   * keyboard) until a drag leaves what the region shows unchanged
   * (`dragToEdge`). The region is measured once, before the first drag: a
   * list's own label can change as it scrolls, and the node is never looked
   * up again once input went out. Each drag keeps agent-device's post-gesture
   * stabilization, which holds the next read until the content rests, so a
   * list still coasting is never read as at its edge. With `recheck`, a
   * first capture that is not the screen the node was found on (complete,
   * with its layout and keyboard visibility, the node at its bounds) is a
   * retryable NODE_STALE with nothing sent, so the transition check runs
   * again.
   */
  private async scrollToEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const client = this.requireClient();
    const capture = async (): Promise<{ raw: RawSnapshot; projected: ProjectedScreen }> => {
      const raw = await this.snapshotOrEmpty(operation, false, input);
      return { raw, projected: this.project(raw) };
    };
    const first = await capture();
    const viewport = first.projected.viewport ?? this.knownViewport;
    let rect: Rect | undefined;
    if (entry === undefined) {
      rect = viewport === undefined ? undefined : { x: 0, y: 0, width: viewport.width, height: viewport.height };
    } else {
      const found = this.refind(entry, first.projected.index);
      if (found === undefined) {
        throw new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen, or alike nodes make it ambiguous; re-resolve`, { retryable: true });
      }
      const { read } = first.projected;
      if (recheck && !(read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect))) {
        throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
      }
      if (first.projected.originUnknown) {
        throw notActionable(`perform scrollTo failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Scroll the screen with screen.scrollTo(edge).`);
      }
      rect = found.node.rect;
    }
    const region = this.scrollRegion(rect, viewport, first.projected.read, entry === undefined ? 'the screen' : `node ${entry.id}`);
    // A capture that leaves nodes out never reads as unchanged, so it never ends the scroll.
    const signature = ({ raw, projected }: { raw: RawSnapshot; projected: ProjectedScreen }): string | undefined =>
      isTruncated(raw) ? undefined : regionSignature(projected.index, region);
    const gesture = swipeWithin(region, EDGE_DIRECTION[edge], undefined);
    await dragToEdge({
      drag: async (count) => {
        // A cancel that lands as a read finishes sends no further drag.
        if (operation.signal.aborted) throw new EngineError('CANCELLED', 'scrollTo cancelled', { retryable: false });
        await input.swipe(() => client.interactions.swipe({ ...gesture, count, pauseMs: 0 }));
      },
      read: async () => signature(await capture()),
      remainingMs: () => input.remainingMs(),
    }, signature(first));
  }

  /**
   * Where a swipe or `scrollTo` drags: `rect` (a node's box, or the screen)
   * clipped to the screen and cut off above the soft keyboard `read` saw.
   * Refuses, with nothing sent, a region with no area and a keyboard that is
   * up with bounds the capture does not give.
   */
  private scrollRegion(bounds: Rect | undefined, viewport: ViewportSize | undefined, read: ScreenRead, target: string): Rect {
    const rect = bounds !== undefined && viewport !== undefined ? clipTo(bounds, viewport) : bounds;
    if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
    const keyboard = read.keyboardTop;
    if (keyboard === undefined && read.keyboardVisible) {
      throw notActionable('the soft keyboard is up and its bounds are unknown, so a drag could land on it; dismiss it first');
    }
    const region = above(rect, keyboard);
    if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
    return region;
  }

  /**
   * {@link softKey} on this device. On Android, the typed `\b` becomes
   * `KEYCODE_DEL` only through agent-device's adb backend. The cloud
   * providers in {@link NO_ADB_TEXT_PROVIDERS} take text through their own
   * backend instead (a WebDriver session inserts the character, and Revyl
   * types only at a point), so Backspace is refused there before anything is
   * sent. Limrun reaches its Android instances over adb, so it keeps it.
   */
  private softKey(key: string): SoftKey {
    const sent = softKey(key);
    const provider = this.device?.client?.leaseProvider;
    if (sent.kind === 'delete' && this.options.platform === 'android' && provider !== undefined && NO_ADB_TEXT_PROVIDERS.has(provider)) {
      throw unsupported(
        `agent-device cannot press Backspace on an Android device leased from ${provider}: only its own adb backend types \\b as the delete key; clear the field with locator.clear() or fill() instead`,
      );
    }
    return sent;
  }

  /**
   * Keys on a touch surface, in the contract's key grammar, sent to the
   * field once it holds focus: see {@link softKey}.
   */
  private async pressKey(client: AgentDeviceClient, entry: NodeBinding, key: string, settle: SettleOptions, input: InputBudget): Promise<unknown> {
    const sent = this.softKey(key);
    const field = typesIntoNode(entry);
    // A tap on anything but a field, and on a disabled or read-only one,
    // leaves focus where it was, so Backspace on it would delete from
    // whichever field kept focus.
    if (sent.kind === 'delete' && (!deletesFromNode(entry.node) || entry.node.states?.disabled === true || entry.node.states?.readonly === true)) {
      const instead = field && entry.node.role === 'other' ? '; an unclassified element may hold text without being a field, so use fill() or clear() on it' : '';
      throw unsupported(`agent-device can only press Backspace on an enabled, editable field; node ${entry.id} is ${describeField(entry.node)}${instead}`);
    }
    // A key reaches the field through the soft keyboard, which is up only
    // while the field holds focus. A tap does not focus a disabled field, so
    // its key would go to the field that kept focus. An enabled read-only
    // field is still tapped: on Android the tap may focus it.
    if (field && entry.node.states?.focused !== true) {
      if (entry.node.states?.disabled === true) {
        throw notActionable(`node ${entry.id} is ${describeField(entry.node)}, which a tap does not focus, so the key would not reach it; nothing was sent. Wait until it is enabled (expect(locator).toBeEnabled()) before pressing`);
      }
      await input.press(client, { ...this.actionTarget(entry), ...settle });
    }
    return input.send(() => sendSoftKey(client, sent));
  }

  /**
   * One pointer action at a screen point in logical pixels, the space every
   * node's bounds are in, with no element resolved behind it. `settle` waits
   * for the UI to go quiet, as the node taps do. A test's point has no control
   * to check for movement, so when nothing read the screen since the last
   * action it waits out the remaining transition budget, as a screen swipe
   * does: the point may belong to a modal still sliding in. A point placed
   * from a read after the action (a percentage resolved on the viewport, a
   * `position` inside a control's box, a replayed `tap_at`) is current, and
   * waiting would send it late.
   */
  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const deterministic = operation.origin === 'test';
    const settle = deterministic ? {} : this.settleOptions;
    if (deterministic && this.latestScreen?.read.action !== this.actions) await this.waitOutTransition(operation, input);
    const before = this.latestScreen;
    const label = `${action.kind} at point`;
    await this.command(label, (client) => pointerInteraction(client, point, action, settle, gestureStabilization(operation), input).catch(async (cause: unknown) => {
      if (action.kind !== 'swipeTo') throw cause;
      throw await refusedSwipePath(cause, label, { timed: action.durationMs !== undefined, origin: operation.origin }, () => this.viewport(operation, input));
    }), operation.signal);
    if (action.kind === 'swipeTo') this.noteGesture(operation);
    this.markAction(before);
  }

  /**
   * Types into whatever holds focus through the device's text-input path;
   * agent-device's `type` lands on the focused field. `replace` is not a
   * device primitive without a target, so it is refused rather than faked:
   * the model clears a listed field by filling it by id.
   */
  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    if (options.replace) {
      throw unsupported('agent-device cannot clear the focused field without a node; type into a listed field by id to replace its value');
    }
    const before = this.latestScreen;
    await this.command('keyboard.type', (client) => input.send(() => client.interactions.type({ text })), operation.signal);
    this.markAction(before);
  }

  /**
   * One key to the focused field, with the same reach as a node press: see
   * {@link softKey}.
   */
  async pressFocusedKey(key: string, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const sent = this.softKey(key);
    const before = this.latestScreen;
    await this.command('keyboard.press', (client) => input.send(() => sendSoftKey(client, sent)), operation.signal);
    this.markAction(before);
  }

  /**
   * Whether the soft keyboard is on screen, from a capture taken again while
   * the tree is sparse or the keyboard is still moving (see
   * {@link keyboardReading}): see {@link keyboardShownIn}. A capture that
   * cannot answer fails, with the reason, instead of guessing.
   * Changes nothing on the device.
   */
  async keyboardShown(signal: AbortSignal, input: InputBudget): Promise<boolean> {
    this.requireApp();
    const { shown } = await this.keyboardReading(signal, input);
    if (typeof shown === 'boolean') return shown;
    throw new EngineError(shown.code, shown.message, { retryable: false });
  }

  /**
   * A capture and what {@link keyboardShownIn} reads in it, captured again
   * while the keyboard reads as moving, as long as the budget allows. The
   * last reading is answered, settled or not.
   */
  private async keyboardReading(signal: AbortSignal, input: InputBudget): Promise<{ readonly raw: RawSnapshot; readonly shown: boolean | KeyboardUnknown }> {
    let reading: { readonly raw: RawSnapshot; readonly shown: boolean | KeyboardUnknown } | undefined;
    let captureMs = 0;
    for (const backoffMs of KEYBOARD_SETTLE_BACKOFF_MS) {
      if (reading !== undefined) {
        // Another look must fit its wait and a capture as long as the last one, or it would time the call out.
        if (input.remainingMs() <= backoffMs + captureMs) return reading;
        await sleep(backoffMs, signal);
      }
      const startedAt = Date.now();
      const raw = await this.snapshot(signal, false, input);
      // A keyboard check reads the screen like any other read.
      this.project(raw);
      captureMs = Date.now() - startedAt;
      reading = { raw, shown: keyboardShownIn(raw, isTruncated(raw)) };
      if (typeof reading.shown === 'boolean' || reading.shown.settling !== true) return reading;
    }
    return reading!;
  }

  /**
   * Hides the soft keyboard, so a control it covered can be reached.
   * agent-device hides an Android keyboard itself and refuses every visible
   * iOS one, because a touch on the screen is a guess about it that
   * agent-device never makes on a caller's behalf. The engine
   * makes that guess, the way a user does and Maestro's `hideKeyboard` does,
   * in {@link dismissKeyboardByGesture}.
   */
  async dismissKeyboard(signal: AbortSignal, input: InputBudget): Promise<void> {
    this.requireApp();
    const before = this.latestScreen;
    try {
      await this.command('keyboard.dismiss', (client) => input.send(() => client.command.keyboard({ action: 'dismiss' })), signal);
    } catch (cause) {
      if (!(cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY')) throw cause;
      await this.dismissKeyboardByGesture(signal, input);
    }
    this.markAction(before);
  }

  /**
   * A keyboard agent-device refuses goes the way a user sends it away: a short
   * drag on the screen, which a scroll view turns into a dismissal, each
   * followed by a fresh look at whether the keyboard is still there.
   * Horizontal first: on a vertical scroll view it is no scroll, so React
   * Native's scroll view takes it as the touch outside the keyboard that
   * dismisses by default, where a vertical drag scrolls the content and
   * dismisses only under `keyboardDismissMode="on-drag"`. Vertical second,
   * for the scroll views that dismiss on a drag alone. Maestro's
   * `hideKeyboard` drags in the other order, and on a React Native screen
   * that costs a drag plus the settle after it. The simulator's "Speed up
   * your typing" tip, which sits over a keyboard the first time it appears,
   * goes through its Continue button first. A drag that starts on a control
   * presses it (a horizontal one is no scroll, so the control keeps the
   * touch), so each drag starts where the latest capture shows none, inside
   * a scroll view when the screen has one, see {@link keyboardDragStart}, and
   * a screen with no such point is refused rather than touched. The sequence stops the moment the keyboard is gone,
   * and a keyboard that outlives both drags fails naming what does work.
   * Each look is the observation's own capture, sparse-tree retries
   * included: a one-node tree has no keys and would pass for a dismissed
   * keyboard.
   */
  private async dismissKeyboardByGesture(signal: AbortSignal, input: InputBudget): Promise<void> {
    let reading = await this.keyboardReading(signal, input);
    if (await this.dismissKeyboardTip(reading.raw, signal, input)) reading = await this.keyboardReading(signal, input);
    if (reading.shown !== true) return;
    for (const axis of ['horizontal', 'vertical'] as const) {
      const { raw } = reading;
      const projected = projectSnapshot(raw.nodes ?? [], { mintId: () => 'keyboard', viewport: raw.viewport });
      const viewport = await this.viewportFor(projected.viewport, signal, input);
      const top = keyboardTop(raw, viewport);
      if (top === undefined) {
        throw new EngineError(
          'UNSUPPORTED_CAPABILITY',
          `keyboard dismissal failed: agent-device reports the keyboard up without a frame or any keyboard element on screen, so a drag could start on the keyboard. ${KEYBOARD_ALTERNATIVES}`,
          { retryable: false },
        );
      }
      const from = keyboardDragStart(projected, viewport, top);
      if (from === undefined) {
        throw new EngineError(
          'UNSUPPORTED_CAPABILITY',
          `keyboard dismissal failed: every point above the keyboard (in a scroll view, when the screen has one) is on a control, so a drag would press one. ${KEYBOARD_ALTERNATIVES}`,
          { retryable: false },
        );
      }
      const to = axis === 'horizontal'
        ? { x: from.x - viewport.width * KEYBOARD_DRAG_RATIO, y: from.y }
        : { x: from.x, y: from.y - viewport.height * KEYBOARD_DRAG_RATIO };
      await this.command('keyboard.dismiss', (client) => input.swipe(() => client.interactions.swipe({ from, to })), signal);
      reading = await this.keyboardReading(signal, input);
      if (reading.shown !== true) return;
    }
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `keyboard dismissal failed: the keyboard stayed up through a horizontal and a vertical drag. ${KEYBOARD_ALTERNATIVES}`,
      { retryable: false },
    );
  }

  /**
   * The simulator shows a "Speed up your typing" tip over the keyboard the
   * first time it appears; its Continue button is the only way past it, and
   * Maestro's `hideKeyboard` presses it too. Answers whether it pressed.
   */
  private async dismissKeyboardTip(raw: RawSnapshot, signal: AbortSignal, input: InputBudget): Promise<boolean> {
    const nodes = raw.nodes ?? [];
    const tip = nodes.find((node) => (node.label ?? node.value ?? '').startsWith('Speed up your typing'));
    if (tip?.rect === undefined) return false;
    const tipTop = tip.rect.y;
    const button = nodes.find((node) => node.label === 'Continue' && node.rect !== undefined && node.rect.y > tipTop);
    if (button?.rect === undefined) return false;
    await this.command('keyboard.dismiss', (client) => input.press(client, centreOf(button.rect!)), signal);
    return true;
  }

  async back(operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const settle = operation.origin === 'test' ? {} : this.settleOptions;
    const before = this.latestScreen;
    await this.command('back', (client) => input.send(() => client.command.back({ ...settle })), operation.signal);
    this.markAction(before);
  }

  /** Clears the pinned app's persisted state and leaves it closed: the device equivalent of a fresh context. */
  reset(operation: EngineCall): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const app = this.pinnedApp;
      if (app === undefined) throw unsupported(`context.storage.clear() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      await this.appCommand(
        'clear app state',
        (client) => client.settings.update({ ...this.selection(), setting: 'clear-app-state', state: 'clear', app }),
        operation.signal,
      ).catch((error: unknown) => {
        throw appNotInstalled(error, app, this.where, 'clear app state of');
      });
      // Cleared state is closed: the next `app.open()` launches it fresh.
      this.forgetRemovedApp(app, app, true);
    });
  }

  /**
   * Sends a foldable simulator's or emulator's hinge to a pose; agent-device
   * confirms it before it answers: the hinge angle through CoreDevice on iOS,
   * the device state the guest commits on Android. The pose moves the app to
   * another panel, so it counts as an action like a rotation. A device
   * without a hinge comes back from agent-device as `UNSUPPORTED_OPERATION`.
   */
  async fold(pose: FoldPose, signal: AbortSignal): Promise<void> {
    await this.screenCommand('context.fold', (client) => client.command.fold({ ...this.selection(), pose }), signal);
  }

  /**
   * Resets the simulator's keychain through agent-device. simctl resets the
   * whole simulator's, not one app's, and only a simulator has one to reset:
   * Android is refused before any device command.
   */
  async clearKeychain(signal: AbortSignal): Promise<void> {
    if (this.options.platform !== 'ios') {
      throw unsupported('context.clearKeychain resets an iOS simulator keychain; Android has none to reset');
    }
    await this.command(
      'context.clearKeychain',
      (client) => client.settings.update({ ...this.selection(), setting: 'reset-keychain', state: 'clear' }),
      signal,
    );
  }

  /**
   * A redacted screenshot, as PNG bytes. The device paints secure fields as
   * dots, but the last typed character shows in clear, so every secure
   * node's bounds are painted over first. A secure node without bounds
   * cannot be masked, so the screenshot is refused with POLICY_DENIED, and
   * an image that cannot be redacted is not returned at all. A device
   * captures its screen only: a whole page or a clip of one is
   * `UNSUPPORTED_CAPABILITY`.
   */
  async screenshot(options: EngineScreenshotOptions, operation: EngineCall, budget: InputBudget): Promise<Blob> {
    this.requireApp();
    if (options.fullPage === true) throw unsupported('a device screenshot captures the screen; there is no page beyond it to capture');
    if (options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen; it takes no clip');
    const masked = await this.maskedScreenshot(operation, budget);
    // Masking runs off the event loop; a step cancelled meanwhile gets no image.
    if (operation.signal.aborted) throw new EngineError('CANCELLED', 'screenshot cancelled', { retryable: false });
    // A copy on a plain `ArrayBuffer`, the only backing a `Blob` takes.
    return new Blob([masked.data.slice()], { type: 'image/png' });
  }

  /** Raw device pixels; cleanup follows the capture even when its caller abandons it. */
  private rawScreenshot(signal: AbortSignal, capture: ScreenshotCapture, budget: InputBudget): Promise<Uint8Array> {
    return this.captureScreenshot(signal, async (shot, file) => new Uint8Array(readFileSync(shot.path ?? file)), capture, budget);
  }

  /**
   * One screenshot into a temp directory that is removed once `read` has
   * taken what it needs from the response or the file, even when the caller
   * abandons the capture.
   */
  private captureScreenshot<T>(
    signal: AbortSignal,
    read: (shot: RawScreenshotResult, file: string) => Promise<T>,
    capture: ScreenshotCapture,
    budget: InputBudget,
  ): Promise<T> {
    return budget.read(() =>
      this.command('screenshot', async (client) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'e2e-agent-device-'));
        const file = path.join(directory, 'screenshot.png');
        try {
          return await read(await client.capture.screenshot({ path: file, ...(capture.normalizeStatusBar === true ? { normalizeStatusBar: true } : {}) }), file);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }, signal),
    );
  }

  /**
   * Screenshot with every secure node on the current screen painted over.
   * Observes first so the regions describe the screen the pixels show;
   * throws when a secure field cannot be covered, because an image that may
   * hold a credential must not leave the engine.
   */
  private async maskedScreenshot(operation: EngineCall, budget: InputBudget): Promise<{ data: Uint8Array; masked: number }> {
    const secure = secureBounds(this.project(await this.snapshotOrEmpty(operation, false, budget)));
    if (secure === undefined) {
      throw new ConfigurationError('POLICY_DENIED', 'a secure field on screen has no bounds to mask, so the screenshot is withheld');
    }
    const data = await this.rawScreenshot(operation.signal, {}, budget);
    const masked = await redactSecure(data, secure, this.knownViewport);
    if (masked === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'the screenshot could not be read to mask the secure fields on screen; screenshot withheld', {
        retryable: false,
      });
    }
    return masked;
  }

  /**
   * Viewport pixels for an observation. Best-effort: a screenshot that cannot
   * be produced, or whose secure fields cannot be masked, costs the observation
   * its image, not the step, unless the operation's budget ran out. A screen
   * with a secure field that has no bounds to mask takes none and reports no
   * regions masked, so the harness knows the pixels were withheld.
   */
  private async capturePixels(
    operation: EngineCall,
    projected: ProjectedSnapshot,
    viewport: ViewportSize,
    capture: ScreenshotCapture,
    budget: InputBudget,
  ): Promise<{ pixels?: ObservationPixels; masked: number } | undefined> {
    const secure = secureBounds(projected);
    if (secure === undefined) return { masked: 0 };
    let raw: Uint8Array;
    try {
      raw = await this.rawScreenshot(operation.signal, capture, budget);
    } catch (cause) {
      if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') throw cause;
      return undefined;
    }
    const redacted = await redactSecure(raw, secure, viewport);
    // Masking runs off the event loop; a capture cancelled meanwhile is not returned.
    if (operation.signal.aborted) throw new EngineError('CANCELLED', 'screenshot cancelled', { retryable: false });
    if (redacted === undefined) return undefined;
    return {
      pixels: { data: redacted.data, mediaType: 'image/png' },
      masked: redacted.masked,
    };
  }
}

/**
 * The bounds of every secure node on the screen, in logical points, or
 * undefined when one has none: no screenshot of that screen can be masked.
 */
function secureBounds(projected: ProjectedSnapshot): readonly Rect[] | undefined {
  const bounds: Rect[] = [];
  for (const entry of projected.index) {
    if (entry.node.states?.secure !== true) continue;
    if (entry.node.rect === undefined) return undefined;
    bounds.push(entry.node.rect);
  }
  return bounds;
}

/**
 * Paints the secure bounds black on a screenshot of the same screen.
 * Returns the masked bytes and how many regions were covered, or undefined
 * when the image cannot be read or edited: the caller then withholds the
 * image rather than ship one it could not prove redacted. Bounds are in
 * logical points; the image may be at device scale.
 */
async function redactSecure(
  data: Uint8Array,
  secure: readonly Rect[],
  viewport: ViewportSize | undefined,
): Promise<{ data: Uint8Array; masked: number } | undefined> {
  if (secure.length === 0) return { data, masked: 0 };
  try {
    return { data: await maskPng(data, secure, viewport?.width), masked: secure.length };
  } catch {
    return undefined;
  }
}
