/**
 * The device methods on `context` no scenario flow needs, each with something the app
 * shows or the fixture reads back: the Control Inventory screen prints the
 * color scheme, the orientation, and the user defaults it launched with, the
 * home list is where a relaunch lands, and `foregroundApp` says which app is
 * in front.
 */

import { BUILDS, expect, openScenario, test } from './fixtures.ts';

const APP_ID = 'dev.e2e.benchmark';

/** An app id no device has. */
const MISSING_ID = 'dev.e2e.benchmark.missing';

test.describe('device fixture', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Control Inventory');
  });

  // Only the iOS build follows the system appearance (`ios.userInterfaceStyle`
  // in app.json); the Android build stays light.
  test('setAppearance flips the color scheme the app reads', { platforms: ['ios'] }, async ({ context, screen }) => {
    const scheme = screen.getByTestId('color-scheme');
    await expect(scheme).toHaveText('scheme: light');
    try {
      await context.setAppearance('dark');
      await expect(scheme).toHaveText('scheme: dark');
    } finally {
      await context.setAppearance('light');
    }
    await expect(scheme).toHaveText('scheme: light');
  });

  test('setOrientation rotates the window and viewport dimensions', async ({ context, screen }) => {
    const orientation = screen.getByTestId('orientation');
    await expect(orientation).toHaveText('orientation: portrait');
    const portrait = await context.viewport();
    expect(Number.isFinite(portrait.width)).toBe(true);
    expect(Number.isFinite(portrait.height)).toBe(true);
    expect(portrait.width).toBeGreaterThan(0);
    expect(portrait.height).toBeGreaterThan(portrait.width);
    try {
      await context.setOrientation('landscape-left');
      await expect(orientation).toHaveText('orientation: landscape');
      expect(await context.viewport()).toEqual({ width: portrait.height, height: portrait.width });
    } finally {
      await context.setOrientation('portrait');
    }
    await expect(orientation).toHaveText('orientation: portrait');
    expect(await context.viewport()).toEqual(portrait);
  });

  // Android 14 and later ship no shell command for the clipboard service, so
  // agent-device refuses both calls on the emulator as unsupported; its own
  // advice is to paste into a field and read that. The text is new each run:
  // a write that does nothing reads back the last run's text, not an error.
  test('the clipboard reads back what was written', { platforms: ['ios'] }, async ({ context }) => {
    const text = `e2e clipboard ${Date.now()}`;
    await context.setClipboard(text);
    expect(await context.clipboard()).toBe(text);
  });

  // An iOS app reads its locale when it launches, so the app is closed and
  // opened again after setLocale. The Device section prints the locale the
  // app launched in. The app ships English only, so iOS keeps its language
  // and takes the region: fr-FR reaches it as en-FR. The target region is
  // picked to differ from the one the simulator starts in. iOS only for now.
  let startingLocale: string | undefined;

  test('setLocale relaunches the app in the new locale', { platforms: ['ios'] }, async ({ context, screen }) => {
    const locale = screen.getByTestId('locale');
    await screen.getByTestId('tab-device').tap();
    await expect(locale).toHaveText(/^locale: [a-z]{2,3}(-[A-Za-z0-9]+)*$/);
    startingLocale = ((await locale.textContent()) ?? '').trim();
    const [target, expected] = startingLocale === 'locale: en-FR' ? ['de-DE', 'en-DE'] : ['fr-FR', 'en-FR'];
    await context.setLocale(target);
    await context.closeApp();
    await openScenario(context, 'Control Inventory');
    await screen.getByTestId('tab-device').tap();
    await expect(locale).toHaveText(`locale: ${expected}`);
  });

  // e2e restores the device's locale when the attempt above ends, so this
  // attempt, a later one, starts on the restored device when it runs on the
  // same worker, where `startingLocale` is set. On another worker, or run
  // alone (`--grep`), there is no starting locale to compare with and it only
  // checks that neither locale the test above sets is left behind.
  test('the next test returns to the locale the device started in', { platforms: ['ios'] }, async ({ screen }) => {
    const locale = screen.getByTestId('locale');
    await screen.getByTestId('tab-device').tap();
    if (startingLocale === undefined) {
      await expect(locale).not.toHaveText(/^locale: en-(FR|DE)$/);
    } else {
      await expect(locale).toHaveText(startingLocale);
    }
  });

  test('home leaves the app, openApp brings it back where it was', async ({ context, screen }) => {
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await context.home();
    await context.openApp(APP_ID);
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await expect(screen.getByTestId('inventory-header')).toBeVisible();
  });

  // agent-device 0.21.15's iOS appstate answers from the session (source:
  // session, surface: app) and refuses a device selector without one, so on
  // iOS home() leaves foregroundApp() naming the pinned app; Android reads
  // the device's foreground activity.
  test('foregroundApp sees the home screen after home()', { platforms: ['android'] }, async ({ context }) => {
    await context.home();
    expect((await context.foregroundApp()).bundleId).not.toBe(APP_ID);
  });

  // The close names the app, so agent-device terminates it before ending the
  // session; a bare close would leave it running and openApp would resume it here.
  test('closeApp then openApp relaunches on the home list', async ({ context, screen }) => {
    await context.closeApp();
    await context.openApp(APP_ID);
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await expect(screen.getByTestId('Login Form')).toBeVisible();
    await expect(screen.getByTestId('inventory-header')).toBeHidden();
  });

  // closeApp ends agent-device's session, so what follows reaches this
  // worker's device only by naming it. CI boots two iOS simulators, where a
  // command that named none failed with "2 devices match this request equally".
  test('closeApp leaves the next commands on the same device', async ({ app, context, platform, screen }) => {
    await context.closeApp();
    if (platform === 'ios') await context.clearKeychain();
    await app.clearState();
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await expect(screen.getByTestId('Login Form')).toBeVisible();
  });

  // The reference promises APP_NOT_OPEN for a lost session.
  test('foregroundApp after closeApp reports the closed session as APP_NOT_OPEN', async ({ context }) => {
    await context.closeApp();
    const lost = await context.foregroundApp().then(
      () => undefined,
      (error: unknown) => error as { code?: string },
    );
    expect(lost?.code).toBe('APP_NOT_OPEN');
  });

  // The app routes `e2e-benchmark://<scenario-slug>` to that scenario
  // (`linking` in src/App.tsx), so the link lands on Login Form's own fields
  // and Control Inventory is no longer on screen. The iOS simulator can stop
  // a custom-scheme link at an "Open in “e2e Benchmark”?" prompt (it did on
  // a freshly booted one, not on the runs after), so the prompt is answered
  // only while it shows.
  test('openLink opens the scenario a deep link names', async ({ context, screen }) => {
    await context.openLink('e2e-benchmark://login-form');
    const prompt = screen.getByRole('button', 'Open');
    const email = screen.getByTestId('email-input');
    await expect
      .poll(async () => {
        if (await prompt.isVisible()) await prompt.tap();
        return email.isVisible();
      }, { timeout: 10_000 })
      .toBe(true);
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await expect(screen.getByTestId('inventory-header')).toBeHidden();
  });

  // A normal launch passes no arguments, so the line stays off the screen
  // on both platforms (Android has no user defaults for the app to read).
  test('Control Inventory shows no launch arguments on a normal launch', async ({ screen }) => {
    await expect(screen.getByTestId('inventory-header')).toBeVisible();
    await expect(screen.getByTestId('launch-arguments')).toBeHidden();
  });

  // Named launch arguments reach an iOS app as `-name value` user defaults,
  // in the encoding the mobile reference's table documents: a string the
  // plist parser would misread (one that reads as an array, such as
  // `(draft)`, or a leading `-` that reads as the next flag) gets quotes,
  // `true` becomes YES, and a list becomes a plist array, with quotes on an
  // item that holds a space. Control Inventory prints the user defaults it
  // reads.
  test('openApp hands named launch arguments to the app as user defaults', { platforms: ['ios'] }, async ({ context }) => {
    await openScenario(context, 'Control Inventory', () =>
      context.openApp(APP_ID, {
        relaunch: true,
        launchArguments: { e2eQuoted: '(draft)', e2eFlag: true, e2eCount: -1, e2eList: ['fr', 'a b'] },
      }),
    );
    await expect(context.screen.getByTestId('launch-arguments')).toHaveText(
      'e2eQuoted="(draft)" e2eFlag="YES" e2eCount="-1" e2eList=["fr","a b"]',
    );
  });

  test('isAppInstalled finds the app under test and no app that is absent', async ({ context }) => {
    expect(await context.isAppInstalled()).toBe(true);
    expect(await context.isAppInstalled(APP_ID)).toBe(true);
    expect(await context.isAppInstalled(MISSING_ID)).toBe(false);
    expect(await context.uninstallApp(MISSING_ID)).toBe(false);
  });

  // Removing the app under test needs its build to put it back, which only a
  // run that names one has (CI always does); the next test opens it fresh.
  test('uninstallApp removes the app until installApp puts it back', async ({ context, platform, screen }) => {
    test.skip(BUILDS[platform] === undefined, 'no build to reinstall the app from');
    // The reinstall runs whatever fails, so the tests after this one still find the app.
    try {
      expect(await context.uninstallApp()).toBe(true);
      expect(await context.isAppInstalled()).toBe(false);
    } finally {
      await context.installApp();
    }
    expect(await context.isAppInstalled()).toBe(true);
    await context.openApp(APP_ID, { relaunch: true });
    expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
    await expect(screen.getByTestId('Login Form')).toBeVisible();
  });

  test('device.back pops the scenario', async ({ context, screen }) => {
    await context.back();
    await expect(screen.getByTestId('Control Inventory')).toBeVisible();
    await expect(screen.getByTestId('inventory-header')).toBeHidden();
  });

  // The client is bound to this worker's session, so a raw call reads the
  // screen this test is on, on the device the engine booted.
  test('unstable_raw reaches the test session through the raw driver', async ({ context, platform }) => {
    const { client, session, deviceId, deviceName } = context.unstable_raw;
    expect(platform).toBe(context.unstable_raw.platform);
    const own = (await client.sessions.list()).find((entry) => entry.name === session);
    expect(own?.device).toMatchObject({ id: deviceId, name: deviceName });
    const { nodes } = await client.capture.snapshot({});
    expect(nodes.some((node) => node.identifier === 'inventory-header')).toBe(true);
  });

  // The Device section prints what the device tells the app: the network
  // state (expo-network), a position read on demand (expo-location), and the
  // outcome of a biometric prompt (expo-local-authentication).

  // Android only: the engine refuses to take an iOS device offline
  // (UNSUPPORTED_CAPABILITY), since agent-device's iOS network settings only
  // paint the simulator's status bar and the app keeps its connection. The
  // emulator's radios are the ones agent-device switches.
  // setNetwork switches Wi-Fi alone, and the emulator keeps a cellular link,
  // so Wi-Fi off hands the app over to cellular; only airplane mode cuts both.
  // A radio that comes back re-associates and validates before Android makes
  // it the default network again, 5.5 s for Wi-Fi on an idle emulator.
  test('setNetwork and setAirplaneMode change what the app sees', { platforms: ['android'] }, async ({ context, screen }) => {
    const reconnect = { timeout: 30_000 };
    await screen.getByTestId('tab-device').tap();
    const network = screen.getByTestId('network-state');
    const type = screen.getByTestId('network-type');
    await expect(network).toHaveText('network: connected');
    await expect(type).toHaveText('network type: wifi', reconnect);
    try {
      await context.setNetwork('offline');
      await expect(type).toHaveText(/^network type: (cellular|none)$/);
      await context.setNetwork('online');
      await expect(type).toHaveText('network type: wifi', reconnect);
      await context.setAirplaneMode(true);
      await expect(network).toHaveText('network: disconnected');
    } finally {
      await context.setAirplaneMode(false);
      await context.setNetwork('online');
    }
    await expect(type).toHaveText('network type: wifi', reconnect);
  });

  // A read returns the provider's last fix, which lags a new one by a moment,
  // so each read is repeated until the app prints the position that was set.
  // On Android clearLocation switches location services off and the emulator
  // keeps that across runs; setLocation switches them back on first, and the
  // first fix after that takes the emulator's provider a while to produce.
  test('setLocation and clearLocation change what the app reads', async ({ context, screen }) => {
    await screen.getByTestId('tab-device').tap();
    // Granted up front, so the read never waits on the system's permission dialog.
    await context.setPermission('location', 'grant');
    const read = screen.getByTestId('read-location');
    const status = screen.getByTestId('location-status');
    // Switching device location off can make Play services put its "No
    // location access" warning (Find My Device) over the app, now and then;
    // it hides the read button until it is closed.
    const noAccess = screen.getByRole('button', 'Close');
    // A read in flight is left to finish: the poll only looks, and asks for
    // another read once the last one has answered. An assertion inside the
    // poll would hold it for the assertion's own budget instead.
    const readsBack = async (expected: RegExp): Promise<void> => {
      await expect
        .poll(async () => {
          if (await noAccess.isVisible()) await noAccess.tap();
          const text = (await status.allTextContents())[0] ?? '';
          if (text !== 'location: reading' && !expected.test(text)) await read.tap();
          return text;
        }, { timeout: 60_000 })
        .toMatch(expected);
    };
    try {
      await context.setLocation({ latitude: 52.2297, longitude: 21.0122 });
      await readsBack(/^location: 52\.2297, 21\.0122$/);
      await context.setLocation({ latitude: 37.7749, longitude: -122.4194 });
      await readsBack(/^location: 37\.7749, -122\.4194$/);
    } finally {
      await context.clearLocation();
    }
    // Android has no provider left and errors; iOS clears the simulated fix together with the app's authorization.
    await readsBack(/^location: (unavailable|permission denied)/);
  });

  // The emulator's fingerprint answers only once a lock screen and a
  // fingerprint are enrolled by hand, so only the simulator's Face ID runs.
  // The status reads "authenticating" before the system sheet listens, and a
  // match posted to no sheet is dropped, so the match repeats until one lands.
  test('enrollBiometrics and setBiometrics answer a biometric prompt', { platforms: ['ios'] }, async ({ context, screen }) => {
    await screen.getByTestId('tab-device').tap();
    const status = screen.getByTestId('biometrics-status');
    await context.enrollBiometrics('faceid', true);
    try {
      await screen.getByTestId('unlock-biometrics').tap();
      await expect(status).toHaveText('biometrics: authenticating');
      await expect
        .poll(
          async () => {
            await context.setBiometrics('faceid', 'match');
            return status.textContent();
          },
          { timeout: 10_000 },
        )
        .toBe('biometrics: unlocked');
    } finally {
      await context.enrollBiometrics('faceid', false);
    }
  });

  // A volume press brings up Android's volume panel over the app, and the
  // tree reads its sliders. The second press lowers the level again (one step
  // below where it started if it started at the top); no test reads it. The
  // panel hides itself a few seconds later, before the next test taps.
  test('pressButton shows the volume panel on Android', { platforms: ['android'] }, async ({ context, screen }) => {
    const media = screen.getByRole('slider', { name: 'Media' });
    await context.pressButton('volume-up');
    await expect(media).toBeVisible();
    await context.pressButton('volume-down');
    await expect(media).toBeHidden({ timeout: 10_000 });
  });

  // XCUIDevice has no volume press on a simulator, so agent-device refuses
  // before it sends anything.
  test('pressButton is refused on an iOS simulator', { platforms: ['ios'] }, async ({ context }) => {
    const refused = await context.pressButton('volume-up').then(() => undefined, (error: unknown) => error);
    expect(refused).toHaveProperty('code', 'UNSUPPORTED_CAPABILITY');
  });
});
