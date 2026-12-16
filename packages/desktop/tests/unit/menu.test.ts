import {
  Deadline,
  EngineError,
  type EngineCall,
  type EngineRuntime,
  type EngineStepFactory,
  type EngineStepOptions,
  type Screen,
} from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import type { RawMenuItem, RawMenuLevelItem } from '../../src/driver.ts';
import { defineDesktop } from '../../src/engine.ts';
import type { DesktopExtension } from '../../src/fixtures.ts';
import { menuItems, pressMenuPath } from '../../src/menu.ts';
import { resolveOptions, type DesktopPlatform } from '../../src/options.ts';
import { fakeDriver, failure, killSpawned, slowly, standIn, type Answer, type FakeDriver, type Scenario, type Scripted } from '../helpers/fake-driver.ts';
import { gone } from '../helpers/surface.ts';

const BAR: readonly RawMenuItem[] = [
  {
    title: 'Calculator',
    enabled: true,
    checked: false,
    submenu: [
      { title: 'About Calculator', enabled: true, checked: false },
      { title: 'Quit Calculator', enabled: true, checked: false, shortcut: 'Meta+Q' },
    ],
  },
  {
    title: 'File',
    enabled: true,
    checked: false,
    submenu: [
      { title: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      {
        title: 'Open Recent',
        enabled: true,
        checked: false,
        submenu: [
          { title: 'notes.txt', enabled: true, checked: false },
          { title: 'Archived', enabled: true, checked: false, submenu: [{ title: '2025.txt', enabled: true, checked: false }] },
        ],
      },
      { title: 'Save', enabled: false, checked: false, shortcut: 'Meta+S' },
      { title: 'Autosave', enabled: true, checked: true },
    ],
  },
  {
    title: 'View',
    enabled: true,
    checked: false,
    submenu: [
      { title: 'Basic', enabled: true, checked: true, shortcut: 'Meta+1' },
      { title: 'Scientific', enabled: true, checked: false, shortcut: 'Meta+2' },
      { title: 'Show RPN Mode', enabled: true, checked: false, shortcut: 'Shift+Meta+D' },
    ],
  },
];

const runtimes: EngineRuntime<DesktopExtension>[] = [];

afterEach(async () => {
  const signal = new AbortController().signal;
  for (const runtime of runtimes.splice(0)) await runtime.dispose({ signal }).catch(() => undefined);
  killSpawned();
});

/** The items of the menu `labels` open in `bar`, as `driver.menuLevel` reads one level, or undefined when no such menu. */
function levelOf(bar: readonly RawMenuItem[], labels: readonly string[]): RawMenuLevelItem[] | undefined {
  let level: readonly RawMenuItem[] | undefined = bar;
  for (const label of labels) level = level?.find((item) => item.title === label)?.submenu;
  return level?.map((item) => ({ title: item.title, enabled: item.enabled, hasSubmenu: item.submenu !== undefined }));
}

/** A scripted `menuLevel` handler that serves a sequence of menu trees, advancing each time the menu bar root is read. */
function menuLevels(reads: readonly (readonly RawMenuItem[])[]): Scripted {
  let poll = 0;
  return (_fake, args) => {
    const { path } = args[0] as { readonly path: readonly string[] };
    if (path.length === 0) poll += 1;
    const tree = reads[Math.min(Math.max(poll - 1, 0), reads.length - 1)] ?? [];
    const level = levelOf(tree, path);
    if (level === undefined) return failure('ELEMENT_NOT_FOUND', 'not_delivered', `no menu at ${path.join(' > ')}`);
    return { ok: true, data: level };
  };
}

/** Step factory that resolves custom `timeout` options and passes a real `EngineCall` to the engine step. */
function makeSteps(defaultTimeoutMs = 2_000, signal: AbortSignal = new AbortController().signal, origin: EngineCall['origin'] = 'test') {
  const recorded: { readonly name: string; readonly label: string; readonly timeoutMs: number }[] = [];
  const step: EngineStepFactory = <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      const budget = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      const timeoutMs = typeof budget === 'number' ? budget : defaultTimeoutMs;
      const label = options.label?.(...args) ?? '';
      recorded.push({ name: options.name, label, timeoutMs });
      return await run({ signal, timeoutMs, origin }, ...args);
    };
  return { step, recorded };
}

/** Starts a desktop runtime on a fake driver and opens a handle (and optionally the app). */
async function openDesktop({
  scenario = {},
  platform = 'macos',
  openApp = true,
  timeoutMs = 2_000,
  signal = new AbortController().signal,
  origin = 'test',
  settle = false,
  attach = false,
}: {
  readonly scenario?: Scenario;
  readonly platform?: DesktopPlatform;
  readonly openApp?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly origin?: EngineCall['origin'];
  readonly settle?: number | false;
  readonly attach?: boolean;
} = {}) {
  const fake: FakeDriver = fakeDriver(scenario);
  const engine = defineDesktop(resolveOptions({ settle, attach }), platform, () => fake);
  const runtime = await engine.start!({
    app: { declared: { bundleId: 'com.apple.calculator' } },
    projectRoot: process.cwd(),
    headed: false,
    signal: new AbortController().signal,
    onEvent: () => undefined,
  });
  runtimes.push(runtime);
  const handle = await runtime.launch({ signal: new AbortController().signal });
  if (openApp) await handle.openApp!(undefined, { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' });
  const { step, recorded } = makeSteps(timeoutMs, signal, origin);
  const extension = handle.extend!(step, {} as Screen);
  return { fake, runtime, handle, extension, menu: extension.app.menu, recorded };
}

describe('menuItems', () => {
  it('maps labels, enabled, checked, nested submenus, and filters unpressable shortcuts', () => {
    const items = menuItems(BAR);
    // Quit Calculator's Meta+Q is refused by `toCombo`, so shortcut is omitted.
    expect(items[0]).toEqual({
      label: 'Calculator',
      enabled: true,
      checked: false,
      submenu: [
        { label: 'About Calculator', enabled: true, checked: false },
        { label: 'Quit Calculator', enabled: true, checked: false },
      ],
    });
    expect(items[1]?.submenu).toEqual([
      { label: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      {
        label: 'Open Recent',
        enabled: true,
        checked: false,
        submenu: [
          { label: 'notes.txt', enabled: true, checked: false },
          { label: 'Archived', enabled: true, checked: false, submenu: [{ label: '2025.txt', enabled: true, checked: false }] },
        ],
      },
      { label: 'Save', enabled: false, checked: false, shortcut: 'Meta+S' },
      { label: 'Autosave', enabled: true, checked: true },
    ]);
    expect(items[2]?.submenu?.[2]).toEqual({ label: 'Show RPN Mode', enabled: true, checked: false, shortcut: 'Shift+Meta+D' });
  });

  it('omits shortcuts with refused macOS chords or invalid grammar', () => {
    const raw: readonly RawMenuItem[] = [
      { title: 'Force Quit', enabled: true, checked: false, shortcut: 'Alt+Meta+Escape' },
      { title: 'Empty Trash', enabled: true, checked: false, shortcut: 'Shift+Meta+Backspace' },
      { title: 'Broken', enabled: true, checked: false, shortcut: 'Meta++' },
      { title: 'Valid', enabled: true, checked: false, shortcut: 'Control+Alt+Meta+K' },
    ];
    expect(menuItems(raw)).toEqual([
      { label: 'Force Quit', enabled: true, checked: false },
      { label: 'Empty Trash', enabled: true, checked: false },
      { label: 'Broken', enabled: true, checked: false },
      { label: 'Valid', enabled: true, checked: false, shortcut: 'Control+Alt+Meta+K' },
    ]);
  });
});

describe('app.menu.items()', () => {
  it('reads the menu bar through the native driver for the launched process', async () => {
    const { fake, menu, recorded } = await openDesktop({ scenario: { menuBar: [{ ok: true, data: BAR }] } });
    const items = await menu.items();
    expect(items.map((item) => item.label)).toEqual(['Calculator', 'File', 'View']);
    expect(items[2]?.submenu?.find((item) => item.label === 'Scientific')).toEqual({
      label: 'Scientific',
      enabled: true,
      checked: false,
      shortcut: 'Meta+2',
    });
    expect(fake.of('menuBar')).toHaveLength(1);
    expect(fake.of('menuBar')[0]?.args[0]).toBe(fake.pid);
    expect(recorded).toEqual([{ name: 'app.menu.items', label: '', timeoutMs: 2_000 }]);
  });

  it('fails with UNSUPPORTED_CAPABILITY on Windows without calling the driver', async () => {
    const { fake, extension, menu } = await openDesktop({ platform: 'windows', openApp: false });
    expect(Object.keys(extension.app)).not.toContain('menu');
    await expect(menu.items()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('macOS only'),
    });
    expect(fake.of('menuBar')).toHaveLength(0);
  });

  it('fails with INVALID_STATE before app.open() and after the app quits', async () => {
    const unopened = await openDesktop({ openApp: false });
    await expect(unopened.menu.items()).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('app.open()') });

    const { fake, menu } = await openDesktop({ scenario: { menuBar: [{ ok: true, data: BAR }] } });
    process.kill(fake.pid, 'SIGKILL');
    expect(await gone(fake.pid)).toBe(true);
    await expect(menu.items()).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('quit') });
  });

  it('fails with ENGINE_FAILURE when the screen is locked', async () => {
    const { fake, menu } = await openDesktop({ scenario: { menuBar: [{ ok: true, data: BAR }] } });
    fake.locked = true;
    await expect(menu.items()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('locked') });
    expect(fake.of('menuBar')).toHaveLength(0);
  });

  it('reports an app with no menu bar or a rebuilt menu as NOT_ACTIONABLE, not NODE_STALE', async () => {
    const missing = await openDesktop({
      scenario: { menuBar: [failure('ELEMENT_NOT_FOUND', 'not_delivered', 'the app has no menu bar')] },
    });
    await expect(missing.menu.items()).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: 'app.menu.items: the app has no menu bar',
    });

    const rebuilt = await openDesktop({
      scenario: { menuBar: [failure('STALE_REF', 'not_delivered', 'read a menu item: the element no longer exists')] },
    });
    await expect(rebuilt.menu.items()).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: 'app.menu.items: read a menu item: the element no longer exists',
    });
  });

  it('translates PERM_DENIED to ENGINE_FAILURE and read TIMEOUT to OPERATION_TIMEOUT', async () => {
    const denied = await openDesktop({
      scenario: { menuBar: [failure('PERM_DENIED', 'not_delivered', 'accessibility denied')] },
    });
    await expect(denied.menu.items()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Accessibility') });

    const timedOut = await openDesktop({
      scenario: { menuBar: [failure('TIMEOUT', 'not_delivered', 'read the menu bar timed out')] },
    });
    await expect(timedOut.menu.items()).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('rejects with INVALID_STATE if app.close() completes while menuBar is in flight', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handle, menu } = await openDesktop({
      scenario: { menuBar: [{ ok: true, data: BAR, until: held }] },
    });
    const pending = menu.items();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.closeApp!({ signal: new AbortController().signal, timeoutMs: 2_000, origin: 'test' });
    release();
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('app.menu.click()', () => {
  it('clicks an item by exact path and nested submenu levels, reading only levels along the path', async () => {
    const { fake, menu, recorded } = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [{ ok: true, data: {} }] },
    });

    await menu.click(['View', 'Scientific']);
    expect(fake.of('menuLevel').map((call) => (call.args[0] as { path: string[] }).path)).toEqual([[], ['View']]);
    expect(fake.of('menuClick')[0]?.args[0]).toMatchObject({
      pid: fake.pid,
      path: ['View', 'Scientific'],
      titles: [
        ['Calculator', 'File', 'View'],
        ['Basic', 'Scientific', 'Show RPN Mode'],
      ],
      inputId: expect.any(Number),
    });
    expect(recorded[0]).toEqual({ name: 'app.menu.click', label: 'View > Scientific', timeoutMs: 2_000 });

    // 4-level deeply nested submenu path.
    await menu.click(['File', 'Open Recent', 'Archived', '2025.txt'], { timeout: 1_500 });
    expect(fake.of('menuClick')[1]?.args[0]).toMatchObject({
      pid: fake.pid,
      path: ['File', 'Open Recent', 'Archived', '2025.txt'],
      titles: [
        ['Calculator', 'File', 'View'],
        ['Open…', 'Open Recent', 'Save', 'Autosave'],
        ['notes.txt', 'Archived'],
        ['2025.txt'],
      ],
    });
    expect(recorded[1]).toEqual({ name: 'app.menu.click', label: 'File > Open Recent > Archived > 2025.txt', timeoutMs: 1_500 });
  });

  it('matches RegExp levels including global and sticky flags without carrying lastIndex', async () => {
    const onlyFile = BAR.filter((item) => item.title === 'File');
    const { fake, menu } = await openDesktop({
      scenario: { menuLevel: [menuLevels([onlyFile])], menuClick: [{ ok: true, data: {} }] },
    });

    const global = /File/g;
    await menu.click([global, /^Auto/]);
    await menu.click([global, /Auto/y]);
    expect(fake.of('menuClick').map((call) => (call.args[0] as { path: string[] }).path)).toEqual([
      ['File', 'Autosave'],
      ['File', 'Autosave'],
    ]);

    // A sticky RegExp does not match mid-label.
    const sticky = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])] },
      timeoutMs: 180,
    });
    await expect(sticky.menu.click(['File', /ave/y])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: the menu has no item "File" > "/ave/y"',
    });
  });

  it('fails cleanly with a clear error message on disabled items', async () => {
    const { fake, menu } = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])] },
      timeoutMs: 200,
    });
    await expect(menu.click(['File', 'Save'])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: 'app.menu.click: "File" > "Save" is disabled',
    });
    // Nothing was sent to menuClick while the item remained disabled.
    expect(fake.of('menuClick')).toHaveLength(0);
  });

  it('fails cleanly on missing items, submenu leaves, and non-submenu intermediates', async () => {
    const missing = await openDesktop({ scenario: { menuLevel: [menuLevels([BAR])] }, timeoutMs: 180 });
    await expect(missing.menu.click(['File', 'Export'])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: the menu has no item "File" > "Export"',
    });

    const submenuLeaf = await openDesktop({ scenario: { menuLevel: [menuLevels([BAR])] }, timeoutMs: 180 });
    await expect(submenuLeaf.menu.click(['File', 'Open Recent'])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: "File" > "Open Recent" opens a submenu: name an item in it',
    });

    const nonSubmenuParent = await openDesktop({ scenario: { menuLevel: [menuLevels([BAR])] }, timeoutMs: 180 });
    await expect(nonSubmenuParent.menu.click(['File', 'Autosave', 'More'])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: "File" > "Autosave" opens no submenu',
    });
  });

  it('fails immediately with INVALID_ARGUMENT when a level matches more than one item', async () => {
    const { fake, menu } = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])] },
      timeoutMs: 2_000,
    });
    await expect(menu.click(['File', /^Open/])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.menu.click: "File" > "/^Open/" matches 2 items ("Open…", "Open Recent"): name one exactly',
    });
    expect(fake.of('menuClick')).toHaveLength(0);
  });

  it('validates path and options before touching the platform or driver', async () => {
    const { fake, menu } = await openDesktop({ platform: 'windows', openApp: false });
    // Sparse array with a hole (`every` skips holes, `Array.from` does not).
    // oxlint-disable-next-line no-sparse-arrays
    const sparse = ['File', ,] as unknown as readonly string[];
    const nullProto = Object.create(null) as unknown as string;
    for (const invalid of [[], 'File' as unknown as readonly string[], sparse, ['File', 42 as unknown as string], ['File', nullProto]]) {
      await expect(menu.click(invalid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(menu.click(['File', 'Save'], { bogus: true } as unknown as { timeout?: number })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(fake.of('menuLevel')).toHaveLength(0);
    expect(fake.of('menuClick')).toHaveLength(0);
  });

  it('waits until a missing or disabled item becomes enabled, then clicks it', async () => {
    const enabledSave: readonly RawMenuItem[] = BAR.map((item) =>
      item.title !== 'File' || item.submenu === undefined
        ? item
        : { ...item, submenu: item.submenu.map((child) => (child.title === 'Save' ? { ...child, enabled: true } : child)) },
    );
    const { fake, menu } = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR, enabledSave])], menuClick: [{ ok: true, data: {} }] },
    });
    await menu.click(['File', 'Save']);
    expect(fake.of('menuClick')).toHaveLength(1);
    expect(fake.of('menuClick')[0]?.args[0]).toMatchObject({ path: ['File', 'Save'] });
  });

  it('retries when the driver refuses unsent because the menu changed, and stops on delivered_unverified', async () => {
    const changed = failure('ACTION_FAILED', 'not_delivered', '"File" changed since it was read');
    const retried = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [changed, { ok: true, data: {} }] },
    });
    await retried.menu.click(['File', 'Autosave']);
    expect(retried.fake.of('menuClick')).toHaveLength(2);

    const uncertain = failure('ACTION_FAILED', 'delivered_unverified', 'AXPress returned an unclear error');
    const stopped = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [uncertain] },
    });
    await expect(stopped.menu.click(['File', 'Autosave'])).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
    });
    expect(stopped.fake.of('menuClick')).toHaveLength(1);
  });

  it('cancels the in-flight click inputId when aborted', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const { fake, menu } = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [{ ok: true, data: {}, until: held }] },
      signal: controller.signal,
    });
    const pending = menu.click(['File', 'Autosave']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    const sent = fake.of('menuClick')[0]?.args[0] as { inputId: number } | undefined;
    expect(sent?.inputId).toBeTypeOf('number');
    expect(fake.of('cancelInput').map((call) => call.args[0])).toContain(sent?.inputId);
    release();
  });

  it('fails with UNSUPPORTED_CAPABILITY on Windows, INVALID_STATE before open, and ENGINE_FAILURE when locked', async () => {
    const win = await openDesktop({ platform: 'windows', openApp: false });
    await expect(win.menu.click(['File', 'Save'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const unopened = await openDesktop({ openApp: false });
    await expect(unopened.menu.click(['File', 'Save'])).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const locked = await openDesktop({ scenario: { menuLevel: [menuLevels([BAR])] } });
    locked.fake.locked = true;
    await expect(locked.menu.click(['File', 'Autosave'])).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('locked') });
  });

  it('preserves the last disabled reason when the final read hits OPERATION_TIMEOUT at the deadline', async () => {
    let reads = 0;
    const err = await pressMenuPath({
      deadline: new Deadline(120),
      signal: new AbortController().signal,
      path: ['File', 'Save'],
      readLevel: async (labels) => {
        reads += 1;
        if (reads <= 2) return levelOf(BAR, labels) ?? [];
        await new Promise((resolve) => setTimeout(resolve, 150));
        throw new EngineError('OPERATION_TIMEOUT', 'read timed out', { retryable: false });
      },
      click: async () => undefined,
    }).then(() => undefined, (cause: unknown) => cause as { code?: string; message?: string });
    expect(err).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: "File" > "Save" is disabled',
    });
  });

  it('does not double-prefix app.menu.click when driver refuses unsent until timeout', async () => {
    const { menu } = await openDesktop({
      scenario: {
        menuLevel: [menuLevels([BAR])],
        menuClick: [failure('ACTION_FAILED', 'not_delivered', '"File" changed since it was read')],
      },
      timeoutMs: 180,
    });
    await expect(menu.click(['File', 'Autosave'])).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'app.menu.click: "File" changed since it was read',
    });
  });

  it('settles after an agent click and not after a test click', async () => {
    const testRun = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [{ ok: true, data: {} }] },
      origin: 'test',
      settle: 80,
    });
    const testStart = Date.now();
    await testRun.menu.click(['View', 'Scientific']);
    expect(Date.now() - testStart).toBeLessThan(60);

    const agentRun = await openDesktop({
      scenario: { menuLevel: [menuLevels([BAR])], menuClick: [{ ok: true, data: {} }] },
      origin: 'agent',
      settle: 80,
    });
    const agentStart = Date.now();
    await agentRun.menu.click(['View', 'Scientific']);
    expect(Date.now() - agentStart).toBeGreaterThanOrEqual(70);
  });

  it('waits on a slow menu read without spurious failure when within budget', async () => {
    const { fake, menu } = await openDesktop({
      scenario: {
        menuLevel: [slowly(menuLevels([BAR]), 20) as Answer],
        menuClick: [{ ok: true, data: {} }],
      },
      timeoutMs: 2_000,
    });
    await menu.click(['View', 'Scientific']);
    expect(fake.of('menuClick')).toHaveLength(1);
  });

  it('retries STALE_REF on menuLevel and unsent menuClick when a menu rebuilds', async () => {
    const stale = failure('STALE_REF', 'not_delivered', 'read a menu item: the element no longer exists');
    const levelRetry = await openDesktop({
      scenario: {
        menuLevel: [stale, menuLevels([BAR])],
        menuClick: [{ ok: true, data: {} }],
      },
    });
    await levelRetry.menu.click(['File', 'Autosave']);
    expect(levelRetry.fake.of('menuClick')).toHaveLength(1);

    const clickRetry = await openDesktop({
      scenario: {
        menuLevel: [menuLevels([BAR])],
        menuClick: [stale, { ok: true, data: {} }],
      },
    });
    await clickRetry.menu.click(['File', 'Autosave']);
    expect(clickRetry.fake.of('menuClick')).toHaveLength(2);
  });

  it('preserves ACTION_MAY_HAVE_COMMITTED when a click times out after an earlier disabled poll', async () => {
    const enabledSave: readonly RawMenuItem[] = BAR.map((item) =>
      item.title !== 'File' || item.submenu === undefined
        ? item
        : { ...item, submenu: item.submenu.map((child) => (child.title === 'Save' ? { ...child, enabled: true } : child)) },
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const { fake, menu } = await openDesktop({
      scenario: {
        menuLevel: [menuLevels([BAR, enabledSave])],
        menuClick: [
          (_fake) => {
            setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'timed out', { retryable: false })), 20);
            return { ok: true, data: {}, until: held };
          },
        ],
      },
      signal: controller.signal,
      timeoutMs: 2_000,
    });
    await expect(menu.click(['File', 'Save'])).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
    });
    expect(fake.of('menuClick')).toHaveLength(1);
    release();
  });

  it('refuses to dispatch menuClick if the screen locks during the final level read', async () => {
    const read = menuLevels([BAR]);
    const { fake, menu } = await openDesktop({
      scenario: {
        menuLevel: [
          (driver, args) => {
            const answer = typeof read === 'function' ? read(driver, args) : read;
            const { path } = args[0] as { readonly path: readonly string[] };
            if (path.length === 1) driver.locked = true;
            return answer;
          },
        ],
        menuClick: [{ ok: true, data: {} }],
      },
    });
    await expect(menu.click(['File', 'Autosave'])).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('locked'),
    });
    expect(fake.of('menuClick')).toHaveLength(0);
  });

  it('refuses to send a pending click after app.close() or when attach switches to another copy', async () => {
    // 1. app.close() during an in-flight menuLevel read.
    let releaseClose!: () => void;
    const heldClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const closeRead = menuLevels([BAR]);
    const closing = await openDesktop({
      scenario: {
        menuLevel: [
          (driver, args) => {
            const answer = typeof closeRead === 'function' ? closeRead(driver, args) : closeRead;
            const { path } = args[0] as { readonly path: readonly string[] };
            return path.length === 1 ? { ...answer, until: heldClose } : answer;
          },
        ],
        menuClick: [{ ok: true, data: {} }],
      },
    });
    const pendingClose = closing.menu.click(['File', 'Autosave']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await closing.handle.closeApp!({ signal: new AbortController().signal, timeoutMs: 2_000, origin: 'test' });
    releaseClose();
    await expect(pendingClose).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(closing.fake.of('menuClick')).toHaveLength(0);

    // 2. attach: true switches to a second copy via app.open({ restart: true }) during an in-flight read.
    const firstPid = standIn();
    const secondPid = standIn();
    let releaseAttach!: () => void;
    const heldAttach = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const attachRead = menuLevels([BAR]);
    const attached = await openDesktop({
      attach: true,
      scenario: {
        runningCopies: [
          { ok: true, data: [{ pid: firstPid, app: 'Calculator', bundle_id: 'com.apple.calculator', active: true }] },
          { ok: true, data: [{ pid: secondPid, app: 'Calculator', bundle_id: 'com.apple.calculator', active: true }] },
        ],
        listWindows: [{ ok: true, data: [{ id: 'w1', title: 'Calculator', is_focused: true, visible: true, accessible: true }] }],
        menuLevel: [
          (driver, args) => {
            const answer = typeof attachRead === 'function' ? attachRead(driver, args) : attachRead;
            const { path } = args[0] as { readonly path: readonly string[] };
            return path.length === 1 ? { ...answer, until: heldAttach } : answer;
          },
        ],
        menuClick: [{ ok: true, data: {} }],
      },
    });
    const pendingAttach = attached.menu.click(['File', 'Autosave']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await attached.handle.openApp!({ restart: true }, { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' });
    releaseAttach();
    await expect(pendingAttach).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(attached.fake.of('menuClick')).toHaveLength(0);
  });

  it('snapshots the caller path array so mutating it after calling click does not redirect the click', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = menuLevels([BAR]);
    const { fake, menu } = await openDesktop({
      scenario: {
        menuLevel: [
          (driver, args) => {
            const answer = typeof read === 'function' ? read(driver, args) : read;
            const { path } = args[0] as { readonly path: readonly string[] };
            return path.length === 0 ? { ...answer, until: held } : answer;
          },
        ],
        menuClick: [{ ok: true, data: {} }],
      },
    });
    const path = ['View', 'Scientific'];
    const pending = menu.click(path);
    path[1] = 'Basic';
    release();
    await pending;
    expect(fake.of('menuClick')[0]?.args[0]).toMatchObject({ path: ['View', 'Scientific'] });
  });

  it('refuses items() and click() if the app restarts during the initial liveness lookup', async () => {
    for (const action of ['items', 'click'] as const) {
      const { fake, handle, menu } = await openDesktop({
        scenario: { menuBar: [{ ok: true, data: BAR }], menuLevel: [menuLevels([BAR])], menuClick: [{ ok: true, data: {} }] },
      });
      fake.startsUnreadable = true;
      let releaseLookup!: () => void;
      let lookupStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        lookupStarted = resolve;
      });
      const held = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      const original = fake.processesCarrying.bind(fake);
      let first = true;
      fake.processesCarrying = async (token) => {
        const result = await original(token);
        if (first) {
          first = false;
          lookupStarted();
          await held;
        }
        return result;
      };

      const pending = action === 'items' ? menu.items() : menu.click(['View', 'Scientific']);
      await started;
      await handle.openApp!({ restart: true }, { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' });
      releaseLookup();
      await expect(pending).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(fake.of('menuBar')).toHaveLength(0);
      expect(fake.of('menuLevel')).toHaveLength(0);
      expect(fake.of('menuClick')).toHaveLength(0);
    }
  });

  it('retries when a menuLevel read hits its shorter native TIMEOUT while click budget remains', async () => {
    const enabledSave: readonly RawMenuItem[] = BAR.map((item) =>
      item.title !== 'File' || item.submenu === undefined
        ? item
        : { ...item, submenu: item.submenu.map((child) => (child.title === 'Save' ? { ...child, enabled: true } : child)) },
    );
    const trees = [BAR, enabledSave];
    let phase = 0;
    const { fake, menu } = await openDesktop({
      scenario: {
        menuLevel: [
          (_driver, args) => {
            const { path } = args[0] as { readonly path: readonly string[] };
            if (path.length === 0) phase += 1;
            // Poll 1: BAR (Save disabled). Poll 2: driver read TIMEOUT. Poll 3: enabledSave.
            if (phase === 2) return failure('TIMEOUT', 'not_delivered', 'read a menu timed out');
            const tree = phase === 1 ? trees[0]! : trees[1]!;
            const level = levelOf(tree, path);
            if (level === undefined) return failure('ELEMENT_NOT_FOUND', 'not_delivered', `no menu at ${path.join(' > ')}`);
            return { ok: true, data: level };
          },
        ],
        menuClick: [{ ok: true, data: {} }],
      },
      timeoutMs: 1_000,
    });
    await menu.click(['File', 'Save']);
    expect(fake.of('menuClick')).toHaveLength(1);
    expect(fake.of('menuClick')[0]?.args[0]).toMatchObject({ path: ['File', 'Save'] });
  });
});
