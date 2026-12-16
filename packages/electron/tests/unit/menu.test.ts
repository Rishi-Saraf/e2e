import { type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { Budget } from '../../src/budget.ts';
import type { DesktopDriver, RawMenuItem, RawMenuLevelItem } from '../../src/desktop-driver.ts';
import { matchMenuPath, menuItems, pressMenuPath } from '../../src/menu.ts';

const BAR: readonly RawMenuItem[] = [
  { title: 'Electron', enabled: true, checked: false, submenu: [{ title: 'Quit Electron', enabled: true, checked: false, shortcut: 'Meta+Q' }] },
  {
    title: 'File',
    enabled: true,
    checked: false,
    submenu: [
      { title: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      { title: 'Open Recent', enabled: true, checked: false, submenu: [{ title: 'notes.txt', enabled: true, checked: false }] },
      { title: 'Save', enabled: false, checked: false, shortcut: 'Meta+S' },
      { title: 'Autosave', enabled: true, checked: true },
    ],
  },
];

/** The items of the menu `labels` open in `bar`, as the driver reads one level, or undefined when no such menu. */
function levelOf(bar: readonly RawMenuItem[], labels: readonly string[]): RawMenuLevelItem[] | undefined {
  let level: readonly RawMenuItem[] | undefined = bar;
  for (const label of labels) level = level?.find((item) => item.title === label)?.submenu;
  return level?.map((item) => ({ title: item.title, enabled: item.enabled, hasSubmenu: item.submenu !== undefined }));
}

/** A reader of `bar`'s levels for `matchMenuPath`. */
const levels =
  (bar: readonly RawMenuItem[]) =>
  (labels: readonly string[]): Promise<RawMenuLevelItem[]> =>
    Promise.resolve(levelOf(bar, labels) ?? []);

describe('menuItems', () => {
  it('names each item as Electron does, and leaves out what an item does not have', () => {
    expect(menuItems(BAR)[1]?.submenu?.slice(0, 2)).toEqual([
      { label: 'Open…', enabled: true, checked: false, shortcut: 'Meta+O' },
      { label: 'Open Recent', enabled: true, checked: false, submenu: [{ label: 'notes.txt', enabled: true, checked: false }] },
    ]);
    // A native press refuses Meta+Q, so Quit lists none.
    expect(menuItems(BAR)[0]?.submenu?.[0]).toEqual({ label: 'Quit Electron', enabled: true, checked: false });
  });
});

describe('matchMenuPath', () => {
  it('matches a string exactly and a RegExp anywhere, level by level', async () => {
    // With the labels of each level as read, which the driver checks before it presses.
    expect(await matchMenuPath(levels(BAR), ['File', 'Open…'])).toEqual({
      kind: 'item',
      labels: ['File', 'Open…'],
      titles: [
        ['Electron', 'File'],
        ['Open…', 'Open Recent', 'Save', 'Autosave'],
      ],
    });
    expect(await matchMenuPath(levels(BAR), [/^Fi/, 'Open Recent', /\.txt$/])).toMatchObject({ kind: 'item', labels: ['File', 'Open Recent', 'notes.txt'] });
    // A global RegExp matches the same every time: its `lastIndex` is not carried over. With `File` the
    // only label, no failed test resets it to 0 between the two matches.
    const global = /File/g;
    const onlyFile = BAR.filter((item) => item.title === 'File');
    expect(await matchMenuPath(levels(onlyFile), [global, 'Autosave'])).toMatchObject({ kind: 'item' });
    expect(await matchMenuPath(levels(onlyFile), [global, 'Autosave'])).toMatchObject({ kind: 'item' });
    // A sticky one still matches only at the start of the label.
    expect(await matchMenuPath(levels(BAR), ['File', /ave/y])).toEqual({ kind: 'none', reason: 'the menu has no item "File" > "/ave/y"' });
    expect(await matchMenuPath(levels(BAR), ['File', /Auto/y])).toMatchObject({ kind: 'item', labels: ['File', 'Autosave'] });
  });

  it('says why nothing can be pressed yet: a missing, disabled, or submenu item', async () => {
    expect(await matchMenuPath(levels(BAR), ['File', 'Open'])).toEqual({ kind: 'none', reason: 'the menu has no item "File" > "Open"' });
    expect(await matchMenuPath(levels(BAR), ['File', 'Save'])).toEqual({ kind: 'none', reason: '"File" > "Save" is disabled' });
    expect(await matchMenuPath(levels(BAR), ['File', 'Open Recent'])).toEqual({ kind: 'none', reason: '"File" > "Open Recent" opens a submenu: name an item in it' });
    expect(await matchMenuPath(levels(BAR), ['File', 'Autosave', 'More'])).toEqual({ kind: 'none', reason: '"File" > "Autosave" opens no submenu' });
  });

  it('refuses a level that matches more than one item', async () => {
    expect(await matchMenuPath(levels(BAR), ['File', /^Open/])).toEqual({ kind: 'ambiguous', reason: '"File" > "/^Open/" matches 2 items ("Open…", "Open Recent"): name one exactly' });
  });
});

/** What the driver answers a press. */
type Envelope = Awaited<ReturnType<DesktopDriver['menuClick']>>;

/** A driver that answers each poll's menu reads from the next scripted menu bar and each press from a script, recording the presses. */
function scripted(reads: readonly (readonly RawMenuItem[])[], presses: readonly Envelope[]) {
  const pressed: { readonly path: string[]; readonly titles: string[][] }[] = [];
  const opened: string[][] = [];
  let read = 0;
  const driver: DesktopDriver = {
    status: () => ({ accessibility: true }),
    inputId: () => 1,
    cancelInput: () => undefined,
    menuBar: () => Promise.resolve({ ok: true, data: [] }),
    // A read of the menu bar's own items starts a new poll, on the next scripted tree.
    menuLevel: ({ path }) => {
      opened.push(path);
      if (path.length === 0) read += 1;
      const tree = reads[Math.min(read - 1, reads.length - 1)] ?? [];
      const level = levelOf(tree, path);
      return Promise.resolve(level === undefined ? { ok: false, error: { code: 'ELEMENT_NOT_FOUND', message: 'no such menu', disposition: { delivery: 'not_delivered' } } } : { ok: true, data: level });
    },
    menuClick: ({ path, titles }) => {
      pressed.push({ path, titles });
      return Promise.resolve(presses[pressed.length - 1] ?? { ok: true, data: {} });
    },
    press: () => Promise.resolve({ ok: true, data: {} }),
  };
  return { driver, pressed, opened };
}

function budget(timeoutMs = 2_000): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs, origin: 'test' } satisfies EngineCall, 'app.menu.click');
}

function refused(delivery: 'not_delivered' | 'delivered_unverified'): Envelope {
  return { ok: false, error: { code: 'ACTION_FAILED', message: '"File" changed since it was read', disposition: { delivery } } };
}

async function failure(work: Promise<unknown>): Promise<{ readonly code?: string; readonly message?: string } | undefined> {
  return await work.then(() => undefined, (cause: unknown) => cause as { code?: string; message?: string });
}

describe('pressMenuPath', () => {
  const NO_AUTOSAVE: readonly RawMenuItem[] = [{ ...BAR[1]!, submenu: BAR[1]!.submenu!.filter((item) => item.title !== 'Autosave') }];

  it('reads again until the path names an item, then presses it with the titles it was matched on', async () => {
    const { driver, pressed, opened } = scripted([NO_AUTOSAVE, BAR], []);
    await pressMenuPath(driver, budget(), 1, ['File', /^Auto/]);
    expect(pressed).toEqual([{ path: ['File', 'Autosave'], titles: [['Electron', 'File'], ['Open…', 'Open Recent', 'Save', 'Autosave']] }]);
    // Only the menus on the path are read, never Electron's or Open Recent's.
    expect(opened).toEqual([[], ['File'], [], ['File']]);
  });

  it('matches the path again on a new read when the driver pressed nothing because the menu changed', async () => {
    const { driver, pressed } = scripted([BAR], [refused('not_delivered')]);
    await pressMenuPath(driver, budget(), 1, ['File', 'Autosave']);
    expect(pressed).toHaveLength(2);
  });

  it('stops on a press that may have reached the app, a path one read matches twice, and one that never matches', async () => {
    expect(await failure(pressMenuPath(scripted([BAR], [refused('delivered_unverified')]).driver, budget(), 1, ['File', 'Autosave']))).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(await failure(pressMenuPath(scripted([BAR], []).driver, budget(), 1, ['File', /^Open/]))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(pressMenuPath(scripted([NO_AUTOSAVE], []).driver, budget(300), 1, ['File', 'Autosave']))).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('has no item') });
  });
});
