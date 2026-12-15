/**
 * The device members on `context`: deterministic device management this engine adds to a
 * test's context (`extend`). Not an agent tool; a test calls these directly
 * to arrange or assert device state, and the harness records each call as a
 * `context.<method>` step bounded by the action timeout.
 */

import type { AgentDeviceClient as DeviceSessionClient } from 'agent-device';
import { customLocator, guardKeyboard, parseKey, TestError, type EngineCall, type EngineStepFactory, type Locator, type RevocableHandle, type ScreenScope, type ViewportSize } from '@e2e-dev/core/engine';
import { appLabel } from './links.ts';
import { pressRemote, requireRemoteKey, type RemoteKey } from './remote.ts';
import { pressButton, requireHardwareButton, type HardwareButton } from './buttons.ts';
import type { DevicePermission, MobilePlatform, PermissionState } from './options.ts';
import type { DeviceSelection } from './bindings.ts';
import { unsupported } from './support.ts';
import type { AgentDeviceSurface, FoldPose, InstallAppOptions, InstalledApp, OpenAppOptions } from './surface.ts';

/**
 * Why iOS refuses to take the device offline, before any device command:
 * agent-device's iOS `wifi` and `airplane` settings only override a
 * simulator's status bar, and a physical iPhone takes no settings at all. A
 * success would let a test read the repainted indicator as the app going
 * offline. Going back online sends nothing there, like a toggle already in
 * the wanted state, so a cleanup hook shared with Android still passes.
 */
const IOS_OFFLINE =
  "on iOS agent-device can only repaint a simulator's status bar, since the simulator shares the Mac's network, and cannot switch an iPhone's radios, so the app would stay online";

/** The `Device` members `screen` holds on `context`: its selector queries, its keyboard, and `back`. */
export type DeviceScreenMember = 'locator' | 'keyboard' | 'dismissKeyboard' | 'isKeyboardShown' | 'back';

/** The `Device` members `app` holds on `context`: closing the app, and installing it. */
export type DeviceAppMember = 'openApp' | 'closeApp' | 'installApp' | 'uninstallApp' | 'isAppInstalled';

/** Orientations `setOrientation` accepts. */
export type DeviceOrientation = 'portrait' | 'portrait-upside-down' | 'landscape-left' | 'landscape-right';

export type BiometricSensor = 'faceid' | 'touchid' | 'fingerprint';

export interface ForegroundApp {
  readonly name: string;
  readonly bundleId?: string;
}

/** The raw driver client. Unstable: its operations can change in any release. */
export type { DeviceSessionClient };

/** The raw driver session behind `device`; see `Device.unstable_raw`. */
export interface DeviceSession {
  readonly platform: MobilePlatform;
  /** The raw driver session name: `e2e-<run id>-<worker>`, or `<session>-<worker>` under the `session` option. */
  readonly session: string;
  /** The device id: a simulator UDID or an Android serial. */
  readonly deviceId: string;
  readonly deviceName: string;
  /** The device selection the engine passes commands; spread it into a call that can run before `app.open()`. */
  readonly selection: DeviceSelection;
  /** The raw driver client, bound to this session. */
  readonly client: DeviceSessionClient;
}

/** Deterministic device management exposed to tests as `device`. */
export interface Device {
  /**
   * The raw driver session this test drives, for what the methods here do
   * not cover. Calls through `client` bypass e2e: they are not steps, so the
   * report and trace leave them out, the agent's cache does not replay them,
   * their arguments reach the driver unredacted, and nothing waits for the
   * screen to settle after one. Unstable: it may change or go away in any
   * release.
   */
  readonly unstable_raw: DeviceSession;
  /**
   * A locator from an agent-device selector (`'id=SW_VERSION_SPECIFIER'`,
   * `'role=text label="26.2"'`), for nodes the closed `screen` query
   * vocabulary cannot name. Same polling and strictness as any locator.
   * @deprecated Use `screen.locator()`.
   */
  locator(selector: string): Locator;
  /**
   * Switches an Android device's Wi-Fi. Cellular data stays on, so an
   * emulator hands the app over to its cellular link; `setAirplaneMode(true)`
   * cuts both. On iOS `offline` is `UNSUPPORTED_CAPABILITY`, since a
   * simulator shares the Mac's network and simctl can only repaint its status
   * bar; `online` sends nothing there, so a cleanup hook shared with Android
   * passes.
   */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
  /**
   * Switches an Android device's airplane mode, Wi-Fi and cellular together;
   * Android 11 or newer. On iOS, as for `setNetwork`, `true` is
   * `UNSUPPORTED_CAPABILITY` and `false` sends nothing.
   */
  setAirplaneMode(enabled: boolean): Promise<void>;
  /**
   * Grants, denies, or resets one permission for the pinned app, which need
   * not be running. A change terminates a running app on iOS, a revoke one
   * on Android, so it goes before the `app.open()` a test starts with.
   */
  setPermission(permission: DevicePermission, state: PermissionState): Promise<void>;
  /**
   * Sets the simulated location, switching location services on first on
   * Android. A latitude outside -90 to 90, a longitude outside -180 to 180,
   * or either one not a finite number is `INVALID_ARGUMENT`, before any
   * device command.
   */
  setLocation(coordinates: { latitude: number; longitude: number }): Promise<void>;
  /** Turns simulated location off; on Android that is location services off, until the next `setLocation`. */
  clearLocation(): Promise<void>;
  /** Sets the system appearance. */
  setAppearance(mode: 'light' | 'dark'): Promise<void>;
  /**
   * Sets the device's language and region from a BCP 47 tag of a language,
   * an optional script, and an optional region (`'fr-FR'`, `'ja'`,
   * `'zh-Hans-CN'`); any other value is `INVALID_ARGUMENT` before any device
   * command. It changes the whole device, every app on it: an iOS
   * simulator's `AppleLanguages` and `AppleLocale`, an Android 8.0 or newer
   * device's system locale list. An iOS app reads its locale at launch, so
   * call it before `app.open()`, or relaunch; Android applies it to running
   * apps at once. When the attempt ends (a serial group's whole attempt),
   * the engine puts back the locale the device had before its first
   * `setLocale`. A physical iPhone, and any device agent-device cannot
   * change the locale of, is `UNSUPPORTED_CAPABILITY`.
   */
  setLocale(locale: string): Promise<void>;
  /** Rotates the device. */
  setOrientation(orientation: DeviceOrientation): Promise<void>;
  /** Reads the screen size in the coordinate space of screen taps. */
  viewport(): Promise<ViewportSize>;
  /**
   * Puts a foldable simulator or emulator in a hinge pose. On the iPhone Duo
   * it resolves once agent-device reads the angle back from CoreDevice at
   * that pose, typically 10 to 16 seconds later; `closed` lights the outer
   * display, `half-open` (a 130° book) and `open` light the inner one. On a
   * foldable Android emulator it sets the emulator console posture and
   * resolves once the guest commits the matching device state, within a few
   * seconds; `half-open` is the profile's own angle there (90° on the Pixel
   * folds), and a fold to the cover display dismisses the lock screen it
   * raises. Either way the app window changes size, so the next observation
   * reads a new screen. Any device without a hinge is `UNSUPPORTED_CAPABILITY`.
   */
  fold(pose: FoldPose): Promise<void>;
  /**
   * Simulates one biometric attempt on the open app. `faceid` and `touchid`
   * work on an iOS simulator; `fingerprint` works on an Android emulator and
   * on a phone that exposes `cmd fingerprint`. Any other pair is
   * `UNSUPPORTED_CAPABILITY`. An Android app's prompt reads the touch
   * only once the device has a screen lock and an enrolled fingerprint,
   * which `enrollBiometrics` cannot set up.
   */
  setBiometrics(sensor: BiometricSensor, result: 'match' | 'nonmatch'): Promise<void>;
  /**
   * Enrolls or unenrolls the simulator's Face ID or Touch ID. On Android or a
   * physical iOS device it is `UNSUPPORTED_CAPABILITY`.
   */
  enrollBiometrics(sensor: 'faceid' | 'touchid', enrolled: boolean): Promise<void>;
  /**
   * Installs an iOS `.app` bundle or Android `.apk` on the device. Relative paths
   * resolve against the project root. With no path, installs the target's
   * `app.appPath`. With a remote agent-device daemon from a device provider,
   * a path absolute on the runner can also name a build on that daemon. It
   * reports the install error if the build is missing. The engine installs
   * nothing on its own, so call this once per device in a fixture or test.
   * `reinstall: true` removes the app first so it starts with no data; a
   * plain install replaces the binary and keeps its data. Resolves to the
   * identity to `openApp` it by, which becomes the app `app.open()` launches
   * when the target's build is installed and no `app.bundleId` is pinned.
   * @deprecated Use `app.install()`.
   */
  installApp(appPath?: string, options?: InstallAppOptions): Promise<InstalledApp>;
  /**
   * Removes an app, by bundle id or package, from the device; without one,
   * the pinned app. Resolves to whether it was installed, so removing an app
   * id that is not there passes. Without `app.bundleId` on the target,
   * removing the build `installApp` pinned unpins it: `app.open()` then
   * needs another install.
   * @deprecated Use `app.uninstall()`.
   */
  uninstallApp(app?: string): Promise<boolean>;
  /**
   * Whether an app, by bundle id or package, is on the device, system apps
   * included (Android: launchable apps only); without one, the pinned app.
   * @deprecated Use `app.isInstalled()`.
   */
  isAppInstalled(app?: string): Promise<boolean>;
  /**
   * Brings an app to the foreground; `relaunch` restarts it fresh.
   * `launchArguments` and `permissions` apply to this launch alone; the
   * target's `app.launchArguments` and `app.permissions` apply to a
   * `relaunch` of the pinned app, and to no foreground-only open. Open the
   * pinned app with `app.open()`.
   * @deprecated Use `app.open({ app })` for another app or `screen.navigate(url, { app })` for a link.
   */
  openApp(app: string, options?: OpenAppOptions): Promise<void>;
  /**
   * Terminates the session's app and ends the session, so the next
   * `openApp` launches it fresh. Until then the screen is unobservable and
   * `foregroundApp` is `APP_NOT_OPEN`.
   * @deprecated Use `app.close()`.
   */
  closeApp(): Promise<void>;
  /**
   * Resets the simulator's keychain, every app's, since simctl has no
   * per-app reset: what `context.storage.clear()` leaves behind (a session token, a
   * Firebase sign-in). iOS simulator only; Android is
   * `UNSUPPORTED_CAPABILITY`. Launch the app afterwards to see it signed out.
   */
  clearKeychain(): Promise<void>;
  /**
   * The app the session is on. iOS answers from the session, not the
   * device, so it names the app the session opened even after `home()`;
   * Android reads the device's foreground activity. `APP_NOT_OPEN` once
   * `closeApp` ended the session.
   */
  foregroundApp(): Promise<ForegroundApp>;
  /** Sends the device to its home screen. */
  home(): Promise<void>;
  /**
   * Navigates back once (in-app back).
   * @deprecated Use `screen.back()`.
   */
  back(): Promise<void>;
  /**
   * Presses one TV remote button: the D-pad's `'up'`, `'down'`, `'left'`,
   * `'right'`, and `'select'`, `'back'`, `'menu'`, `'home'`, and the media
   * keys such as `'play-pause'`. Android TV takes every button and an Apple
   * TV the D-pad, `back`, `menu`, and `home`, where `back` and `menu` are the
   * same Siri Remote button; any other button or device is
   * `UNSUPPORTED_CAPABILITY`. A name outside the list is `INVALID_ARGUMENT`.
   */
  pressRemote(key: RemoteKey): Promise<void>;
  /**
   * Presses one hardware button: `'volume-up'`, `'volume-down'`, or
   * `'power'`. An Android emulator or phone takes all three, and a physical
   * iPhone or iPad the volume buttons; an iOS simulator, an Android TV, and
   * any other device or button is `UNSUPPORTED_CAPABILITY`. A name outside
   * the list is `INVALID_ARGUMENT`.
   * It resolves once the press is sent, with no volume level or screen state,
   * so assert on what the screen shows next.
   */
  pressButton(button: HardwareButton): Promise<void>;
  /**
   * Shakes the device once: the simulator's shake gesture on an iPhone or
   * iPad simulator, a swing of the accelerometer on an Android phone or
   * tablet emulator. `UNSUPPORTED_CAPABILITY` on a physical device and on a
   * device a provider drives through its own backend. It resolves once the
   * shake is sent, so assert on what the app shows next.
   */
  shake(): Promise<void>;
  /**
   * Locks the screen and resolves once the device reports it locked: the
   * sleep key on an Android phone or tablet, the lock button on an iPhone or
   * iPad simulator. A screen that is already locked stays locked. A lock
   * that asks for a PIN, pattern, password, or passcode is locked too, but
   * `unlock()` refuses it, so the device stays locked until someone unlocks
   * it by hand: use Swipe on Android and no passcode on iOS.
   * `UNSUPPORTED_CAPABILITY` on a device agent-device cannot lock (a physical
   * iPhone or iPad, a TV, a device a provider drives through a backend that
   * has no lock command), and on an Android device whose screen lock is set
   * to None, which has no lock screen to show. Android 11 to 15 do not
   * report that setting, so there the sleep key is sent, the display turns
   * off, and the lock fails with `ENGINE_FAILURE` after about 5 seconds.
   * Android 10 and older do not report the lock type either, so a lock or
   * an unlock that would change the state fails with `ENGINE_FAILURE`
   * before any key is sent.
   */
  lock(): Promise<void>;
  /**
   * Unlocks the screen and resolves once the device reports it unlocked.
   * Nothing brings an app to the front: check the screen you expect next.
   * Android wakes the screen and dismisses
   * the keyguard, an iOS simulator swipes up from the bottom edge. A display
   * that is off turns on even when the screen is not locked (Android always
   * sends its wake key); an unlocked screen that is on stays as it is. The
   * exception is an iPhone simulator with an always-on display, such as the
   * iPhone 17 Pro: the unlock can leave its display off, and on iOS 26.5 the
   * text a later fill types does not reach the app. It never
   * enters a PIN, pattern, password, or passcode: a lock that asks for one is
   * `UNSUPPORTED_CAPABILITY`, and so is a device agent-device cannot lock (a
   * physical iPhone or iPad, a TV, a device a provider drives through a
   * backend that has no lock command).
   */
  unlock(): Promise<void>;
  /** Accepts or dismisses the visible system alert. */
  alert(action: 'accept' | 'dismiss'): Promise<void>;
  /**
   * Dismisses the soft keyboard. Android hides it directly. iOS has no such
   * call, on an iPhone or an iPad, so there it goes the way a user sends it
   * away: a short drag that a scroll view turns into a dismissal, horizontal
   * first and vertical second, stopping as soon as the keyboard is gone. Each
   * drag starts at the point nearest the centre of the screen that no control
   * in the captured accessibility tree covers, inside a scroll view when the
   * screen has one, to avoid pressing a button or toggling a checkbox. A
   * control the tree leaves out, such as pressable text, can still be hit. The
   * simulator's "Speed up your typing" tip goes through its Continue button
   * first. A screen with no clear point above the keyboard, a keyboard reported
   * up with no frame and no keyboard element on screen (so no point is known
   * to be above it), or a keyboard that outlives both drags, fails with
   * `UNSUPPORTED_CAPABILITY`; the message names the alternatives (the app's
   * own Done or close control, or pressing Enter on the field).
   * @deprecated Use `screen.keyboard.dismiss()`.
   */
  dismissKeyboard(): Promise<void>;
  /**
   * Whether the soft keyboard is on screen.
   * @deprecated Use `screen.keyboard.isShown()`.
   */
  isKeyboardShown(): Promise<boolean>;
  /**
   * Input to whatever field holds focus, with no locator, as a person types
   * on the soft keyboard once a field has it. Prefer `fill` and `press` on
   * the field's locator when the tree lists it; these are for a field it
   * leaves out, or for input after the app moved focus on its own.
   * @deprecated Use `screen.keyboard`.
   */
  readonly keyboard: {
    /** Types plain text into the focused field through the device's text input, never a `Secret`. */
    type(text: string): Promise<void>;
    /**
     * Presses one key on the focused field: `Enter` presses the soft
     * keyboard's return key, `Backspace` deletes the character before the cursor, and
     * `Space` or one character is typed. Any other named key and any
     * modifier is `UNSUPPORTED_CAPABILITY`, since agent-device sends no other
     * key event; a string outside the key grammar is `INVALID_ARGUMENT`.
     */
    press(key: string): Promise<void>;
  };
  /** Reads the clipboard. */
  clipboard(): Promise<string>;
  /** Writes the clipboard. */
  setClipboard(text: string): Promise<void>;
}

/**
 * The coordinates `context.setLocation` was given, or `INVALID_ARGUMENT`
 * naming the one out of range. agent-device refuses the same values, but as
 * a device failure.
 */
function requireCoordinates(coordinates: unknown): { latitude: number; longitude: number } {
  const given = typeof coordinates === 'object' && coordinates !== null ? (coordinates as Record<string, unknown>) : {};
  return { latitude: coordinate(given, 'latitude', 90), longitude: coordinate(given, 'longitude', 180) };
}

/** One coordinate within ±`limit`, or `INVALID_ARGUMENT` showing what was given. */
function coordinate(given: Record<string, unknown>, name: 'latitude' | 'longitude', limit: number): number {
  const value = given[name];
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit) return value;
  const shown = typeof value === 'string' ? JSON.stringify(value) : typeof value === 'object' && value !== null ? `type ${typeof value}` : String(value);
  throw new TestError('INVALID_ARGUMENT', `context.setLocation: ${name} must be a finite number from -${limit} to ${limit}, got ${shown}`);
}

/** The raw driver session a surface is bound to: `context.unstable_raw`, and what `unstable_deviceSession()` hands a custom tool. */
export function rawSession(surface: AgentDeviceSurface): DeviceSession {
  const { session, deviceId, deviceName } = surface.boundDevice;
  return {
    platform: surface.options.platform,
    session,
    deviceId,
    deviceName,
    selection: surface.selection(),
    get client() {
      return surface.requireClient();
    },
  };
}

/** What `context.metadata` reads on a mobile target: the device the context drives. */
export interface MobileMetadata {
  /** The device id: a simulator UDID or an Android serial. */
  readonly deviceId: string;
  /** The device's name, such as `iPhone 16`. */
  readonly deviceName: string;
  /** The raw driver session name. */
  readonly session: string;
}

/** `context.metadata` for one handle, read from its bound device on each access. */
export function deviceMetadata(held: RevocableHandle<AgentDeviceSurface>): MobileMetadata {
  return {
    get deviceId() {
      return held.value.boundDevice.deviceId;
    },
    get deviceName() {
      return held.value.boundDevice.deviceName;
    },
    get session() {
      return held.value.boundDevice.session;
    },
  };
}

/**
 * Builds what a mobile handle adds to `context`, flat, and the deprecated
 * `device` fixture, one object. Every method but `locator` is a
 * `context.<method>` step `step` records and bounds by the action timeout;
 * `screen` is the context's screen (`extend` gives it), which `locator` queries.
 * Each call reads the handle's surface, so a `device` kept past its handle's
 * dispose fails with `INVALID_STATE` rather than driving the next handle.
 */
export function createDevice(held: RevocableHandle<AgentDeviceSurface>, step: EngineStepFactory, screen: ScreenScope): Device {
  const stepsFor = (owner: 'device' | 'context') => <Args extends unknown[], Result>(
    name: string,
    run: (call: EngineCall, ...args: Args) => Promise<Result>,
    label?: (...args: Args) => string,
  ): ((...args: Args) => Promise<Result>) => step<Args, Result>({ name: `${owner}.${name}`, ...(label === undefined ? {} : { label }) }, run);
  const resource = stepsFor('context');
  const legacy = stepsFor('device');
  const setting = (call: EngineCall, label: string, update: (client: DeviceSessionClient) => Promise<unknown>): Promise<unknown> =>
    held.value.command(label, update, call.signal);
  return {
    get unstable_raw() {
      return rawSession(held.value);
    },
    locator: (selector) => customLocator(screen, { kind: 'custom', type: 'selector', value: selector }),
    setNetwork: resource('setNetwork', async (call, state: 'online' | 'offline') => {
      if (held.value.options.platform === 'ios') {
        if (state === 'offline') throw unsupported(`context.setNetwork('offline') turns off an Android device's Wi-Fi; ${IOS_OFFLINE}`);
        return;
      }
      await setting(call, 'context.setNetwork', (client) => client.settings.update({ ...held.value.selection(), setting: 'wifi', state: state === 'offline' ? 'off' : 'on' }));
    }, (state) => state),
    setAirplaneMode: resource('setAirplaneMode', async (call, enabled: boolean) => {
      if (held.value.options.platform === 'ios') {
        if (enabled) throw unsupported(`context.setAirplaneMode(true) cuts an Android device's radios; ${IOS_OFFLINE}`);
        return;
      }
      await setting(call, 'context.setAirplaneMode', (client) => client.settings.update({ ...held.value.selection(), setting: 'airplane', state: enabled ? 'on' : 'off' }));
    }),
    setPermission: resource('setPermission', async (call, permission: DevicePermission, state: PermissionState) => {
      await held.value.setPermission(permission, state, call.signal);
    }, (permission) => permission),
    setLocation: resource('setLocation', async (call, coordinates: { latitude: number; longitude: number }) => {
      const { latitude, longitude } = requireCoordinates(coordinates);
      // Android reads a fix only while location services are on, and
      // `clearLocation` switched them off for good on the emulator (the
      // setting outlives the app); iOS has no such switch.
      if (held.value.options.platform === 'android') {
        await setting(call, 'context.setLocation', (client) => client.settings.update({ ...held.value.selection(), setting: 'location', state: 'on' }));
      }
      await setting(call, 'context.setLocation', (client) => client.settings.update({ ...held.value.selection(), setting: 'location', state: 'set', latitude, longitude }));
    }),
    clearLocation: resource('clearLocation', async (call) => {
      await setting(call, 'context.clearLocation', (client) => client.settings.update({ ...held.value.selection(), setting: 'location', state: 'off' }));
    }),
    setAppearance: resource('setAppearance', async (call, mode: 'light' | 'dark') => {
      await setting(call, 'context.setAppearance', (client) => client.settings.update({ ...held.value.selection(), setting: 'appearance', state: mode }));
    }, (mode) => mode),
    // A JavaScript caller can pass anything; the label must still be text, so the step records the refusal.
    setLocale: resource('setLocale', async (call, locale: string) => {
      await held.value.setLocale(locale, call.signal);
    }, (locale) => (typeof locale === 'string' ? locale : typeof locale)),
    setOrientation: resource('setOrientation', async (call, orientation: DeviceOrientation) => {
      await held.value.screenCommand('context.setOrientation', (client) => client.command.orientation({ ...held.value.selection(), orientation }), call.signal);
    }, (orientation) => orientation),
    viewport: resource('viewport', (call) => held.value.viewport(call, held.value.inputBudget('context.viewport', call))),
    fold: resource('fold', async (call, pose: FoldPose) => {
      await held.value.fold(pose, call.signal);
    }, (pose) => pose),
    setBiometrics: resource('setBiometrics', async (call, sensor: BiometricSensor, result: 'match' | 'nonmatch') => {
      await setting(call, 'context.setBiometrics', (client) =>
        sensor === 'fingerprint'
          ? client.settings.update({ ...held.value.selection(), setting: 'fingerprint', state: result })
          : client.settings.update({ ...held.value.selection(), setting: sensor, state: result }));
    }),
    enrollBiometrics: resource('enrollBiometrics', async (call, sensor: 'faceid' | 'touchid', enrolled: boolean) => {
      await setting(call, 'context.enrollBiometrics', (client) => client.settings.update({ ...held.value.selection(), setting: sensor, state: enrolled ? 'enroll' : 'unenroll' }));
    }),
    installApp: resource(
      'installApp',
      (call, appPath?: string, options?: InstallAppOptions) => held.value.installApp(appPath, options ?? {}, call.signal),
      (appPath) => appPath ?? held.current?.appPath ?? 'appPath',
    ),
    uninstallApp: resource('uninstallApp', (call, app?: string) => held.value.uninstallApp(app, call.signal), (app) => appLabel(app ?? held.current?.pinnedApp ?? 'app')),
    isAppInstalled: resource('isAppInstalled', (call, app?: string) => held.value.isAppInstalled(app, call.signal), (app) => appLabel(app ?? held.current?.pinnedApp ?? 'app')),
    // Opens an app in the session, so screen reads and actions run on it after.
    openApp: step({ name: 'device.openApp', label: (app: string) => appLabel(app) }, async (call, app: string, options?: OpenAppOptions) => {
      await held.value.openApp(app, options ?? {}, call.signal, 'device.openApp');
    }),
    closeApp: step({ name: 'device.closeApp' }, (call) => held.value.closeApp(call.signal, true)),
    clearKeychain: resource('clearKeychain', (call) => held.value.clearKeychain(call.signal)),
    foregroundApp: resource('foregroundApp', async (call): Promise<ForegroundApp> => {
      const state = await held.value.command('context.foregroundApp', (client) => client.command.appState({}), call.signal);
      if ('package' in state) return { name: state.package, bundleId: state.package };
      return {
        name: state.appName,
        ...(state.appBundleId === undefined ? {} : { bundleId: state.appBundleId }),
      };
    }),
    home: resource('home', async (call) => {
      await held.value.screenCommand('context.home', (client) => client.command.home(held.value.selection()), call.signal);
    }),
    back: legacy('back', async (call) => {
      await held.value.screenCommand('device.back', (client) => client.command.back({ ...held.value.settleOptions }), call.signal);
    }),
    pressRemote: resource('pressRemote', async (call, key: RemoteKey) => {
      requireRemoteKey(key);
      const input = held.value.inputBudget('context.pressRemote', call);
      await held.value.screenCommand('context.pressRemote', (client) => input.send(() => pressRemote(client, key, held.value.selection())), call.signal);
    }, (key) => key),
    // A JavaScript caller can pass a key code; the label must still be text, so the step records the refusal.
    pressButton: resource('pressButton', async (call, button: HardwareButton) => {
      requireHardwareButton(button);
      const input = held.value.inputBudget('context.pressButton', call);
      await held.value.screenCommand('context.pressButton', (client) => input.send((signal) => pressButton(client, button, held.value.selection(), signal)), call.signal);
    }, (button) => String(button)),
    shake: resource('shake', async (call) => {
      await held.value.screenCommand('context.shake', (client) => client.command.shake(held.value.selection()), call.signal);
    }),
    lock: resource('lock', async (call) => {
      await held.value.screenCommand('context.lock', (client) => client.command.lockScreen({ ...held.value.selection(), action: 'lock' }), call.signal);
    }),
    unlock: resource('unlock', async (call) => {
      await held.value.screenCommand('context.unlock', (client) => client.command.lockScreen({ ...held.value.selection(), action: 'unlock' }), call.signal);
    }),
    alert: resource('alert', async (call, action: 'accept' | 'dismiss') => {
      await held.value.screenCommand('context.alert', (client) => client.command.alert({ ...held.value.selection(), action }), call.signal);
    }, (action) => action),
    dismissKeyboard: legacy('dismissKeyboard', (call) => held.value.dismissKeyboard(call.signal, held.value.inputBudget('device.dismissKeyboard', call))),
    isKeyboardShown: legacy('isKeyboardShown', (call) => held.value.keyboardShown(call.signal, held.value.inputBudget('device.isKeyboardShown', call))),
    keyboard: guardKeyboard({
      type: legacy('keyboard.type', async (call, text: string) => {
        if (typeof text !== 'string') throw new TestError('INVALID_ARGUMENT', 'device.keyboard.type(text): text must be a string; fill a Secret into its field with locator.fill');
        await held.value.typeText(text, { replace: false }, call, held.value.inputBudget('device.keyboard.type', call));
      }, (text) => (typeof text === 'string' ? `${text.length} chars` : typeof text)),
      press: legacy('keyboard.press', async (call, key: string) => {
        if (typeof key !== 'string' || parseKey(key) === undefined) {
          throw new TestError(
            'INVALID_ARGUMENT',
            `device.keyboard.press(${typeof key === 'string' ? `a string of ${key.length} chars` : typeof key}): not a key; press Enter, Space, Backspace, or one character`,
          );
        }
        await held.value.pressFocusedKey(key, call, held.value.inputBudget('device.keyboard.press', call));
      }, pressLabel),
    }, 'device'),
    clipboard: resource('clipboard', async (call) => {
      const result = await held.value.command('context.clipboard', (client) => client.command.clipboard({ ...held.value.selection(), action: 'read' }), call.signal);
      return result.action === 'read' ? result.text : '';
    }),
    setClipboard: resource('setClipboard', async (call, text: string) => {
      await held.value.command('context.setClipboard', (client) => client.command.clipboard({ ...held.value.selection(), action: 'write', text }), call.signal);
    }, (text) => `${text.length} chars`),
  };
}

/**
 * The step label of `device.keyboard.press`: a named key as written, since
 * it says nothing of what was typed; a character, or a string that is no
 * key, by its length only, like `keyboard.type`, so a run of single presses
 * never spells a value into the report. The recorder labels a step before
 * the call validates its argument, so a non-string shows its type.
 */
function pressLabel(key: string): string {
  if (typeof key !== 'string') return typeof key;
  return parseKey(key)?.key.kind === 'named' ? key : `${key.length} chars`;
}
