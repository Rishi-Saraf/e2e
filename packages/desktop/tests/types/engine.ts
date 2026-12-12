/** Compile-time assertions for the handle `desktop()` returns. */
import { launch, type WindowScreen } from '@e2e-dev/core';
import { createTest, defineConfig, test as e2eTest, type E2EConfig } from 'e2e';
import { desktop, test, type Desktop, type DesktopFixtures } from '../../src/index.ts';

void (desktop().platform satisfies 'macos' | 'windows' | undefined);

declare const fixtures: DesktopFixtures;
void (fixtures.context.screens() satisfies Promise<readonly WindowScreen[]>);
void (fixtures.context.waitForScreen({ title: 'Settings' }) satisfies Promise<WindowScreen>);
void (fixtures.context.closeApp() satisfies Promise<void>);
void (fixtures.context.platform satisfies 'macos' | 'windows');
void (fixtures.context.metadata.driverVersion satisfies string);
// @ts-expect-error the members are flat: there is no `context.desktop`
void fixtures.context.desktop;
// @ts-expect-error deprecated on arrival: `context.screens()` replaces it, so only the deprecated `desktop` has it
void fixtures.context.windows();
// @ts-expect-error the platform is `context.platform`, not metadata
void fixtures.context.metadata.platform;
// @ts-expect-error a desktop worker serves one context at a time, so its context has no create().
void fixtures.context.create({ name: 'second' });
// The desktop is a fixture too, deprecated: its members are on `context`.
void (fixtures.desktop satisfies Desktop);
test('the desktop fixture keeps the same members, deprecated', async ({ desktop: alias, context }) => {
  void (alias satisfies Desktop);
  void (alias.closeApp === context.closeApp);
});
test('a desktop context has no create()', async ({ context }) => {
  await context.keyboard.press('Enter');
  await context.close();
  // @ts-expect-error the context a test gets is the engine's.
  await context.create({ name: 'second' });
});
// launch() and a config's test.extend read the windows off the engine's type.
const launched = await launch(desktop());
void ((await launched.screens()) satisfies readonly WindowScreen[]);
void ((await launched.waitForScreen({ title: 'Settings' })) satisfies WindowScreen);
void (launched.screen satisfies WindowScreen);
// @ts-expect-error the app opens its windows: a desktop context opens none of its own
void launched.newScreen();
const config = { targets: [{ engine: desktop(), app: { bundleId: 'com.apple.TextEdit' } }] } satisfies E2EConfig;
e2eTest.extend<{}, {}, typeof config>()('reads the windows', async ({ context, screen }) => {
  void ((await context.screens()) satisfies readonly WindowScreen[]);
  void (screen satisfies WindowScreen);
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
// @ts-expect-error context is a test fixture: a suite hook does not get it
e2eTest.extend<{}, {}, typeof config>().beforeAll(({ context }) => void context);

// createTest keeps desktop's context without create().
const createdDesktopTest = createTest(defineConfig({ targets: [{ engine: desktop(), app: { bundleId: 'com.apple.TextEdit' } }] }));
createdDesktopTest('omits create() on desktop context', async ({ context }) => {
  await context.closeApp();
  // @ts-expect-error a desktop worker serves one context at a time, so its context has no create().
  await context.create({ name: 'second' });
});
