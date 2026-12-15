import type { LocatorExpression } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { RawObservedNode } from '@e2e-dev/dom';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from '../../src/read.ts';
import { Tab } from '../../src/tab.ts';

function node(fields: Partial<RawObservedNode> & Pick<RawObservedNode, 'parent' | 'role'>): RawObservedNode {
  return {
    name: null,
    labels: null,
    text: null,
    value: null,
    selection: null,
    inputPurpose: 'none',
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    level: null,
    attributes: {},
    testId: null,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    origin: null,
    ...fields,
  };
}

/** A page with one iframe, whose browsing context is gone by the time the read asks where it is. */
function pageWithVanishedFrame(): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  const meta = {
    nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', frameSelector: 'iframe', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } })],
    ids: ['1', '2'],
    truncated: false,
    href: 'http://localhost/',
    title: '',
    baseURI: 'http://localhost/',
    viewport: { width: 800, height: 600 },
    selected: {},
    invalid: {},
  };
  return {
    send: (message) => {
      const { id, method } = JSON.parse(message) as { id: number; method: string };
      const answer =
        method === 'script.callFunction'
          ? { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, { type: 'window', value: { context: 'frame-1' } }] } } }
          : { type: 'error', id, error: 'no such frame', message: 'Context frame-1 not found' };
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

describe('observeTab', () => {
  it('marks the tree truncated when a frame closes before the read asks for its URL', async () => {
    const tab = new Tab(new BidiConnection(pageWithVanishedFrame()), 'top');
    let next = 1;
    const context: ReadContext = {
      testIdAttribute: 'data-testid',
      site: 'http://localhost',
      base64Transfer: false,
      reserveIds: (count) => {
        const first = next;
        next += count;
        return first;
      },
    };
    const snapshot = await observeTab(tab, context, Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
  });

  it('fetches multiple sibling frame URLs with one maxDepth:1 getTree call', async () => {
    const getTrees: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const docs: Record<string, FakeDocument> = {
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'iframe', frameSelector: '#a', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } }),
          node({ parent: 0, role: 'iframe', frameSelector: '#b', frame: 1, frameInset: { x: 0, y: 160, width: 300, height: 150 } }),
        ],
        ids: ['1', '2', '3'],
        frames: ['frame-a', 'frame-b'],
      },
      'frame-a': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'A' })], ids: ['4', '5'], href: 'http://localhost/a' },
      'frame-b': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'B' })], ids: ['6', '7'], href: 'http://localhost/b' },
    };
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; root?: string; maxDepth?: number } };
        if (method === 'browsingContext.getTree') {
          getTrees.push(params);
          const result = {
            contexts: [
              {
                context: 'top',
                url: 'http://localhost/',
                children: [
                  { context: 'frame-a', url: 'http://localhost/a', children: null },
                  { context: 'frame-b', url: 'https://offsite.example/b', children: null },
                ],
              },
            ],
          };
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
          return;
        }
        const doc = docs[params.target!.context]!;
        const meta = {
          nodes: doc.nodes,
          ids: doc.ids,
          truncated: false,
          href: doc.href ?? 'http://localhost/',
          title: '',
          baseURI: doc.href ?? 'http://localhost/',
          viewport: { width: 800, height: 600 },
          selected: {},
          invalid: {},
        };
        const windows = (doc.frames ?? []).map((context) => ({ type: 'window', value: { context } }));
        queueMicrotask(() =>
          receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } })),
        );
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const snapshot = await observeTab(new Tab(new BidiConnection(transport), 'top'), readContext(), Date.now() + 5_000);
    expect(getTrees).toEqual([{ root: 'top', maxDepth: 1 }]);
    // frame-a was entered, frame-b was skipped as off-site.
    expect(snapshot.root.children?.[0]?.children?.[0]?.children?.[0]?.name).toBe('A');
    expect(snapshot.root.children?.[1]?.children).toBeUndefined();
  });
});

/** One document a fake page answers a read of: its nodes, their ids, and what each selector matched. */
interface FakeDocument {
  readonly nodes: readonly RawObservedNode[];
  readonly ids: readonly string[];
  readonly href?: string;
  readonly truncated?: boolean;
  readonly selected?: Readonly<Record<string, readonly string[]>>;
  /** The browsing context of each iframe node, by its `frame` index. */
  readonly frames?: readonly string[];
  /** A protocol error the read of this document answers instead of its nodes. */
  readonly fails?: { readonly error: string; readonly message: string };
}

/** The selectors a `read` call asked for: its second argument is the JSON of `[options, selectors]`. */
function requested(args: readonly { value: string }[] | undefined): readonly string[] {
  const [, selectors] = JSON.parse(args?.[1]?.value ?? '[]') as [unknown, unknown];
  return Array.isArray(selectors) ? selectors.filter((each): each is string => typeof each === 'string') : [];
}

/** A page whose browsing contexts answer reads with `documents`, and `browsingContext.getTree` with `urls`. */
function fakePage(documents: Readonly<Record<string, FakeDocument>>, urls: Readonly<Record<string, string>> = {}): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  return {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; root?: string; arguments?: { value: string }[] } };
      let answer: unknown;
      if (method === 'script.callFunction') {
        const document = documents[params.target!.context]!;
        if (document.fails !== undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, ...document.fails })));
          return;
        }
        const callName = params.arguments?.[0]?.value;
        if (callName === 'queryScoped') {
          const [scopeIds, selector] = JSON.parse(params.arguments?.[1]?.value ?? '[[],""]') as [string[], string];
          const scopeSet = new Set(scopeIds);
          const allMatches = document.selected?.[selector] ?? [];
          const isInsideScope = (candidateId: string): boolean => {
            let idx = document.ids.indexOf(candidateId);
            while (idx >= 0) {
              const parent = document.nodes[idx]?.parent ?? -1;
              if (parent < 0) return false;
              if (scopeSet.has(document.ids[parent]!)) return true;
              idx = parent;
            }
            return false;
          };
          const ids = allMatches.filter(isInsideScope);
          answer = { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ ids }) } } };
          queueMicrotask(() => receive(JSON.stringify(answer)));
          return;
        }
        if (callName === 'readWholeTexts') {
          const [ids] = JSON.parse(params.arguments?.[1]?.value ?? '[[]]') as [string[]];
          const out: Record<string, string> = {};
          for (const nodeId of ids) {
            const idx = document.ids.indexOf(nodeId);
            if (idx >= 0) out[nodeId] = document.nodes[idx]?.text ?? document.nodes[idx]?.name ?? '';
          }
          answer = { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(out) } } };
          queueMicrotask(() => receive(JSON.stringify(answer)));
          return;
        }
        const meta = {
          nodes: document.nodes,
          ids: document.ids,
          truncated: document.truncated ?? false,
          href: document.href ?? 'http://localhost/',
          title: '',
          baseURI: 'http://localhost/',
          viewport: { width: 800, height: 600 },
          // Only what the read asked for: a selector the engine left out of the request answers nothing.
          selected: Object.fromEntries(Object.entries(document.selected ?? {}).filter(([selector]) => requested(params.arguments).includes(selector))),
          invalid: {},
        };
        const windows = (document.frames ?? []).map((context) => ({ type: 'window', value: { context } }));
        answer = { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } };
      } else {
        answer = { type: 'success', id, result: { contexts: [{ context: params.root, url: urls[params.root!] ?? '', children: null }] } };
      }
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

function readContext(): ReadContext {
  let next = 1;
  return {
    testIdAttribute: 'data-testid',
    site: 'localhost',
    base64Transfer: false,
    reserveIds: (count) => {
      const first = next;
      next += count;
      return first;
    },
  };
}

const IFRAME = { frameSelector: '#f', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } };

describe('observeTab and frames', () => {
  it('leaves out a frame document that turned off-site between the URL check and the read', async () => {
    const page = fakePage(
      {
        top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
        'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Pay' })], ids: ['3', '4'], href: 'https://elsewhere.example/' },
      },
      { 'frame-1': 'http://localhost/pay' },
    );
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBeUndefined();
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
    expect(snapshot.root.children?.[0]?.children).toBeUndefined();
  });

  /** A page whose frame holds a frame whose read answers `fails`. */
  function nestedFramePage(fails: { error: string; message: string }): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
      'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['3', '4'], frames: ['frame-2'] },
      'frame-2': { nodes: [], ids: [], fails },
    });
  }

  it('marks the tree truncated when a nested frame closes under the read', async () => {
    const page = nestedFramePage({ error: 'no such frame', message: 'Context frame-2 not found' });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.children?.[0]?.children?.[0]?.role).toBe('iframe');
  });

  it('fails the read when a nested frame answers another protocol error', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'the script module crashed' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/the script module crashed/);
  });

  it('fails the read when a nested frame answers that the session is gone', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'Session with given id not found' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/Session with given id not found/);
  });

  it('keeps siblings in document order', async () => {
    const page = fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' }), node({ parent: 1, role: 'listitem', name: 'a' }), node({ parent: 1, role: 'listitem', name: 'b' }), node({ parent: 0, role: 'button', name: 'c' })], ids: ['1', '2', '3', '4', '5'] },
    });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.root.children?.map((child) => child.role)).toEqual(['list', 'button']);
    expect(snapshot.root.children?.[0]?.children?.map((child) => child.name)).toEqual(['a', 'b']);
  });
});

describe('locateInTab', () => {
  const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };

  /** A page with one iframe `#f`, whose document holds a form with a button and a button outside it. */
  function framedPage(): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'], selected: { '#f': ['2'], form: [], button: [] } },
      'frame-1': {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'form' }), node({ parent: 1, role: 'button', name: 'Pay' }), node({ parent: 0, role: 'button', name: 'Cancel' })],
        ids: ['3', '4', '5', '6'],
        selected: { '#f': [], form: ['4'], button: ['5', '6'] },
      },
    });
  }

  it('answers a page selector within a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { kind: 'custom', type: 'selector', value: 'button', scope: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } } };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Pay']);
  });

  it('resolves same-frame filter({ has }) inside a frame document', async () => {
    const formInFrame: LocatorExpression = { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } };
    const buttonInFrame: LocatorExpression = { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'button' } };
    const expression: LocatorExpression = { kind: 'filter', source: formInFrame, has: buttonInFrame };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.role).toBe('form');
  });

  it('answers a query scoped to a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { ...button, scope: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } } };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Pay']);
  });

  it('refuses a query chained from or() of locators in two documents', async () => {
    const union: LocatorExpression = { kind: 'union', left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } }, right: { kind: 'custom', type: 'selector', value: 'form' } };
    const expression: LocatorExpression = { ...button, scope: union };
    await expect(locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('refuses or() of locators through different frames before it reads the page', async () => {
    let sent = 0;
    const page = framedPage();
    const counting: BidiTransport = {
      ...page,
      send: (message) => {
        sent += 1;
        page.send(message);
      },
    };
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'div' } },
      right: { kind: 'custom', type: 'frame', value: '#missing', source: { kind: 'custom', type: 'selector', value: 'span' } },
    };
    await expect(locateInTab(new Tab(new BidiConnection(counting), 'top'), readContext(), union, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: /same document/ });
    expect(sent).toBe(0);
  });

  it('answers or() of locators through the same frame with the matches of both sides', async () => {
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } },
      right: { kind: 'custom', type: 'frame', value: '#f', source: button },
    };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), union, Date.now() + 5_000);
    expect(nodes.map((found) => found.name ?? found.role)).toEqual(['form', 'Pay', 'Cancel']);
  });

  it('answers a filter of a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { kind: 'filter', source: { kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'form' } }, has: button };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.role)).toEqual(['form']);
  });

  it('leaves a node under aria-hidden out of a role query, in the page and in a frame, and in no other query', async () => {
    const page = fakePage({
      top: {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Copy', ariaHidden: true }), node({ parent: 0, role: 'button', name: 'Save' }), node({ parent: 0, role: 'iframe', ...IFRAME })],
        ids: ['1', '2', '3', '4'],
        frames: ['frame-1'],
        selected: { '#f': ['4'], button: ['2', '3'] },
      },
      'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Inner', ariaHidden: true })], ids: ['5', '6'], selected: { '#f': [], button: ['6'] } },
    });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(button)).toEqual(['Save']);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: button })).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'selector', value: 'button' })).toEqual(['Copy', 'Save']);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'button' } })).toEqual(['Inner']);
  });

  it('leaves a frame under aria-hidden out of a role query with every frame inside it', async () => {
    const page = fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ariaHidden: true, ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'], selected: { '#f': ['2'], button: [] } },
      'frame-1': {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Inner' }), node({ parent: 0, role: 'iframe', ...IFRAME })],
        ids: ['3', '4', '5'],
        frames: ['frame-2'],
        selected: { '#f': ['5'], button: ['4'] },
      },
      'frame-2': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Deep' })], ids: ['6', '7'], selected: { '#f': [], button: ['7'] } },
    });
    const locate = async (expression: LocatorExpression): Promise<(string | undefined)[]> => (await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), expression, Date.now() + 5_000)).nodes.map((found) => found.name);
    expect(await locate(button)).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: button })).toEqual([]);
    expect(await locate({ kind: 'custom', type: 'frame', value: '#f', source: { kind: 'custom', type: 'selector', value: 'button' } })).toEqual(['Inner']);
  });

  it('refuses a custom locator of a type it did not make, or a selector that is no string, before it reads the page', async () => {
    let sent = 0;
    const page = framedPage();
    const counting: BidiTransport = {
      ...page,
      send: (message) => {
        sent += 1;
        page.send(message);
      },
    };
    const tab = new Tab(new BidiConnection(counting), 'top');
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'webview', value: 'main' }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: /type "webview"/ });
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'selector', value: { css: 'form' } }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(locateInTab(tab, readContext(), { kind: 'custom', type: 'frame', value: '#f' }, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(sent).toBe(0);
  });

  it('reads again when a truncated read found no match', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' })], ids: ['1'], truncated: true, selected: { '#late': [] } } });
    const locate = locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'custom', type: 'selector', value: '#late' }, Date.now() + 5_000);
    await expect(locate).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('answers with the matches a truncated read found', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Go', text: 'Go' })], ids: ['1', '2'], truncated: true } });
    // Unfiltered query (text) still returns the full screen snapshot with its truncated flag.
    const textQuery: LocatorExpression = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Go', exact: true } } };
    const { nodes, screen } = await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), textQuery, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Go']);
    expect(screen?.truncated).toBe(true);
  });

  it('passes candidate filters for direct queries and pure frame chains and omits sparse trace screens', async () => {
    const seen: { context: string; filter: unknown; selectors: string[] }[] = [];
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'iframe', frameSelector: '#wanted', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } }),
        ],
        ids: ['1', '2'],
        frames: ['frame-wanted'],
        selected: { '#wanted': ['2'] },
      },
      'frame-wanted': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Target' })], ids: ['4', '5'] },
    });
    const tracking: BidiTransport = {
      ...page,
      send: (message) => {
        const parsed = JSON.parse(message) as { method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        if (parsed.method === 'script.callFunction' && parsed.params.arguments?.[0]?.value === 'read' && parsed.params.target?.context !== undefined) {
          const [options, selectors] = JSON.parse(parsed.params.arguments[1]!.value) as [{ mode: { filter?: unknown } }, string[]];
          seen.push({ context: parsed.params.target.context, filter: options.mode.filter, selectors });
        }
        page.send(message);
      },
    };
    const { nodes, screen } = await locateInTab(new Tab(new BidiConnection(tracking), 'top'), readContext(), { kind: 'custom', type: 'frame', value: '#wanted', source: button }, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Target']);
    expect(screen).toBeUndefined();
    expect(seen).toEqual([
      { context: 'top', filter: { kind: 'keep' }, selectors: ['#wanted'] },
      { context: 'frame-wanted', filter: undefined, selectors: [] },
    ]);
  });

  it('skips reading unrelated iframes that do not match any frame selector in the expression', async () => {
    const readContexts: string[] = [];
    const page = fakePage({
      top: {
        nodes: [
          node({ parent: -1, role: 'document' }),
          node({ parent: 0, role: 'iframe', frameSelector: '#wanted', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } }),
          node({ parent: 0, role: 'iframe', frameSelector: '#other', frame: 1, frameInset: { x: 0, y: 0, width: 300, height: 150 } }),
        ],
        ids: ['1', '2', '3'],
        frames: ['frame-wanted', 'frame-other'],
        selected: { '#wanted': ['2'] },
      },
      'frame-wanted': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Target' })], ids: ['4', '5'] },
      'frame-other': { nodes: [], ids: [], fails: { error: 'unknown error', message: 'unrelated frame must not be read' } },
    });
    const tracking: BidiTransport = {
      ...page,
      send: (message) => {
        const parsed = JSON.parse(message) as { method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        if (parsed.method === 'script.callFunction' && parsed.params.arguments?.[0]?.value === 'read' && parsed.params.target?.context !== undefined) {
          readContexts.push(parsed.params.target.context);
        }
        page.send(message);
      },
    };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(tracking), 'top'), readContext(), { kind: 'custom', type: 'frame', value: '#wanted', source: button }, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Target']);
    expect(readContexts).toEqual(['top', 'frame-wanted']);
  });

  it('validates inner selector syntax with INVALID_STATE even when an outer frame is missing', async () => {
    let receive: (message: string) => void = () => undefined;
    const seenSelectors: string[][] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: { value: string }[] } };
        if (params.arguments?.[0]?.value !== 'read') {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'object', handle: 'library' } } })));
          return;
        }
        const [, selectors] = JSON.parse(params.arguments[1]!.value) as [unknown, string[]];
        seenSelectors.push(selectors);
        const invalid: Record<string, string> = {};
        for (const selector of selectors) {
          if (selector === '[') invalid[selector] = "Failed to execute 'querySelectorAll': '[' is not a valid selector.";
        }
        const meta = {
          nodes: [node({ parent: -1, role: 'document' })],
          ids: ['1'],
          truncated: false,
          href: 'http://localhost/',
          title: '',
          baseURI: 'http://localhost/',
          viewport: { width: 800, height: 600 },
          selected: {},
          invalid,
        };
        queueMicrotask(() =>
          receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }] } } })),
        );
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const invalidInner: LocatorExpression = { kind: 'custom', type: 'frame', value: '#missing', source: { kind: 'custom', type: 'selector', value: '[' } };
    await expect(locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), invalidInner, Date.now() + 5_000)).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
    });
    expect(seenSelectors).toEqual([['#missing'], ['[']]);

    const validInner: LocatorExpression = { kind: 'custom', type: 'frame', value: '#missing', source: { kind: 'custom', type: 'selector', value: 'button' } };
    await expect(locateInTab(new Tab(new BidiConnection(transport), 'top'), readContext(), validInner, Date.now() + 5_000)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      retryable: true,
    });
  });
});
