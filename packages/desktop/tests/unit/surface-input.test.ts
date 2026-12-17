import { EngineError, FIRST_SCREEN, type EngineCall, type SemanticNode } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alive, failure, snapshotAnswer, type Answer, type FakeDriver, type Scenario, type Scripted } from '../helpers/fake-driver.ts';
import { cleanUp, last, launched, operation, signal, gone, ok, windows, renamed, screen, testId, inputs } from '../helpers/surface.ts';

afterEach(cleanUp);

describe('DesktopSurface: acting', () => {
  it('fills a field with the value as a call argument, never through another process', async () => {
    const { surface, fake, byTestId } = await launched({});
    await surface.perform(byTestId('password'), { kind: 'fill', value: 'hunter2', sensitive: true }, operation());
    const fill = last<{ ref: string; action: string; value: string; timeoutMs: number }>(fake, 'act')!;
    expect(fill).toMatchObject({ ref: '@s1y1hxmo5pexrl:e2', action: 'setValue', value: 'hunter2' });
    // The driver's own wait is what is left of the operation's budget.
    expect(fill.timeoutMs).toBeGreaterThan(9_000);
    expect(fill.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it('leaves whether a box needs checking to the driver, which reads its live state', async () => {
    const { surface, fake, byTestId } = await launched({});
    await surface.perform(byTestId('remember'), { kind: 'check' }, operation());
    await surface.perform(byTestId('remember'), { kind: 'uncheck' }, operation());
    expect(fake.acted()).toEqual(['check', 'uncheck']);
  });

  it('unchecks a mixed checkbox, whose state is neither checked nor unchecked', async () => {
    const mixed = JSON.parse(JSON.stringify(snapshotAnswer('macos/appkit-form')).replace('"value":"0"', '"value":"2","states":["indeterminate"]')) as Answer;
    const { surface, fake, byTestId } = await launched({ snapshot: [mixed] });
    await surface.perform(byTestId('remember'), { kind: 'uncheck' }, operation());
    expect(fake.acted()).toEqual(['uncheck']);
  });

  it('maps each control action onto the driver action that performs it', async () => {
    const { surface, fake, byTestId } = await launched({}, { options: { physicalInput: true } });
    const signIn = byTestId('sign-in');
    for (const kind of ['tap', 'doubleTap', 'secondaryTap', 'focus', 'clear', 'hover'] as const) await surface.perform(signIn, { kind }, operation());
    expect(fake.acted()).toEqual(['click', 'doubleClick', 'rightClick', 'focus', 'clear', 'hover']);
  });

  it('refuses to act on the window but to swipe or bring it into view', async () => {
    const { surface } = await launched({});
    await expect(surface.perform({ id: 'root', revision: '' }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('refuses to act on a node the driver gave no ref', async () => {
    const read = screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'statictext', value: 'Hello', bounds: { x: 10, y: 10, width: 50, height: 20 } }] });
    const { surface, fake } = await launched({ snapshot: [read] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await expect(surface.perform(observed.root.children![0]!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(fake)).toEqual([]);
  });

  it('double-clicks a node with no ref only while a fresh read still holds it where it was, never what replaced it', async () => {
    const form = (child: Record<string, unknown>) => screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ bounds: { x: 10, y: 10, width: 50, height: 20 }, ...child }] });
    const label = form({ role: 'statictext', value: 'Hello' });
    const replaced = form({ role: 'button', name: 'Delete', ref_id: '@s:e9' });
    const swapped = await launched({ snapshot: [label, label, replaced] }, { observe: false, options: { physicalInput: true } });
    const [hello] = (await swapped.surface.observe(operation(), undefined)).root.children!;
    await expect(swapped.surface.perform(hello!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(inputs(swapped.fake)).toEqual([]);
    const placed = windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 0, y: 0, width: 200, height: 200 } }]);
    const still = await launched({ snapshot: [label], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const [shown] = (await still.surface.observe(operation(), undefined)).root.children!;
    await still.surface.perform(shown!.ref, { kind: 'doubleTap' }, operation());
    expect(inputs(still.fake)).toEqual(['focusWindow', 'pointer']);
  });

  it('refuses a tap on a control the read found off screen, and scrolls one into view first when it can', async () => {
    const at = (hidden: boolean, actions: string[], role = 'button') =>
      screen('w-mine', {
        name: 'Form',
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        children: [{ role, name: 'Top', ref_id: '@s:e1', available_actions: actions, ...(hidden ? { states: ['offscreen'] } : {}), bounds: { x: 10, y: -40, width: 50, height: 20 } }],
      });
    const every = (node: SemanticNode): SemanticNode[] => [node, ...(node.children ?? []).flatMap(every)];
    // No scroll action: accessibility would press it all the same, out of the user's reach.
    const stuck = await launched({ snapshot: [at(true, ['Click'])] }, { observe: false });
    const top = every((await stuck.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    await expect(stuck.surface.perform(top!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(stuck.fake.of('act')).toEqual([]);
    // A scroll action: the driver scrolls it into view and answers once it shows, then it is pressed. A look-alike
    // that the scroll moved is not looked for again by its place, which changed.
    const twins = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        { role: 'button', name: 'Delete', ref_id: '@s:e1', available_actions: ['Click', 'ScrollTo'], bounds: { x: 10, y: 10, width: 50, height: 20 } },
        { role: 'button', name: 'Delete', ref_id: '@s:e2', available_actions: ['Click', 'ScrollTo'], states: ['offscreen'], bounds: { x: 10, y: 400, width: 50, height: 20 } },
      ],
    });
    const scrolls = await launched({ snapshot: [twins] }, { observe: false });
    const second = every((await scrolls.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    await scrolls.surface.perform(second!.ref, { kind: 'tap' }, operation());
    expect(scrolls.fake.of('act').map((call) => call.args[0] as { ref: string; action: string })).toEqual([
      expect.objectContaining({ ref: '@s:e2', action: 'scrollTo' }),
      expect.objectContaining({ ref: '@s:e2', action: 'click' }),
    ]);
    // The scroll changed the app: a click that then fails, even as a stale ref, is never retried as if nothing happened.
    const moved = await launched({ snapshot: [twins], act: [ok({}), failure('STALE_REF', 'not_delivered')] }, { observe: false });
    const stale = every((await moved.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    // The message names the click once.
    await expect(moved.surface.perform(stale!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/^click: (?!click).* \(an earlier command of this step changed the app\)$/) });
    // A secondary tap goes to the driver alone, which checks the context menu live before it scrolls: the observed
    // actions may come from a read that stalled.
    const plain = await launched({ snapshot: [twins] }, { observe: false });
    const hiddenPlain = every((await plain.surface.observe(operation(), undefined)).root).filter((node) => node.name === 'Delete')[1];
    await plain.surface.perform(hiddenPlain!.ref, { kind: 'secondaryTap' }, operation());
    expect(plain.fake.acted()).toEqual(['rightClick']);
    // A check goes to the driver, which reads the box first: one already right gets nothing, and one it must press out
    // of view is scrolled into view or refused there.
    const box = await launched({ snapshot: [at(true, ['Click', 'Check'], 'checkbox')] }, { observe: false });
    const hiddenBox = every((await box.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    await box.surface.perform(hiddenBox!.ref, { kind: 'check' }, operation());
    expect(box.fake.of('act').map((call) => (call.args[0] as { action: string }).action)).toEqual(['check']);
    // A button in a row the list holds out of view is hidden by the scroll area alone: it is scrolled into view too.
    const inRow = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        {
          role: 'group',
          name: 'Row',
          states: ['offscreen'],
          bounds: { x: 0, y: 300, width: 200, height: 30 },
          children: [{ role: 'button', name: 'Remove', ref_id: '@s:e3', available_actions: ['Click', 'ScrollTo'], states: ['offscreen'], bounds: { x: 10, y: 305, width: 50, height: 20 } }],
        },
      ],
    });
    const nested = await launched({ snapshot: [inRow] }, { observe: false });
    const remove = every((await nested.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Remove');
    await nested.surface.perform(remove!.ref, { kind: 'tap' }, operation());
    expect(nested.fake.of('act').map((call) => (call.args[0] as { action: string }).action)).toEqual(['scrollTo', 'click']);
    // Hidden for another reason than a scroll: no scroll shows a minimized window's control or one with no size, so
    // each is refused at once, though both offer ScrollTo.
    const minimized = await launched(
      { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-mine', visible: false, minimized: true }])], snapshot: [at(false, ['Click', 'ScrollTo'])] },
      { observe: false },
    );
    const folded = every((await minimized.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Top');
    expect(folded?.states?.hidden).toBe(true);
    await expect(minimized.surface.perform(folded!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(minimized.fake.of('act')).toEqual([]);
    const flat = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'button', name: 'Flat', ref_id: '@s:e1', available_actions: ['Click', 'ScrollTo'], bounds: { x: 10, y: 10, width: 0, height: 20 } }],
    });
    const zero = await launched({ snapshot: [flat] }, { observe: false });
    const none = every((await zero.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Flat');
    await expect(zero.surface.perform(none!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
    expect(zero.fake.of('act')).toEqual([]);
  });

  it('refuses to double-click a node with no ref whose center is a control inside it, and hovers it', async () => {
    const row = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'group', name: 'Row', bounds: { x: 10, y: 10, width: 100, height: 50 }, children: [{ role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 50, y: 25, width: 20, height: 20 } }] }],
    });
    const placed = windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 0, y: 0, width: 200, height: 200 } }]);
    const { surface, fake } = await launched({ snapshot: [row], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const every = (node: SemanticNode): SemanticNode[] => [node, ...(node.children ?? []).flatMap(every)];
    const group = every((await surface.observe(operation(), undefined)).root).find((node) => node.role === 'group' && node.name === 'Row');
    await expect(surface.perform(group!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/button is at the center of node/) });
    expect(inputs(fake)).toEqual([]);
    await surface.perform(group!.ref, { kind: 'hover' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([60, 35, 'hover']);
    // A hover presses nothing: the driver is not told to refuse a control under it.
    expect(fake.pointerOptions.at(-1)?.target?.content).toBeUndefined();
    // A child button that reaches past its group's box is inside it all the same.
    const wide = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'group', name: 'Row', bounds: { x: 20, y: 20, width: 80, height: 30 }, children: [{ role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 50, y: 20, width: 80, height: 30 } }] }],
    });
    const past = await launched({ snapshot: [wide], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const wideRow = every((await past.surface.observe(operation(), undefined)).root).find((node) => node.role === 'group' && node.name === 'Row');
    await expect(past.surface.perform(wideRow!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(past.fake)).toEqual([]);
    // So is a sibling control laid over the node's center: it is what a click there reaches.
    const laid = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        { role: 'statictext', value: 'Notes', bounds: { x: 10, y: 10, width: 100, height: 20 } },
        { role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 50, y: 5, width: 20, height: 30 } },
      ],
    });
    const over = await launched({ snapshot: [laid], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const notes = every((await over.surface.observe(operation(), undefined)).root).find((node) => node.role === 'text' || node.name === 'Notes');
    await expect(over.surface.perform(notes!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(over.fake)).toEqual([]);
    // A button scrolled out of its list is not under the pointer, whatever box it keeps.
    const scrolled = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [
        { role: 'statictext', value: 'Notes', bounds: { x: 10, y: 10, width: 100, height: 20 } },
        { role: 'button', name: 'Delete', ref_id: '@s:e9', states: ['offscreen'], bounds: { x: 50, y: 5, width: 20, height: 30 } },
      ],
    });
    const away = await launched({ snapshot: [scrolled], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const visible = every((await away.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Notes');
    await away.surface.perform(visible!.ref, { kind: 'doubleTap' }, operation());
    expect(away.fake.of('pointer').at(-1)?.args).toEqual([60, 20, 'doubleTap']);
    // A read stopped at the depth limit may have left out the control at the center.
    const deep = screen('w-mine', {
      name: 'Form',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      children: [{ role: 'group', name: 'Row', bounds: { x: 10, y: 10, width: 100, height: 50 }, children_count: 1 }],
    });
    const cut = await launched({ snapshot: [deep], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const shallow = every((await cut.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Row');
    await expect(cut.surface.perform(shallow!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', message: expect.stringMatching(/read only in part/) });
    expect(inputs(cut.fake)).toEqual([]);
    // Text inside a button is the button's: a double-click there presses it. Text in a selectable row is not.
    const labelled = (role: string, actions: string[]) =>
      screen('w-mine', {
        name: 'Form',
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        children: [{ role, name: 'Holder', ref_id: '@s:e9', available_actions: actions, bounds: { x: 10, y: 10, width: 100, height: 20 }, children: [{ role: 'statictext', value: 'Inner', bounds: { x: 10, y: 10, width: 100, height: 20 } }] }],
      });
    const button = await launched({ snapshot: [labelled('button', ['Click'])], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const inButton = every((await button.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Inner');
    await expect(button.surface.perform(inButton!.ref, { kind: 'doubleTap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    const selectable = await launched({ snapshot: [labelled('row', ['Click'])], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const inRow = every((await selectable.surface.observe(operation(), undefined)).root).find((node) => node.name === 'Inner');
    await selectable.surface.perform(inRow!.ref, { kind: 'doubleTap' }, operation());
    expect(selectable.fake.pointerOptions.at(-1)?.target).toMatchObject({ content: true });
  });

  it('double-clicks a node with a stable id where a fresh read finds it, never the box it was read with', async () => {
    const at = (x: number) =>
      screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'statictext', value: 'Hello', native_id: { kind: 'ax_identifier', value: 'hello' }, bounds: { x, y: 10, width: 50, height: 20 } }, ...(x === 10 ? [] : [{ role: 'button', name: 'Delete', ref_id: '@s:e9', bounds: { x: 10, y: 10, width: 50, height: 20 } }])] });
    const placed = windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 0, y: 0, width: 200, height: 200 } }]);
    const { surface, fake } = await launched({ snapshot: [at(10), at(10), at(100)], listWindows: [placed] }, { observe: false, options: { physicalInput: true } });
    const [hello] = (await surface.observe(operation(), undefined)).root.children!;
    await surface.perform(hello!.ref, { kind: 'doubleTap' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([125, 20, 'doubleTap']);
  });

  it('reports a click the driver may have delivered as possibly committed, and one it refused by its code', async () => {
    const { surface, byTestId } = await launched({ act: [failure('ACTION_FAILED', 'delivered_unverified'), failure('ACTION_NOT_SUPPORTED', 'not_delivered'), failure('STALE_REF', 'not_delivered')] });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('reports an action still running when its budget ran out as possibly committed, and a cancelled one as cancelled', async () => {
    const { surface, byTestId } = await launched({ act: [{ ok: true, data: {}, sleepMs: 3_000 }] });
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, { ...operation(), timeoutMs: 600 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, { ...operation(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('sends nothing once the operation budget is spent', async () => {
    const { surface, fake, byTestId } = await launched({});
    await expect(surface.perform(byTestId('sign-in'), { kind: 'tap' }, { ...operation(), timeoutMs: 0 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(inputs(fake)).toEqual([]);
  });

  it('takes a visible window as in view, and refuses a minimized one', async () => {
    const shown = await launched({}, { observe: false });
    await shown.surface.perform({ id: 'root', revision: '' }, { kind: 'scrollIntoView' }, operation());
    const minimized = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true }]), windows(() => [{ id: 'w-mine', minimized: true, visible: false }])] }, { observe: false });
    await expect(minimized.surface.perform({ id: 'root', revision: '' }, { kind: 'scrollIntoView' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/not on screen/) });
  });

  it('scrolls nothing to bring visible static text into view, and refuses hidden text it cannot scroll to', async () => {
    const read = (states: readonly string[]) => screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'statictext', value: 'Sign in to the testbed', states, bounds: { x: 10, y: 10, width: 150, height: 20 } }] });
    const text = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Sign in to the testbed', exact: true } } } as const;
    const shown = await launched({ snapshot: [read([])] }, { observe: false });
    const [label] = await shown.surface.locate(text, operation());
    await shown.surface.perform(label!.ref, { kind: 'scrollIntoView' }, operation());
    expect(inputs(shown.fake)).toEqual([]);
    const away = await launched({ snapshot: [read(['offscreen'])] }, { observe: false });
    const [hidden] = await away.surface.locate(text, operation());
    await expect(away.surface.perform(hidden!.ref, { kind: 'scrollIntoView' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('takes a visible control that has no scroll action as in view, so an element screenshot of it does not fail', async () => {
    const read = (actions: readonly string[]) => screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'button', name: 'Sign in', ref_id: '@s:e1', available_actions: actions, bounds: { x: 10, y: 10, width: 50, height: 20 } }] });
    const plain = await launched({ snapshot: [read(['Click'])] }, { observe: false });
    await plain.surface.perform((await plain.surface.observe(operation(), undefined)).root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(plain.fake.acted()).toEqual([]);
    const scrolls = await launched({ snapshot: [read(['Click', 'ScrollTo'])] }, { observe: false });
    await scrolls.surface.perform((await scrolls.surface.observe(operation(), undefined)).root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(scrolls.fake.acted()).toEqual(['scrollTo']);
  });

  it('scrolls a control into view through the driver when it is hidden and has a ref', async () => {
    const read = screen('w-mine', { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [{ role: 'button', name: 'Far', ref_id: '@s:e1', states: ['offscreen'], bounds: { x: 10, y: 900, width: 50, height: 20 } }] });
    const { surface, fake } = await launched({ snapshot: [read] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await surface.perform(observed.root.children![0]!.ref, { kind: 'scrollIntoView' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s:e1', action: 'scrollTo' });
  });

  it('scrolls the window on a root swipe right after a restart, by its momentum', async () => {
    const scrollable = screen('w-mine', { name: 'List', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'scrollarea', ref_id: '@s9:e1', available_actions: ['Scroll'], scroll_axes: ['vertical', 'horizontal'] }] });
    const { surface, fake } = await launched({ snapshot: [scrollable] }, { observe: false });
    await surface.openApp(operation(), true);
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s9:e1', action: 'scroll', direction: 'down', pages: 0.5 });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'up', momentum: 'fast' }, operation());
    expect(last(fake, 'act')).toMatchObject({ direction: 'up', pages: 1.5 });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'left', momentum: 'slow' }, operation());
    expect(last(fake, 'act')).toMatchObject({ direction: 'left', pages: 0.75 });
  });

  it('scrolls the node that scrolls sideways on a root swipe left or right, and the one that scrolls up and down otherwise', async () => {
    const store = screen('w-mine', {
      name: 'Store',
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [
        { role: 'scrollarea', name: 'Carousel', ref_id: '@s:e1', available_actions: ['Scroll'], scroll_axes: ['horizontal'] },
        { role: 'scrollarea', name: 'List', ref_id: '@s:e2', available_actions: ['Scroll'], scroll_axes: ['vertical'] },
      ],
    });
    const { surface, fake } = await launched({ snapshot: [store] }, { observe: false });
    for (const [direction, ref] of [['left', '@s:e1'], ['right', '@s:e1'], ['up', '@s:e2'], ['down', '@s:e2']] as const) {
      await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction }, operation());
      expect(last(fake, 'act')).toMatchObject({ ref, action: 'scroll', direction });
    }
  });

  it('scrolls the window as it is now on a root swipe, not the container of an older observation', async () => {
    const read = (id: string) => screen('w-mine', { name: 'List', bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'scrollarea', name: id, ref_id: `@${id}:e1`, available_actions: ['Scroll'], scroll_axes: ['vertical'] }] });
    const { surface, fake } = await launched({ snapshot: [read('s1'), read('s1'), read('s2')] });
    await surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s2:e1', action: 'scroll' });
  });

  it('keeps every node of a screen larger than the binding cap', async () => {
    const buttons = Array.from({ length: 5_000 }, (_, index) => ({ role: 'button', name: `b${index}`, ref_id: `@s1:e${index}` }));
    const { surface, fake } = await launched({ snapshot: [screen('w-mine', { name: 'Big', children: buttons })] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await surface.perform(observed.root.children![0]!.ref, { kind: 'tap' }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s1:e0', action: 'click' });
  });

  it("waits out settle after an agent's action, and never after a test's own", async () => {
    const { surface, byTestId } = await launched({}, { options: { settle: 600 } });
    let started = Date.now();
    await surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation('agent'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    started = Date.now();
    await surface.perform(byTestId('sign-in'), { kind: 'tap' }, operation());
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('DesktopSurface: select', () => {
  it('selects an option by its label through the driver', async () => {
    const { surface, fake, byTestId } = await launched({});
    await surface.perform(byTestId('plan'), { kind: 'selectOption', value: '- None -' }, operation());
    await surface.perform(byTestId('plan'), { kind: 'selectOption', value: { value: 'Team' } }, operation());
    expect(fake.of('act').map((call) => call.args[0])).toEqual([expect.objectContaining({ action: 'select', value: '- None -' }), expect.objectContaining({ action: 'select', value: 'Team' })]);
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: { index: 1 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('reports an option the list does not have as missing', async () => {
    const { surface, fake, byTestId } = await launched({ act: [failure('ELEMENT_NOT_FOUND', 'not_delivered')] });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no option "Team"/) });
    expect(fake.acted()).toEqual(['select']);
  });

  it('names a menu the driver could not close after a select of a missing option', async () => {
    const { surface, byTestId } = await launched({ act: [failure('ELEMENT_NOT_FOUND', 'delivered_unverified', 'the list has no option "Enterprise", and its menu did not close', { menu: 'open' })] });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Enterprise' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/menu is still open/) });
  });

  it('reports a select that may have chosen something as possibly committed', async () => {
    const { surface, byTestId } = await launched({ act: [failure('ACTION_FAILED', 'delivered_unverified'), failure('ELEMENT_NOT_FOUND', 'delivered_unverified')] });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(surface.perform(byTestId('plan'), { kind: 'selectOption', value: 'Team' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.not.stringMatching(/menu is still open/) });
  });

  it('never types a missing option into an editable combo box as free text: a select there is refused, and nothing is sent', async () => {
    const editable = screen('w-mine', { name: 'Form', children: [{ role: 'combobox', name: 'Plan', ref_id: '@s5:e1', available_actions: ['Click', 'SetValue', 'SetFocus'] }] });
    const { surface, fake } = await launched({ snapshot: [editable] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await expect(surface.perform(observed.root.children![0]!.ref, { kind: 'selectOption', value: 'Enterprise' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/editable.*fill\(\)/) });
    expect(inputs(fake)).toEqual([]);
  });
});

describe('DesktopSurface: keys', () => {
  it('presses keys as driver combos into the window of the launched process, without physical input', async () => {
    const { surface, fake } = await launched({});
    await surface.pressKey('ControlOrMeta+a', operation());
    expect(last(fake, 'press')).toEqual({ pid: fake.pid, windowId: 'w-mine', combo: 'cmd+a', physical: false, backgroundEdits: true, inputId: expect.any(Number), clipboardHolder: expect.any(Number), timeoutMs: expect.any(Number) });
  });

  it("names itself to the driver's clipboard keeper on every key, and releases the clipboard before the app quits", async () => {
    const appRanAtRelease: boolean[] = [];
    const release: Scripted = (driver) => {
      appRanAtRelease.push(alive(driver.pid));
      return ok({ restored: true });
    };
    const { surface, fake } = await launched({ releaseClipboard: [release] });
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.pressKey('ControlOrMeta+v', operation());
    const presses = fake.of('press').map((call) => call.args[0] as { clipboardHolder?: number; inputId: number });
    const holder = presses[0]?.clipboardHolder;
    expect(presses.map((press) => press.clipboardHolder)).toEqual([expect.any(Number), holder]);
    // The holder is no key's input id, so cancelling a key's input never names it.
    expect(presses.map((press) => press.inputId)).not.toContain(holder);
    await surface.close(signal, 5_000);
    expect(fake.of('releaseClipboard').map((call) => call.args[0])).toEqual([holder]);
    // Released while the app still ran: an app that quits first hands the pasteboard the data it promised, a newer write.
    expect(appRanAtRelease).toEqual([true]);
  });

  it('names each attempt to the clipboard keeper anew, so a late release of one cannot end the next one\'s hold', async () => {
    const { surface, fake } = await launched({});
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    await surface.openApp(operation(), true);
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    const holders = fake.of('press').map((call) => (call.args[0] as { clipboardHolder?: number }).clipboardHolder);
    expect(holders).toEqual([expect.any(Number), expect.any(Number)]);
    expect(holders[1]).not.toBe(holders[0]);
    expect(fake.of('releaseClipboard').map((call) => call.args[0])).toEqual(holders);
  });

  it('gives the clipboard at most half the cleanup, so the app still quits when the release waits on another Copy', async () => {
    const { surface, fake, logs } = await launched({ releaseClipboard: [{ ok: true, data: { restored: true }, sleepMs: 5_000 }] });
    await surface.pressKey('ControlOrMeta+c', operation());
    const started = Date.now();
    await surface.close(signal, 2_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(logs).toContainEqual(expect.stringMatching(/could not be put back.*timed out/));
    expect(await gone(fake.pid)).toBe(true);
  });

  it('logs a clipboard that could not be put back, and still quits the app', async () => {
    const { surface, fake, logs } = await launched({ releaseClipboard: [failure('ACTION_FAILED', 'not_delivered', 'the clipboard held before the session\'s Copy or Cut could not be put back')] });
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    expect(logs).toContainEqual(expect.stringMatching(/could not be put back/));
    expect(await gone(fake.pid)).toBe(true);
  });

  it('keeps the text a background Copy took for the next Paste, never past the handle', async () => {
    const paste = (fake: FakeDriver) => (last<{ paste?: string }>(fake, 'press') ?? {}).paste;
    const { surface, fake } = await launched({ press: [ok({}), ok({ copied: 'hello' }), ok({}), failure('ACTION_FAILED', 'not_delivered', 'no text is selected'), ok({})] });
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
    await surface.pressKey('ControlOrMeta+c', operation());
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBe('hello');
    // Only this engine keeps the text a Copy takes, so only it asks the driver for the edits.
    expect(last(fake, 'press')).toMatchObject({ backgroundEdits: true });
    // A Copy that failed took nothing: the text copied before it stays.
    await expect(surface.pressKey('ControlOrMeta+c', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBe('hello');
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
  });

  it('drops the text of a Copy that answers after its handle closed, so the next handle cannot paste it', async () => {
    const paste = (fake: FakeDriver) => (last<{ paste?: string }>(fake, 'press') ?? {}).paste;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { surface, fake } = await launched({ press: [{ ...ok({ copied: 'late' }), until: held }, ok({})] });
    surface.open({});
    const copy = surface.pressKey('ControlOrMeta+c', operation());
    // Closed once the Copy reached the driver: a press whose handle closed before that sends nothing at all.
    await vi.waitFor(() => expect(fake.of('press')).toHaveLength(1));
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    // The Copy answers only now, after the next handle opened.
    answer();
    await copy;
    await surface.pressKey('ControlOrMeta+v', operation());
    expect(paste(fake)).toBeUndefined();
  });

  it('sends no key for a press whose handle closed and reopened while it read the windows', async () => {
    let held: Promise<void> | undefined;
    let answer!: () => void;
    // The one read after `held` is set waits until the test answers it; every other answers at once.
    const heldOnce: Scripted = (fake) => {
      const until = held;
      held = undefined;
      return { ...ok([{ id: 'w-mine', title: 'Spike Form', pid: fake.pid, is_focused: true }]), ...(until === undefined ? {} : { until }) };
    };
    const { surface, fake } = await launched({ listWindows: [heldOnce], press: [ok({ copied: 'late' }), ok({})] }, { observe: false });
    surface.open({});
    held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const copy = surface.pressKey('ControlOrMeta+c', operation());
    await surface.close(signal, 5_000);
    surface.open({});
    await surface.openApp(operation(), true);
    answer();
    await expect(copy).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/closed before the key went to the driver; nothing was sent/) });
    expect(fake.of('press')).toEqual([]);
  });

  it('presses keys through the real keyboard with physicalInput', async () => {
    const { surface, fake } = await launched({}, { options: { physicalInput: true } });
    await surface.pressKey('Enter', operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'return', physical: true });
  });

  it("refuses a key the driver could not send to the app's key window, and says nothing was sent", async () => {
    const unconfirmed = failure('ACTION_FAILED', 'not_delivered', 'the window is not the key window', { cause: 'exact_window_focus_unconfirmed' });
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], press: [unconfirmed] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Tab' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/key window.*nothing was sent/) });
    await expect(surface.pressKey('Enter', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(fake.of('press').map((call) => (call.args[0] as { combo: string; windowId: string }).combo)).toEqual(['tab', 'return']);
  });

  it('presses a key into a control only while it holds focus, and into its own window', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    const username = byTestId('username');
    const snapshotsBefore = fake.of('snapshot').length;
    await surface.perform(username, { kind: 'press', key: 'Enter' }, operation());
    expect(inputs(fake)).toEqual(['focus', 'press return']);
    // The driver sends the key only while the control's own element still holds the app's focus, checked right before it goes.
    expect(last(fake, 'press')).toMatchObject({ windowId: 'w-mine', focusedRef: (last(fake, 'act') as { ref: string }).ref });
    // Whether it still holds focus is the driver's to tell, by the element itself: the window is not read again for it.
    expect(fake.of('snapshot')).toHaveLength(snapshotsBefore);
  });

  it("brings a control's window forward before it focuses the control for a physical press", async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] }, { options: { physicalInput: true } });
    await surface.perform(byTestId('username'), { kind: 'press', key: 'Enter' }, operation());
    // The window comes forward first, so a control in a window another held the keyboard from can take focus.
    expect(inputs(fake).slice(-3)).toEqual(['focusWindow', 'focus', 'press return']);
  });

  it('refuses a shortcut the keyboard layout cannot type before it moves focus', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    // AZERTY types é on the 2 key without Shift: a digit shortcut there is no key the driver can press.
    fake.untypable.add('cmd+2');
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'ControlOrMeta+2' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(inputs(fake)).toEqual([]);
  });

  it('sends no key when focusing the control fails', async () => {
    const { surface, fake, byTestId } = await launched({ act: [failure('ACTION_NOT_SUPPORTED', 'not_delivered')] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'a' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(fake.of('press')).toHaveLength(0);
  });

  it('refuses a key the engine cannot press before it moves focus', async () => {
    const { surface, fake, byTestId } = await launched({});
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Insert' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(inputs(fake)).toEqual([]);
  });

  it('reports a key the driver could not send after the press focused the control as possibly committed, so it is not retried and focused again', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], press: [failure('STALE_REF', 'not_delivered')] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Tab' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(fake.acted()).toEqual(['focus']);
  });

  it("sends no key into a window that cannot be shown to be the app's key window", async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [windows(() => [{ id: 'w-mine', is_focused: false }, { id: 'w-panel', is_focused: true }])] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Enter' }, operation())).rejects.toThrow(/key window/);
    expect(fake.of('press')).toHaveLength(0);
  });

  it('presses a key into a control whose window is on another Space, which the window list shows as not visible', async () => {
    const { surface, fake, byTestId } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, visible: false }])] }, { options: { physicalInput: true } });
    await surface.perform(byTestId('username'), { kind: 'press', key: 'Enter' }, operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'return', windowId: 'w-mine' });
  });

  it('refuses the key when the driver finds the control lost focus, as when focusing it opened a dialog', async () => {
    const { surface, byTestId } = await launched({ snapshot: [renamed('macos/sign-in-form', 'w-8321', 'w-mine')], press: [failure('ACTION_FAILED', 'not_delivered', 'the control lost keyboard focus before the key was sent, so nothing was sent')] });
    await expect(surface.perform(byTestId('username'), { kind: 'press', key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/lost keyboard focus/) });
  });

  it('presses a key into one of two look-alike fields by its own element, whatever box it has once focused', async () => {
    // A look-alike has no identity a later read could find it by, and a field can grow as it takes focus: the driver holds its element.
    const field = (ref: string, y: number) => ({ role: 'textfield', name: 'Item', ref_id: ref, bounds: { x: 10, y, width: 100, height: 20 } });
    const list = screen('w-mine', { name: 'List', bounds: { x: 0, y: 0, width: 200, height: 200 }, children: [field('@s1:e1', 10), field('@s1:e2', 40)] }, { snapshot_id: 's1' });
    const { surface, fake } = await launched({ snapshot: [list] }, { observe: false });
    const observed = await surface.observe(operation(), undefined);
    await surface.perform(observed.root.children![1]!.ref, { kind: 'press', key: 'a' }, operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'a', windowId: 'w-mine', focusedRef: '@s1:e2' });
  });

  it('presses a key into a located field among look-alike cards with interactive snapshots, and keeps the observation ids', async () => {
    const window = { name: 'Notes', bounds: { x: 0, y: 0, width: 300, height: 300 } };
    const note = { role: 'textfield', name: 'Note', ref_id: '@s:e1', native_id: { kind: 'ax_identifier', value: 'note' }, bounds: { x: 10, y: 10, width: 100, height: 20 } };
    const card = (inside: readonly unknown[]) => ({ role: 'group', name: 'Card', children: inside });
    const read = {
      ...screen('w-mine', { ...window, children: [card([note]), card([{ role: 'statictext', value: 'Draft', bounds: { x: 10, y: 60, width: 80, height: 20 } }])] }),
      interactive: screen('w-mine', { ...window, children: [card([note])] }),
    };
    const { surface, fake } = await launched({ snapshot: [read, read, read, read] }, { observe: false, options: { snapshot: 'interactive', physicalInput: true } });
    const before = await surface.observe(operation(), undefined);
    const [located] = await surface.locate(testId('note'), operation());
    const after = await surface.observe(operation(), undefined);
    expect(after.root.children?.[0]?.children?.[0]?.ref.id).toBe(before.root.children?.[0]?.children?.[0]?.ref.id);
    await surface.perform(located!.ref, { kind: 'press', key: 'a' }, operation());
    expect(last(fake, 'press')).toMatchObject({ combo: 'a', windowId: 'w-mine' });
  });

  it("waits out settle after an agent's key press, as after its other actions", async () => {
    const { surface } = await launched({}, { options: { settle: 600 } });
    const started = Date.now();
    await surface.pressKey('Tab', operation('agent'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });
});

describe('DesktopSurface: typing', () => {
  it('types keystrokes into the focused field, into the app without physicalInput and through the real keyboard with it', async () => {
    const { surface, fake } = await launched({});
    await surface.typeText('ada', { replace: false }, operation());
    expect(last(fake, 'act')).toMatchObject({ ref: '@s1y1hxmo5pexrl:e1', action: 'type', value: 'ada', physical: false });
    const physical = await launched({}, { options: { physicalInput: true } });
    await physical.surface.typeText('ada', { replace: false }, operation());
    expect(last(physical.fake, 'act')).toMatchObject({ action: 'type', physical: true });
  });

  const slowAnswer: Answer = { ok: true, data: {}, sleepMs: 2_000 };

  it.each<{ input: string; scenario: Scenario; launch?: Parameters<typeof launched>[1]; sent: (fake: FakeDriver) => unknown; send: (opened: Awaited<ReturnType<typeof launched>>, call: EngineCall) => Promise<unknown> }>([
    { input: 'the text still to type', scenario: { act: [slowAnswer] }, sent: (fake) => last(fake, 'act'), send: ({ surface }, call) => surface.typeText('ada', { replace: false }, call) },
    { input: 'a tap', scenario: { act: [slowAnswer] }, sent: (fake) => last(fake, 'act'), send: ({ surface, byTestId }, call) => surface.perform(byTestId('sign-in'), { kind: 'tap' }, call) },
    { input: 'a key press', scenario: { press: [slowAnswer] }, sent: (fake) => last(fake, 'press'), send: ({ surface }, call) => surface.pressKey('Enter', call) },
    {
      input: 'pointer input at a point',
      scenario: { listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 300, y: 200, width: 400, height: 300 } }])], pointer: [slowAnswer] },
      launch: { observe: false, options: { physicalInput: true } },
      sent: (fake) => fake.pointerOptions.at(-1),
      send: ({ surface }, call) => surface.performAt({ x: 20, y: 30 }, { kind: 'doubleTap' }, call),
    },
  ])('cancels $input the call gave up on, so the driver sends no input after the step moved on', async ({ scenario, launch, sent, send }) => {
    const opened = await launched(scenario, launch);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(send(opened, { ...operation(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    const { inputId, timeoutMs } = sent(opened.fake) as { inputId: number; timeoutMs: number };
    expect(timeoutMs).toBeGreaterThan(0);
    expect(opened.fake.of('cancelInput').map((entry) => entry.args)).toEqual([[inputId]]);
  });

  it('cancels no input when the call answers in time', async () => {
    const { surface, fake } = await launched({});
    await surface.typeText('ada', { replace: false }, operation());
    expect(fake.of('cancelInput')).toEqual([]);
  });

  it('replaces the focused field as a keyboard does, select all and delete, and never by an accessibility clear', async () => {
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')] });
    await surface.typeText('ada', { replace: true }, operation());
    expect(inputs(fake)).toEqual(['selectAll', 'press backspace', 'type']);
    // The delete goes only while the field itself still holds focus: the driver checks the element the select-all went to.
    expect(last(fake, 'press')).toMatchObject({ combo: 'backspace', focusedRef: (fake.of('act')[0]!.args[0] as { ref: string }).ref });
    // A field whose selection accessibility cannot set gets the select-all key through the real keyboard; in the background, nothing.
    const refused = (): Scenario => ({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], act: [failure('ACTION_NOT_SUPPORTED', 'not_delivered'), { ok: true, data: {} }] });
    const keys = await launched(refused(), { options: { physicalInput: true } });
    await keys.surface.typeText('ada', { replace: true }, operation());
    expect(inputs(keys.fake)).toEqual(['selectAll', 'press cmd+a', 'press backspace', 'type']);
    const background = await launched(refused());
    await expect(background.surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/Select All/) });
    expect(inputs(background.fake)).toEqual(['selectAll']);
    // On Windows the select-all key is Control+A: the driver reads cmd as the Windows key.
    const onWindows = await launched(refused(), { options: { physicalInput: true }, platform: 'windows', env: {} });
    await onWindows.surface.typeText('ada', { replace: true }, operation());
    expect(inputs(onWindows.fake)).toEqual(['selectAll', 'press ctrl+a', 'press backspace', 'type']);
  });

  it('sends nothing when the control with keyboard focus takes no text, so no select-all or delete reaches a list or button', async () => {
    const focusedButton = JSON.parse(
      JSON.stringify(snapshotAnswer('macos/appkit-form'))
        .replace('"states":["focused"]', '"states":[]')
        .replace('"native_id":{"kind":"ax_identifier","value":"sign-in"}', '"native_id":{"kind":"ax_identifier","value":"sign-in"},"states":["focused"]'),
    ) as Answer;
    const { surface, fake } = await launched({ snapshot: [focusedButton] });
    for (const replace of [true, false]) await expect(surface.typeText('ada', { replace }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/takes no text/) });
    expect(inputs(fake)).toEqual([]);
  });

  it('refuses a NUL before any key is sent, so a replace never empties the field for nothing', async () => {
    const { surface, fake } = await launched({});
    await expect(surface.typeText('a\0b', { replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(inputs(fake)).toEqual([]);
    // Long text is the driver's to type in chunks.
    await surface.typeText('a'.repeat(20_000), { replace: false }, operation());
    expect(fake.acted()).toEqual(['type']);
  });

  it('reports a delete the driver refused, since select all moved focus off the field, as possibly committed', async () => {
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], press: [failure('ACTION_FAILED', 'not_delivered', 'the control lost keyboard focus before the key was sent, so nothing was sent')] });
    await expect(surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/^delete the selection: the control lost keyboard focus/) });
    expect(fake.acted()).toEqual(['selectAll']);
  });

  it('reports a type the driver refused, since the delete moved focus off the field, as possibly committed', async () => {
    const lost = failure('ACTION_FAILED', 'not_delivered', 'the field lost keyboard focus before typing began, so nothing was typed');
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], act: [{ ok: true, data: {} }, lost] });
    await expect(surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/type: .*lost keyboard focus before typing began/) });
    expect(inputs(fake)).toEqual(['selectAll', 'press backspace', 'type']);
  });

  it('reports a type after a clear that changed the field as possibly committed', async () => {
    const { surface } = await launched({ act: [{ ok: true, data: {} }, failure('STALE_REF', 'not_delivered')] });
    await expect(surface.typeText('ada', { replace: true }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, message: expect.stringMatching(/^type: (?!type).* \(an earlier command of this step changed the app\)$/) });
  });

  it('names the type once when it runs out of time after the clear', async () => {
    const { surface } = await launched({ act: [{ ok: true, data: {} }, { ok: true, data: {}, sleepMs: 3_000 }] });
    await expect(surface.typeText('ada', { replace: true }, { ...operation(), timeoutMs: 600 })).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: 'type timed out before the driver answered; its input may have reached the app (an earlier command of this step changed the app)',
    });
  });

  it('reads again, rather than find no focused field or nothing to scroll, when a read runs out of time', async () => {
    const window = { name: 'Form', bounds: { x: 0, y: 0, width: 200, height: 200 } };
    const cut = screen('w-mine', { ...window, subtree_truncated: true, children: [{ role: 'button', name: 'OK', ref_id: '@s:e1', bounds: { x: 10, y: 10, width: 40, height: 20 } }] }, { complete: false, truncated: true });
    const whole = screen('w-mine', { ...window, children: [] });
    const { surface } = await launched({ snapshot: [whole, cut] }, { observe: false });
    await expect(surface.typeText('ada', { replace: false }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/which field has keyboard focus/) });
    await expect(surface.perform({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/what in it scrolls/) });
  });
});

describe('DesktopSurface: points', () => {
  const button = (id: string, x: number) => screen(id, { name: id, bounds: { x, y: 0, width: 200, height: 100 }, children: [{ role: 'button', name: 'OK', ref_id: `@${id}:e1`, bounds: { x: x + 10, y: 10, width: 40, height: 20 } }] }, { snapshot_id: id });

  it("measures the agent's point in the newest observation's window, as core hit-tests it, though that observation had no image", async () => {
    const { surface, fake } = await launched(
      {
        listWindows: [windows(() => [{ id: 'w-a', bounds: { x: 100, y: 0, width: 200, height: 100 } }, { id: 'w-b', is_focused: true, bounds: { x: 500, y: 0, width: 200, height: 100 } }])],
        // The open's read, the first observation and the read after its capture show window A; the second observation reads dialog B, whose capture fails.
        snapshot: [button('w-a', 100), button('w-a', 100), button('w-a', 100), button('w-b', 500)],
        screenshot: [{ ok: true, writePng: { width: 200, height: 100 }, data: { scale_factor: 1 } }, failure('INTERNAL', 'not_delivered', 'capture failed')],
      },
      { observe: false, options: { physicalInput: true } },
    );
    expect((await surface.observe(operation('agent'), { pixels: true })).pixels).toBeDefined();
    expect((await surface.observe(operation('agent'), { pixels: true })).pixels).toBeUndefined();
    await surface.performAt({ x: 20, y: 30 }, { kind: 'tap' }, operation('agent'));
    expect(fake.of('pointer').at(-1)?.args).toEqual([520, 30, 'tap']);
  });

  it("measures a test's point in the window of the newest read, though that read took no image", async () => {
    const both = (focused: string) => windows(() => [{ id: 'w-a', is_focused: focused === 'w-a', bounds: { x: 100, y: 0, width: 200, height: 100 } }, { id: 'w-b', is_focused: focused === 'w-b', bounds: { x: 500, y: 0, width: 200, height: 100 } }]);
    const { surface, fake } = await launched({ listWindows: [both('w-a'), both('w-a'), both('w-b')], snapshot: [button('w-a', 100), button('w-a', 100), button('w-b', 500)] }, { observe: false, options: { physicalInput: true } });
    await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    await surface.observe(operation(), undefined);
    await surface.performAt({ x: 100, y: 50 }, { kind: 'tap' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([600, 50, 'tap']);
  });

  it('refuses a tap at a point when a sheet took focus as the window came forward, and taps one on a sheet already open', async () => {
    const at = (sheet: boolean) => windows(() => [{ id: 'w-mine', is_focused: true, ...(sheet ? { sheet_focused: true, sheet_id: 's-1' } : {}), bounds: { x: 100, y: 100, width: 400, height: 300 } }]);
    const opened = await launched({ listWindows: [at(false), at(false), at(true)] }, { observe: false, options: { physicalInput: true } });
    await expect(opened.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/sheet opened/) });
    expect(opened.fake.of('pointer')).toHaveLength(0);
    const open = await launched({ listWindows: [at(true)] }, { observe: false, options: { physicalInput: true } });
    await open.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation());
    expect(open.fake.of('pointer').at(-1)?.args).toEqual([110, 150, 'tap']);
    // Bringing the window forward is input too: the call names it, so a cut-off cancels it.
    expect(open.fake.focusOptions.at(-1)).toEqual({ inputId: expect.any(Number), timeoutMs: expect.any(Number) });
    // The driver checks the window again after the move: it is told which window, and that its sheet was there.
    expect(open.fake.pointerOptions.at(-1)?.target).toEqual({ pid: open.fake.pid, windowId: 'w-mine', sheet: true, sheetId: 's-1' });
    // A sheet the driver gave no key is never known to be the one the point was taken on.
    const unnamed = windows(() => [{ id: 'w-mine', is_focused: true, sheet_focused: true, bounds: { x: 100, y: 100, width: 400, height: 300 } }]);
    const keyless = await launched({ listWindows: [unnamed] }, { observe: false, options: { physicalInput: true } });
    await expect(keyless.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(keyless.fake.of('pointer')).toHaveLength(0);
  });

  it('refuses a tap at an observed point when the sheet on its window opened, closed, or changed after the observation', async () => {
    const at = (sheet?: string) => windows(() => [{ id: 'w-8032', is_focused: true, ...(sheet === undefined ? {} : { sheet_focused: true, sheet_id: sheet }), bounds: { x: 100, y: 100, width: 400, height: 300 } }]);
    const cases = [
      { before: undefined, now: 's-1', message: /sheet opened/ },
      { before: 's-1', now: undefined, message: /sheet the point was taken on closed/ },
      { before: 's-1', now: 's-2', message: /another sheet took the place/ },
    ];
    for (const { before, now, message } of cases) {
      // The launch, the observation, then the tap's two reads of the window.
      const { surface, fake } = await launched({ listWindows: [at(before), at(before), at(now), at(now)] }, { observe: false, options: { physicalInput: true } });
      await surface.observe(operation(), undefined);
      await expect(surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(message) });
      expect(fake.of('pointer')).toHaveLength(0);
    }
    // The same sheet still there takes the tap, and the driver is told which sheet to check again after the move.
    const same = await launched({ listWindows: [at('s-1'), at('s-1'), at('s-1'), at('s-1')] }, { observe: false, options: { physicalInput: true } });
    await same.surface.observe(operation(), undefined);
    await same.surface.performAt({ x: 10, y: 50 }, { kind: 'tap' }, operation());
    expect(same.fake.pointerOptions.at(-1)?.target).toEqual({ pid: same.fake.pid, windowId: 'w-8032', sheet: true, sheetId: 's-1' });
  });

  it('taps, double-taps, secondary-taps, and hovers a point in the window where it is now, with no observation first', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 300, y: 200, width: 400, height: 300 } }])] }, { observe: false, options: { physicalInput: true } });
    for (const kind of ['tap', 'doubleTap', 'secondaryTap', 'hover'] as const) await surface.performAt({ x: 20, y: 30 }, { kind }, operation());
    expect(fake.of('pointer').map((call) => call.args)).toEqual([[320, 230, 'tap'], [320, 230, 'doubleTap'], [320, 230, 'secondaryTap'], [320, 230, 'hover']]);
    expect(fake.of('focusWindow').every((call) => call.args[1] === 'w-mine')).toBe(true);
  });

  it('taps a point in the window it was taken from, even after another window took focus', async () => {
    const pair = (first: number) => windows(() => [{ id: 'w-mine', is_focused: first === 0, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-other', is_focused: first === 1, bounds: { x: 700, y: 200, width: 400, height: 300 } }]);
    const form = renamed('macos/sign-in-form', 'w-8321', 'w-mine');
    const { width, height } = (form.data as { tree: { bounds: { width: number; height: number } } }).tree.bounds;
    // The open's read, the observation and the read after its capture list w-mine focused; then w-other takes focus, and w-mine comes back once brought forward.
    const { surface, fake } = await launched({ snapshot: [form], screenshot: [{ ok: true, writePng: { width, height }, data: { scale_factor: 1 } }], listWindows: [pair(0), pair(0), pair(0), pair(1), pair(0)] }, { observe: false, options: { physicalInput: true } });
    expect((await surface.observe(operation(), { pixels: true })).pixels).toBeDefined();
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(fake.of('focusWindow').at(-1)?.args).toEqual([fake.pid, 'w-mine']);
    expect(fake.of('pointer').at(-1)?.args).toEqual([110, 120, 'tap']);
  });

  it('measures a point in the window a locate read, after a dialog window took over', async () => {
    const pair = windows(() => [{ id: 'w-8032', is_focused: false, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-dialog', is_focused: true, bounds: { x: 500, y: 100, width: 300, height: 200 } }]);
    const { surface, fake } = await launched({ snapshot: [snapshotAnswer('macos/appkit-form'), snapshotAnswer('macos/appkit-form'), renamed('macos/appkit-form', 'w-8032', 'w-dialog')], listWindows: [pair] }, { options: { physicalInput: true } });
    await surface.locate(testId('sign-in'), operation());
    await surface.performAt({ x: 11.5, y: 16.25 }, { kind: 'tap' }, operation());
    expect(fake.of('focusWindow').at(-1)?.args[1]).toBe('w-dialog');
    expect(fake.of('pointer').at(-1)?.args).toEqual([511.5, 116.25, 'tap']);
  });

  it('taps a point in the window a test made active after a read of another one', async () => {
    const pair = (panel = false) => windows(() => [{ id: 'w-8032', is_focused: !panel, bounds: { x: 100, y: 100, width: 400, height: 300 } }, { id: 'w-panel', is_focused: panel, bounds: { x: 600, y: 100, width: 300, height: 200 } }]);
    // The panel has focus once it is brought forward, the fifth listing.
    const { surface, fake } = await launched({ listWindows: [pair(), pair(), pair(), pair(), pair(true)] }, { options: { physicalInput: true } });
    await surface.locate(testId('sign-in'), operation());
    await surface.activateWindow('w-panel', { signal, timeoutMs: 5_000 });
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(fake.of('focusWindow').at(-1)?.args[1]).toBe('w-panel');
    expect(fake.of('pointer').at(-1)?.args).toEqual([610, 120, 'tap']);
  });

  it('refuses a point when another window took focus as the target came forward, since the click carries no window', async () => {
    const list = (sheet: boolean) => windows(() => [{ id: 'w-mine', is_focused: !sheet, bounds: { x: 100, y: 100, width: 400, height: 300 } }, ...(sheet ? [{ id: 'w-sheet', is_focused: true, bounds: { x: 100, y: 120, width: 400, height: 200 } }] : [])]);
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [list(false), list(false), list(false), list(true)] }, { options: { physicalInput: true } });
    await expect(surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/another window took focus/) });
    expect(fake.of('pointer')).toHaveLength(0);
  });

  it('measures a point from where the window is once it was brought forward', async () => {
    const at = (x: number) => windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x, y: 200, width: 400, height: 300 } }]);
    const { surface, fake } = await launched({ snapshot: [renamed('macos/appkit-form', 'w-8032', 'w-mine')], listWindows: [at(100), at(100), at(100), at(500)] }, { options: { physicalInput: true } });
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation());
    expect(fake.of('pointer').at(-1)?.args).toEqual([510, 220, 'tap']);
  });

  it('refuses a point outside the window, which would land on another app', async () => {
    const { surface, fake } = await launched({ listWindows: [windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x: 100, y: 100, width: 100, height: 100 } }])] }, { observe: false, options: { physicalInput: true } });
    await expect(surface.performAt({ x: 115, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(fake.of('pointer')).toHaveLength(0);
    expect(fake.of('focusWindow')).toHaveLength(0);
  });
});

describe('DesktopSurface: mouse', () => {
  const win = (x = 100, y = 200, extra: Record<string, unknown> = {}) =>
    windows(() => [{ id: 'w-mine', is_focused: true, bounds: { x, y, width: 400, height: 300 }, ...extra }]);

  it('refuses screen.mouse calls when physicalInput is off', async () => {
    const { surface, fake } = await launched({ listWindows: [win()] }, { observe: false });
    await expect(surface.mouseMove(50, 50, undefined, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/physicalInput: true/) });
    await expect(surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/physicalInput: true/) });
    await expect(surface.mouseUp('left', operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/physicalInput: true/) });
    expect(fake.of('mouseMove')).toHaveLength(0);
    expect(fake.of('mouseDown')).toHaveLength(0);
    expect(fake.of('mouseUp')).toHaveLength(0);
  });

  it('moves, holds a button down, drags without re-raising or rejecting mid-drag sheets, and releases at the last posted point', async () => {
    const { surface, fake } = await launched(
      {
        listWindows: [
          win(100, 200), // launch
          win(100, 200), // mouseMove(50, 60) before raise
          win(100, 200), // mouseMove(50, 60) after raise
          win(100, 200), // mouseDown before raise
          win(100, 200), // mouseDown after raise
          win(100, 200, { sheet_focused: true, sheet_id: 'preview' }), // mouseMove while dragging (preview sheet opened)
          win(150, 210, { sheet_focused: true, sheet_id: 'preview' }), // window moved during pause
        ],
      },
      { observe: false, options: { physicalInput: true } },
    );
    await surface.mouseMove(50, 60, undefined, operation());
    await surface.mouseDown('left', operation());
    const raisesBeforeDrag = fake.of('focusWindow').length;
    await surface.mouseMove(200, 60, 4, operation());
    // While dragging, the surface does not re-raise the window so preview popovers stay intact.
    expect(fake.of('focusWindow')).toHaveLength(raisesBeforeDrag);
    await surface.mouseUp('left', operation());

    const moves = fake.of('mouseMove').map((call) => call.args[0] as Record<string, unknown>);
    const down = last<Record<string, unknown>>(fake, 'mouseDown')!;
    const up = last<Record<string, unknown>>(fake, 'mouseUp')!;
    expect(moves).toHaveLength(2);
    expect(moves[0]).toMatchObject({ x: 150, y: 260, target: { pid: fake.pid, windowId: 'w-mine', sheet: false } });
    expect(moves[0]?.steps).toBeUndefined();
    expect(down).toMatchObject({ x: 150, y: 260, button: 'left', pointerHolder: moves[0]?.pointerHolder });
    expect(moves[1]).toMatchObject({ x: 300, y: 260, steps: 4, pointerHolder: moves[0]?.pointerHolder });
    // Release omits coordinates so the native driver releases at its last posted waypoint even if the window moved during a pause.
    expect(up).toMatchObject({ button: 'left', pointerHolder: moves[0]?.pointerHolder });
    expect(up.x).toBeUndefined();
    expect(up.y).toBeUndefined();
  });

  it('requires mouse.move on the same window before mouse.down and refuses duplicate button presses', async () => {
    const pair = windows(() => [
      { id: 'w-a', is_focused: true, bounds: { x: 100, y: 100, width: 300, height: 200 } },
      { id: 'w-b', is_focused: false, bounds: { x: 500, y: 100, width: 300, height: 200 } },
    ]);
    const { surface, fake } = await launched({ listWindows: [pair] }, { observe: false, options: { physicalInput: true } });
    await expect(surface.mouseDown('left', { ...operation(), screenId: 'w-a' })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/screen\.mouse\.move/) });
    await surface.mouseMove(20, 30, undefined, { ...operation(), screenId: 'w-a' });
    // Positioned in w-a, not w-b.
    await expect(surface.mouseDown('left', { ...operation(), screenId: 'w-b' })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/screen\.mouse\.move/) });
    await surface.mouseDown('left', { ...operation(), screenId: 'w-a' });
    await expect(surface.mouseDown('left', { ...operation(), screenId: 'w-a' })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/already held down/) });
    // Releasing an unheld button is a no-op that sends no driver call.
    await surface.mouseUp('right', { ...operation(), screenId: 'w-a' });
    expect(fake.of('mouseUp')).toHaveLength(0);
    await surface.mouseUp('left', { ...operation(), screenId: 'w-a' });
    expect(fake.of('mouseUp')).toHaveLength(1);
  });

  it('refuses out-of-bounds moves and conflicting pointer actions while a button is held down', async () => {
    const { surface, fake } = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await expect(surface.mouseMove(450, 10, undefined, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/outside/) });
    await expect(surface.mouseMove(-1, 10, undefined, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/outside/) });
    await surface.mouseMove(40, 40, undefined, operation());
    await surface.mouseDown('left', operation());
    await expect(surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/mouse button is held down/) });
    expect(fake.of('pointer')).toHaveLength(0);
    await surface.mouseUp('left', operation());
    await surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, operation());
    expect(fake.of('pointer')).toHaveLength(1);
  });

  it('releases native pointer state on close, closeApp, and restart, retries failed releases, and skips cleanup when mouse was unused', async () => {
    // When `screen.mouse` was never called, cleanup sends no `releasePointer`.
    const unused = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await unused.surface.close(signal, 2_000);
    expect(unused.fake.of('releasePointer')).toHaveLength(0);

    // Even a plain `mouseMove` clears its native holder entry on close so stale `last_point` never leaks.
    const moved = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await moved.surface.mouseMove(40, 40, undefined, operation());
    const moveHolder = (last<{ pointerHolder: number }>(moved.fake, 'mouseMove')!).pointerHolder;
    await moved.surface.close(signal, 2_000);
    expect(moved.fake.of('releasePointer').map((call) => call.args)).toEqual([[moveHolder]]);

    const onClose = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await onClose.surface.mouseMove(40, 40, undefined, operation());
    await onClose.surface.mouseDown('left', operation());
    const holder = (last<{ pointerHolder: number }>(onClose.fake, 'mouseDown')!).pointerHolder;
    await onClose.surface.close(signal, 2_000);
    expect(onClose.fake.of('releasePointer').map((call) => call.args)).toEqual([[holder]]);

    // A failed release on `closeApp` retries within cleanup, and if all retries fail keeps the holder for `close`.
    const transient = await launched(
      { listWindows: [win()], releasePointer: [failure('ACTION_FAILED', 'not_delivered', 'secure desktop'), ok({ released: 1 })] },
      { observe: false, options: { physicalInput: true } },
    );
    await transient.surface.mouseMove(40, 40, undefined, operation());
    await transient.surface.mouseDown('left', operation());
    const transientHolder = (last<{ pointerHolder: number }>(transient.fake, 'mouseDown')!).pointerHolder;
    await transient.surface.closeApp(signal, 2_000);
    expect(transient.fake.of('releasePointer').map((call) => call.args)).toEqual([[transientHolder], [transientHolder]]);

    const retry = await launched(
      {
        listWindows: [win()],
        releasePointer: [
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          ok({ released: 1 }),
        ],
      },
      { observe: false, options: { physicalInput: true } },
    );
    await retry.surface.mouseMove(40, 40, undefined, operation());
    await retry.surface.mouseDown('left', operation());
    const stuckHolder = (last<{ pointerHolder: number }>(retry.fake, 'mouseDown')!).pointerHolder;
    await retry.surface.closeApp(signal, 2_000);
    expect(retry.fake.of('releasePointer')).toHaveLength(3);
    await retry.surface.close(signal, 2_000);
    expect(retry.fake.of('releasePointer').map((call) => call.args)).toEqual([[stuckHolder], [stuckHolder], [stuckHolder], [stuckHolder]]);

    const onRestart = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await onRestart.surface.mouseMove(40, 40, undefined, operation());
    await onRestart.surface.mouseDown('middle', operation());
    await onRestart.surface.openApp(operation(), true);
    expect(onRestart.fake.of('releasePointer')).toHaveLength(1);
  });

  it('tracks uncertain mouseDown failures for cleanup and ignores confirmed not_delivered refusals', async () => {
    const refused = await launched({ listWindows: [win()], mouseDown: [failure('ACTION_FAILED', 'not_delivered', 'covered')] }, { observe: false, options: { physicalInput: true } });
    await refused.surface.mouseMove(40, 40, undefined, operation());
    await expect(refused.surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    // Only the initial move populated native state; mouseUp sends nothing for the refused down.
    await refused.surface.mouseUp('left', operation());
    expect(refused.fake.of('mouseUp')).toHaveLength(0);

    const uncertain = await launched({ listWindows: [win()], mouseDown: [failure('ACTION_FAILED', 'delivered_unverified', 'lost')] }, { observe: false, options: { physicalInput: true } });
    await uncertain.surface.mouseMove(40, 40, undefined, operation());
    await expect(uncertain.surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // Calling mouse.up still reaches the driver to release an uncertain press.
    await uncertain.surface.mouseUp('left', operation());
    expect(uncertain.fake.of('mouseUp')).toHaveLength(1);
  });

  it('omits stale coordinates on mouseUp after a partially delivered mouseMove so the driver releases at its last waypoint', async () => {
    const { surface, fake } = await launched(
      { listWindows: [win()], mouseMove: [ok({}), failure('TIMEOUT', 'delivered_unverified', 'timed out mid-drag')] },
      { observe: false, options: { physicalInput: true } },
    );
    await surface.mouseMove(50, 60, undefined, operation());
    await surface.mouseDown('left', operation());
    await expect(surface.mouseMove(300, 60, 20, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await surface.mouseUp('left', operation());
    const up = last<Record<string, unknown>>(fake, 'mouseUp')!;
    expect(up.x).toBeUndefined();
    expect(up.y).toBeUndefined();
    expect(up.button).toBe('left');
  });

  it('invalidates cached pointer position after another physical pointer action so mouse.down requires a fresh move', async () => {
    const { surface, fake } = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await surface.mouseMove(50, 60, undefined, operation());
    const firstHolder = (last<{ pointerHolder: number }>(fake, 'mouseMove')!).pointerHolder;
    await surface.performAt({ x: 200, y: 60 }, { kind: 'tap' }, operation());
    await expect(surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/screen\.mouse\.move/) });
    await surface.mouseMove(220, 60, 4, operation());
    const secondHolder = (last<{ pointerHolder: number }>(fake, 'mouseMove')!).pointerHolder;
    expect(secondHolder).not.toBe(firstHolder);
  });

  it('still releases a held button when its own window closed mid-drag, while refusing a closed screen from releasing another window', async () => {
    const pair = windows(() => [
      { id: 'w-a', is_focused: true, bounds: { x: 100, y: 100, width: 300, height: 200 } },
      { id: 'w-b', is_focused: false, bounds: { x: 500, y: 100, width: 300, height: 200 } },
    ]);
    const { surface, fake } = await launched({ listWindows: [pair] }, { observe: false, options: { physicalInput: true } });
    await surface.mouseMove(50, 60, undefined, { ...operation(), screenId: 'w-a' });
    await surface.mouseDown('left', { ...operation(), screenId: 'w-a' });
    // A closed screen id from an earlier launch fails and does not release w-a's drag.
    await expect(surface.mouseUp('left', { ...operation(), screenId: 'w-old' })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(fake.of('mouseUp')).toHaveLength(0);
    // An open sibling window does not steal w-a's drag either.
    await surface.mouseUp('left', { ...operation(), screenId: 'w-b' });
    expect(fake.of('mouseUp')).toHaveLength(0);
    // Closing w-a mid-drag still lets w-a release its own held button.
    fake.rescript({ listWindows: [windows(() => [])] });
    await surface.mouseUp('left', { ...operation(), screenId: 'w-a' });
    expect(last<Record<string, unknown>>(fake, 'mouseUp')).toMatchObject({ button: 'left' });
  });

  it('refuses mouse.down when a sheet opened or closed between mouse.move and mouse.down without an observation', async () => {
    const withSheet = win(100, 200, { sheet_focused: true, sheet_id: 's-1' });
    const withoutSheet = win(100, 200);
    const { surface, fake } = await launched(
      { listWindows: [withSheet, withSheet, withSheet, withoutSheet, withoutSheet] },
      { observe: false, options: { physicalInput: true } },
    );
    await surface.mouseMove(50, 60, undefined, operation());
    await expect(surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/sheet.*closed/) });
    expect(fake.of('mouseDown')).toHaveLength(0);
  });

  it('serializes overlapping mouse.down, mouse.up, and tapAt calls', async () => {
    let releaseDown!: () => void;
    const downGate = new Promise<void>((resolve) => {
      releaseDown = resolve;
    });
    const { surface, fake } = await launched(
      { listWindows: [win()], mouseDown: [{ ok: true, data: {}, until: downGate }] },
      { observe: false, options: { physicalInput: true } },
    );
    await surface.mouseMove(50, 60, undefined, operation());
    const down = surface.mouseDown('left', operation());
    const tap = surface.performAt({ x: 80, y: 60 }, { kind: 'tap' }, operation());
    const up = surface.mouseUp('left', operation());
    releaseDown();
    await down;
    await expect(tap).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/mouse button is held down/) });
    await up;
    expect(fake.of('pointer')).toHaveLength(0);
    expect(fake.of('mouseUp')).toHaveLength(1);
    expect(last<{ pointerHolder: number }>(fake, 'mouseUp')?.pointerHolder).toBe(last<{ pointerHolder: number }>(fake, 'mouseDown')?.pointerHolder);
  });

  it('preserves ACTION_MAY_HAVE_COMMITTED when a timeout aborts a dispatched pointer call', async () => {
    let releasePointerCall!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePointerCall = resolve;
    });
    const { surface, fake } = await launched(
      { listWindows: [win()], pointer: [{ ok: true, data: {}, until: gate }] },
      { observe: false, options: { physicalInput: true } },
    );
    const controller = new AbortController();
    const timeoutCause = new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false });
    const tap = surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, { ...operation(), signal: controller.signal });
    // A second call queued behind `tap` that times out before dispatch reports OPERATION_TIMEOUT, not ACTION_MAY_HAVE_COMMITTED.
    const queuedController = new AbortController();
    const queuedMove = surface.mouseMove(60, 60, undefined, { ...operation(), signal: queuedController.signal });
    // Wait until driver.pointer has been dispatched, then abort both.
    while (fake.of('pointer').length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    queuedController.abort(timeoutCause);
    await expect(queuedMove).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    controller.abort(timeoutCause);
    await expect(tap).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(fake.of('mouseMove')).toHaveLength(0);
    releasePointerCall();
  });

  it('keeps closeApp ordered before an overlapping openApp and blocks mouseDown mid-close', async () => {
    const { surface, fake } = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    await Promise.all([surface.closeApp(signal, 5_000), surface.openApp(operation(), false)]);
    // closeApp ran first and openApp relaunched a fresh process.
    expect(fake.of('launch')).toHaveLength(2);
    await expect(surface.screens(operation())).resolves.toMatchObject({ screens: [expect.objectContaining({ id: 'w-mine' })] });

    // A mouseDown arriving while closeApp is releasing/quitting is rejected instead of pressing mid-quit.
    let finishRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      finishRelease = resolve;
    });
    fake.rescript({ listWindows: [win()], releasePointer: [{ ok: true, data: { released: 0 }, until: releaseGate }] });
    await surface.mouseMove(50, 50, undefined, operation());
    const closing = surface.closeApp(signal, 5_000);
    while (fake.of('releasePointer').length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const lateDown = expect(surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    finishRelease();
    await closing;
    await lateDown;
    expect(fake.of('mouseDown')).toHaveLength(0);
  });

  it('prioritizes active held-button holders ahead of obsolete position-only holders during cleanup', async () => {
    const { surface, fake } = await launched(
      { listWindows: [win()], releasePointer: [{ ok: true, data: { released: 0 }, sleepMs: 40 }] },
      { observe: false, options: { physicalInput: true } },
    );
    for (let i = 0; i < 4; i += 1) {
      await surface.mouseMove(20 + i, 20, undefined, operation());
      await surface.performAt({ x: 30, y: 30 }, { kind: 'tap' }, operation());
    }
    await surface.mouseMove(50, 50, undefined, operation());
    await surface.mouseDown('left', operation());
    const activeHolder = (last<{ pointerHolder: number }>(fake, 'mouseDown')!).pointerHolder;
    // Tight budget (200ms -> 100ms deadline) can only run ~2 releasePointer calls; the held button's holder must go first.
    await surface.close(signal, 200);
    expect(fake.of('releasePointer')[0]?.args).toEqual([activeHolder]);
  });

  it('allows the source window to release a drag after moving over a sibling window and blocks locator secondaryTap while held', async () => {
    const pair = windows(() => [
      { id: 'w-8032', is_focused: true, bounds: { x: 100, y: 100, width: 300, height: 200 } },
      { id: 'w-b', is_focused: false, bounds: { x: 500, y: 100, width: 300, height: 200 } },
    ]);
    const { surface, fake, byTestId } = await launched({ listWindows: [pair] }, { options: { physicalInput: true } });
    await surface.mouseMove(50, 60, undefined, { ...operation(), screenId: 'w-8032' });
    await surface.mouseDown('left', { ...operation(), screenId: 'w-8032' });
    // Locator secondaryTap is refused while a mouse button is held down.
    await expect(surface.perform(byTestId('sign-in'), { kind: 'secondaryTap' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/mouse button is held down/),
    });
    expect(fake.acted()).toEqual([]);
    // Moving over sibling w-b preserves w-8032 as the press owner so w-8032 can still release.
    await surface.mouseMove(50, 60, undefined, { ...operation(), screenId: 'w-b' });
    await surface.mouseUp('left', { ...operation(), screenId: 'w-8032' });
    expect(fake.of('mouseUp')).toHaveLength(1);
  });

  it('blocks mouseDown during app restart, preserves FIRST_SCREEN release across window replacement, and retries unresolved held releases before fresh input', async () => {
    // 1. Restart blocks new presses while releasing and quitting the old process.
    let finishRestartRelease!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      finishRestartRelease = resolve;
    });
    const restarting = await launched(
      { listWindows: [win()], releasePointer: [{ ok: true, data: { released: 0 }, until: restartGate }] },
      { observe: false, options: { physicalInput: true } },
    );
    await restarting.surface.mouseMove(40, 40, undefined, operation());
    const restart = restarting.surface.openApp(operation(), true);
    while (restarting.fake.of('releasePointer').length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const midRestartDown = expect(restarting.surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    finishRestartRelease();
    await restart;
    await midRestartDown;
    expect(restarting.fake.of('mouseDown')).toHaveLength(0);

    // 2. FIRST_SCREEN keeps release ownership when the app closes its only window and opens a replacement.
    const replaced = await launched(
      { listWindows: [windows(() => [{ id: 'w-8032', is_focused: true, bounds: { x: 100, y: 200, width: 400, height: 300 } }])] },
      { observe: false, options: { physicalInput: true } },
    );
    await replaced.surface.mouseMove(40, 40, undefined, { ...operation(), screenId: FIRST_SCREEN });
    await replaced.surface.mouseDown('left', { ...operation(), screenId: FIRST_SCREEN });
    replaced.fake.rescript({ listWindows: [windows(() => [])] });
    await replaced.surface.screens(operation());
    replaced.fake.rescript({ listWindows: [windows(() => [{ id: 'w-new', is_focused: true, bounds: { x: 100, y: 200, width: 400, height: 300 } }])] });
    await replaced.surface.screens(operation());
    await replaced.surface.mouseUp('left', { ...operation(), screenId: FIRST_SCREEN });
    expect(replaced.fake.of('mouseUp')).toHaveLength(1);

    // 2b. Pressing through an explicit window id (not FIRST_SCREEN) does not let FIRST_SCREEN release after that window closes and is replaced.
    const explicitReplaced = await launched(
      { listWindows: [windows(() => [{ id: 'w-first', is_focused: true, bounds: { x: 100, y: 200, width: 400, height: 300 } }])] },
      { observe: false, options: { physicalInput: true } },
    );
    await explicitReplaced.surface.mouseMove(40, 40, undefined, { ...operation(), screenId: 'w-first' });
    await explicitReplaced.surface.mouseDown('left', { ...operation(), screenId: 'w-first' });
    explicitReplaced.fake.rescript({ listWindows: [windows(() => [])] });
    await explicitReplaced.surface.screens(operation());
    explicitReplaced.fake.rescript({ listWindows: [windows(() => [{ id: 'w-replacement', is_focused: true, bounds: { x: 100, y: 200, width: 400, height: 300 } }])] });
    await explicitReplaced.surface.screens(operation());
    await explicitReplaced.surface.mouseUp('left', { ...operation(), screenId: FIRST_SCREEN });
    expect(explicitReplaced.fake.of('mouseUp')).toHaveLength(0);
    await explicitReplaced.surface.mouseUp('left', { ...operation(), screenId: 'w-first' });
    expect(explicitReplaced.fake.of('mouseUp')).toHaveLength(1);

    // 3. After restart fails to release a held button, subsequent physical input retries cleanup first (and refuses if still stuck).
    const drainGate = new Promise<void>(() => {});
    const stuck = await launched(
      {
        listWindows: [win()],
        releasePointer: [
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'still locked'),
          { ok: true, data: { released: 0 }, until: drainGate },
          { ok: true, data: { released: 0 }, sleepMs: 100 },
          ok({ released: 1 }),
        ],
      },
      { observe: false, options: { physicalInput: true } },
    );
    await stuck.surface.mouseMove(40, 40, undefined, operation());
    await stuck.surface.mouseDown('left', operation());
    await stuck.surface.openApp(operation(), true);
    // 4th attempt still fails -> tapAt refuses without sending pointer input.
    await expect(stuck.surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/could not be released/),
    });
    // 5th attempt cancelled mid-drain -> surfaces CANCELLED instead of NOT_ACTIONABLE.
    const cancel = new AbortController();
    const cancelledDrain = stuck.surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, { ...operation(), signal: cancel.signal });
    while (stuck.fake.of('releasePointer').length < 5) await new Promise((resolve) => setTimeout(resolve, 5));
    cancel.abort('user cancelled');
    await expect(cancelledDrain).rejects.toMatchObject({ code: 'CANCELLED' });
    // 6th attempt times out mid-drain -> surfaces OPERATION_TIMEOUT instead of NOT_ACTIONABLE.
    await expect(stuck.surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, { ...operation(), timeoutMs: 15 })).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    expect(stuck.fake.of('pointer')).toHaveLength(0);
    // 7th attempt succeeds -> tapAt now runs cleanly.
    await stuck.surface.performAt({ x: 50, y: 50 }, { kind: 'tap' }, operation());
    expect(stuck.fake.of('pointer')).toHaveLength(1);

    // 4. After app.close() quits with a failed release, retrying screen.mouse.up() recovers the stuck button and returns cleanly instead of APP_NOT_OPEN.
    const stuckOnClose = await launched(
      {
        listWindows: [win()],
        releasePointer: [
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          failure('ACTION_FAILED', 'not_delivered', 'secure desktop'),
          ok({ released: 1 }),
        ],
      },
      { observe: false, options: { physicalInput: true } },
    );
    await stuckOnClose.surface.mouseMove(40, 40, undefined, operation());
    await stuckOnClose.surface.mouseDown('left', operation());
    await stuckOnClose.surface.closeApp(operation().signal, 5_000);
    await expect(stuckOnClose.surface.mouseUp('left', operation())).resolves.toBeUndefined();
    expect(stuckOnClose.fake.of('releasePointer')).toHaveLength(4);
    // Once recovered, a later mouse.up() while the app is still closed throws INVALID_STATE (APP_NOT_OPEN).
    await expect(stuckOnClose.surface.mouseUp('left', operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('rotates holder on non-drag move to a different window and checks sheet identity on a second button press', async () => {
    const pair = windows(() => [
      { id: 'w-a', is_focused: true, bounds: { x: 100, y: 100, width: 300, height: 200 } },
      { id: 'w-b', is_focused: true, bounds: { x: 500, y: 100, width: 300, height: 200 } },
    ]);
    const { surface, fake } = await launched(
      { listWindows: [pair], mouseMove: [ok({}), ok({}), failure('TIMEOUT', 'delivered_unverified', 'timed out mid-drag'), ok({})] },
      { observe: false, options: { physicalInput: true } },
    );
    await surface.mouseMove(50, 60, undefined, { ...operation(), screenId: 'w-a' });
    const holderA = (last<{ pointerHolder: number }>(fake, 'mouseMove')!).pointerHolder;
    await surface.mouseMove(50, 60, 5, { ...operation(), screenId: 'w-b' });
    const holderB = (last<{ pointerHolder: number }>(fake, 'mouseMove')!).pointerHolder;
    expect(holderB).not.toBe(holderA);

    // An interrupted drag clears `pointerPosition`; after release, moving onto another window still rotates the holder.
    await surface.mouseDown('left', { ...operation(), screenId: 'w-b' });
    await expect(surface.mouseMove(200, 60, 10, { ...operation(), screenId: 'w-b' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await surface.mouseUp('left', { ...operation(), screenId: 'w-b' });
    await surface.mouseMove(50, 60, 5, { ...operation(), screenId: 'w-a' });
    const holderAfterRecovery = (last<{ pointerHolder: number }>(fake, 'mouseMove')!).pointerHolder;
    expect(holderAfterRecovery).not.toBe(holderB);

    // Press left on w-b, then a sheet opens on w-b -> pressing right on w-b must be refused.
    await surface.mouseMove(50, 60, undefined, { ...operation(), screenId: 'w-b' });
    await surface.mouseDown('left', { ...operation(), screenId: 'w-b' });
    fake.rescript({
      listWindows: [windows(() => [{ id: 'w-b', is_focused: true, sheet_focused: true, sheet_id: 's-new', bounds: { x: 500, y: 100, width: 300, height: 200 } }])],
    });
    await expect(surface.mouseDown('right', { ...operation(), screenId: 'w-b' })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/sheet opened/),
    });
  });

  it('refuses mouse.down() when the window moved since mouse.move()', async () => {
    // 1. Window moves between mouse.move() and mouse.down() (before raise).
    const beforeRaise = await launched({ listWindows: [win(100, 100)] }, { observe: false, options: { physicalInput: true } });
    await beforeRaise.surface.mouseMove(50, 60, undefined, operation());
    beforeRaise.fake.rescript({ listWindows: [win(240, 100)] });
    await expect(beforeRaise.surface.mouseDown('left', operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/window moved/),
    });
    expect(beforeRaise.fake.of('focusWindow')).toHaveLength(1);
    expect(beforeRaise.fake.of('mouseDown')).toHaveLength(0);
    // A fresh mouse.move() at the new origin lets mouse.down() succeed.
    await beforeRaise.surface.mouseMove(50, 60, undefined, operation());
    await beforeRaise.surface.mouseDown('left', operation());
    expect(beforeRaise.fake.of('mouseDown')).toHaveLength(1);

    // 2. Window moves during raise() inside mouse.down().
    let listCalls = 0;
    const shiftOnRaise = await launched(
      {
        listWindows: [
          windows(() => {
            listCalls += 1;
            // Calls 1-3: openApp + mouseMove (before/after raise). Call 4: mouseDown initial check. Call 5+: mouseDown post-raise check.
            return [{ id: 'w-1', is_focused: true, bounds: { x: listCalls >= 5 ? 260 : 100, y: 100, width: 300, height: 200 } }];
          }),
        ],
      },
      { observe: false, options: { physicalInput: true } },
    );
    await shiftOnRaise.surface.mouseMove(50, 60, undefined, operation());
    await expect(shiftOnRaise.surface.mouseDown('left', operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/window moved/),
    });
    expect(shiftOnRaise.fake.of('focusWindow')).toHaveLength(2);
    expect(shiftOnRaise.fake.of('mouseDown')).toHaveLength(0);
  });

  it('clears cached pointerPosition after a delivered mouseDown failure and keeps closingApp set across queued closes', async () => {
    // 1. Delivered mouseDown failure clears pointerPosition so a move after recovery rotates the holder.
    const failedDown = await launched(
      { listWindows: [win()], mouseDown: [failure('ACTION_FAILED', 'delivered_unverified', 'pointer moved away')] },
      { observe: false, options: { physicalInput: true } },
    );
    await failedDown.surface.mouseMove(40, 40, undefined, operation());
    const initialHolder = (last<{ pointerHolder: number }>(failedDown.fake, 'mouseMove')!).pointerHolder;
    await expect(failedDown.surface.mouseDown('left', operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await failedDown.surface.mouseUp('left', operation());
    await failedDown.surface.mouseMove(80, 40, 5, operation());
    const nextHolder = (last<{ pointerHolder: number }>(failedDown.fake, 'mouseMove')!).pointerHolder;
    expect(nextHolder).not.toBe(initialHolder);

    // 2. A failing first closeApp clears its closingApp count inside the lifecycle turn before a queued second closeApp runs.
    let releaseSecond!: () => void;
    const secondCloseGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let markSecondStarted!: () => void;
    const secondLookupStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const closing = await launched({ listWindows: [win()] }, { observe: false, options: { physicalInput: true } });
    let lookupCalls = 0;
    vi.spyOn(closing.fake, 'processesCarrying').mockImplementation(async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) return null;
      markSecondStarted();
      await secondCloseGate;
      return [];
    });
    const close1 = closing.surface.closeApp(operation().signal, 5_000);
    const close2 = closing.surface.closeApp(operation().signal, 5_000);
    await expect(close1).rejects.toThrow(/looking for its launch token failed/);
    await secondLookupStarted;
    await expect(closing.surface.mouseMove(40, 40, undefined, operation())).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringMatching(/closing or restarting/),
    });
    releaseSecond();
    await close2;
  });
});
