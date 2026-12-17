/** Device management methods on a mobile context. */

import type { AgentDeviceClient as DeviceSessionClient } from 'agent-device';
import { TestError, type EngineCall, type EngineStepFactory, type RevocableHandle } from '@e2e-dev/core/engine';
import { pressRemote, requireRemoteKey, type RemoteKey } from './remote.ts';
import { pressButton, requireHardwareButton, type HardwareButton } from './buttons.ts';
import { readLocked } from './lock-state.ts';
import type { DevicePermission, MobilePlatform, PermissionState } from './options.ts';
import type { DeviceSelection } from './bindings.ts';
import { unsupported } from './support.ts';
import type { AgentDeviceSurface, FoldPose } from './surface.ts';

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

/** Orientations `setOrientation` accepts. */
export type DeviceOrientation = 'portrait' | 'portrait-upside-down' | 'landscape-left' | 'landscape-right';

export type BiometricSensor = 'faceid' | 'touchid' | 'fingerprint';

export interface ForegroundApp {
  readonly name: string;
  readonly bundleId?: string;
}

/** The raw driver client. Unstable: its operations can change in any release. */
export type { DeviceSessionClient };

/** The driver session accessed through `context.unstable_raw`. */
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

/** Device operations on a mobile context. */
export interface MobileContextMembers {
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
  /**
   * Rotates the device. On a local Android 12 or newer device, when the
   * foreground activity declares a sensor-driven `android:screenOrientation`
   * (`fullSensor`, `sensor`, `sensorLandscape` for landscape orientations, or
   * `sensorPortrait` for portrait orientations), enables
   * `wm fixed-to-user-rotation` before rotating and restores the prior mode
   * when the attempt ends.
   */
  setOrientation(orientation: DeviceOrientation): Promise<void>;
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
   * `app.close()` ended the session.
   */
  foregroundApp(): Promise<ForegroundApp>;
  /** Sends the device to its home screen. */
  home(): Promise<void>;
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
  /**
   * Whether the screen is currently locked, read directly from the device
   * without changing anything on it: Android's keyguard state on a phone or
   * tablet, SpringBoard's lock state on an iPhone or iPad simulator (the same
   * state `lock()` and `unlock()` wait for). Reads `false` when no lock screen
   * is up, including an Android device whose screen lock is set to None or an
   * iOS simulator whose display turned off without locking. Does not count as
   * an action for the `transition` budget.
   * `UNSUPPORTED_CAPABILITY` on a device agent-device cannot lock (a physical
   * iPhone or iPad, a TV, a device a provider drives through a backend with no
   * lock-screen status support, or a daemon older than agent-device 0.21.47).
   * `ENGINE_FAILURE` when the device cannot report its lock state or reports
   * an unexpected value. Runs on the app session: after `app.close()`, fails
   * with `APP_NOT_OPEN` until `app.open()` opens an app.
   */
  isLocked(): Promise<boolean>;
  /** Accepts or dismisses the visible system alert. */
  alert(action: 'accept' | 'dismiss'): Promise<void>;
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

/** Read the surface on each call so a closed context cannot drive a reused device. */
export function contextMembers(held: RevocableHandle<AgentDeviceSurface>, step: EngineStepFactory): MobileContextMembers {
  const resource = <Args extends unknown[], Result>(
    name: string,
    run: (call: EngineCall, ...args: Args) => Promise<Result>,
    label?: (...args: Args) => string,
  ): ((...args: Args) => Promise<Result>) => step<Args, Result>({ name: `context.${name}`, ...(label === undefined ? {} : { label }) }, run);
  const setting = (call: EngineCall, label: string, update: (client: DeviceSessionClient) => Promise<unknown>): Promise<unknown> =>
    held.value.command(label, update, call.signal);
  return {
    get unstable_raw() {
      return rawSession(held.value);
    },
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
      await held.value.setOrientation(orientation, call.signal);
    }, (orientation) => orientation),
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
    isLocked: resource('isLocked', (call) =>
      held.value.command('context.isLocked', (client) => readLocked(client, held.value.selection()), call.signal),
    ),
    alert: resource('alert', async (call, action: 'accept' | 'dismiss') => {
      await held.value.screenCommand('context.alert', (client) => client.command.alert({ ...held.value.selection(), action }), call.signal);
    }, (action) => action),
    clipboard: resource('clipboard', async (call) => {
      const result = await held.value.command('context.clipboard', (client) => client.command.clipboard({ ...held.value.selection(), action: 'read' }), call.signal);
      return result.action === 'read' ? result.text : '';
    }),
    setClipboard: resource('setClipboard', async (call, text: string) => {
      await held.value.command('context.setClipboard', (client) => client.command.clipboard({ ...held.value.selection(), action: 'write', text }), call.signal);
    }, (text) => `${text.length} chars`),
  };
}
