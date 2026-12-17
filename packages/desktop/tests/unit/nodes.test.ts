import { readFileSync } from 'node:fs';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { projectSnapshot, withStatusItems, type RawSnapshot } from '../../src/nodes.ts';

function load(name: string): RawSnapshot {
  return JSON.parse(readFileSync(new URL(`../fixtures/snapshots/${name}.json`, import.meta.url), 'utf8')) as RawSnapshot;
}

/** Ids as the surface hands them out: one per identity, kept across snapshots. */
function minter(): (identity: string | undefined) => string {
  const ids = new Map<string, string>();
  let fresh = 0;
  return (identity) => {
    if (identity === undefined) return `fresh${(fresh += 1)}`;
    if (!ids.has(identity)) ids.set(identity, `n${ids.size + 1}`);
    return ids.get(identity)!;
  };
}

function project(name: string) {
  return projectSnapshot(load(name), minter());
}

function all(node: SemanticNode): SemanticNode[] {
  return [node, ...(node.children ?? []).flatMap(all)];
}

function byTestId(root: SemanticNode, testId: string): SemanticNode | undefined {
  return all(root).find((node) => node.testId === testId);
}

describe('projectSnapshot', () => {
  it('maps an AppKit form onto the contract vocabulary', () => {
    const { root, bindings } = project('macos/appkit-form');
    expect(root).toMatchObject({ ref: { id: 'root' }, role: 'window', name: 'Spike Form' });
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username', value: 'bob', states: { focused: true } });
    expect(byTestId(root, 'remember')).toMatchObject({ role: 'checkbox', name: 'Remember me', states: { checked: false } });
    expect(byTestId(root, 'remember')?.value).toBeUndefined();
    expect(byTestId(root, 'plan')).toMatchObject({ role: 'combobox', name: 'Plan', value: 'Pro', states: { expanded: false } });
    expect(byTestId(root, 'sign-in')).toMatchObject({ role: 'button', name: 'Sign in' });
    const signIn = byTestId(root, 'sign-in')!;
    expect(bindings.get(signIn.ref.id)).toMatchObject({ ref: '@s1y1hxmo5pexrl:e5', actions: ['Click', 'SetFocus'] });
  });

  it("reads a heading's level from the app, else from its description", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'heading', name: 'Summary', level: 2 },
            { role: 'heading', name: 'Notes', description: 'heading level 3' },
            { role: 'heading', name: 'Plain' },
          ],
        },
      },
      minter(),
    );
    expect(all(root).filter((node) => node.role === 'heading').map((node) => [node.name, node.level])).toEqual([
      ['Summary', 2],
      ['Notes', 3],
      ['Plain', undefined],
    ]);
    const heading = (level: number) =>
      resolveExpression(
        { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, name: { kind: 'string', value: 'Summary', exact: true }, level } },
        [root],
      );
    expect(heading(2)).toHaveLength(1);
    expect(heading(1)).toEqual([]);
  });

  it('drops anonymous wrappers and keeps the controls', () => {
    const { root } = project('macos/sign-in-form');
    const nodes = all(root);
    expect(nodes.filter((node) => node.role === 'group' && node.name === undefined)).toEqual([]);
    expect(byTestId(root, 'username')).toMatchObject({ role: 'textbox', name: 'Username' });
    expect(byTestId(root, 'password')).toMatchObject({ inputPurpose: 'password', states: { secure: true } });
  });

  it("keeps every Close button the driver reports: it leaves the window's own out by their subrole", () => {
    const { root } = project('macos/sign-in-form');
    expect(all(root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Sign in']);
    const small = { width: 16, height: 16 };
    // An app's own small Close button, even in the title bar beside another, is the app's.
    const panel = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panel',
          bounds: { x: 100, y: 200, width: 400, height: 300 },
          children: [
            { role: 'button', name: 'Close', ref_id: '@s:e1', bounds: { x: 108, y: 208, ...small } },
            { role: 'button', name: 'Minimize', ref_id: '@s:e3', bounds: { x: 131, y: 208, ...small } },
          ],
        },
      },
      minter(),
    );
    expect(all(panel.root).filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Close', 'Minimize']);
  });

  it('marks no id stable that sits inside a look-alike, whose own id is new every snapshot', () => {
    const row = { role: 'row', children: [{ role: 'textfield', name: 'Name', ref_id: '@s:e1' }] };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [row, row, { role: 'textfield', name: 'Search', ref_id: '@s:e2' }] } }, minter());
    const stable = (name: string) => [...screen.bindings.values()].filter((binding) => binding.name === name).map((binding) => binding.stable);
    expect(stable('Name')).toEqual([false, false]);
    expect(stable('Search')).toEqual([true]);
  });

  it("reads an empty text field's value as the empty string, so getByDisplayValue('') finds it, and a password field's never", () => {
    const { root } = project('macos/sign-in-form');
    const empty = resolveExpression({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: '', exact: true } } }, [root]);
    expect(empty.map((node) => node.testId)).toEqual(['username']);
    expect(byTestId(root, 'password')?.value).toBeUndefined();
  });

  it('gives a control the same identity in every snapshot, its value aside', () => {
    const mint = minter();
    const before = projectSnapshot(load('macos/appkit-form'), mint);
    const after = projectSnapshot(load('macos/sign-in-form'), mint);
    expect(byTestId(after.root, 'username')?.ref.id).toBe(byTestId(before.root, 'username')?.ref.id);
    expect(byTestId(after.root, 'sign-in')?.ref.id).toBe(byTestId(before.root, 'sign-in')?.ref.id);
    const ids = [...after.bindings.keys()];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives look-alike siblings new ids every snapshot, so one never takes over another', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's1',
      tree: {
        role: 'window',
        name: 'List',
        children: [
          { role: 'button', name: 'Delete', ref_id: '@s1:e1' },
          { role: 'button', name: 'Delete', ref_id: '@s1:e2' },
          { role: 'button', name: 'Done', ref_id: '@s1:e3' },
        ],
      },
    };
    const mint = minter();
    const before = projectSnapshot(raw, mint);
    const after = projectSnapshot({ ...raw, tree: { ...raw.tree, children: raw.tree.children!.slice(1) } }, mint);
    const ids = (screen: typeof before, name: string) => (screen.root.children ?? []).filter((node) => node.name === name).map((node) => node.ref.id);
    expect(ids(after, 'Delete').some((id) => ids(before, 'Delete').includes(id))).toBe(false);
    expect(ids(after, 'Done')).toEqual(ids(before, 'Done'));
  });

  it('gives a row read without its content no identity, so it never takes the id of another row that scrolled out', () => {
    const mint = minter();
    const row = (name: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${name}`, states: unread ? ['offscreen', 'unread'] : [], ...(unread ? {} : { name, children: [{ role: 'statictext', value: name }] }) });
    const list = (a: boolean, b: boolean): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: [row('A', a), row('B', b)] }] } });
    const rows = (screen: ReturnType<typeof projectSnapshot>) => screen.root.children?.[0]?.children ?? [];
    const [shownA, unreadB] = rows(projectSnapshot(list(false, true), mint));
    const [unreadA, shownB] = rows(projectSnapshot(list(true, false), mint));
    expect(unreadA?.ref.id).not.toBe(unreadB?.ref.id);
    expect(unreadA?.states?.hidden).toBe(true);
    // Back on screen, a row takes the id its content gave it before.
    expect(rows(projectSnapshot(list(false, false), mint)).map((node) => node.ref.id)).toEqual([shownA?.ref.id, shownB?.ref.id]);
  });

  it('keeps a row read without its content among its look-alikes, so a sibling never takes over their shared id', () => {
    const mint = minter();
    const row = (ref: string, unread: boolean) => ({ role: 'row', ref_id: `@s:${ref}`, native_id: { kind: 'ax_identifier', value: 'item' }, states: unread ? ['offscreen', 'unread'] : [] });
    const list = (...rows: ReturnType<typeof row>[]): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'List', children: [{ role: 'table', name: 'Items', children: rows }] } });
    const ids = (screen: ReturnType<typeof projectSnapshot>) => (screen.root.children?.[0]?.children ?? []).map((node) => node.ref.id);
    const [alone] = ids(projectSnapshot(list(row('a', false)), mint));
    const [, shown] = ids(projectSnapshot(list(row('a', true), row('b', false)), mint));
    expect(shown).not.toBe(alone);
  });

  it('keeps an unnamed field its id while it is typed into', () => {
    const mint = minter();
    const field = (value: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'Form', children: [{ role: 'textfield', ref_id: '@s:e1', value }] } });
    const ids = ['', 'a', 'ab'].map((value) => projectSnapshot(field(value), mint).root.children?.[0]?.ref.id);
    expect(new Set(ids).size).toBe(1);
  });

  it('reports a value whole, and an image by the contract role', () => {
    const long = 'x'.repeat(600);
    const { root } = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'Form', children: [{ role: 'textfield', name: 'Notes', ref_id: '@s:e1', value: long }, { role: 'image', name: 'Logo' }] } },
      minter(),
    );
    expect(root.children?.[0]?.value).toBe(long);
    expect(root.children?.[1]?.role).toBe('image');
  });

  it('reports the read-only state toBeEditable reads: of a text field always, of a combo box only when it takes text', () => {
    const form = project('macos/sign-in-form').root;
    expect(byTestId(form, 'username')?.states).toMatchObject({ readonly: false });
    expect(byTestId(form, 'password')?.states).toMatchObject({ readonly: false });
    // A pop-up menu takes no text, which is not read-only: no state, as on a device.
    expect(byTestId(form, 'plan')?.states).not.toHaveProperty('readonly');
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          children: [
            { role: 'textfield', name: 'Order id', ref_id: '@s:e1', states: ['readonly'], available_actions: ['Click'] },
            { role: 'combobox', name: 'City', ref_id: '@s:e2', available_actions: ['Click', 'SetValue'] },
            { role: 'textfield', name: 'Unknown', ref_id: '@s:e3', available_actions: ['Click'] },
          ],
        },
      },
      minter(),
    );
    expect(root.children?.map((node) => node.states?.readonly)).toEqual([true, false, undefined]);
  });

  it('reads a control collapsed to no width or height as hidden, but not a container with children, listed or cut off', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Form',
          bounds: { x: 0, y: 0, width: 200, height: 200 },
          children: [
            { role: 'button', name: 'Collapsed', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 0, height: 20 } },
            { role: 'button', name: 'Shown', ref_id: '@s:e2', bounds: { x: 10, y: 40, width: 80, height: 20 } },
            { role: 'group', name: 'Wrapper', bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [{ role: 'button', name: 'Inside', ref_id: '@s:e3', bounds: { x: 10, y: 70, width: 80, height: 20 } }] },
            { role: 'group', name: 'Deep', bounds: { x: 0, y: 0, width: 0, height: 0 }, children_count: 3 },
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(root).find((node) => node.name === name);
    expect(byName('Collapsed')?.states?.hidden).toBe(true);
    expect(byName('Shown')?.states?.hidden).toBeUndefined();
    expect(byName('Wrapper')?.states?.hidden).toBeUndefined();
    expect(byName('Deep')?.states?.hidden).toBeUndefined();
    expect(byName('Inside')?.states?.hidden).toBeUndefined();
  });

  it('reads everything under a hidden node as hidden, under a wrapper it leaves out too, and swipes none of it', () => {
    const pane = (name: string, ref: string) => ({ role: 'scrollarea', name, ref_id: ref, available_actions: ['Scroll'], scroll_axes: ['vertical'], children: [{ role: 'button', name: `${name} item`, ref_id: `${ref}b` }] });
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Panes',
          children: [
            { role: 'group', states: ['hidden'], children: [pane('Drawer', '@s:e1')] },
            { role: 'group', name: 'Panel', states: ['hidden'], children: [{ role: 'button', name: 'Panel item', ref_id: '@s:e3' }] },
            pane('Main', '@s:e2'),
          ],
        },
      },
      minter(),
    );
    const byName = (name: string) => all(screen.root).find((node) => node.name === name);
    for (const name of ['Drawer', 'Drawer item', 'Panel', 'Panel item']) expect(byName(name)?.states?.hidden).toBe(true);
    expect(byName('Main')?.states?.hidden).toBeUndefined();
    expect(byName('Main item')?.states?.hidden).toBeUndefined();
    expect(screen.scrollTargets?.vertical).toBe(byName('Main')?.ref.id);
  });

  it('reads every node of a minimized window as hidden, the window itself too', () => {
    const { root } = projectSnapshot(load('macos/sign-in-form'), minter(), { minimized: true });
    expect(resolveExpression({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'window', exact: true }, visible: true } }, [root])).toEqual([]);
    expect(all(root).every((node) => node.states?.hidden === true)).toBe(true);
  });

  it("reads an app's status items with no window: under the menubar role, each box where it is on the screen", () => {
    const item = { ref_id: '@s:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], bounds: { x: 1409, y: 3, width: 59, height: 24 } };
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'application', children: [{ role: 'menubar', children: [item] }] } }, minter());
    expect(screen.windowId).toBeUndefined();
    expect(screen.viewport).toEqual({ width: 0, height: 0 });
    expect(screen.root).toMatchObject({
      role: 'application',
      children: [{ role: 'menubar', children: [{ role: 'menuitem', name: 'Focus', states: { expanded: true }, rect: { x: 1409, y: 3, width: 59, height: 24 } }] }],
    });
    expect([...screen.bindings.values()].every((binding) => binding.windowId === undefined)).toBe(true);
  });

  it("takes the window's title from its accessibility root, not the window list's app name", () => {
    const screen = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'SignInForm' }, tree: { role: 'window', name: 'Sign In', children: [] } }, minter());
    expect(screen.title).toBe('Sign In');
    expect(projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Untitled' }, tree: { role: 'window', children: [] } }, minter()).title).toBe('Untitled');
  });

  it('swipes the first visible, enabled node the driver offers Scroll, past a list or table that cannot scroll', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Feed',
          children: [
            { role: 'table', name: 'Filters', ref_id: '@s:e1', available_actions: ['Select'] },
            { role: 'list', name: 'Sidebar', ref_id: '@s:e2', available_actions: ['Select'] },
            { role: 'scrollarea', name: 'Drawer', ref_id: '@s:e3', states: ['offscreen'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'scrollarea', name: 'Archive', ref_id: '@s:e4', states: ['disabled'], available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
            { role: 'group', name: 'Posts', ref_id: '@s:e5', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] },
          ],
        },
      },
      minter(),
    );
    expect(screen.scrollTargets).toEqual({ vertical: screen.root.children?.[4]?.ref.id, horizontal: screen.root.children?.[4]?.ref.id });
  });

  it('swipes each way the first node that scrolls that way, past a carousel for a swipe down', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'Store',
          children: [
            { role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] },
            { role: 'scrollarea', name: 'List', ref_id: '@s:e2', available_actions: ['Scroll'], scroll_axes: ['vertical'] },
          ],
        },
      },
      minter(),
    );
    const [carousel, list] = screen.root.children ?? [];
    expect(screen.scrollTargets).toEqual({ vertical: list?.ref.id, horizontal: carousel?.ref.id });
  });

  it("swipes a status item's popover on an axis the window has nothing to scroll on, and the window's node on the other", () => {
    // One minter for both reads, as the surface hands out ids: the window's and the status items' nodes never share one.
    const mint = minter();
    const window = projectSnapshot(
      {
        snapshot_id: 's',
        window: { id: 'w-1', title: 'Store' },
        tree: { role: 'window', name: 'Store', children: [{ role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] }] },
      },
      mint,
    );
    const popover = { role: 'scrollarea', name: 'Timers', ref_id: '@t:e2', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [popover] }] }] } },
      mint,
    );
    const merged = withStatusItems(window, items);
    expect(merged.scrollTargets).toEqual({ vertical: items.scrollTargets?.vertical, horizontal: window.scrollTargets?.horizontal });
    expect(merged.scrollTargets?.vertical).not.toBe(merged.scrollTargets?.horizontal);
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)).toMatchObject({ ref: '@t:e2', name: 'Timers' });
    expect(merged.bindings.get(merged.scrollTargets!.vertical!)?.windowId).toBeUndefined();
    expect(merged.bindings.get(merged.scrollTargets!.horizontal!)).toMatchObject({ ref: '@s:e1', name: 'Carousel', windowId: 'w-1' });
  });

  it("keeps a status popover's list with items left out of view as a screen that left some out, beside a window that left none out", () => {
    const mint = minter();
    const window = projectSnapshot({ snapshot_id: 's', window: { id: 'w-1', title: 'Store' }, tree: { role: 'window', name: 'Store', children: [] } }, mint);
    const list = { role: 'table', name: 'Timers', ref_id: '@t:e2', elided: 80, children: [{ role: 'row', name: 'Timer 1', ref_id: '@t:e3' }] };
    const items = projectSnapshot(
      { snapshot_id: 't', tree: { role: 'application', children: [{ role: 'menubar', children: [{ ref_id: '@t:e1', role: 'menuitem', name: 'Focus', states: ['expanded'], children: [list] }] }] } },
      mint,
    );
    expect(window.elided).toBe(false);
    expect(items.elided).toBe(true);
    expect(withStatusItems(window, items).elided).toBe(true);
    expect(withStatusItems(window, { ...items, elided: false }).elided).toBe(false);
  });

  it('counts a node with children it did not list as a cut-short tree', () => {
    const screen = projectSnapshot({ snapshot_id: 's', complete: true, tree: { role: 'window', name: 'W', children: [{ role: 'group', name: 'Deep', children_count: 3 }] } }, minter());
    expect(screen.truncated).toBe(true);
  });

  it('reads a placeholder from its own field, not from a hint', () => {
    const { root } = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'textfield', name: 'Email', placeholder: 'Email address', hint: 'column 1 of 2', ref_id: '@s:e1' }] } }, minter());
    expect(root.children?.[0]?.attributes).toMatchObject({ placeholder: 'Email address', hint: 'column 1 of 2' });
  });

  it('reads a node\'s name and developer id as its label and identifier attributes', () => {
    const { root } = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'button', name: 'Delete', native_id: { kind: 'ax_identifier', value: 'delete' }, ref_id: '@s:e1' }] } }, minter());
    expect(root.children?.[0]?.attributes).toMatchObject({ label: 'Delete', identifier: 'delete' });
  });

  it('gives a text node, and a name longer than any control has, no label, so no paragraph rides along whole in an observation', () => {
    const paragraph = 'word '.repeat(20_000);
    const { root } = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: paragraph }, { role: 'button', name: paragraph, ref_id: '@s:e1' }, { role: 'statictext', value: 'Signed in' }] } },
      minter(),
    );
    // A short text gets none either: its name is its text, which textContent reads.
    expect(root.children?.map((child) => child.attributes?.label)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps ids for siblings that share a developer id but not a name', () => {
    const mint = minter();
    const ids = (screen: ReturnType<typeof projectSnapshot>) => all(screen.root).filter((node) => node.role === 'menuitem').map((node) => node.ref.id);
    const item = (name: string, index: number) => ({ role: 'menuitem', name, native_id: { kind: 'ax_identifier', value: 'menuItemSelected:' }, ref_id: `@m:e${index}`, available_actions: ['Click'] });
    const menu: RawSnapshot = { snapshot_id: 'm', tree: { role: 'menu', children: [item('Free', 1), item('Pro', 2), item('Team', 3)] } };
    const first = ids(projectSnapshot(menu, mint));
    const second = ids(projectSnapshot(menu, mint));
    expect(new Set(first).size).toBe(3);
    expect(second).toEqual(first);
  });

  it('keeps a status its id while its text changes', () => {
    const mint = minter();
    const status = (text: string): RawSnapshot => ({ snapshot_id: 's', tree: { role: 'window', name: 'W', children: [{ role: 'statictext', value: text, native_id: { kind: 'ax_identifier', value: 'status' } }] } });
    expect(projectSnapshot(status('Not signed in'), mint).root.children?.[0]?.ref.id).toBe(projectSnapshot(status('Signed in'), mint).root.children?.[0]?.ref.id);
  });

  it('never lets a developer id and a name spell another control\'s identity', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's',
      tree: {
        role: 'window',
        name: 'W',
        children: [
          { role: 'button', name: 'Edit:', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e1' },
          { role: 'button', name: 'Copy', native_id: { kind: 'ax_identifier', value: 'shared' }, ref_id: '@s:e2' },
          { role: 'button', name: 'Archived', native_id: { kind: 'ax_identifier', value: 'shared:Edit' }, ref_id: '@s:e3' },
        ],
      },
    };
    const ids = projectSnapshot(raw, minter()).root.children!.map((node) => node.ref.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('keeps a secure field a wrapper would hide, so its bounds are masked', () => {
    const screen = projectSnapshot(
      { snapshot_id: 's', tree: { role: 'window', name: 'W', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'group', states: ['secure'], bounds: { x: 10, y: 10, width: 50, height: 20 } }] } },
      minter(),
    );
    expect(screen.secureRects).toEqual([{ x: 10, y: 10, width: 50, height: 20 }]);
  });

  it('withholds masking for a secure field whose box has no area', () => {
    const screen = projectSnapshot({ snapshot_id: 's', tree: { role: 'window', name: 'W', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'textfield', states: ['secure'], ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 0, height: 0 } }] } }, minter());
    expect(screen.secureRects).toBeUndefined();
  });

  it('gives a control its title as its text, and an input none', () => {
    const { root } = project('macos/sign-in-form');
    expect(byTestId(root, 'sign-in')).toMatchObject({ name: 'Sign in', text: 'Sign in' });
    expect(byTestId(root, 'username')?.text).toBeUndefined();
  });

  it("finds a value by its text and by its label, and the label's text only once", () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            { role: 'statictext', name: 'Words', value: '5' },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => node.text);
    expect(root.children?.[1]).toMatchObject({ role: 'text', name: 'Words', text: '5' });
    expect(find('text', 'Words')).toEqual(['Words']);
    expect(find('text', '5')).toEqual(['5']);
    expect(find('label', 'Words')).toEqual(['Words', '5']);
  });

  it('reads a row and a cell by the text inside them, where the driver names them by the names inside', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'statictext', value: 'Words' },
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Words Total',
                  children: [
                    { role: 'cell', name: 'Words', children: [{ role: 'statictext', name: 'Words', value: '5' }] },
                    { role: 'cell', name: 'Total', children: [{ role: 'group', children: [{ role: 'statictext', value: ' Total ' }] }] },
                    { role: 'cell', name: 'Delete', children: [{ role: 'button', name: 'Delete' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (kind: 'text' | 'label', value: string) => resolveExpression({ kind: 'query', query: { kind, value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('text', 'Words')).toEqual(['text Words']);
    expect(find('text', '5')).toEqual(['text 5']);
    expect(find('text', '5 Total')).toEqual(['row 5 Total']);
    expect(find('label', 'Words')).toEqual(['text Words', 'text 5']);
    // A cell with no text inside shows nothing of its own, so its name stands in.
    expect(find('text', 'Delete')).toEqual(['button Delete']);
  });

  it('leaves text that is off screen out of the text of a row that is on screen', () => {
    const offscreen = { states: ['offscreen'] };
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  name: 'Inventory Archived Old Gone',
                  children: [
                    { role: 'cell', name: 'Inventory', children: [{ role: 'statictext', value: 'Inventory' }] },
                    { role: 'cell', name: 'Archived', ...offscreen, children: [{ role: 'statictext', value: 'Archived', ...offscreen }] },
                    { role: 'group', ...offscreen, children: [{ role: 'statictext', value: 'Old' }] },
                    { role: 'statictext', value: 'Gone', bounds: { x: 0, y: 0, width: 0, height: 12 } },
                  ],
                },
                { role: 'row', name: 'Stock', children: [{ role: 'statictext', value: 'Sold out', ...offscreen }] },
                { role: 'row', name: 'Orders Shipped', ...offscreen, children: [{ role: 'statictext', name: 'Orders', value: '7', ...offscreen }, { role: 'statictext', value: 'Shipped', ...offscreen }] },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string, visible?: true) =>
      resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false }, ...(visible === true ? { visible } : {}) } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Inventory', true)).toEqual(['text Inventory']);
    for (const hidden of ['Archived', 'Old', 'Gone', 'Sold out']) expect(find(hidden, true)).toEqual([]);
    expect(find('Archived')).toEqual(['text Archived']);
    // A row with none of its text on screen shows nothing, so its name stands in.
    expect(find('Stock', true)).toEqual(['row Stock']);
    // A row that is off screen itself keeps its text, which is how a query finds it to scroll to.
    expect(find('7 Shipped')).toEqual(['row 7 Shipped']);
    expect(find('7 Shipped', true)).toEqual([]);
  });

  it('reads the text under a heading that has none of its own into its row and cell', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'cell', children: [{ role: 'heading', level: 2, children: [{ role: 'statictext', value: 'Settings' }] }, { role: 'statictext', value: 'Badge' }] },
                    { role: 'cell', children: [{ role: 'heading', name: 'Billing', level: 2, children: [{ role: 'statictext', value: 'Billing' }] }, { role: 'statictext', value: 'New' }] },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
    );
    const find = (value: string) => resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }, [root]).map((node) => `${node.role} ${node.text}`);
    expect(find('Settings Badge')).toEqual(['cell Settings Badge']);
    // A heading with text of its own is read once, not again through the text inside it.
    expect(find('Billing New')).toEqual(['cell Billing New']);
    expect(find('Settings Badge Billing New')).toEqual(['row Settings Badge Billing New']);
  });

  it('withholds masking when a secure field has no bounds, and measures rects from the window', () => {
    expect(project('macos/appkit-form').secureRects).toBeUndefined();
    const raw = load('macos/appkit-form');
    const bounded: RawSnapshot = {
      ...raw,
      tree: {
        ...raw.tree,
        bounds: { x: 100, y: 50, width: 400, height: 300 },
        children: raw.tree.children!.map((child) => ({ ...child, bounds: { x: 120, y: 90, width: 260, height: 22 } })),
      },
    };
    const screen = projectSnapshot(bounded, minter());
    expect(screen.viewport).toEqual({ width: 400, height: 300 });
    expect(screen.secureRects).toEqual([{ x: 20, y: 40, width: 260, height: 22 }]);
  });

  it('measures every rect from the window on a real capture', () => {
    const screen = project('macos/sign-in-form');
    expect(screen.viewport).toEqual({ width: 420, height: 352 });
    expect(screen.secureRects).toEqual([{ x: 19, y: 110, width: 262, height: 26 }]);
    expect(screen.windowId).toBeDefined();
    expect(byTestId(screen.root, 'status')).toMatchObject({ role: 'text', name: 'Not signed in', text: 'Not signed in', rect: { x: 19, y: 230 } });
  });

  it('sets expanded on expandable treeitem rows and omits it on leaf rows', () => {
    const screen = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            { role: 'treeitem', name: 'Collapsed', available_actions: ['Expand', 'Collapse'], ref_id: '@s:e1' },
            { role: 'treeitem', name: 'Expanded', states: ['expanded'], available_actions: ['Expand', 'Collapse'], ref_id: '@s:e2' },
            { role: 'treeitem', name: 'Leaf', ref_id: '@s:e3' },
          ],
        },
      },
      minter(),
    );
    const items = all(screen.root).filter((node) => node.role === 'treeitem');
    expect(items.map((node) => [node.name, node.states?.expanded])).toEqual([
      ['Collapsed', false],
      ['Expanded', true],
      ['Leaf', undefined],
    ]);
  });

  it('maps outline row cells to trailing columnheader nodes in observation mode without altering locator semantics or attributes', () => {
    const raw: RawSnapshot = {
      snapshot_id: 's',
      tree: {
        role: 'window',
        name: 'Activity Monitor',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: [
          {
            role: 'outline',
            name: 'Processes',
            children: [
              {
                role: 'treeitem',
                ref_id: '@s:r1',
                children: [
                  { role: 'disclosure', ref_id: '@s:d1', bounds: { x: 10, y: 40, width: 14, height: 18 } },
                  { role: 'image', bounds: { x: 26, y: 40, width: 16, height: 18 } },
                  { role: 'textfield', ref_id: '@s:c1', value: 'WindowServer', bounds: { x: 46, y: 40, width: 150, height: 18 } },
                  { role: 'textfield', ref_id: '@s:c2', value: '12.3', bounds: { x: 204, y: 40, width: 52, height: 18 } },
                  { role: 'textfield', ref_id: '@s:c3', value: '', bounds: { x: 264, y: 40, width: 72, height: 18 } },
                ],
              },
              {
                role: 'treeitem',
                ref_id: '@s:r2',
                children: [
                  // Missing middle cell: bounds matching still assigns column 0 and column 2 accurately.
                  { role: 'textfield', ref_id: '@s:c4', value: 'kernel_task', bounds: { x: 46, y: 60, width: 150, height: 18 } },
                  { role: 'textfield', ref_id: '@s:c5', value: '42', bounds: { x: 264, y: 60, width: 72, height: 18 } },
                ],
              },
              { role: 'column', name: 'Process Name', bounds: { x: 0, y: 20, width: 200, height: 20 } },
              { role: 'column', name: '% CPU', bounds: { x: 200, y: 20, width: 60, height: 20 } },
              { role: 'column', name: 'Idle Wake Ups', bounds: { x: 260, y: 20, width: 80, height: 20 } },
            ],
          },
        ],
      },
    };
    const { root } = projectSnapshot(raw, minter(), { forObservation: true });
    const rows = all(root).filter((node) => node.role === 'treeitem');
    expect(rows[0]?.children?.map((child) => [child.role, child.value, child.attributes?.['column']])).toEqual([
      ['button', undefined, undefined],
      ['image', undefined, undefined],
      ['textbox', 'WindowServer', 'Process Name'],
      ['textbox', '12.3', '% CPU'],
      ['textbox', '', 'Idle Wake Ups'],
    ]);
    expect(rows[1]?.children?.map((child) => [child.value, child.attributes?.['column']])).toEqual([
      ['kernel_task', 'Process Name'],
      ['42', 'Idle Wake Ups'],
    ]);
    // Default (locator) projection omits observation-only `column` attributes and keeps text/displayValue queries unchanged.
    const locatorRoot = projectSnapshot(raw, minter()).root;
    const cpuTextMatches = resolveExpression({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: '% CPU', exact: true } } }, [locatorRoot]);
    expect(cpuTextMatches.map((node) => node.role)).toEqual(['columnheader']);
    const cpuValueMatches = resolveExpression({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: '12.3', exact: true } } }, [locatorRoot]);
    expect(cpuValueMatches).toHaveLength(1);
    expect(cpuValueMatches[0]?.attributes?.['column']).toBeUndefined();

    // Preserves raw column header whitespace so core secret redaction matches padded secrets before display collapses whitespace.
    const padded = projectSnapshot(
      {
        snapshot_id: 's-pad',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                { role: 'column', name: '  Q7pX9  ', bounds: { x: 0, y: 0, width: 100, height: 20 } },
                { role: 'row', children: [{ role: 'cell', name: '2026', bounds: { x: 0, y: 20, width: 100, height: 20 } }] },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(all(padded.root).find((node) => node.role === 'cell')?.attributes?.['column']).toBe('  Q7pX9  ');
  });

  it('maps cells by positional index when column headers lack bounds, and refuses to guess when counts differ', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'column', name: 'Process Name' },
                    { role: 'column', name: '% CPU' },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', children: [{ role: 'statictext', value: 'Safari' }] },
                    { role: 'cell', children: [{ role: 'statictext', value: '4.8' }] },
                  ],
                },
                {
                  role: 'row',
                  children: [{ role: 'cell', children: [{ role: 'statictext', value: 'Summary footer' }] }],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const [, dataRow, shortRow] = all(root).filter((node) => node.role === 'row');
    expect(dataRow?.children?.map((cell) => [cell.text, cell.attributes?.['column']])).toEqual([
      ['Safari', 'Process Name'],
      ['4.8', '% CPU'],
    ]);
    // Inner text inside a tagged cell does not duplicate the column attribute.
    expect(dataRow?.children?.[0]?.children?.[0]?.attributes?.['column']).toBeUndefined();
    expect(shortRow?.children?.[0]?.attributes?.['column']).toBeUndefined();
  });

  it('resolves unnamed AXColumn headers from sibling AppKit header buttons and scopes nested tables separately', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'outline',
              children: [
                {
                  role: 'treeitem',
                  children: [
                    { role: 'textfield', ref_id: '@s:e1', value: 'launchd', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'textfield', ref_id: '@s:e2', name: '% CPU', value: '0.1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                    {
                      role: 'treeitem',
                      children: [
                        { role: 'textfield', ref_id: '@s:e3', value: 'child', bounds: { x: 16, y: 60, width: 134, height: 18 } },
                        { role: 'textfield', ref_id: '@s:e4', value: '0.0', bounds: { x: 150, y: 60, width: 60, height: 18 } },
                      ],
                    },
                  ],
                },
                { role: 'column', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                { role: 'column', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process Name', ref_id: '@s:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const [parentRow, nestedRow] = all(root).filter((node) => node.role === 'treeitem');
    const parentCells = parentRow?.children?.filter((child) => child.role === 'textbox') ?? [];
    expect(parentCells.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      [undefined, 'Process Name'],
      // Already named "% CPU": do not duplicate as column attribute.
      ['% CPU', undefined],
    ]);
    expect(nestedRow?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['child', 'Process Name'],
      ['0.0', '% CPU'],
    ]);
  });

  it('ignores data cells exposed inside unnamed AXColumns, offscreen or footer buttons, and works when interactive pruning drops AXColumn nodes', () => {
    // 1. Populated unnamed AXColumns holding data cells must not fabricate header names before sibling sort buttons resolve them.
    const populatedColumns = projectSnapshot(
      {
        snapshot_id: 's1',
        tree: {
          role: 'window',
          name: 'Activity Monitor',
          children: [
            {
              role: 'outline',
              children: [
                {
                  role: 'treeitem',
                  children: [
                    { role: 'cell', name: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '2.1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'column',
                  bounds: { x: 0, y: 20, width: 150, height: 20 },
                  children: [
                    { role: 'cell', name: 'Safari', children: [{ role: 'statictext', value: 'Safari' }] },
                    { role: 'cell', name: 'Mail', children: [{ role: 'statictext', value: 'Mail' }] },
                  ],
                },
                {
                  role: 'column',
                  bounds: { x: 150, y: 20, width: 60, height: 20 },
                  children: [
                    { role: 'cell', name: '4.8', children: [{ role: 'statictext', value: '4.8' }] },
                    { role: 'cell', name: '2.3', children: [{ role: 'statictext', value: '2.3' }] },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process Name', ref_id: '@s1:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s1:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                // Footer / offscreen buttons aligned horizontally with columns must never supply column names.
                { role: 'button', name: 'Add row', ref_id: '@s1:f1', states: ['offscreen'], bounds: { x: 150, y: 950, width: 60, height: 20 } },
                { role: 'button', name: 'Remove row', ref_id: '@s1:f2', bounds: { x: 0, y: 400, width: 150, height: 20 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const populatedRow = all(populatedColumns.root).find((node) => node.role === 'treeitem');
    expect(populatedRow?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Finder', 'Process Name'],
      ['2.1', '% CPU'],
    ]);

    // 2. Interactive snapshot: AXColumn leaves pruned, leaving only header sort buttons above data rows.
    const interactiveTable = projectSnapshot(
      {
        snapshot_id: 's2',
        tree: {
          role: 'window',
          name: 'Activity Monitor',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'textfield', ref_id: '@s2:c1', value: 'Safari', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'textfield', ref_id: '@s2:c2', value: '4.8', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process Name', ref_id: '@s2:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s2:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                { role: 'button', name: 'Add row', ref_id: '@s2:f1', bounds: { x: 0, y: 400, width: 150, height: 20 } },
              ],
            },
          ],
        },
      },
      minter(),
      { interactive: true, forObservation: true },
    );
    const interactiveRow = all(interactiveTable.root).find((node) => node.role === 'row');
    expect(interactiveRow?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['Safari', 'Process Name'],
      ['4.8', '% CPU'],
    ]);
  });

  it('prefers aligned sort strips over action groups, handles concealed header wrappers, partially scrolled rows, row wrappers, and partial AXColumn pruning', () => {
    // 1. Named Actions group above anonymous sort-button strip must not override the sort buttons (both with and without AXColumns).
    const actionGroupAboveHeaders = projectSnapshot(
      {
        snapshot_id: 's1',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'grid',
              children: [
                {
                  role: 'group',
                  name: 'Actions',
                  children: [
                    { role: 'button', name: 'Add', ref_id: '@s1:a1', bounds: { x: 0, y: 0, width: 40, height: 18 } },
                    { role: 'button', name: 'Remove', ref_id: '@s1:a2', bounds: { x: 45, y: 0, width: 50, height: 18 } },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process', ref_id: '@s1:h1', bounds: { x: 0, y: 20, width: 150, height: 18 } },
                    { role: 'button', name: '% CPU', ref_id: '@s1:h2', bounds: { x: 150, y: 20, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'group',
                  name: 'Rows',
                  children: [
                    {
                      role: 'row',
                      children: [
                        { role: 'textfield', ref_id: '@s1:c1', value: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                        { role: 'textfield', ref_id: '@s1:c2', value: '2.1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const wrappedRow = all(actionGroupAboveHeaders.root).find((node) => node.role === 'row');
    expect(wrappedRow?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['Finder', 'Process'],
      ['2.1', '% CPU'],
    ]);

    // 1b. With bounded unnamed AXColumns, vertical overlap with bare sort buttons beats a grouped Actions row above.
    const actionGroupWithBoundedColumns = projectSnapshot(
      {
        snapshot_id: 's1b',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'group',
                  name: 'Actions',
                  children: [
                    { role: 'button', name: 'Add', ref_id: '@s1b:a1', bounds: { x: 0, y: 0, width: 150, height: 18 } },
                    { role: 'button', name: 'Remove', ref_id: '@s1b:a2', bounds: { x: 150, y: 0, width: 60, height: 18 } },
                  ],
                },
                { role: 'column', bounds: { x: 0, y: 20, width: 150, height: 18 } },
                { role: 'column', bounds: { x: 150, y: 20, width: 60, height: 18 } },
                { role: 'button', name: 'Process', ref_id: '@s1b:h1', bounds: { x: 0, y: 20, width: 150, height: 18 } },
                { role: 'button', name: '% CPU', ref_id: '@s1b:h2', bounds: { x: 150, y: 20, width: 60, height: 18 } },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '2.1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(all(actionGroupWithBoundedColumns.root).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Finder', 'Process'],
      ['2.1', '% CPU'],
    ]);

    // 1c. Two narrow action buttons sitting above a single wide column in a headerless table must not become column headers.
    const headerlessActionStrip = projectSnapshot(
      {
        snapshot_id: 's1c',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                { role: 'button', name: 'Add', ref_id: '@s1c:a1', bounds: { x: 0, y: 0, width: 40, height: 18 } },
                { role: 'button', name: 'Remove', ref_id: '@s1c:a2', bounds: { x: 45, y: 0, width: 50, height: 18 } },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '2.1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(all(headerlessActionStrip.root).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Finder', undefined],
      ['2.1', undefined],
    ]);

    // 2. Data buttons and single data texts inside unnamed AXColumns must not override sibling sort buttons.
    const dataButtonsInColumns = projectSnapshot(
      {
        snapshot_id: 's2',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'statictext', value: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'button', name: 'Retry', ref_id: '@s2:b1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'column',
                  bounds: { x: 0, y: 20, width: 150, height: 20 },
                  children: [{ role: 'statictext', value: 'Finder', bounds: { x: 0, y: 40, width: 150, height: 18 } }],
                },
                {
                  role: 'column',
                  bounds: { x: 150, y: 20, width: 60, height: 20 },
                  children: [
                    { role: 'button', name: 'Open', ref_id: '@s2:cb1', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                    { role: 'button', name: 'Retry', ref_id: '@s2:cb2', bounds: { x: 150, y: 60, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Name', ref_id: '@s2:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: 'Details', ref_id: '@s2:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const dataButtonsRow = all(dataButtonsInColumns.root).find((node) => node.role === 'row');
    expect(dataButtonsRow?.children?.map((cell) => [cell.text, cell.attributes?.['column']])).toEqual([
      ['Finder', 'Name'],
      ['Retry', 'Details'],
    ]);

    // 3. Offscreen anonymous header group must not supply labels over visible header buttons, and partially scrolled first row keeps fixed headers.
    const scrolledAndHiddenHeaders = projectSnapshot(
      {
        snapshot_id: 's3',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                {
                  role: 'group',
                  states: ['offscreen'],
                  children: [
                    { role: 'button', name: 'Prior', ref_id: '@s3:oh1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: 'Status', ref_id: '@s3:oh2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Name', ref_id: '@s3:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s3:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  bounds: { x: 0, y: 28, width: 210, height: 18 },
                  children: [
                    { role: 'cell', name: 'Row0', bounds: { x: 0, y: 28, width: 150, height: 18 } },
                    { role: 'cell', name: '1.0', bounds: { x: 150, y: 28, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'row',
                  bounds: { x: 0, y: 48, width: 210, height: 18 },
                  children: [
                    { role: 'cell', name: 'Row1', bounds: { x: 0, y: 48, width: 150, height: 18 } },
                    { role: 'cell', name: '2.0', bounds: { x: 150, y: 48, width: 60, height: 18 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const scrolledRows = all(scrolledAndHiddenHeaders.root).filter((node) => node.role === 'row');
    expect(scrolledRows[0]?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Row0', 'Name'],
      ['1.0', '% CPU'],
    ]);
    expect(scrolledRows[1]?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Row1', 'Name'],
      ['2.0', '% CPU'],
    ]);

    // 4. Surviving unnamed unbounded AXColumns or partial interactive pruning still recover all sort-button columns.
    const partialPruning = projectSnapshot(
      {
        snapshot_id: 's4',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              name: 'UnboundedCols',
              children: [
                { role: 'column' },
                { role: 'column' },
                { role: 'button', name: 'Name', ref_id: '@s4:u1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                { role: 'button', name: '% CPU', ref_id: '@s4:u2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Safari', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '4.8', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
              ],
            },
            {
              role: 'table',
              name: 'OneSurvivingCol',
              children: [
                { role: 'column', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                { role: 'button', name: 'Name', ref_id: '@s4:p1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                { role: 'button', name: '% CPU', ref_id: '@s4:p2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Mail', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '2.3', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const tables = all(partialPruning.root).filter((node) => node.role === 'table');
    expect(all(tables[0]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Safari', 'Name'],
      ['4.8', '% CPU'],
    ]);
    expect(all(tables[1]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Mail', 'Name'],
      ['2.3', '% CPU'],
    ]);

    // 5. Pruned first column merged ahead of surviving second column preserves horizontal positional order for unbounded rows.
    const prunedFirstColumn = projectSnapshot(
      {
        snapshot_id: 's5',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              children: [
                { role: 'column', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process', ref_id: '@s5:h1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s5:h2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Safari', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '4.8', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Mail' },
                    { role: 'cell', name: '5.3' },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const prunedFirstRows = all(prunedFirstColumn.root).filter((node) => node.role === 'row');
    expect(prunedFirstRows[1]?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Mail', 'Process'],
      ['5.3', '% CPU'],
    ]);

    // 6. Concealed columns inside an offscreen anonymous group, inline action strips between rows, unnamed bounded columns
    //    under narrow action buttons, transparent cell wrappers, and single-column anonymous header groups all resolve cleanly.
    const edgeCases = projectSnapshot(
      {
        snapshot_id: 's6',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'table',
              name: 'ConcealedCols',
              children: [
                {
                  role: 'group',
                  states: ['offscreen'],
                  children: [
                    { role: 'column', name: 'Old', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'column', name: 'Amount', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process', ref_id: '@s6:c1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s6:c2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    {
                      role: 'group',
                      children: [
                        { role: 'cell', name: 'Safari', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                        { role: 'cell', name: '4.8', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              role: 'table',
              name: 'InlineActions',
              children: [
                {
                  role: 'group',
                  children: [
                    { role: 'button', name: 'Process', ref_id: '@s6:i1', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                    { role: 'button', name: '% CPU', ref_id: '@s6:i2', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  bounds: { x: 0, y: 40, width: 210, height: 18 },
                  children: [
                    { role: 'cell', name: 'Row0', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '1.0', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'group',
                  name: 'RowActions',
                  children: [
                    { role: 'button', name: 'Refresh', ref_id: '@s6:ia1', bounds: { x: 0, y: 60, width: 150, height: 18 } },
                    { role: 'button', name: 'Delete', ref_id: '@s6:ia2', bounds: { x: 150, y: 60, width: 60, height: 18 } },
                  ],
                },
                {
                  role: 'row',
                  bounds: { x: 0, y: 80, width: 210, height: 18 },
                  children: [
                    { role: 'cell', name: 'Row1', bounds: { x: 0, y: 80, width: 150, height: 18 } },
                    { role: 'cell', name: '2.0', bounds: { x: 150, y: 80, width: 60, height: 18 } },
                  ],
                },
              ],
            },
            {
              role: 'table',
              name: 'UnnamedColsWithNarrowActions',
              children: [
                { role: 'button', name: 'Add', ref_id: '@s6:n1', bounds: { x: 0, y: 0, width: 40, height: 18 } },
                { role: 'button', name: 'Remove', ref_id: '@s6:n2', bounds: { x: 45, y: 0, width: 50, height: 18 } },
                { role: 'column', bounds: { x: 0, y: 20, width: 150, height: 20 } },
                { role: 'column', bounds: { x: 150, y: 20, width: 60, height: 20 } },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Safari', bounds: { x: 0, y: 40, width: 150, height: 18 } },
                    { role: 'cell', name: '4.8', bounds: { x: 150, y: 40, width: 60, height: 18 } },
                  ],
                },
              ],
            },
            {
              role: 'table',
              name: 'SingleColumnAnonHeader',
              children: [
                {
                  role: 'group',
                  name: 'Actions',
                  children: [{ role: 'button', name: 'Add', ref_id: '@s6:s0', bounds: { x: 0, y: 0, width: 150, height: 18 } }],
                },
                {
                  role: 'group',
                  children: [{ role: 'button', name: 'Name', ref_id: '@s6:s1', bounds: { x: 0, y: 20, width: 150, height: 18 } }],
                },
                {
                  role: 'row',
                  children: [{ role: 'textfield', ref_id: '@s6:sc1', value: 'Alpha', bounds: { x: 0, y: 40, width: 150, height: 18 } }],
                },
              ],
            },
            {
              role: 'table',
              name: 'HeaderlessSingleColumnNamedAction',
              children: [
                {
                  role: 'group',
                  name: 'Actions',
                  children: [{ role: 'button', name: 'Add', ref_id: '@s6:ha1', bounds: { x: 0, y: 0, width: 150, height: 18 } }],
                },
                {
                  role: 'row',
                  children: [{ role: 'textfield', ref_id: '@s6:hac1', value: 'Alpha', bounds: { x: 0, y: 40, width: 150, height: 18 } }],
                },
              ],
            },
            {
              role: 'table',
              name: 'HeaderlessSingleColumnNarrowAnonAction',
              children: [
                {
                  role: 'group',
                  children: [{ role: 'button', name: 'Add', ref_id: '@s6:na1', bounds: { x: 0, y: 0, width: 40, height: 18 } }],
                },
                {
                  role: 'row',
                  children: [{ role: 'textfield', ref_id: '@s6:nac1', value: 'Alpha', bounds: { x: 0, y: 40, width: 150, height: 18 } }],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const edgeTables = all(edgeCases.root).filter((node) => node.role === 'table');
    expect(all(edgeTables[0]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Safari', 'Process'],
      ['4.8', '% CPU'],
    ]);
    expect(all(edgeTables[1]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Row0', 'Process'],
      ['1.0', '% CPU'],
    ]);
    expect(all(edgeTables[2]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Safari', undefined],
      ['4.8', undefined],
    ]);
    expect(all(edgeTables[3]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['Alpha', 'Name'],
    ]);
    expect(all(edgeTables[4]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['Alpha', undefined],
    ]);
    expect(all(edgeTables[5]!).find((node) => node.role === 'row')?.children?.map((cell) => [cell.value, cell.attributes?.['column']])).toEqual([
      ['Alpha', undefined],
    ]);
  });

  it('handles partial header/cell bounds consistently and refuses to mislabel non-overlapping or shifted cells', () => {
    const { root } = projectSnapshot(
      {
        snapshot_id: 's1',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            // Middle header lacks bounds: equal-count row with consistent geometric matches falls back for column 1.
            {
              role: 'table',
              name: 'PartialHeader',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'column', name: 'Name', bounds: { x: 0, y: 0, width: 100, height: 20 } },
                    { role: 'column', name: 'Metric' },
                    { role: 'column', name: 'Status', bounds: { x: 200, y: 0, width: 100, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'Safari', bounds: { x: 0, y: 20, width: 100, height: 20 } },
                    { role: 'cell', name: '4.8', bounds: { x: 100, y: 20, width: 100, height: 20 } },
                    { role: 'cell', name: 'Running', bounds: { x: 200, y: 20, width: 100, height: 20 } },
                  ],
                },
              ],
            },
            // Horizontally scrolled cells with bounds overlapping no bounded header must not receive positional guesses.
            {
              role: 'table',
              name: 'Scrolled',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'column', name: 'A', bounds: { x: 0, y: 0, width: 100, height: 20 } },
                    { role: 'column', name: 'B', bounds: { x: 100, y: 0, width: 100, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: 'x', bounds: { x: 500, y: 20, width: 50, height: 20 } },
                    { role: 'cell', name: 'y', bounds: { x: 600, y: 20, width: 50, height: 20 } },
                  ],
                },
              ],
            },
            // Cell 0 matches column 1 geometrically: inconsistent positional alignment must not label unbounded cell 1 as column 1 too.
            {
              role: 'table',
              name: 'Shifted',
              children: [
                {
                  role: 'row',
                  children: [
                    { role: 'column', name: 'Process', bounds: { x: 0, y: 0, width: 150, height: 20 } },
                    { role: 'column', name: '% CPU', bounds: { x: 150, y: 0, width: 60, height: 20 } },
                  ],
                },
                {
                  role: 'row',
                  children: [
                    { role: 'cell', name: '4.8', bounds: { x: 155, y: 20, width: 50, height: 20 } },
                    { role: 'cell', name: 'Safari' },
                  ],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const tables = all(root).filter((node) => node.role === 'table');
    const partialRow = tables[0]?.children?.[1];
    expect(partialRow?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['Safari', 'Name'],
      ['4.8', 'Metric'],
      ['Running', 'Status'],
    ]);
    const scrolledRow = tables[1]?.children?.[1];
    expect(scrolledRow?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['x', undefined],
      ['y', undefined],
    ]);
    const shiftedRow = tables[2]?.children?.[1];
    expect(shiftedRow?.children?.map((cell) => [cell.name, cell.attributes?.['column']])).toEqual([
      ['4.8', '% CPU'],
      ['Safari', undefined],
    ]);
  });

  it('sorts scrambled static-text summary panels into visual row reading order when forObservation is set, leaving default locator order unchanged', () => {
    const scrambledFooter = [
      { role: 'statictext', value: '74.12%', bounds: { x: 95, y: 444, width: 45, height: 14 } },
      { role: 'statictext', value: '프로세스:', bounds: { x: 310, y: 424, width: 55, height: 14 } },
      { role: 'statictext', value: '대기:', bounds: { x: 20, y: 445, width: 35, height: 14 } },
      { role: 'statictext', value: '16.63%', bounds: { x: 95, y: 423, width: 45, height: 14 } },
      { role: 'statictext', value: '9.25%', bounds: { x: 95, y: 404, width: 45, height: 14 } },
      { role: 'statictext', value: '사용자:', bounds: { x: 20, y: 424, width: 45, height: 14 } },
      { role: 'statictext', value: '시스템:', bounds: { x: 20, y: 405, width: 45, height: 14 } },
      { role: 'statictext', value: '8,350', bounds: { x: 380, y: 404, width: 40, height: 14 } },
      { role: 'statictext', value: '2,229', bounds: { x: 380, y: 424, width: 40, height: 14 } },
      { role: 'statictext', value: 'CPU 로드', bounds: { x: 185, y: 444, width: 60, height: 14 } },
      { role: 'statictext', value: '스레드:', bounds: { x: 310, y: 404, width: 45, height: 14 } },
    ];
    const expected = ['시스템:', '9.25%', '스레드:', '8,350', '사용자:', '16.63%', '프로세스:', '2,229', '대기:', '74.12%', 'CPU 로드'];

    const rawNamed = { snapshot_id: 's1', tree: { role: 'window', name: 'Activity Monitor', children: [{ role: 'group', name: 'CPU Summary', children: scrambledFooter }] } };
    const locatorTree = projectSnapshot(rawNamed, minter());
    expect(locatorTree.root.children?.[0]?.children?.map((child) => child.text)).toEqual(scrambledFooter.map((entry) => entry.value));
    const percentMatches = resolveExpression(
      { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: '%', exact: false } } },
      [locatorTree.root],
    );
    expect(percentMatches.map((node) => node.text)).toEqual(['74.12%', '16.63%', '9.25%']);

    const namedGroup = projectSnapshot(rawNamed, minter(), { forObservation: true });
    expect(namedGroup.root.children?.[0]?.children?.map((child) => child.text)).toEqual(expected);

    const anonymousGroup = projectSnapshot(
      {
        snapshot_id: 's2',
        tree: {
          role: 'window',
          name: 'Activity Monitor',
          children: [
            { role: 'button', name: 'Quit', ref_id: '@s2:b1', bounds: { x: 10, y: 10, width: 50, height: 20 } },
            { role: 'group', children: scrambledFooter },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(anonymousGroup.root.children?.map((child) => child.text)).toEqual(['Quit', ...expected]);
  });

  it('never reorders groups containing interactive controls, non-leaf headings, or unbounded static text, and protects pairs beside a tall icon', () => {
    const interactiveGroup = projectSnapshot(
      {
        snapshot_id: 's1',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'group',
              name: 'Actions',
              children: [
                { role: 'statictext', value: 'Right', bounds: { x: 200, y: 10, width: 40, height: 14 } },
                { role: 'button', name: 'Left', ref_id: '@s1:e1', bounds: { x: 20, y: 10, width: 40, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(interactiveGroup.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Right', 'Left']);

    const headingWithLinks = projectSnapshot(
      {
        snapshot_id: 's1b',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'group',
              name: 'Nav',
              children: [
                {
                  role: 'heading',
                  bounds: { x: 200, y: 10, width: 60, height: 16 },
                  children: [{ role: 'link', name: 'Docs', ref_id: '@s1b:l1', bounds: { x: 200, y: 10, width: 60, height: 16 } }],
                },
                {
                  role: 'heading',
                  bounds: { x: 20, y: 10, width: 60, height: 16 },
                  children: [{ role: 'link', name: 'Home', ref_id: '@s1b:l2', bounds: { x: 20, y: 10, width: 60, height: 16 } }],
                },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    const links = resolveExpression(
      { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'link', exact: true } } },
      [headingWithLinks.root],
    );
    expect(links.map((node) => node.name)).toEqual(['Docs', 'Home']);

    const unboundedGroup = projectSnapshot(
      {
        snapshot_id: 's2',
        tree: {
          role: 'window',
          name: 'W',
          children: [
            {
              role: 'group',
              name: 'Summary',
              children: [
                { role: 'statictext', value: 'Second', bounds: { x: 200, y: 10, width: 40, height: 14 } },
                { role: 'statictext', value: 'First' },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(unboundedGroup.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Second', 'First']);

    // A tall icon beside already-ordered label/value pairs does not trigger reordering or collapse the two rows.
    const orderedWithTallIcon = projectSnapshot(
      {
        snapshot_id: 's3',
        tree: {
          role: 'window',
          name: 'Storage',
          children: [
            {
              role: 'group',
              name: 'Disk Info',
              children: [
                { role: 'statictext', value: 'Capacity:', bounds: { x: 60, y: 20, width: 80, height: 16 } },
                { role: 'statictext', value: '500 GB', bounds: { x: 150, y: 20, width: 60, height: 16 } },
                { role: 'statictext', value: 'Available:', bounds: { x: 60, y: 38, width: 80, height: 16 } },
                { role: 'statictext', value: '200 GB', bounds: { x: 150, y: 38, width: 60, height: 16 } },
                { role: 'image', name: 'Disk', bounds: { x: 0, y: 0, width: 50, height: 50 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(orderedWithTallIcon.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Capacity:', '500 GB', 'Available:', '200 GB', 'Disk']);

    // Even when text pairs ARE scrambled beside a tall icon, the icon never merges the two text rows together.
    const scrambledWithTallIcon = projectSnapshot(
      {
        snapshot_id: 's4',
        tree: {
          role: 'window',
          name: 'Storage',
          children: [
            {
              role: 'group',
              name: 'Disk Info',
              children: [
                { role: 'statictext', value: '200 GB', bounds: { x: 150, y: 38, width: 60, height: 16 } },
                { role: 'statictext', value: '500 GB', bounds: { x: 150, y: 20, width: 60, height: 16 } },
                { role: 'image', name: 'Disk', bounds: { x: 0, y: 0, width: 50, height: 50 } },
                { role: 'statictext', value: 'Available:', bounds: { x: 60, y: 38, width: 80, height: 16 } },
                { role: 'statictext', value: 'Capacity:', bounds: { x: 60, y: 20, width: 80, height: 16 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(scrambledWithTallIcon.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Disk', 'Capacity:', '500 GB', 'Available:', '200 GB']);

    // Column-major stat tiles and multi-column prose keep their existing order.
    const statTiles = projectSnapshot(
      {
        snapshot_id: 's5',
        tree: {
          role: 'window',
          name: 'Stats',
          children: [
            {
              role: 'group',
              name: 'Metrics',
              children: [
                { role: 'statictext', value: 'Downloads', bounds: { x: 0, y: 0, width: 80, height: 14 } },
                { role: 'statictext', value: '1,234', bounds: { x: 0, y: 20, width: 80, height: 14 } },
                { role: 'statictext', value: 'Revenue', bounds: { x: 120, y: 0, width: 80, height: 14 } },
                { role: 'statictext', value: '$5,678', bounds: { x: 120, y: 20, width: 80, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(statTiles.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Downloads', '1,234', 'Revenue', '$5,678']);

    // RTL label/value rows keep their right-to-left reading order.
    const rtlSummary = projectSnapshot(
      {
        snapshot_id: 's6',
        tree: {
          role: 'window',
          name: 'RTL',
          children: [
            {
              role: 'group',
              name: 'Summary',
              children: [
                { role: 'statictext', value: 'מעבד:', bounds: { x: 300, y: 20, width: 45, height: 14 } },
                { role: 'statictext', value: '12%', bounds: { x: 240, y: 20, width: 40, height: 14 } },
                { role: 'statictext', value: 'זיכרון:', bounds: { x: 300, y: 40, width: 45, height: 14 } },
                { role: 'statictext', value: '4 GB', bounds: { x: 240, y: 40, width: 40, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(rtlSummary.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['מעבד:', '12%', 'זיכרון:', '4 GB']);

    // A tall heading spanning two short detail rows never merges both rows into one band.
    const tallHeadingBesidePairs = projectSnapshot(
      {
        snapshot_id: 's7',
        tree: {
          role: 'window',
          name: 'Storage',
          children: [
            {
              role: 'group',
              name: 'Panel',
              children: [
                { role: 'statictext', value: '200 GB', bounds: { x: 150, y: 38, width: 60, height: 14 } },
                { role: 'heading', value: 'Disk Info', bounds: { x: 0, y: 16, width: 50, height: 38 } },
                { role: 'statictext', value: '500 GB', bounds: { x: 150, y: 20, width: 60, height: 14 } },
                { role: 'statictext', value: 'Available:', bounds: { x: 60, y: 38, width: 80, height: 14 } },
                { role: 'statictext', value: 'Capacity:', bounds: { x: 60, y: 20, width: 80, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(tallHeadingBesidePairs.root.children?.[0]?.children?.map((child) => child.text)).toEqual([
      'Disk Info',
      'Capacity:',
      '500 GB',
      'Available:',
      '200 GB',
    ]);

    // A tall heading whose vertical midpoint falls between two slightly offset boxes on one visual row does not split that row.
    const tallHeadingBetweenRowBoxes = projectSnapshot(
      {
        snapshot_id: 's7b',
        tree: {
          role: 'window',
          name: 'Storage',
          children: [
            {
              role: 'group',
              name: 'Panel',
              children: [
                { role: 'statictext', value: '200 GB', bounds: { x: 150, y: 38, width: 60, height: 14 } },
                { role: 'heading', value: 'Disk Info', bounds: { x: 0, y: 8, width: 50, height: 39 } },
                { role: 'statictext', value: '500 GB', bounds: { x: 150, y: 20, width: 60, height: 14 } },
                { role: 'statictext', value: 'Available:', bounds: { x: 60, y: 39, width: 80, height: 14 } },
                { role: 'statictext', value: 'Capacity:', bounds: { x: 60, y: 21, width: 80, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(tallHeadingBetweenRowBoxes.root.children?.[0]?.children?.map((child) => child.text)).toEqual([
      'Disk Info',
      'Capacity:',
      '500 GB',
      'Available:',
      '200 GB',
    ]);

    // Small status icons centered vertically on each text row stay paired with their own row rather than sorting before the next row.
    const inlineIcons = projectSnapshot(
      {
        snapshot_id: 's8',
        tree: {
          role: 'window',
          name: 'Status',
          children: [
            {
              role: 'group',
              name: 'Health',
              children: [
                { role: 'statictext', value: '16 GB', bounds: { x: 100, y: 30, width: 50, height: 14 } },
                { role: 'image', name: 'Warning', bounds: { x: 0, y: 11, width: 12, height: 12 } },
                { role: 'statictext', value: 'Memory:', bounds: { x: 20, y: 30, width: 60, height: 14 } },
                { role: 'image', name: 'OK', bounds: { x: 0, y: 31, width: 12, height: 12 } },
                { role: 'statictext', value: '12%', bounds: { x: 100, y: 10, width: 40, height: 14 } },
                { role: 'statictext', value: 'CPU:', bounds: { x: 20, y: 10, width: 40, height: 14 } },
              ],
            },
          ],
        },
      },
      minter(),
      { forObservation: true },
    );
    expect(inlineIcons.root.children?.[0]?.children?.map((child) => child.text)).toEqual(['Warning', 'CPU:', '12%', 'OK', 'Memory:', '16 GB']);
  });
});
