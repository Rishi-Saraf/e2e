/** Compile-time assertions for the handle `electron()` returns. */
import { createTest, defineConfig, expect, test as baseTest } from 'e2e';
import { electron, test, type Electron, type ElectronContextMembers, type ElectronScreen } from '../../src/index.ts';

// A literal platform keeps a config-typed `test` narrowing on `platform`: a
// `string` one would widen every target's `platform` to `string`.
void (electron().platform satisfies 'electron' | undefined);

test('a window the app opens on its own is a screen, waited for by title or URL', async ({ context }) => {
  const updates = await context.waitForScreen({ title: 'Updates', url: /updates\.html$/ });
  void (updates satisfies ElectronScreen);
  void (updates.reload() satisfies Promise<void>);
  void (updates.isActive() satisfies Promise<boolean>);
  void ((await context.screens())[0] satisfies ElectronScreen | undefined);
});

test('what the app does is flat on context', async ({ context }) => {
  void (context satisfies ElectronContextMembers);
  // @ts-expect-error deprecated on arrival: `context.screens()` replaces it, so only the deprecated `electron` has it
  void context.windows();
  // @ts-expect-error a CSS locator queries one window: `screen.locator()`
  void context.locator('#id');
  void (context.userDataDir satisfies string);
  void (context.launch({ launchArguments: ['--lang=de'] }) satisfies Promise<void>);
  void (context.platform satisfies 'electron');
  void (context.metadata.version satisfies string | undefined);
  await expect(context).toHaveTitle('Home');
  // @ts-expect-error the members are flat: there is no `context.electron`
  void context.electron;
});

test('the electron fixture keeps the same members, deprecated', async ({ electron: alias, context }) => {
  void (alias satisfies Electron);
  void (alias.launch === context.launch);
  await expect(alias).toHaveURL(/index/);
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const electronConfig = { targets: [{ engine: electron() }] } as const;
const electronConfigTest = baseTest.extend<{}, {}, typeof electronConfig>();
electronConfigTest('reads the electron context', async ({ context }) => { await context.screens(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
electronConfigTest.beforeAll(({ context }) => void context);

// createTest preserves the electron context type on context.create().
const createdElectronTest = createTest(defineConfig({ targets: [{ engine: electron() }] }));
createdElectronTest('preserves electron context on create()', async ({ context }) => {
  const second = await context.create({ name: 'second' });
  await second.waitForScreen({ title: 'Updates' });
  await second.launch({ launchArguments: ['--lang=de'] });
  await second.close();
});
