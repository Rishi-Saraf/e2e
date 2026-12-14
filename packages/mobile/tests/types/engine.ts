/** Compile-time assertions for the handle `mobile()` returns: named by this package, accepted wherever an engine handle is. */
import { launch, type Context } from '@e2e-dev/core';
import type { EngineHandle, EngineSessionHandle, ViewportSize as CoreViewportSize } from '@e2e-dev/core/engine';
import { createTest, defineConfig, test as baseTest, type Context as TestContext } from 'e2e';
import type { Locator } from '@e2e-dev/core';
import { mobile, test, type Device, type MobileContextMembers, type MobileEngine, type MobileFixtures, type ViewportSize } from '../../src/index.ts';
import type {
  Device as EntryDevice,
  MobileExtension,
  MobileEngine as EntryMobileEngine,
  MobileHandle,
  MobileWorkerData,
  RemoteKey,
  ViewportSize as EntryViewportSize,
} from '../../src/engine-entry.ts';

void (mobile({ platform: 'ios' }) satisfies MobileEngine);
void (mobile({ platform: 'ios' }) satisfies EngineHandle<MobileWorkerData, string, MobileExtension>);
// Accepted wherever any engine handle is, as `launch()` and a target's `engine` take one.
void (mobile({ platform: 'ios' }) satisfies EngineHandle<MobileWorkerData>);
declare const handle: EngineHandle<MobileWorkerData, string, MobileExtension>;
void (handle satisfies MobileEngine);
void (handle satisfies EntryMobileEngine);
// What a worker opens is a session handle whose `extend` adds the device's members to `context`, flat.
declare const opened: MobileHandle;
void (opened satisfies EngineSessionHandle<MobileExtension>);
void (mobile({ platform: 'ios' }).platform satisfies 'ios' | undefined);
// @ts-expect-error an iOS handle isn't an Android one
void (mobile({ platform: 'ios' }).platform satisfies 'android' | undefined);

declare const device: Device;
declare const entryDevice: EntryDevice;
declare const fixtures: MobileFixtures;
void (device.viewport() satisfies Promise<ViewportSize>);
void (entryDevice.viewport() satisfies Promise<ViewportSize>);
void (fixtures.context.viewport() satisfies Promise<ViewportSize>);
void (fixtures.context.metadata.deviceId satisfies string);
void (fixtures.context.platform satisfies 'ios' | 'android');
void (fixtures.context satisfies TestContext);
void (fixtures.context.storage.clear() satisfies Promise<void>);
const ios = mobile({ platform: 'ios' });
const phone = await launch(ios, { name: 'first' });
void (phone satisfies Context<MobileEngine<'ios'>>);
void (phone satisfies Context);
const sibling = await launch(ios, { name: 'second', storage: await phone.storage.get() });
void (sibling.platform satisfies 'ios');
void (sibling.screen.keyboard.dismiss() satisfies Promise<void>);
void (sibling.viewport() satisfies Promise<ViewportSize>);
// @ts-expect-error the mobile engine has one screen
void sibling.screens();
// @ts-expect-error launched contexts have no test name
void sibling.name;
// The deprecated `device` fixture has the same members.
void (fixtures.device.viewport() satisfies Promise<ViewportSize>);

type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
void (true satisfies Exact<ReturnType<Device['viewport']>, Promise<ViewportSize>>);
void (true satisfies Exact<ViewportSize, CoreViewportSize>);
void (true satisfies Exact<EntryViewportSize, ViewportSize>);
declare const viewport: Awaited<ReturnType<Device['viewport']>>;
void (viewport.width satisfies number);
void (viewport.height satisfies number);
// @ts-expect-error viewport is a read with no options or dimensions to set.
device.viewport({ width: 390, height: 844 });
// @ts-expect-error viewport dimensions are readonly.
viewport.width = 400;
// @ts-expect-error viewport dimensions are readonly.
viewport.height = 800;

void (device.keyboard.type('jane@example.com') satisfies Promise<void>);
void (device.keyboard.press('Backspace') satisfies Promise<void>);
declare const secret: import('@e2e-dev/core/engine').Secret;
// @ts-expect-error keyboard.type takes plain text; a Secret goes through locator.fill.
void device.keyboard.type(secret);
// @ts-expect-error keyboard.press takes a key name, not an Android key code.
void device.keyboard.press(67);
// @ts-expect-error keyboard is a fixed pair of methods, not reassignable.
device.keyboard = entryDevice.keyboard;

void device.pressRemote('menu');
// @ts-expect-error pressRemote takes the lowercase remote keys, not the keyboard's capitalised names
void device.pressRemote('Menu');
void device.pressButton('volume-up');
// @ts-expect-error pressButton takes the closed list of phone buttons; mute and the media keys are not on it
void device.pressButton('mute');
void ('play-pause' satisfies RemoteKey);

void (true satisfies Exact<Device['lock'], () => Promise<void>>);
void (true satisfies Exact<Device['unlock'], () => Promise<void>>);
void (true satisfies Exact<EntryDevice['lock'], () => Promise<void>>);
void (true satisfies Exact<EntryDevice['unlock'], () => Promise<void>>);
void (true satisfies Exact<MobileFixtures['context']['lock'], () => Promise<void>>);
// @ts-expect-error lock takes no duration, unlike Appium's lock(seconds): wait between lock() and unlock().
void device.lock(5);

void (fixtures.context.screen satisfies MobileFixtures['screen']);
// A second context drives another free device of the target's pool.
void (fixtures.launch({ name: 'second' }) satisfies Promise<MobileFixtures['context']>);
test('a mobile context drives its device through its own members', async ({ context, screen, device: deprecated, launch: launchClient }) => {
  void (context satisfies MobileContextMembers);
  void (deprecated satisfies Device);
  void (screen satisfies MobileFixtures['screen']);
  void (screen.locator('id=ABOUT') satisfies Locator);
  void (screen.keyboard.isShown() satisfies Promise<boolean>);
  await screen.keyboard.dismiss();
  // @ts-expect-error the keyboard and agent-device selectors moved onto screen
  void context.keyboard;
  // @ts-expect-error screen.keyboard.isShown() replaces it
  void context.isKeyboardShown();
  // @ts-expect-error screen.locator() replaces it
  void context.locator('id=ABOUT');
  void deprecated.locator('id=ABOUT');
  await context.setLocale('pl-PL');
  const second = await launchClient({ name: 'second' });
  void (second satisfies MobileContextMembers);
  void (second.platform satisfies 'ios' | 'android');
  await second.app.install();
  await second.close();
});

// Inferred from a config, `context` stays a test fixture: the device outlives a test, the context does not.
const mobileConfig = { targets: [{ engine: mobile({ platform: 'ios' }) }] } as const;
const configTest = baseTest.extend<{}, {}, typeof mobileConfig>();
configTest('reads the mobile context', async ({ context }) => { void (context.screen satisfies MobileFixtures['screen']); });
configTest.beforeAll(async ({ platform }) => { void platform; });
// @ts-expect-error the deprecated device alias is a test fixture too: a suite hook does not get it
configTest.beforeAll(async ({ device: workerDevice }) => { await workerDevice.lock(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
configTest.beforeAll(async ({ context }) => { void context.name; });

// createTest preserves the mobile context type on launch().
const createdMobileTest = createTest(defineConfig({ targets: [{ engine: mobile({ platform: 'ios' }) }] }));
createdMobileTest('preserves mobile context on launch()', async ({ launch: launchClient }) => {
  const second = await launchClient({ name: 'second' });
  await second.setLocale('pl-PL');
  await second.app.install();
  await second.close();
});

// The app's lifecycle and builds are `app`'s, links and history are the screen's; the device keeps the old names as deprecated.
configTest('opens, links, and closes', async ({ app, context, screen }) => {
  await app.open();
  await app.open({ restart: true, launchArguments: ['-flag'], permissions: { camera: 'grant' }, timeout: 60_000 });
  await context.app.install('./build/App.app', { reinstall: true });
  void ((await app.isInstalled('dev.example')) satisfies boolean);
  void ((await app.uninstall()) satisfies boolean);
  // @ts-expect-error only the deprecated device fixture has openApp
  await context.openApp('com.apple.Preferences');
  await screen.navigate('myapp://orders/42', { app: 'dev.example', timeout: 10_000 });
  await screen.back({ timeout: 5_000 });
  await app.close();
  await app.open({ app: 'Settings', restart: true, permissions: 'all' });
  // @ts-expect-error An app id is a string.
  void app.open({ app: 42 });
  // @ts-expect-error context.deliverLink() is screen.navigate() now
  void context.deliverLink('myapp://orders/42');
  // @ts-expect-error context.closeApp() is app.close() now
  void context.closeApp();
  // @ts-expect-error context.installApp() is app.install() now
  void context.installApp();
  // @ts-expect-error context.back() is screen.back() now
  void context.back();
  // @ts-expect-error the context stays open across app closes: there is no context.restart()
  void context.restart();
});
