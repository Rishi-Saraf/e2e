import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { performAtPoint, performOnNode, typeText } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { LIBRARY_CALL } from '../../src/page-lib.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A tab whose browser fails every command: the checks under test run before any reaches it. */
function offlineTab(): Tab {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: 'no browser in a unit test' })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

/** A page call's answer: what the page library returns, as its JSON string. */
type PageAnswer = { readonly value: unknown } | { readonly detached: true } | { readonly exception: string };

/**
 * A tab whose page answers each library call through `answer`, by the call's
 * name and arguments (a node op as `op` with the op's name first), and every
 * other script with `script`. Input goes through and is recorded in `inputs`.
 */
function scriptedTab(answer: (name: string, args: unknown[]) => PageAnswer | Promise<PageAnswer>, script: () => unknown, syncFrameBeforeWheel = false): { tab: Tab; inputs: unknown[] } {
  let receive: (message: string) => void = () => undefined;
  const inputs: unknown[] = [];
  const reply = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { functionDeclaration?: string; arguments?: { value: string }[] } };
      if (method === 'input.performActions') {
        inputs.push(params);
        return reply(id, {});
      }
      // A library call sends its name and its arguments as JSON; a node op's are the page id, the op, and the op's.
      const [name, json] = params.arguments ?? [];
      const library = params.functionDeclaration === LIBRARY_CALL;
      if (!library || name === undefined || json === undefined) return reply(id, { type: 'success', result: script(), realm: 'r' });
      const args = JSON.parse(json.value) as unknown[];
      const isNodeCall = name.value === 'op' || name.value === 'tryOp';
      const answered = isNodeCall ? answer(String(args[1]), (args[2] as unknown[] | undefined) ?? []) : answer(name.value, args);
      void Promise.resolve(answered).then((got) => {
        if ('exception' in got) return reply(id, { type: 'exception', exceptionDetails: { text: got.exception }, realm: 'r' });
        if ('detached' in got) return reply(id, { type: 'success', result: { type: 'string', value: JSON.stringify({ detached: true }) }, realm: 'r' });
        const payload = name.value === 'tryOp' ? { detached: false, value: got.value ?? null } : (got.value ?? null);
        reply(id, { type: 'success', result: { type: 'string', value: JSON.stringify(payload) }, realm: 'r' });
      });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top', undefined, syncFrameBeforeWheel), inputs };
}

/** A budget of one second for an action named `label`. */
function budgetFor(label: string): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, label);
}

/** Runs `setInputFiles` with `paths` relative to this package. */
function setInputFiles(paths: readonly string[]): Promise<void> {
  const tab = offlineTab();
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, 'setInputFiles');
  const context = { projectRoot: path.resolve(import.meta.dirname, '../..'), home: () => ({ tab, context: 'top', pageId: 'n1' }) };
  return performOnNode(context, { tab, context: 'top', pageId: 'n1' }, { kind: 'setInputFiles', paths: [...paths] }, budget);
}

describe('setInputFiles', () => {
  it('refuses a directory before the browser attaches it as a file', async () => {
    await expect(setInputFiles(['tests'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/is a directory/) });
  });

  it('refuses a path with nothing at it', async () => {
    await expect(setInputFiles(['tests/no-such-file.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
  });
});

/** The answers of a page whose node is an unchecked checkbox, ready for a click at its centre, that the click replaces. */
function replacedCheckbox(): (name: string) => PageAnswer {
  let clicked = false;
  return (name) => {
    if (clicked && name === 'readChecked') return { exception: 'Node is detached: it is no longer in the document' };
    if (name === 'checkState') {
      clicked = true;
      return { value: { kind: 'toggle' } };
    }
    const answers: Record<string, unknown> = {
      probeActionable: { ok: true, point: { x: 20, y: 20 }, ownBox: { x: 10, y: 10, width: 20, height: 20 } },
    };
    return { value: answers[name] ?? null };
  };
}

describe('check', () => {
  const home = (tab: Tab) => ({ tab, context: 'top', pageId: 'n1' });

  it('fails when the click replaced the box and the one that left was still unchecked', async () => {
    const { tab, inputs } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: false }));
    const context = { projectRoot: '.', home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/left the page unchecked/) });
    expect(inputs).toHaveLength(1);
  });

  it('passes when the box that left was checked, as a row removed once done is', async () => {
    const { tab } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: true }));
    const context = { projectRoot: '.', home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).resolves.toBeUndefined();
  });
});

/** What the pointer did, in order: each button press and release, and each move with where it went. */
const pointer = (inputs: unknown[]): string[] =>
  (inputs as { actions: { actions: { type: string; x?: number; y?: number }[] }[] }[])
    .flatMap((input) => input.actions.flatMap((source) => source.actions))
    .filter((each) => each.type.startsWith('pointer'))
    .map((each) => (each.type === 'pointerMove' ? `move ${each.x},${each.y}` : each.type));

/** The answers of a page whose node is ready for a click, with the box that `probeActionable` reads each time it is asked. */
function boxes(next: () => { x: number; y: number; moving: boolean }, enabled: () => boolean = () => true): (name: string) => PageAnswer {
  return (name) => {
    if (name === 'probeActionable') {
      if (!enabled()) return { value: { ok: false, reason: 'it is disabled' } };
      const { x, y, moving } = next();
      if (moving) return { value: { ok: false, reason: 'it is still moving' } };
      return { value: { ok: true, point: { x: x + 10, y: y + 10 }, ownBox: { x, y, width: 20, height: 20 } } };
    }
    return { value: null };
  };
}

describe('tap on a moving element', () => {
  const home = (tab: Tab) => ({ tab, context: 'top', pageId: 'n1' });
  const tap = (tab: Tab, budget: Budget): Promise<void> => budget.run(() => performOnNode({ projectRoot: '.', home: () => home(tab) }, home(tab), { kind: 'tap' }, budget));

  it('waits for the element to stop moving and clicks where it settled', async () => {
    let reads = 0;
    const { tab, inputs } = scriptedTab(
      boxes(() => {
        reads += 1;
        return reads < 3 ? { x: reads * 50, y: 10, moving: true } : { x: 200, y: 10, moving: false };
      }),
      () => ({ type: 'null' }),
    );
    await tap(tab, budgetFor('tap'));
    expect(reads).toBe(3);
    expect(pointer(inputs)).toEqual(['move 210,20', 'pointerDown', 'pointerUp']);
  });

  it('times out saying the element is still moving when it never stops', async () => {
    const { tab, inputs } = scriptedTab(
      boxes(() => ({ x: 10, y: 10, moving: true })),
      () => ({ type: 'null' }),
    );
    await expect(tap(tab, budgetFor('tap'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/still moving/) });
    expect(inputs).toEqual([]);
  });

  // A read that answers after the wait's deadline would otherwise run into the operation's own, which reports a bare timeout.
  it('still says the element is moving when slow reads run past the timeout', async () => {
    const answer = boxes(() => ({ x: 10, y: 10, moving: true }));
    const { tab, inputs } = scriptedTab(
      (name) => (name === 'probeActionable' ? new Promise((resolve) => setTimeout(() => resolve(answer(name)), 250)) : answer(name)),
      () => ({ type: 'null' }),
    );
    vi.useFakeTimers();
    try {
      // 1050 ms: the wait gives up at 945 ms, and its last read starts at 900 ms, on the poll's 100 ms beat, with 45 ms left.
      const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1050, origin: 'test' }, 'tap');
      const tapped = expect(tap(tab, budget)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/still moving/) });
      await vi.advanceTimersByTimeAsync(1100);
      await tapped;
      expect(inputs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails as disabled, not moving, when a disabled element keeps moving', async () => {
    const { tab, inputs } = scriptedTab(
      boxes(() => ({ x: 10, y: 10, moving: true }), () => false),
      () => ({ type: 'null' }),
    );
    await expect(tap(tab, budgetFor('tap'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/it is disabled/) });
    expect(inputs).toEqual([]);
  });

  it('waits to click until an element disabled during scroll is enabled again', async () => {
    let disabled = false;
    let inputsWhenEnabled: number | undefined;
    const page = scriptedTab(
      (name) => {
        // The app disables the element on the first probe (as it scrolls in), and enables it again 150 ms later.
        if (name === 'probeActionable' && inputsWhenEnabled === undefined && !disabled) {
          disabled = true;
          setTimeout(() => {
            disabled = false;
            inputsWhenEnabled = page.inputs.length;
          }, 150);
          return { value: { ok: false, reason: 'it is disabled' } };
        }
        return boxes(() => ({ x: 10, y: 10, moving: false }), () => !disabled)(name);
      },
      () => ({ type: 'null' }),
    );
    await tap(page.tab, budgetFor('tap'));
    expect(inputsWhenEnabled).toBe(0);
    expect(pointer(page.inputs)).toEqual(['move 20,20', 'pointerDown', 'pointerUp']);
  });
});

describe('dragTo', () => {
  it('refuses a drop target in another tab before any input', async () => {
    const source = scriptedTab(() => ({ value: null }), () => ({ type: 'null' }));
    const other = offlineTab();
    const context = { projectRoot: '.', home: () => ({ tab: other, context: 'top', pageId: 'n2' }) };
    await expect(performOnNode(context, { tab: source.tab, context: 'top', pageId: 'n1' }, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/another tab/),
    });
    expect(source.inputs).toEqual([]);
  });

  const buttons = (inputs: unknown[]): string[] => pointer(inputs).filter((each) => !each.startsWith('move'));

  it.each(['none', 'cancelled'] as const)('drags with the pointer when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'));
    expect(pointer(inputs)).toEqual(['move 10,10', 'pointerDown', 'move 30,30', 'move 50,50', 'move 50,50', 'pointerUp']);
  });

  it.each(['dropped', 'refused'] as const)('presses no button when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'));
    expect(buttons(inputs)).toEqual([]);
  });

  it('runs htmlDrag inside the iframe document with frame-local coordinates when source and target share a frame', async () => {
    let receive: (message: string) => void = () => undefined;
    const calls: { context: string; name: string; args: unknown[] }[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as {
          id: number;
          method: string;
          params: { target?: { context: string }; arguments?: { value: string }[]; functionDeclaration?: string };
        };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') return reply({});
        const [name, json] = params.arguments ?? [];
        if (params.functionDeclaration !== LIBRARY_CALL || name === undefined || json === undefined) {
          return reply({ type: 'success', result: { type: 'null' }, realm: 'r' });
        }
        const context = params.target?.context ?? '';
        const args = JSON.parse(json.value) as unknown[];
        const opName = name.value === 'op' ? String(args[1]) : name.value;
        const opArgs = name.value === 'op' ? ((args[2] as unknown[] | undefined) ?? []) : args;
        calls.push({ context, name: opName, args: opArgs });
        let value: unknown = null;
        if (opName === 'probeActionable') {
          value =
            args[0] === 'n1'
              ? { ok: true, point: { x: 20, y: 30 }, ownBox: { x: 10, y: 20, width: 20, height: 20 } }
              : { ok: true, point: { x: 70, y: 30 }, ownBox: { x: 60, y: 20, width: 20, height: 20 } };
        } else if (opName === 'frameBox') value = { x: 100, y: 200, hit: true };
        else if (opName === 'prepareHtmlDrag') value = 'e2e-drag:1';
        else if (opName === 'htmlDrag') value = 'dropped';
        reply({ type: 'success', result: { type: 'string', value: JSON.stringify(value) }, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    tab.linkFrame('iframe-1', 'top', '#dnd');
    const src = { tab, context: 'iframe-1', pageId: 'n1' };
    const dst = { tab, context: 'iframe-1', pageId: 'n2' };
    const context = { projectRoot: '.', home: () => dst };
    await performOnNode(context, src, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'));
    const prepareCall = calls.find((c) => c.name === 'prepareHtmlDrag');
    const htmlDragCall = calls.find((c) => c.name === 'htmlDrag');
    expect(prepareCall).toEqual({ context: 'iframe-1', name: 'prepareHtmlDrag', args: [20, 30, 'n1'] });
    expect(htmlDragCall).toEqual({ context: 'iframe-1', name: 'htmlDrag', args: [20, 30, 70, 30, 'e2e-drag:1'] });
  });

  it('reacquires the source point before mouse.down when htmlDrag falls back after target scrolling', async () => {
    let receive: (message: string) => void = () => undefined;
    const inputs: unknown[] = [];
    let sourceProbes = 0;
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as {
          id: number;
          method: string;
          params: { target?: { context: string }; arguments?: { value: string }[]; functionDeclaration?: string };
        };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') {
          inputs.push(params);
          return reply({});
        }
        const [name, json] = params.arguments ?? [];
        if (params.functionDeclaration !== LIBRARY_CALL || name === undefined || json === undefined) {
          return reply({ type: 'success', result: { type: 'null' }, realm: 'r' });
        }
        const args = JSON.parse(json.value) as unknown[];
        const opName = name.value === 'op' ? String(args[1]) : name.value;
        let value: unknown = null;
        if (opName === 'probeActionable') {
          if (args[0] === 'n1') {
            sourceProbes += 1;
            // Second probe after target scrolling scrolled the page returns the source's fresh viewport coordinates.
            value =
              sourceProbes === 1
                ? { ok: true, point: { x: 20, y: 30 }, ownBox: { x: 10, y: 20, width: 20, height: 20 } }
                : { ok: true, point: { x: 20, y: 180 }, ownBox: { x: 10, y: 170, width: 20, height: 20 } };
          } else {
            value = { ok: true, point: { x: 120, y: 280 }, ownBox: { x: 110, y: 270, width: 20, height: 20 } };
          }
        } else if (opName === 'prepareHtmlDrag') value = 'e2e-drag:1';
        else if (opName === 'htmlDrag') value = 'none';
        reply({ type: 'success', result: { type: 'string', value: JSON.stringify(value) }, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    const src = { tab, context: 'top', pageId: 'n1' };
    const dst = { tab, context: 'top', pageId: 'n2' };
    const context = { projectRoot: '.', home: () => dst };
    await performOnNode(context, src, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'));
    expect(sourceProbes).toBe(2);
    expect(pointer(inputs)).toEqual(['move 20,30', 'move 20,180', 'pointerDown', 'move 70,230', 'move 120,280', 'move 120,280', 'pointerUp']);
  });

  it('translates an iframe element probe point through its frame offset before clicking', async () => {
    let receive: (message: string) => void = () => undefined;
    const frameChecks: unknown[] = [];
    const inputs: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as {
          id: number;
          method: string;
          params: { target?: { context: string }; arguments?: { value: string }[]; functionDeclaration?: string };
        };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') {
          inputs.push(params);
          return reply({});
        }
        const [name, json] = params.arguments ?? [];
        if (params.functionDeclaration !== LIBRARY_CALL || name === undefined || json === undefined) {
          return reply({ type: 'success', result: { type: 'null' }, realm: 'r' });
        }
        const context = params.target?.context ?? '';
        const args = JSON.parse(json.value) as unknown[];
        const opName = name.value === 'op' ? String(args[1]) : name.value;
        let value: unknown = null;
        if (opName === 'probeActionable' && context === 'iframe-1') {
          value = { ok: true, point: { x: 100, y: 50 }, ownBox: { x: 0, y: 0, width: 200, height: 420 } };
        } else if (opName === 'frameBox') {
          frameChecks.push(args);
          value = { x: 10, y: 20, hit: true };
        }
        reply({ type: 'success', result: { type: 'string', value: JSON.stringify(value) }, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    tab.linkFrame('iframe-1', 'top', '#tall');
    const home = { tab, context: 'iframe-1', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', home: () => home }, home, { kind: 'tap' }, budgetFor('tap'));
    expect(frameChecks).toEqual([['#tall', 100, 50]]);
    expect(pointer(inputs)).toEqual(['move 110,70', 'pointerDown', 'pointerUp']);
  });

  it('rejects swipe on a boxless control drawn only by its label', async () => {
    const { tab, inputs } = scriptedTab(
      (name) => ({ value: name === 'probeActionable' ? { ok: true, point: { x: 120, y: 60 }, ownBox: null } : null }),
      () => ({ type: 'null' }),
    );
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/no box on screen to swipe/),
    });
    expect(inputs).toEqual([]);
  });
});

describe('type', () => {
  it('asks the frame that holds focus whether it takes text', async () => {
    let receive: (message: string) => void = () => undefined;
    const inputs: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') {
          inputs.push(params);
          return reply({});
        }
        const inFrame = params.target?.context === 'frame';
        // The document of the tab holds focus in an iframe, and only the frame's own document has a field.
        const result = params.arguments?.[0]?.value !== 'focusedFrame' ? { type: 'string', value: String(inFrame) } : inFrame ? { type: 'null' } : { type: 'window', value: { context: 'frame' } };
        reply({ type: 'success', result, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    tab.addFrame('frame');
    await typeText(tab, 'a', false, budgetFor('type'));
    expect(inputs).toHaveLength(1);
  });
});

describe('type with replace', () => {
  const focusedOp = (selected: boolean) => (name: string, args: unknown[]) => ({ value: name !== 'focused' ? null : args[0] === 'prepareType' ? (selected ? 'ok' : 'lostFocus') : null });

  it('sends no key when focus left before the content was selected', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(false), () => ({ type: 'null' }));
    await expect(typeText(tab, 'new', true, budgetFor('type'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not keep keyboard focus/) });
    expect(inputs).toEqual([]);
  });

  it('deletes the selection, then types', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(true), () => ({ type: 'null' }));
    await typeText(tab, 'new', true, budgetFor('type'));
    const keys = (inputs as { actions: { actions: { type: string; value: string }[] }[] }[]).map((input) => input.actions.flatMap((source) => source.actions.map((each) => `${each.type} ${each.value}`)));
    // U+E017 is the protocol's Delete key.
    expect(keys).toEqual([
      ['keyDown \uE017', 'keyUp \uE017'],
      ['keyDown n', 'keyUp n', 'keyDown e', 'keyUp e', 'keyDown w', 'keyUp w'],
    ]);
  });

  it('reports OPERATION_TIMEOUT rather than ACTION_MAY_HAVE_COMMITTED if focusedFrame lookup hangs', async () => {
    let receive: (message: string) => void = () => undefined;
    let sawFocusedFrame = false;
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: string }[] } };
        // Answer the library install so the call actually reaches `focusedFrame` and hangs there.
        if (params.arguments === undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'library' } } })));
          return;
        }
        if (params.arguments[0]?.value === 'focusedFrame') sawFocusedFrame = true;
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 30, origin: 'test' }, 'keyboard.type');
    await expect(budget.run(() => typeText(tab, 'new', true, budget))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    expect(sawFocusedFrame).toBe(true);
  });
});

/** A tab whose page library install is answered only once `release` runs; each library call after it is recorded by its op. */
function heldInstall(): { tab: Tab; calls: string[]; release: () => void } {
  let receive: (message: string) => void = () => undefined;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: string }[] } };
      const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result } })));
      if (params.arguments === undefined) return void held.then(() => reply({ type: 'object', handle: 'library' }));
      calls.push(String((JSON.parse(params.arguments[1]!.value) as unknown[])[1]));
      reply({ type: 'string', value: 'true' });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top'), calls, release };
}

/** Runs `scrollIntoView` on a node of `tab` within `timeoutMs`. */
function scrollIntoViewOn(tab: Tab, timeoutMs: number): Promise<void> {
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs, origin: 'test' }, 'locator.scrollIntoView');
  const home = { tab, context: 'top', pageId: 'n1' };
  return budget.run(() => performOnNode({ projectRoot: '.', home: () => home }, home, { kind: 'scrollIntoView' }, budget));
}

describe('a wait whose page call waits for the library', () => {
  // The first call into a document waits for the page library's install; a reply after the wait ended must send no scroll.
  it('sends no scroll of scrollIntoView once its operation ended during the install', async () => {
    const { tab, calls, release } = heldInstall();
    await expect(scrollIntoViewOn(tab, 50)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  // A wait gives up a little before its operation does: an install answered in between ends the wait as its own timeout, not as an engine failure.
  it('ends the wait as its own timeout when the install comes after the wait gave up but before the operation did', async () => {
    const { tab, calls, release } = heldInstall();
    // 400 ms: the wait gives up 40 ms before the operation.
    const scrolled = scrollIntoViewOn(tab, 400);
    setTimeout(release, 375);
    await expect(scrolled).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(calls).toEqual([]);
  });
});

describe('wheel swipe', () => {
  it('skips pre-wheel frame sync on Chromium and runs sandboxed frame sync before wheel on Firefox', async () => {
    const record = async (syncFrameBeforeWheel: boolean): Promise<string[]> => {
      const events: string[] = [];
      const { tab } = scriptedTab(
        (name) => {
          events.push(`page:${name}`);
          if (name === 'metrics') return { value: { width: 800, height: 600 } };
          return { value: null };
        },
        () => ({ type: 'null' }),
        syncFrameBeforeWheel,
      );
      const originalSend = tab.connection.send.bind(tab.connection);
      vi.spyOn(tab.connection, 'send').mockImplementation((method, params) => {
        if (method === 'script.callFunction') {
          const sandbox = (params as { target?: { sandbox?: string } }).target?.sandbox;
          if (sandbox !== undefined) events.push(`sandbox:${sandbox}`);
        } else if (method === 'input.performActions') {
          const actions = (params as { actions: { type: string }[] }).actions;
          events.push(`input:${actions.map((action) => action.type).join(',')}`);
        }
        return originalSend(method, params);
      });
      await performAtPoint(tab, { x: 100, y: 120 }, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
      return events;
    };

    expect(await record(false)).toEqual(['page:metrics', 'input:pointer,wheel', 'page:nextFrame']);
    expect(await record(true)).toEqual(['page:metrics', 'sandbox:e2e-frame', 'input:pointer,wheel', 'page:nextFrame']);
  });

  it('caps a stalled pre-wheel frame sync below the call budget so wheel still dispatches', async () => {
    const { tab, inputs } = scriptedTab(
      (name) => (name === 'metrics' ? { value: { width: 800, height: 600 } } : { value: null }),
      () => ({ type: 'null' }),
      true,
    );
    const originalSend = tab.connection.send.bind(tab.connection);
    vi.spyOn(tab.connection, 'send').mockImplementation((method, params) => {
      if (method === 'script.callFunction' && (params as { target?: { sandbox?: string } }).target?.sandbox === 'e2e-frame') {
        return new Promise(() => undefined);
      }
      return originalSend(method, params);
    });
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 120, origin: 'test' }, 'swipe');
    await budget.run(() => performAtPoint(tab, { x: 100, y: 120 }, { kind: 'swipe', direction: 'down' }, budget));
    expect(inputs).toHaveLength(1);
  });
});

describe('pre-mutation detachment and drag release cleanup', () => {
  it('returns retryable NODE_STALE only on structured pre-mutation detachment, not on page exceptions mentioning detachment', async () => {
    const pre = scriptedTab(() => ({ detached: true }), () => ({ type: 'null' }));
    const preHome = { tab: pre.tab, context: 'top', pageId: 'n1' };
    for (const action of [{ kind: 'blur' } as const, { kind: 'fill', value: 'x', sensitive: false } as const]) {
      const budget = budgetFor(action.kind);
      await expect(budget.run(() => performOnNode({ projectRoot: '.', home: () => preHome }, preHome, action, budget))).rejects.toMatchObject({
        code: 'NODE_STALE',
        retryable: true,
      });
    }

    // Even an exception whose message contains "Node is detached" (for example from a side-effecting focus handler)
    // must keep commitment and report ACTION_MAY_HAVE_COMMITTED instead of retryable NODE_STALE.
    const post = scriptedTab(() => ({ exception: 'Error: Node is detached: it is no longer in the document' }), () => ({ type: 'null' }));
    const postHome = { tab: post.tab, context: 'top', pageId: 'n1' };
    for (const action of [{ kind: 'focus' } as const, { kind: 'fill', value: 'x', sensitive: false } as const]) {
      const budget = budgetFor(action.kind);
      await expect(budget.run(() => performOnNode({ projectRoot: '.', home: () => postHome }, postHome, action, budget))).rejects.toMatchObject({
        code: 'ACTION_MAY_HAVE_COMMITTED',
        retryable: false,
      });
    }
  });
});
