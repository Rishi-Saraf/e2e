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
type PageAnswer = { readonly value: unknown } | { readonly exception: string };

/** One `input.performActions` call: an action list per input source. */
type SentInput = { readonly actions: readonly { type: string; parameters?: { pointerType: string }; actions: { type: string; x?: number; y?: number; button?: number; value?: string }[] }[] };

/** A command the engine sends the browser, with the parameters the scripted tab reads. */
type Command = {
  readonly id: number;
  readonly method: string;
  readonly params: { readonly functionDeclaration?: string; readonly arguments?: readonly { readonly value: string }[]; readonly target?: { readonly context: string }; readonly actions?: SentInput['actions'] };
};

/** Whether `value` has a command's id, method, and parameters. */
function isCommand(value: unknown): value is Command {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'number' && 'method' in value && typeof value.method === 'string' && 'params' in value && typeof value.params === 'object' && value.params !== null;
}

/**
 * A tab whose page answers each library call through `answer`, by the call's
 * name, arguments (a node op as `op` with the op's name first), and browsing
 * context, and every
 * other script with `script`. Input is recorded in `inputs`, and goes through
 * unless `fails` names the error the browser fails the input call at that
 * index with.
 */
function scriptedTab(answer: (name: string, args: unknown[], context: string) => PageAnswer | Promise<PageAnswer>, script: () => unknown, fails: (index: number) => string | undefined = () => undefined, syncFrameBeforeWheel = false): { tab: Tab; inputs: SentInput[]; drop: () => void } {
  let receive: (message: string) => void = () => undefined;
  let drop: () => void = () => undefined;
  const inputs: SentInput[] = [];
  const reply = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const command: unknown = JSON.parse(message);
      if (!isCommand(command)) throw new Error(`the engine sent something other than a command: ${message}`);
      const { id, method, params } = command;
      if (method === 'input.performActions') {
        inputs.push({ actions: params.actions ?? [] });
        const failure = fails(inputs.length - 1);
        if (failure !== undefined) {
          return queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: failure })));
        }
        return reply(id, {});
      }
      if (method === 'browsingContext.getTree') return reply(id, { contexts: [{ context: 'top', children: [] }] });
      // A library call sends its name and its arguments as JSON; a node op's are the page id, the op, and the op's.
      const [name, json] = params.arguments ?? [];
      const library = params.functionDeclaration === LIBRARY_CALL;
      if (!library || name === undefined || json === undefined) return reply(id, { type: 'success', result: script(), realm: 'r' });
      const parsed: unknown = JSON.parse(json.value);
      const args = Array.isArray(parsed) ? parsed : [];
      const context = params.target?.context ?? '';
      const opArgs: unknown = args[2];
      const answered = name.value === 'op' ? answer(String(args[1]), Array.isArray(opArgs) ? opArgs : [], context) : answer(name.value, args, context);
      void Promise.resolve(answered).then((got) => {
        if ('exception' in got) return reply(id, { type: 'exception', exceptionDetails: { text: got.exception }, realm: 'r' });
        reply(id, { type: 'success', result: { type: 'string', value: JSON.stringify(got.value ?? null) }, realm: 'r' });
      });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: (handler) => {
      drop = () => handler('the browser went away');
    },
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top', undefined, syncFrameBeforeWheel), inputs, drop: () => drop() };
}

/** A budget of one second for an action named `label`. */
function budgetFor(label: string): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, label);
}

/** Runs `setInputFiles` with `paths` relative to this package. */
function setInputFiles(paths: readonly string[]): Promise<void> {
  const tab = offlineTab();
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' }, 'setInputFiles');
  const context = { projectRoot: path.resolve(import.meta.dirname, '../..'), touch: false, home: () => ({ tab, context: 'top', pageId: 'n1' }) };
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
    const context = { projectRoot: '.', touch: false, home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/left the page unchecked/) });
    expect(inputs).toHaveLength(1);
  });

  it('passes when the box that left was checked, as a row removed once done is', async () => {
    const { tab } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: true }));
    const context = { projectRoot: '.', touch: false, home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).resolves.toBeUndefined();
  });

  it('fails as an input that may have committed when the connection drops after a read found the box unchanged', async () => {
    let reads = 0;
    const page = scriptedTab(
      (name) => {
        if (name === 'checkState') return { value: { kind: 'toggle' } };
        if (name === 'probeActionable') return { value: { ok: true, point: { x: 20, y: 20 }, ownBox: { x: 10, y: 10, width: 20, height: 20 } } };
        if (name !== 'readChecked') return { value: null };
        reads += 1;
        if (reads === 1) return { value: false };
        page.drop();
        return new Promise<PageAnswer>(() => undefined);
      },
      () => ({ type: 'null' }),
    );
    const { tab } = page;
    const context = { projectRoot: '.', touch: false, home: () => home(tab) };
    const budget = budgetFor('check');
    await expect(budget.run(() => performOnNode(context, home(tab), { kind: 'check' }, budget))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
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
  const tap = (tab: Tab, budget: Budget): Promise<void> => budget.run(() => performOnNode({ projectRoot: '.', touch: false, home: () => home(tab) }, home(tab), { kind: 'tap' }, budget));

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
    const context = { projectRoot: '.', touch: false, home: () => ({ tab: other, context: 'top', pageId: 'n2' }) };
    await expect(performOnNode(context, { tab: source.tab, context: 'top', pageId: 'n1' }, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/another tab/),
    });
    expect(source.inputs).toEqual([]);
  });

  const buttons = (inputs: unknown[]): string[] => pointer(inputs).filter((each) => !each.startsWith('move'));

  it.each(['none', 'cancelled'] as const)('drags with the pointer when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'), false);
    expect(pointer(inputs)).toEqual(['move 10,10', 'pointerDown', 'move 30,30', 'move 50,50', 'move 50,50', 'pointerUp']);
  });

  it.each(['dropped', 'refused'] as const)('presses no button when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'), false);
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
        } else if (opName === 'frameBox') value = { x: 100, y: 200, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: { x: 100, y: 200, width: 300, height: 150 } };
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
    const context = { projectRoot: '.', touch: false, home: () => dst };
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
    const context = { projectRoot: '.', touch: false, home: () => dst };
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
          value = { x: 10, y: 20, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: null };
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
    await performOnNode({ projectRoot: '.', touch: false, home: () => home }, home, { kind: 'tap' }, budgetFor('tap'));
    expect(frameChecks).toEqual([['#tall', 100, 50, false]]);
    expect(pointer(inputs)).toEqual(['move 110,70', 'pointerDown', 'pointerUp']);
  });

  it('rejects swipe on a boxless control drawn only by its label', async () => {
    const { tab, inputs } = scriptedTab(
      (name) => ({ value: name === 'probeActionable' ? { ok: true, point: { x: 120, y: 60 }, ownBox: null } : null }),
      () => ({ type: 'null' }),
    );
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: false, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'))).rejects.toMatchObject({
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
  const focusedOp = (selected: boolean) => (name: string, args: unknown[]) => ({ value: name !== 'focused' ? null : args[0] === 'takesText' ? true : selected ? true : null });

  it('sends no key when focus left before the content was selected', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(false), () => ({ type: 'null' }));
    await expect(typeText(tab, 'new', true, budgetFor('type'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not keep keyboard focus/) });
    expect(inputs).toEqual([]);
  });

  it('deletes the selection, then types', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(true), () => ({ type: 'null' }));
    await typeText(tab, 'new', true, budgetFor('type'));
    const keys = inputs.map((input) => input.actions.flatMap((source) => source.actions.map((each) => `${each.type} ${each.value}`)));
    // U+E017 is the protocol's Delete key.
    expect(keys).toEqual([
      ['keyDown \uE017', 'keyUp \uE017'],
      ['keyDown n', 'keyUp n', 'keyDown e', 'keyUp e', 'keyDown w', 'keyUp w'],
    ]);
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
  return budget.run(() => performOnNode({ projectRoot: '.', touch: false, home: () => home }, home, { kind: 'scrollIntoView' }, budget));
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
        undefined,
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
      await performAtPoint(tab, { x: 100, y: 120 }, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'), false);
      return events;
    };

    expect(await record(false)).toEqual(['page:metrics', 'input:pointer,wheel', 'page:nextFrame']);
    expect(await record(true)).toEqual(['page:metrics', 'sandbox:e2e-frame', 'input:pointer,wheel', 'page:nextFrame']);
  });

  it('caps a stalled pre-wheel frame sync below the call budget so wheel still dispatches', async () => {
    const { tab, inputs } = scriptedTab(
      (name) => (name === 'metrics' ? { value: { width: 800, height: 600 } } : { value: null }),
      () => ({ type: 'null' }),
      undefined,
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
    await budget.run(() => performAtPoint(tab, { x: 100, y: 120 }, { kind: 'swipe', direction: 'down' }, budget, false));
    expect(inputs).toHaveLength(1);
  });
});

describe('with a touchscreen', () => {
  /** The answers of a page whose node is a 100 by 40 box at 10,20, visible and ready for input. */
  const readyNode = (name: string): PageAnswer => {
    const answers: Record<string, unknown> = {
      checkEnabled: { ok: true },
      probeActionable: { ok: true, point: { x: 60, y: 40 }, ownBox: { x: 10, y: 20, width: 100, height: 40 } },
      stableBox: { box: { x: 10, y: 20, width: 100, height: 40 }, moving: false },
      scrollIntoViewIfNeeded: true,
      box: { x: 10, y: 20, width: 100, height: 40 },
      visibleBox: { x: 10, y: 20, width: 100, height: 40 },
      metrics: { width: 800, height: 600 },
      hitTest: { ok: true },
      drawn: { x: 10, y: 20, scaleX: 1, scaleY: 1, exact: true },
    };
    return { value: answers[name] ?? null };
  };

  /** Each input call as one line per input source: its pointer type (or `key`), then its actions, a press and a release with the button's code. */
  const sources = (inputs: SentInput[]): string[] =>
    inputs.flatMap((input) =>
      input.actions.map((source) => {
        const steps = source.actions.map((each) => (each.type === 'pointerMove' ? `move ${each.x},${each.y}` : each.button !== undefined ? `${each.type} ${each.button}` : each.value === undefined ? each.type : `${each.type} ${each.value}`));
        return `${source.parameters?.pointerType ?? source.type}: ${steps.join(', ')}`;
      }),
    );

  /** Runs one locator action on the ready node, with touch emulated. */
  async function onNode(action: Parameters<typeof performOnNode>[2], answer: (name: string, args: unknown[]) => PageAnswer = readyNode): Promise<string[]> {
    const { tab, inputs } = scriptedTab(answer, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, action, budgetFor(action.kind));
    return sources(inputs);
  }

  /** Runs one pointer action at a point, with touch emulated. */
  async function atPoint(action: Parameters<typeof performAtPoint>[2]): Promise<{ sent: string[]; calls: string[] }> {
    const calls: string[] = [];
    const { tab, inputs } = scriptedTab((name, args) => {
      calls.push(name);
      return readyNode(name === 'op' ? String(args[0]) : name);
    }, () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 400, y: 300 }, action, budgetFor(action.kind), true);
    return { sent: sources(inputs), calls };
  }

  it('taps a node with a touch at its centre', async () => {
    expect(await onNode({ kind: 'tap' })).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0']);
  });

  it('holds modifiers for a touch tap', async () => {
    // U+E008 is the protocol's Shift key.
    expect(await onNode({ kind: 'tap', modifiers: ['Shift'] })).toEqual(['key: keyDown ', 'touch: move 60,40, pointerDown 0, pointerUp 0', 'key: keyUp ']);
  });

  it('releases every modifier a tap pressed, last first, and fails the tap when one does not come up', async () => {
    // The two presses, the tap, then the releases: the first release fails.
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 3 ? 'the key did not come up' : undefined));
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'tap', modifiers: ['Shift', 'Alt'] }, budgetFor('tap'))).rejects.toThrow(/the key did not come up/);
    // U+E008 is the protocol's Shift key, U+E00A its Alt key.
    expect(sources(inputs)).toEqual(['key: keyDown \ue008', 'key: keyDown \ue00a', 'touch: move 60,40, pointerDown 0, pointerUp 0', 'key: keyUp \ue00a', 'key: keyUp \ue008']);
  });

  it('taps a double and a multi-tap at one point with one finger', async () => {
    const touches = async (action: Parameters<typeof performOnNode>[2]): Promise<string[]> => (await onNode(action)).flatMap((line) => line.replace('touch: ', '').split(', '));
    const tap = ['move 60,40', 'pointerDown 0', 'pointerUp 0'];
    expect(await touches({ kind: 'doubleTap' })).toEqual([...tap, ...tap]);
    expect(await touches({ kind: 'multiTap', count: 3 })).toEqual([...tap, ...tap, ...tap]);
  });

  it('clicks with the mouse for click(), dblclick(), click({ count }), and a secondary tap', async () => {
    expect(await onNode({ kind: 'tap', pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'doubleTap', pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'multiTap', count: 3, pointer: 'mouse' })).toEqual(['mouse: move 60,40, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0, pointerDown 0, pointerUp 0']);
    expect(await onNode({ kind: 'secondaryTap' })).toEqual(['mouse: move 60,40, pointerDown 2, pointerUp 2']);
  });

  it('hovers with the mouse', async () => {
    expect(await onNode({ kind: 'hover' })).toEqual(['mouse: move 60,40']);
  });

  it('checks a box with a touch tap', async () => {
    const sent = await onNode({ kind: 'check' }, (name) => {
      if (name === 'checkState') return { value: { kind: 'toggle' } };
      if (name === 'readChecked') return { value: true };
      return readyNode(name);
    });
    expect(sent).toEqual(['touch: move 60,40, pointerDown 0, pointerUp 0']);
  });

  it('holds a long press with the finger down', async () => {
    expect(await onNode({ kind: 'longPress', durationMs: 10 })).toEqual(['touch: move 60,40, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('swipes a node with a finger across the middle of its box, against the direction', async () => {
    const sent = await onNode({ kind: 'swipe', direction: 'down', momentum: 'fast' });
    // As far as a fast wheel swipe of the box's 40 pixels scrolls, and the slop: from a pixel inside the box's bottom edge
    // to the top of the viewport, with no rest before the finger lifts.
    expect(sent[0]).toBe('touch: move 60,59, pointerDown 0');
    expect(sent.slice(-2)).toEqual(['touch: move 60,1', 'touch: pointerUp 0']);
    expect(sent).toHaveLength(10);
  });

  it('refuses a touch swipe too short for the browser to read as a pan, before any input', async () => {
    // A 10 pixel box at the top of the viewport: the finger can travel 8 pixels up before it leaves the viewport.
    const tiny = (name: string): PageAnswer => (name === 'box' || name === 'visibleBox' ? { value: { x: 10, y: 0, width: 100, height: 10 } } : readyNode(name));
    await expect(onNode({ kind: 'swipe', direction: 'down', momentum: 'slow' }, tiny)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/too little room on screen to swipe down/) });
  });

  it('refuses a touch swipe on a node whose start is covered, though its centre is clear, before any input', async () => {
    const covered = (name: string, args: unknown[]): PageAnswer => (name === 'hitTest' && Number(args[1]) > 50 ? { value: { ok: false, reason: 'another element covers it there' } } : readyNode(name));
    const { tab, inputs } = scriptedTab(covered, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down', momentum: 'fast' }, budgetFor('swipe'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/the swipe cannot start on it: another element covers it there/),
    });
    expect(inputs).toEqual([]);
  });

  it('swipes a node in a frame over the part of its box inside the frame', async () => {
    const calls: string[] = [];
    // A 300 pixel tall node in a 300 by 200 frame at 100,100 of the tab: only its top 180 pixels are in the frame.
    const framed = (name: string, args: unknown[], context: string): PageAnswer => {
      if (name === 'hitTest') calls.push(`hitTest ${args.join(',')}`);
      if (name === 'box') return { value: { x: 10, y: 20, width: 100, height: 300 } };
      if (name === 'visibleBox') return { value: { x: 10, y: 20, width: 100, height: 180 } };
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') return { value: { x: 100, y: 100, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: { x: 100, y: 100, width: 300, height: 200 } } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(framed, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    // As far as a wheel swipe of the node's 300 pixels scrolls, and the slop, centred on the 180 pixels in the frame.
    expect(sources(inputs)[0]).toBe('touch: move 160,293, pointerDown 0');
    expect(sources(inputs).slice(-2)).toEqual(['touch: move 160,128', 'touch: pointerUp 0']);
    expect(calls.at(-1)).toBe('hitTest 60,193');
  });

  it('waits for a frame whose rotation settles to upright, then swipes the node in it', async () => {
    // The frame's first three reads find it turned, as a frame whose transform is still animating is: the two that check it holds
    // still, and the one the path is mapped through. Every later one finds it upright.
    let reads = 0;
    const settling = (name: string, _args: unknown[], context: string): PageAnswer => {
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') {
        reads += 1;
        return { value: { x: 100, y: 100, scaleX: 1, scaleY: 1, exact: reads > 3, hit: true, visible: { x: 100, y: 100, width: 300, height: 200 } } };
      }
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(settling, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    expect(sources(inputs)[0]).toMatch(/^touch: move \d+,\d+, pointerDown 0$/);
    expect(sources(inputs).at(-1)).toBe('touch: pointerUp 0');
  });

  // A read that answers after the wait's deadline would otherwise run into the operation's own, which reports a bare timeout.
  it('still says a node is moving when slow reads run past a touch swipe\'s timeout', async () => {
    const slow = (name: string): PageAnswer | Promise<PageAnswer> =>
      name === 'stableBox' ? new Promise((resolve) => setTimeout(() => resolve({ value: { box: { x: 10, y: 20, width: 100, height: 40 }, moving: true } }), 250)) : readyNode(name);
    const { tab, inputs } = scriptedTab(slow, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    vi.useFakeTimers();
    try {
      // 1050 ms: the wait gives up at 945 ms, while the read its last poll started is still out.
      const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1050, origin: 'test' }, 'swipe');
      const swiped = expect(budget.run(() => performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budget))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringMatching(/it is still moving/),
      });
      await vi.advanceTimersByTimeAsync(1100);
      await swiped;
      expect(inputs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['tap', 'swipe'] as const)('still says a frame is moving when slow reads run past a touch %s\'s timeout', async (kind) => {
    // A frame that slides a pixel a read, in a tab that draws a frame every 250 ms.
    let reads = 0;
    const sliding = (name: string, _args: unknown[], context: string): PageAnswer | Promise<PageAnswer> => {
      if (name === 'nextFrame') return new Promise((resolve) => setTimeout(() => resolve({ value: null }), 250));
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') {
        reads += 1;
        return { value: { x: 100 + reads, y: 100, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: { x: 100 + reads, y: 100, width: 300, height: 200 } } };
      }
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(sliding, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    vi.useFakeTimers();
    try {
      const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1050, origin: 'test' }, kind);
      const action = kind === 'tap' ? { kind } : { kind, direction: 'down' as const };
      const acted = expect(budget.run(() => performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, action, budget))).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringMatching(/the frame it is in is still moving/),
      });
      await vi.advanceTimersByTimeAsync(1100);
      await acted;
      expect(inputs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a frame inside a frame drawn with no width a clip with nothing in it', async () => {
    // A frame with no width at 100,100 of the tab, whose parent shows all of it, and a 300 by 200 frame inside it.
    const nested = (name: string, args: unknown[]): PageAnswer => {
      if (name !== 'frameBox') return readyNode(name);
      const outer = args[0] === '#outer';
      return { value: outer ? { x: 100, y: 100, scaleX: 0, scaleY: 1, exact: true, hit: true, visible: { x: 100, y: 100, width: 0, height: 200 } } : { x: 0, y: 0, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: { x: 0, y: 0, width: 300, height: 200 } } };
    };
    const { tab } = scriptedTab(nested, () => ({ type: 'null' }));
    tab.linkFrame('outer', 'top', '#outer');
    tab.linkFrame('inner', 'outer', '#inner');
    const map = await tab.frameMap('inner', undefined, true);
    expect(map?.clip).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });
  });

  it('sends nothing for a tap with a modifier on a tab that closed before it', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    tab.closed = true;
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'tap', modifiers: ['Shift'] }, budgetFor('tap'))).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringMatching(/the tab closed before the finger went down/),
    });
    expect(inputs).toEqual([]);
  });

  it('fails a tap whose modifier closes its own tab before the finger goes down, as one that may have committed', async () => {
    let tab: Tab | undefined;
    // The Shift press closes the tab, as a page that closes its popup on Shift does, and the browser confirms it.
    const closing = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => {
      if (index === 0 && tab !== undefined) {
        tab.closed = true;
        tab.destroyed();
      }
      return undefined;
    });
    tab = closing.tab;
    const home = { tab, context: 'top', pageId: 'n1' };
    await expect(performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'tap', modifiers: ['Shift'] }, budgetFor('tap'))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // U+E008 is the protocol's Shift key: no finger went down on the closed tab.
    expect(sources(closing.inputs)).toEqual(['key: keyDown \ue008', 'key: keyUp \ue008']);
  });

  it('reports a double tap whose tab closed between its taps, unconfirmed, as one that may have landed', async () => {
    let tab: Tab | undefined;
    // The first tap goes through, then the tab closes without the browser confirming it, as when its connection drops.
    const dropping = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => {
      if (index === 0 && tab !== undefined) tab.closed = true;
      return undefined;
    });
    tab = dropping.tab;
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'doubleTap' }, budgetFor('doubleTap'), true)).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringMatching(/the tab closed after the gesture had sent input/),
    });
    expect(sources(dropping.inputs)).toEqual(['touch: move 400,300, pointerDown 0, pointerUp 0']);
  });

  it('reports a swipe whose tab did not render a frame after the finger lifted, short of closing, as one that may have landed', async () => {
    let lifted = false;
    // The page fails the frame after the swipe, as when the browser's connection drops once the finger is up.
    const stalled = scriptedTab(
      (name) => (name === 'nextFrame' && lifted ? { exception: 'the connection dropped' } : readyNode(name)),
      () => ({ type: 'null' }),
      (index) => {
        if (index > 0) lifted = true;
        return undefined;
      },
    );
    await expect(performAtPoint(stalled.tab, { x: 400, y: 300 }, { kind: 'swipe', direction: 'up' }, budgetFor('swipe'), true)).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringMatching(/the swipe went out, and its tab did not render the frame after it/),
    });
  });

  it('swipes a node taller than its frame, whose centre is outside the frame, over the part the frame shows', async () => {
    // A 900 pixel tall node at the top of a 300 by 200 frame at 0,0 of the tab: a hit test past the frame's bottom finds nothing.
    const framed = (name: string, args: unknown[], context: string): PageAnswer => {
      if (name === 'hitTest') return { value: Number(args[1]) < 200 ? { ok: true } : { ok: false, reason: 'its centre is outside the window' } };
      if (name === 'box') return { value: { x: 0, y: 0, width: 300, height: 900 } };
      if (name === 'visibleBox') return { value: { x: 0, y: 0, width: 300, height: 200 } };
      if (name === 'metrics') return { value: context === 'frame' ? { width: 300, height: 200 } : { width: 800, height: 600 } };
      if (name === 'frameBox') return { value: { x: 0, y: 0, scaleX: 1, scaleY: 1, exact: true, hit: true, visible: { x: 0, y: 0, width: 300, height: 200 } } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(framed, () => ({ type: 'null' }));
    tab.linkFrame('frame', 'top', 'iframe');
    const home = { tab, context: 'frame', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    // From a pixel inside the bottom of the part the frame shows, up as far as the viewport goes.
    expect(sources(inputs)[0]).toBe('touch: move 150,199, pointerDown 0');
    expect(sources(inputs).at(-2)).toBe('touch: move 150,1');
  });

  it('scrolls a node whose swipe start is covered to the centre, and swipes from where it lands', async () => {
    let box = { x: 0, y: 100, width: 400, height: 200 };
    const footer = (name: string, args: unknown[]): PageAnswer => {
      if (name === 'scrollIntoView') box = { x: 0, y: 50, width: 400, height: 200 };
      if (name === 'box' || name === 'visibleBox') return { value: box };
      if (name === 'hitTest') return { value: Number(args[1]) > 220 ? { ok: false, reason: 'another element (footer) would receive the click' } : { ok: true } };
      return readyNode(name);
    };
    const { tab, inputs } = scriptedTab(footer, () => ({ type: 'null' }));
    const home = { tab, context: 'top', pageId: 'n1' };
    await performOnNode({ projectRoot: '.', touch: true, home: () => home }, home, { kind: 'swipe', direction: 'down' }, budgetFor('swipe'));
    expect(sources(inputs)[0]).toBe('touch: move 200,208, pointerDown 0');
    expect(sources(inputs).at(-2)).toBe('touch: move 200,93');
  });

  it('refuses a touch swipe between two points too short for the browser to read as a pan, before any input', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    await expect(performAtPoint(tab, { x: 50, y: 50 }, { kind: 'swipeTo', target: { x: 51, y: 50 } }, budgetFor('swipeTo'), true)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/too short for the browser to read as a pan/) });
    expect(inputs).toEqual([]);
  });

  it('refuses a touch swipe of 14px between two points before the finger goes down', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    await expect(performAtPoint(tab, { x: 50, y: 50 }, { kind: 'swipeTo', target: { x: 50, y: 64 } }, budgetFor('swipeTo'), true)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/too short for the browser to read as a pan/) });
    expect(inputs).toEqual([]);
  });

  it('taps and double-taps a point with a touch, and clicks it for click({ position })', async () => {
    expect((await atPoint({ kind: 'tap' })).sent).toEqual(['touch: move 400,300, pointerDown 0, pointerUp 0']);
    expect((await atPoint({ kind: 'doubleTap' })).sent).toEqual(['touch: move 400,300, pointerDown 0, pointerUp 0', 'touch: move 400,300, pointerDown 0, pointerUp 0']);
    expect((await atPoint({ kind: 'tap', pointer: 'mouse' })).sent).toEqual(['mouse: move 400,300, pointerDown 0, pointerUp 0']);
  });

  it('drags a finger between two points with no HTML drag', async () => {
    const { sent, calls } = await atPoint({ kind: 'dragTo', target: { x: 480, y: 300 } });
    expect(calls).not.toContain('htmlDrag');
    expect(sent[0]).toBe('touch: move 400,300, pointerDown 0');
    expect(sent.slice(1, -1)).toEqual([410, 420, 430, 440, 450, 460, 470, 480].map((x) => `touch: move ${x},300`));
    expect(sent.at(-1)).toBe('touch: pointerUp 0');
  });

  it('lifts the finger when the browser fails the call that put it down', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the connection dropped' : undefined));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'dragTo', target: { x: 480, y: 300 } }, budgetFor('dragTo'), true)).rejects.toThrow(/the connection dropped/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('lifts the finger when the browser fails the call that put it down for a long press', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the connection dropped' : undefined));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'longPress', durationMs: 10 }, budgetFor('longPress'), true)).rejects.toThrow(/the connection dropped/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it.each([
    { kind: 'longPress', durationMs: 10 },
    { kind: 'dragTo', target: { x: 480, y: 300 } },
  ] as const)('reports why a $kind failed when lifting the finger fails too', async (action) => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }), (index) => (index === 0 ? 'the finger did not go down' : 'the connection dropped'));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, action, budgetFor(action.kind), true)).rejects.toThrow(/the finger did not go down/);
    expect(sources(inputs)).toEqual(['touch: move 400,300, pointerDown 0', 'touch: pointerUp 0']);
  });

  it('refuses a touch long press longer than the time left, before the finger goes down', async () => {
    const { tab, inputs } = scriptedTab(readyNode, () => ({ type: 'null' }));
    await expect(performAtPoint(tab, { x: 400, y: 300 }, { kind: 'longPress', durationMs: 5000 }, budgetFor('longPress'), true)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/does not fit/) });
    expect(inputs).toEqual([]);
  });

  it('swipes from a point, down as far as the viewport goes', async () => {
    const { sent } = await atPoint({ kind: 'swipe', direction: 'up' });
    // Half the viewport's 600 pixels and the slop, from the point down, kept a pixel inside the viewport.
    expect(sent[0]).toBe('touch: move 400,300, pointerDown 0');
    expect(sent.slice(-3)).toEqual(['touch: move 400,562', 'touch: move 400,599', 'touch: pointerUp 0']);
  });
});

describe('the touchscreen', () => {
  /**
   * A connection that answers every input call with `answer`, after `delayMs`
   * when given, and closes when `close` is called. A read of the tab's
   * frames, which it answers with the tab alone, is not counted.
   */
  function connection(answer: (index: number) => string | undefined, delayMs: (index: number) => number = () => 0): { connection: BidiConnection; sent: unknown[]; close: () => void } {
    let receive: (message: string) => void = () => undefined;
    let closed: (reason?: string) => void = () => undefined;
    const sent: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: unknown };
        if (method === 'browsingContext.getTree') return queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { contexts: [{ context: 'top', children: [] }] } })));
        sent.push(params);
        const failure = answer(sent.length - 1);
        setTimeout(() => receive(JSON.stringify(failure === undefined ? { type: 'success', id, result: {} } : { type: 'error', id, error: 'unknown error', message: failure })), delayMs(sent.length - 1));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: (handler) => {
        closed = handler;
      },
      close: () => closed('closed'),
    };
    return { connection: new BidiConnection(transport), sent, close: () => closed('the browser went away') };
  }

  it('keeps the finger down after a lift the browser rejected, so the next lift is sent again', async () => {
    const { connection: live, sent } = connection((index) => (index === 1 ? 'the lift did not go through' : undefined));
    const { touchscreen } = new Tab(live, 'top');
    await touchscreen.down(10, 20);
    await expect(touchscreen.up()).rejects.toThrow(/the lift did not go through/);
    await touchscreen.up();
    // Lifted now: a third lift sends nothing.
    await touchscreen.up();
    expect(sent).toHaveLength(3);
  });

  it('lifts a long press the step timeout cuts short after a slow touch down, and fails it as a timeout', async () => {
    // The press fits in the step's second when it starts, but the browser takes 300ms to put the finger down, the call after the page's watch.
    const { connection: slow, sent } = connection(() => undefined, (index) => (index === 1 ? 300 : 0));
    const started = performance.now();
    await expect(performAtPoint(new Tab(slow, 'top'), { x: 10, y: 20 }, { kind: 'longPress', durationMs: 800 }, budgetFor('longPress'), true)).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
      message: expect.stringMatching(/the touch was lifted after \d+ms of 800ms/),
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(sent).toHaveLength(3);
  });

  it('reports a tap whose connection to the browser dropped as the finger went down as one that may have landed', async () => {
    let drop = (): void => undefined;
    // The browser never answers the touch, the call after the page's watch: the connection closes first.
    const { connection: dropping, close } = connection(
      (index) => {
        if (index === 1) queueMicrotask(drop);
        return undefined;
      },
      () => 500,
    );
    drop = close;
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' }, 'tap');
    await expect(budget.run(() => performAtPoint(new Tab(dropping, 'top'), { x: 10, y: 20 }, { kind: 'tap' }, budget, true))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('keeps the finger down after a lift on a closed connection, so the lift is not taken as done', async () => {
    const { connection: closing, sent, close } = connection(() => undefined);
    const { touchscreen } = new Tab(closing, 'top');
    await touchscreen.down(10, 20);
    close();
    await expect(touchscreen.up()).rejects.toThrow();
    await expect(touchscreen.up()).rejects.toThrow();
    expect(sent).toHaveLength(1);
  });
});
