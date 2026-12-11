import vm from 'node:vm';
import { sleep } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { CLOSED_SHADOW_ROOTS_KEY, encodeJsonTransfer, READER_INIT_SCRIPTS, REGISTRY_KEY, SECURE_FIELD_SELECTOR, type RawObservedNode } from '@e2e-dev/dom';
import { createPageLibrary } from '../../src/in-page/library.ts';
import { focusedFrame, installPreloadScripts, LIBRARY_CALL, pageCall, pageRead, type ReadOptions } from '../../src/page-lib.ts';
import { Budget } from '../../src/budget.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** What one page library command sent: the function declaration and its arguments. */
interface Sent {
  readonly declaration: string;
  readonly args: readonly { readonly type: string; readonly value: string }[];
}

/** Captures the command the page library sends, and answers with nothing. */
async function sent(call: (connection: BidiConnection) => Promise<unknown>): Promise<Sent> {
  let command: Sent = { declaration: '', args: [] };
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const parsed = JSON.parse(message) as { id: number; params: { functionDeclaration: string; arguments: Sent['args'] } };
      command = { declaration: parsed.params.functionDeclaration, args: parsed.params.arguments };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { type: 'success', realm: 'r', result: { type: 'undefined' } } })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  await call(new BidiConnection(transport)).catch(() => undefined);
  return command;
}

describe('page library', () => {
  // The library is sent as source text: plain JavaScript a type checker never sees, so a TypeScript cast there fails only in the page.
  it('sends source the page can parse, for a call and a read', async () => {
    const options: ReadOptions = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 10, idSeed: 1 } };
    const call = await sent((connection) => pageCall(connection, 'context', 'readyState'));
    const read = await sent((connection) => pageRead(connection, 'context', options, ['#a'], true));
    for (const { declaration } of [call, read]) {
      // A command that left the declaration out sends undefined, which parses as source too.
      expect(typeof declaration).toBe('string');
      expect(declaration.length).toBeGreaterThan(0);
      expect(() => new Function(`return (${declaration});`)).not.toThrow();
    }
    expect(read.args.map((arg) => arg.value)).toEqual(['read', JSON.stringify([options, ['#a'], true])]);
  });

  // A window answers as its browsing context only when the call returns it as it is: as JSON it is `{}`.
  it('answers the focused iframe as its window, not as JSON', async () => {
    const { declaration } = await sent((connection) => focusedFrame(connection, 'context'));
    const frameWindow = { name: 'frame window' };
    /** Stands in for `Document` and `ShadowRoot`, which the library tests a root against. */
    class Root {
      activeElement = { localName: 'iframe', contentWindow: frameWindow, shadowRoot: null };
    }
    const document = new Root();
    const page = vm.createContext({ document, Document: Root, ShadowRoot: Root });
    const call = vm.runInContext(`(${declaration})`, page) as (name: string, json: string) => Promise<unknown>;
    await expect(call('focusedFrame', '[]')).resolves.toBe(frameWindow);
    document.activeElement = { localName: 'input', contentWindow: frameWindow, shadowRoot: null };
    await expect(call('focusedFrame', '[]')).resolves.toBeNull();
  });

  // The reader goes by both records: without the modal order, it cannot tell which of two open modal dialogs is on top.
  it('registers every reader script as a preload script that runs', async () => {
    const declarations: string[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; method: string; params: { functionDeclaration: string; userContexts?: string[] } };
        expect(parsed.method).toBe('script.addPreloadScript');
        expect(parsed.params.userContexts).toEqual(['user']);
        declarations.push(parsed.params.functionDeclaration);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { script: `preload-${parsed.id}` } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    await installPreloadScripts(new BidiConnection(transport), 'user');
    expect(declarations).toHaveLength(READER_INIT_SCRIPTS.length);

    class Element {
      attachShadow(init: { mode: string }): { mode: string } {
        return { mode: init.mode };
      }
    }
    class HTMLDialogElement extends Element {
      showModal(): void {}
    }
    const page = vm.createContext({ Element, HTMLDialogElement, EventTarget });
    for (const declaration of declarations) (vm.runInContext(`(${declaration})`, page) as () => void)();
    const record = (key: string): unknown => vm.runInContext(`globalThis[Symbol.for(${JSON.stringify(key)})]`, page);
    expect(record(CLOSED_SHADOW_ROOTS_KEY)).toBeInstanceOf(vm.runInContext('WeakMap', page) as WeakMapConstructor);
    expect(record('e2e.modalDialogOrder')).toBeInstanceOf(vm.runInContext('WeakMap', page) as WeakMapConstructor);
  });
});

/** One `script.callFunction` the library sent: its declaration, `this`, arguments, and target. */
interface LibraryCommand {
  readonly declaration: string;
  readonly handle: string | undefined;
  readonly args: readonly string[];
  readonly context: string;
}

/**
 * A browser whose documents each keep the library a call installs there:
 * `navigate` replaces a context's document, after which the handle made for
 * the old one answers `no such handle`, as Chromium and Firefox do. `install`
 * answers each install; by default a handle to the context's current document.
 */
function browserWithDocuments(install?: (context: string) => unknown, holdInstall?: Promise<void>, holdCall?: Promise<void>): {
  connection: BidiConnection;
  commands: LibraryCommand[];
  navigate(context: string): void;
  startNavigation(context: string): void;
  load(context: string): void;
  destroy(context: string): void;
} {
  const commands: LibraryCommand[] = [];
  const documents = new Map<string, number>();
  let receive: (message: string) => void = () => undefined;
  const reply = (message: object): void => queueMicrotask(() => receive(JSON.stringify(message)));
  const transport: BidiTransport = {
    send: (message) => {
      const { id, params } = JSON.parse(message) as { id: number; params: { functionDeclaration: string; this?: { handle: string }; target: { context: string }; arguments?: { value: string }[] } };
      const { context } = params.target;
      const document = `${context}#${documents.get(context) ?? 0}`;
      commands.push({ declaration: params.functionDeclaration, handle: params.this?.handle, args: (params.arguments ?? []).map((arg) => arg.value), context });
      if (params.arguments === undefined) {
        const result = install === undefined ? { type: 'object', handle: `library@${document}` } : install(context);
        const answer = { type: 'success', id, result: { type: 'success', realm: document, result } };
        if (holdInstall !== undefined) return void holdInstall.then(() => reply(answer));
        return reply(answer);
      }
      if (params.this !== undefined && params.this.handle !== `library@${document}`) return reply({ type: 'error', id, error: 'no such handle', message: 'Handle was not found.' });
      const answer = { type: 'success', id, result: { type: 'success', realm: document, result: { type: 'string', value: JSON.stringify(document) } } };
      if (holdCall !== undefined) return void holdCall.then(() => reply(answer));
      reply(answer);
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return {
    connection: new BidiConnection(transport),
    commands,
    navigate: (context) => documents.set(context, (documents.get(context) ?? 0) + 1),
    startNavigation: (context) => {
      documents.set(context, (documents.get(context) ?? 0) + 1);
      receive(JSON.stringify({ type: 'event', method: 'browsingContext.navigationStarted', params: { context, navigation: 'nav-1', timestamp: 0, url: 'http://app/' } }));
    },
    load: (context) => {
      receive(JSON.stringify({ type: 'event', method: 'browsingContext.load', params: { context, navigation: 'nav-1', timestamp: 0, url: 'http://app/' } }));
    },
    destroy: (context) => receive(JSON.stringify({ type: 'event', method: 'browsingContext.contextDestroyed', params: { context, children: [], url: 'about:blank', userContext: 'default', clientWindow: 'w', originalOpener: null, parent: null } })),
  };
}

describe('the library kept in each document', () => {
  it('sends the library once per document and calls it by its handle after that', async () => {
    const { connection, commands } = browserWithDocuments();
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await expect(pageCall(connection, 'frame', 'readyState')).resolves.toBe('frame#0');
    const installs = commands.filter((command) => command.args.length === 0);
    expect(installs.map((command) => command.context)).toEqual(['top', 'frame']);
    const calls = commands.filter((command) => command.args.length > 0);
    expect(calls.map((command) => command.handle)).toEqual(['library@top#0', 'library@top#0', 'library@frame#0']);
  });

  it('installs again in the document a navigation put in place of the one it kept, and answers from it', async () => {
    const { connection, commands, navigate } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    navigate('top');
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#1');
    expect(commands.map((command) => command.handle ?? (command.args.length === 0 ? 'install' : 'whole'))).toEqual(['install', 'library@top#0', 'library@top#0', 'install', 'library@top#1']);
  });

  it('two calls into a document with no library yet share one install', async () => {
    const { connection, commands } = browserWithDocuments();
    await Promise.all([pageCall(connection, 'top', 'readyState'), pageCall(connection, 'top', 'metrics')]);
    expect(commands.filter((command) => command.args.length === 0)).toHaveLength(1);
  });

  it('sends the whole library with the call when the browser answers an install with no handle', async () => {
    const { connection, commands } = browserWithDocuments(() => ({ type: 'object' }));
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await pageCall(connection, 'top', 'readyState');
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.declaration === LIBRARY_CALL ? 'whole' : 'by handle'))).toEqual(['install', 'whole', 'install', 'whole']);
  });

  it('sends the whole library when the document changes under the call twice', async () => {
    const { connection, commands, navigate } = browserWithDocuments((context) => {
      // Each install lands in a document a navigation replaces before the call that follows it.
      const handle = `library@${context}#stale`;
      navigate(context);
      return { type: 'object', handle };
    });
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#2');
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.declaration === LIBRARY_CALL ? 'whole' : 'by handle'))).toEqual(['install', 'by handle', 'install', 'by handle', 'whole']);
  });

  it('installs again once the browser destroyed the context', async () => {
    const { connection, commands, destroy } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    destroy('top');
    await pageCall(connection, 'top', 'readyState');
    expect(commands.filter((command) => command.args.length === 0)).toHaveLength(2);
  });

  it('drops the cached handle on browsingContext.navigationStarted and keeps a handle installed before load', async () => {
    const { connection, commands, startNavigation, load } = browserWithDocuments();
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    startNavigation('top');
    // Installed between DOMContentLoaded and load: must survive the load event for the same document.
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#1');
    load('top');
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#1');
    expect(commands.map((command) => command.handle ?? (command.args.length === 0 ? 'install' : 'whole'))).toEqual([
      'install',
      'library@top#0',
      'install',
      'library@top#1',
      'library@top#1',
    ]);
  });

  // The dispatcher is a function the call runs directly: nothing a page can replace takes it, and nothing set on it changes what it runs.
  it('installs a function the calls after it run directly', async () => {
    const { connection, commands } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    const page = vm.createContext({ document: { readyState: 'complete' } });
    const dispatcher = vm.runInContext(`(${commands[0]!.declaration})()`, page) as (name: string, json: string) => Promise<unknown>;
    expect(typeof dispatcher).toBe('function');
    await expect(dispatcher('readyState', '[]')).resolves.toBe('"complete"');
    vm.runInContext('Function.prototype.call = Function.prototype.apply = () => "forged"; Object.freeze = () => "forged";', page);
    const byHandle = vm.runInContext(`(${commands[1]!.declaration})`, page) as (this: unknown, name: string, json: string) => Promise<unknown>;
    await expect(Reflect.apply(byHandle, dispatcher, ['readyState', '[]'])).resolves.toBe('"complete"');
  });

  // On main the whole library went out with the input itself, before its timeout: an install the input waits for must not move it past that.
  it('sends no input that waited for an install past the end of its operation', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { connection, commands } = browserWithDocuments(undefined, held);
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 20, origin: 'test' }, 'locator.dragTo');
    const drag = budget.run(() => budget.send(() => pageCall(connection, 'top', 'htmlDrag', 0, 0, 10, 10)));
    // Nothing reached the page: the step is a plain timeout, which the harness may retry.
    await expect(drag).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    release();
    await sleep(10);
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.args[0]))).toEqual(['install']);
  });

  it('sends an input that waited for an install while its operation still runs', async () => {
    const { connection, commands } = browserWithDocuments();
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' }, 'locator.dragTo');
    await expect(budget.run(() => budget.send(() => pageCall(connection, 'top', 'htmlDrag', 0, 0, 10, 10)))).resolves.toBe('top#0');
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.args[0]))).toEqual(['install', 'htmlDrag']);
  });

  it('counts an input whose call went out as one that may have reached the page', async () => {
    const held = new Promise<void>(() => undefined);
    const { connection } = browserWithDocuments(undefined, undefined, held);
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 20, origin: 'test' }, 'locator.dragTo');
    await expect(budget.run(() => budget.send(() => pageCall(connection, 'top', 'htmlDrag', 0, 0, 10, 10)))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('keeps an earlier input of the operation counted when a later one waits for an install', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { connection } = browserWithDocuments(undefined, held);
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 20, origin: 'test' }, 'locator.dragTo');
    const drag = budget.run(async () => {
      await budget.send(async () => undefined);
      return await budget.send(() => pageCall(connection, 'top', 'htmlDrag', 0, 0, 10, 10));
    });
    await expect(drag).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    release();
  });
});

describe('htmlDrag', () => {
  function runHtmlDrag(
    atFrom: Record<string, unknown>,
    target: Record<string, unknown>,
    options: {
      readonly sourceId?: string;
      readonly registered?: Record<string, unknown>;
      readonly innerWidth?: number;
      readonly innerHeight?: number;
      readonly elementFromPoint?: (x: number, y: number) => unknown;
    } = {},
  ): Promise<unknown> {
    class FakeShadowRoot {
      readonly host = null;
    }
    class FakeDataTransfer {
      readonly types: string[] = [];
    }
    class FakeDragEvent {
      defaultPrevented = false;
      readonly clientX: number | undefined;
      readonly clientY: number | undefined;
      constructor(
        readonly type: string,
        init?: { clientX?: number; clientY?: number },
      ) {
        this.clientX = init?.clientX;
        this.clientY = init?.clientY;
      }
      preventDefault(): void {
        this.defaultPrevented = true;
      }
    }
    const registry = new Map<string, { deref(): unknown }>();
    if (options.sourceId !== undefined && options.registered !== undefined) {
      registry.set(options.sourceId, { deref: () => options.registered });
    }
    const page = vm.createContext({
      ShadowRoot: FakeShadowRoot,
      DataTransfer: FakeDataTransfer,
      DragEvent: FakeDragEvent,
      ...(options.innerWidth !== undefined ? { innerWidth: options.innerWidth } : {}),
      ...(options.innerHeight !== undefined ? { innerHeight: options.innerHeight } : {}),
      document: {
        elementFromPoint: options.elementFromPoint ?? ((x: number) => (x === 10 ? atFrom : target)),
      },
      [Symbol.for(REGISTRY_KEY)]: registry,
    });
    const run = vm.runInContext(`(${LIBRARY_CALL})`, page) as (name: string, json: string) => Promise<string>;
    const args = options.sourceId === undefined ? [10, 10, 50, 50] : [10, 10, 50, 50, options.sourceId];
    return run('htmlDrag', JSON.stringify(args)).then((raw) => JSON.parse(raw) as unknown);
  }

  it('returns none without firing synthetic drag events when sourceId targets a non-draggable card holding a link', async () => {
    const fired: string[] = [];
    const card = {
      localName: 'div',
      draggable: false,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      dispatchEvent: (event: { type: string }) => {
        fired.push(event.type);
        return true;
      },
    };
    const innerLink = {
      localName: 'a',
      draggable: true,
      isConnected: true,
      parentElement: card,
      getRootNode: () => null,
      dispatchEvent: (event: { type: string }) => {
        fired.push(`link:${event.type}`);
        return true;
      },
    };
    const zone = { dispatchEvent: () => true };
    await expect(runHtmlDrag(innerLink, zone, { sourceId: 'n1', registered: card })).resolves.toBe('none');
    expect(fired).toEqual([]);
  });

  it('drags the registered sourceId element even if another draggable scrolled under stale from coordinates', async () => {
    const fired: string[] = [];
    const intended = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      dispatchEvent: (event: { type: string }) => {
        fired.push(`intended:${event.type}`);
        return true;
      },
    };
    const scrolledIn = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      dispatchEvent: (event: { type: string }) => {
        fired.push(`other:${event.type}`);
        return true;
      },
    };
    const zone = {
      dispatchEvent: (event: { type: string; preventDefault(): void }) => {
        if (event.type === 'dragover') {
          event.preventDefault();
          return false;
        }
        return true;
      },
    };
    await expect(runHtmlDrag(scrolledIn, zone, { sourceId: 'n1', registered: intended })).resolves.toBe('dropped');
    expect(fired).toEqual(['intended:dragstart', 'intended:drag', 'intended:dragend']);
  });

  it('falls back to pointer drag (none) for a refused default-draggable link or image past the drag threshold, but keeps refused below threshold or inside the same link', async () => {
    for (const localName of ['a', 'img']) {
      const el = {
        localName,
        draggable: true,
        isConnected: true,
        parentElement: null,
        getRootNode: () => null,
        dispatchEvent: () => true,
      };
      const zone = { dispatchEvent: () => true };
      await expect(runHtmlDrag(el, zone, { sourceId: 'n1', registered: el })).resolves.toBe('none');
      // Same-point and sub-threshold drags (e.g. 1px or 4px) must stay refused so pointer fallback does not click/navigate.
      const samePoint = {
        ...el,
        getBoundingClientRect: () => ({ left: 40, top: 40, width: 20, height: 20 }),
      };
      await expect(runHtmlDrag(samePoint, zone, { sourceId: 'n1', registered: samePoint })).resolves.toBe('refused');
      const onePxAway = {
        ...el,
        getBoundingClientRect: () => ({ left: 39, top: 40, width: 20, height: 20 }),
      };
      await expect(runHtmlDrag(onePxAway, zone, { sourceId: 'n1', registered: onePxAway })).resolves.toBe('refused');
      const fourPxAway = {
        ...el,
        getBoundingClientRect: () => ({ left: 36, top: 40, width: 20, height: 20 }),
      };
      await expect(runHtmlDrag(fourPxAway, zone, { sourceId: 'n1', registered: fourPxAway })).resolves.toBe('refused');
    }
    // Dragging >5px onto a child still inside the same <a href> must also stay refused so Chromium does not navigate.
    const wideLink = {
      localName: 'a',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      hasAttribute: (name: string) => name === 'href',
      getBoundingClientRect: () => ({ left: 0, top: 40, width: 200, height: 20 }),
      dispatchEvent: () => true,
    };
    const innerSpan = {
      localName: 'span',
      parentElement: wideLink,
      getRootNode: () => null,
      dispatchEvent: () => true,
    };
    await expect(runHtmlDrag(wideLink, innerSpan, { sourceId: 'n1', registered: wideLink })).resolves.toBe('refused');
  });

  it('finds an explicit draggable="true" child inside a non-draggable located wrapper', async () => {
    const fired: string[] = [];
    const wrapper = {
      localName: 'li',
      draggable: false,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 20, height: 20 }),
      dispatchEvent: () => true,
    };
    const innerDraggable = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: wrapper,
      getRootNode: () => null,
      getAttribute: (name: string) => (name === 'draggable' ? 'True' : null),
      dispatchEvent: (event: { type: string }) => {
        fired.push(event.type);
        return true;
      },
    };
    const zone = {
      dispatchEvent: (event: { type: string; preventDefault(): void }) => {
        if (event.type === 'dragover') {
          event.preventDefault();
          return false;
        }
        return true;
      },
    };
    await expect(runHtmlDrag(innerDraggable, zone, { sourceId: 'n1', registered: wrapper })).resolves.toBe('dropped');
    expect(fired).toEqual(['dragstart', 'drag', 'dragend']);
  });

  it('uses the located drag handle coordinates rather than the enclosing draggable card center', async () => {
    const starts: { x: number; y: number }[] = [];
    const card = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
      dispatchEvent: (event: { type: string; clientX: number; clientY: number }) => {
        if (event.type === 'dragstart') starts.push({ x: event.clientX, y: event.clientY });
        return true;
      },
    };
    const handle = {
      localName: 'span',
      draggable: false,
      isConnected: true,
      parentElement: card,
      getRootNode: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 20, height: 20 }),
      dispatchEvent: () => true,
    };
    const zone = {
      dispatchEvent: (event: { type: string; preventDefault(): void }) => {
        if (event.type === 'dragover') {
          event.preventDefault();
          return false;
        }
        return true;
      },
    };
    await expect(runHtmlDrag(handle, zone, { sourceId: 'n1', registered: handle })).resolves.toBe('dropped');
    expect(starts).toEqual([{ x: 20, y: 20 }]);
  });

  it('clips re-measured press points to the visible viewport and prefers explicit draggable descendants over outer draggable ancestors', async () => {
    const fired: string[] = [];
    const outerCard = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      getAttribute: (name: string) => (name === 'draggable' ? 'true' : null),
      dispatchEvent: (event: { type: string }) => {
        fired.push(`outer:${event.type}`);
        return true;
      },
    };
    const wideWrapper = {
      localName: 'div',
      draggable: false,
      isConnected: true,
      parentElement: outerCard,
      getRootNode: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 2000, height: 60 }),
      dispatchEvent: () => true,
    };
    const innerChild = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: wideWrapper,
      getRootNode: () => null,
      getAttribute: (name: string) => (name === 'draggable' ? 'true' : null),
      dispatchEvent: (event: { type: string }) => {
        fired.push(`inner:${event.type}`);
        return true;
      },
    };
    const zone = {
      dispatchEvent: (event: { type: string; preventDefault(): void }) => {
        if (event.type === 'dragover') {
          event.preventDefault();
          return false;
        }
        return true;
      },
    };
    await expect(
      runHtmlDrag(innerChild, zone, {
        sourceId: 'n1',
        registered: wideWrapper,
        innerWidth: 800,
        innerHeight: 600,
        elementFromPoint: (x, y) => {
          if (x < 0 || x >= 800 || y < 0 || y >= 600) return null;
          return x === 400 && y === 30 ? innerChild : zone;
        },
      }),
    ).resolves.toBe('dropped');
    expect(fired).toEqual(['inner:dragstart', 'inner:drag', 'inner:dragend']);
  });

  it('captures an explicit draggable child in prepareHtmlDrag before target scrolling moves the wrapper offscreen', () => {
    const fired: string[] = [];
    const outerCard = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      getAttribute: (name: string) => (name === 'draggable' ? 'true' : null),
      dispatchEvent: (event: { type: string }) => {
        fired.push(`outer:${event.type}`);
        return true;
      },
    };
    let scrolledOffscreen = false;
    const wrapper = {
      localName: 'div',
      draggable: false,
      isConnected: true,
      parentElement: outerCard,
      getRootNode: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => (scrolledOffscreen ? { left: 0, top: -400, width: 100, height: 40 } : { left: 0, top: 0, width: 100, height: 40 }),
      dispatchEvent: () => true,
    };
    const dragStartCoords: { x: number; y: number }[] = [];
    const innerChild = {
      localName: 'div',
      draggable: true,
      isConnected: true,
      parentElement: wrapper,
      getRootNode: () => null,
      getAttribute: (name: string) => (name === 'draggable' ? 'true' : null),
      dispatchEvent: (event: { type: string; clientX?: number; clientY?: number }) => {
        fired.push(`inner:${event.type}`);
        if (event.type === 'dragstart' && event.clientX !== undefined && event.clientY !== undefined) {
          dragStartCoords.push({ x: event.clientX, y: event.clientY });
        }
        return true;
      },
    };
    const zone = {
      dispatchEvent: (event: { type: string; preventDefault(): void }) => {
        if (event.type === 'dragover') {
          event.preventDefault();
          return false;
        }
        return true;
      },
    };
    class FakeShadowRoot {
      readonly host = null;
    }
    class FakeDataTransfer {
      readonly types: string[] = [];
    }
    class FakeDragEvent {
      defaultPrevented = false;
      readonly clientX: number;
      readonly clientY: number;
      constructor(readonly type: string, init?: { clientX?: number; clientY?: number }) {
        this.clientX = init?.clientX ?? 0;
        this.clientY = init?.clientY ?? 0;
      }
      preventDefault(): void {
        this.defaultPrevented = true;
      }
    }
    const registry = new Map<string, { deref(): unknown }>([['n1', { deref: () => wrapper }]]);
    const page = vm.createContext({
      ShadowRoot: FakeShadowRoot,
      DataTransfer: FakeDataTransfer,
      DragEvent: FakeDragEvent,
      innerWidth: 800,
      innerHeight: 600,
      document: {
        elementFromPoint: (x: number, y: number) => {
          if (y < 0 || y >= 600) return null;
          if (!scrolledOffscreen && x === 50 && y === 20) return innerChild;
          return zone;
        },
      },
      [Symbol.for(REGISTRY_KEY)]: registry,
    });
    const lib = vm.runInContext(
      `(${createPageLibrary.toString()})({readSemantics:()=>{},encodeJsonTransfer:(v)=>v,nodeOp:()=>{},activeUnder:()=>null,placeMasks:()=>{},removeMasks:()=>{},nextFrame:async()=>{},closedShadowRootsKey:${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)},registryKey:${JSON.stringify(REGISTRY_KEY)}})`,
      page,
    ) as {
      prepareHtmlDrag(fromX: number, fromY: number, sourceId?: string): string | 'none';
      htmlDrag(fromX: number, fromY: number, toX: number, toY: number, sourceId?: string): string;
    };

    const token = lib.prepareHtmlDrag(50, 20, 'n1');
    expect(token).not.toBe('none');
    // Simulate target resolution scrolling the wrapper offscreen and a fresh library instance (e.g. handle eviction).
    scrolledOffscreen = true;
    const freshLib = vm.runInContext(
      `(${createPageLibrary.toString()})({readSemantics:()=>{},encodeJsonTransfer:(v)=>v,nodeOp:()=>{},activeUnder:()=>null,placeMasks:()=>{},removeMasks:()=>{},nextFrame:async()=>{},closedShadowRootsKey:${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)},registryKey:${JSON.stringify(REGISTRY_KEY)}})`,
      page,
    ) as {
      htmlDrag(fromX: number, fromY: number, toX: number, toY: number, sourceId?: string): string;
    };
    expect(freshLib.htmlDrag(50, 20, 200, 300, token)).toBe('dropped');
    expect(fired).toEqual(['inner:dragstart', 'inner:drag', 'inner:dragend']);
    // Offscreen scrolling must keep the captured viewport press point for dragstart instead of emitting clientY: -380.
    expect(dragStartCoords).toEqual([{ x: 50, y: 20 }]);

    // Even if an offscreen drop zone scrolls to the exact same viewport coordinates (50, 20) where a default-draggable
    // link started, fallback distance measures against the offscreen element box and still returns 'none'.
    let linkOffscreen = false;
    const linkStartCoords: { x: number; y: number }[] = [];
    const link = {
      localName: 'a',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      hasAttribute: (name: string) => name === 'href',
      getAttribute: () => null,
      getBoundingClientRect: () => (linkOffscreen ? { left: 0, top: -400, width: 100, height: 40 } : { left: 0, top: 0, width: 100, height: 40 }),
      dispatchEvent: (event: { type: string; clientX?: number; clientY?: number }) => {
        if (event.type === 'dragstart' && event.clientX !== undefined && event.clientY !== undefined) {
          linkStartCoords.push({ x: event.clientX, y: event.clientY });
        }
        return true;
      },
    };
    const nonHtmlZone = { dispatchEvent: () => true };
    registry.set('n2', { deref: () => link });
    page.document = { elementFromPoint: () => nonHtmlZone };
    const linkToken = lib.prepareHtmlDrag(50, 20, 'n2');
    expect(linkToken).not.toBe('none');
    linkOffscreen = true;
    expect(freshLib.htmlDrag(50, 20, 50, 20, linkToken)).toBe('none');
    expect(linkStartCoords).toEqual([{ x: 50, y: 20 }]);

    // Coordinate-based drag/swipe (sourceId omitted) across a wide 200px image from (10, 50) to (102, 50) moves 92px
    // (only 2px from the image's center at (100, 50)): it must preserve the supplied origin for both dragstart and the
    // pointer-fallback distance threshold.
    const imgStartCoords: { x: number; y: number }[] = [];
    const wideImg = {
      localName: 'img',
      draggable: true,
      isConnected: true,
      parentElement: null,
      getRootNode: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
      dispatchEvent: (event: { type: string; clientX?: number; clientY?: number }) => {
        if (event.type === 'dragstart' && event.clientX !== undefined && event.clientY !== undefined) {
          imgStartCoords.push({ x: event.clientX, y: event.clientY });
        }
        return true;
      },
    };
    page.document = { elementFromPoint: () => wideImg };
    const coordToken = lib.prepareHtmlDrag(10, 50);
    expect(coordToken).not.toBe('none');
    expect(freshLib.htmlDrag(10, 50, 102, 50, coordToken)).toBe('none');
    expect(imgStartCoords).toEqual([{ x: 10, y: 50 }]);
  });
});

describe('shadow root selector queries', () => {
  it('finds an iframe in a shadow root when a form control shadows children', async () => {
    class Element {
      constructor(readonly tagName: string, readonly childNodes: Element[] = []) {}

      get children(): Element[] {
        return this.childNodes;
      }

      matches(): boolean {
        return false;
      }
    }
    class DOMMatrix {
      m11 = 1;
      m12 = 0;
      m13 = 0;
      m14 = 0;
      m21 = 0;
      m22 = 1;
      m23 = 0;
      m24 = 0;
      m31 = 0;
      m32 = 0;

      // The frame draws no transform, so every matrix its walk multiplies is the identity.
      multiply(other: DOMMatrix): DOMMatrix {
        return other;
      }
    }
    class ShadowRoot {
      constructor(readonly children: Element[]) {}
    }
    const input = Object.assign(new Element('INPUT'), { name: 'children' });
    const frame = Object.assign(new Element('IFRAME'), {
      clientLeft: 0,
      clientTop: 0,
      parentElement: null,
      getBoundingClientRect: () => ({ left: 12, top: 34 }),
    });
    const form = new Element('FORM', [input, frame]);
    Object.defineProperty(form, input.name, { value: input });
    const host = { shadowRoot: new ShadowRoot([form]) };
    const page = vm.createContext({
      Element,
      DOMMatrix,
      ShadowRoot,
      document: { querySelector: (selector: string) => selector === '#host' ? host : null },
      getComputedStyle: () => ({
        display: 'block',
        paddingLeft: '0px',
        paddingTop: '0px',
        perspective: 'none',
        transformStyle: 'flat',
        offsetPath: 'none',
        rotate: 'none',
        scale: 'none',
        transform: 'none',
      }),
    });
    const call = vm.runInContext(`(${LIBRARY_CALL})`, page) as (name: string, json: string) => Promise<string>;
    const box = await call('frameBox', JSON.stringify(['#host >>> form:nth-child(1) > iframe:nth-child(2)']));
    expect(JSON.parse(box)).toMatchObject({ x: 12, y: 34, scaleX: 1, scaleY: 1, exact: true, hit: true });
  });

  it('collects nested shadow roots when ShadowRoot lacks getElementsByTagName', async () => {
    const queried: string[] = [];
    const inner = { tagName: 'SPAN', shadowRoot: null };
    const innerShadow = {
      querySelectorAll: (css: string) => {
        queried.push(css);
        return css === '*' ? [inner] : css === 'span' ? [inner] : [];
      },
    };
    const host = { tagName: 'DIV', shadowRoot: innerShadow };
    const page = vm.createContext({
      Symbol,
      Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
      document: {
        documentElement: host,
        title: '',
        baseURI: 'http://app/',
        getElementsByTagName: () => [host],
        querySelectorAll: () => [],
      },
      location: { href: 'http://app/' },
      innerWidth: 800,
      innerHeight: 600,
    });
    const call = vm.runInContext(`(${LIBRARY_CALL})`, page) as (name: string, json: string) => Promise<unknown>;
    await call('read', JSON.stringify([{ testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 10, idSeed: 1 } }, ['span'], false])).catch(() => undefined);
    expect(queried).toEqual(['*', 'span']);
  });
});

describe('compact read payload', () => {
  it('round-trips every observed node field and tristate through createPageLibrary().read() and pageRead', async () => {
    const rawNodes: RawObservedNode[] = [
      {
        parent: -1,
        role: 'document',
        name: 'Home',
        labels: null,
        text: 'Welcome home',
        value: null,
        selection: null,
        inputPurpose: 'none',
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        level: null,
        attributes: {},
        testId: null,
        rect: { x: 0, y: 0, width: 1280, height: 720 },
        origin: null,
      },
      {
        parent: 0,
        role: 'main',
        name: null,
        labels: null,
        text: 'Welcome home',
        value: null,
        selection: null,
        inputPurpose: 'none',
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        level: null,
        attributes: {},
        testId: null,
        rect: { x: 0, y: 0, width: 1280, height: 720 },
        origin: null,
      },
      {
        parent: 1,
        role: 'button',
        name: 'Save',
        labels: ['Save'],
        text: 'Save',
        value: null,
        selection: null,
        inputPurpose: 'none',
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        level: null,
        attributes: {},
        testId: null,
        rect: { x: 10, y: 10, width: 60, height: 24 },
        origin: null,
      },
      {
        parent: 0,
        role: 'textbox',
        name: 'Password',
        labels: ['Password', 'Secret'],
        text: '',
        value: '',
        selection: 'sel',
        inputPurpose: 'password',
        states: { checked: true, disabled: true, selected: false, expanded: true, pressed: false, focused: true, hidden: true, secure: true, readonly: true, empty: false },
        level: 2,
        attributes: { type: 'password' },
        testId: 'pw',
        rect: { x: 10, y: 20, width: 200, height: 30 },
        origin: { x: 12, y: 22 },
        frame: 0,
        frameSelector: 'iframe#auth',
        frameInset: { x: 1, y: 1, width: 198, height: 28 },
        ariaHidden: true,
      },
    ];
    const options: ReadOptions = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 100, idSeed: 1 } };
    const page = vm.createContext({
      Symbol,
      Reflect,
      Element: EventTarget,
      document: { documentElement: {}, title: 'Home', baseURI: 'http://app/' },
      location: { href: 'http://app/' },
      innerWidth: 1280,
      innerHeight: 720,
    });
    const build = vm.runInContext(`(${createPageLibrary.toString()})`, page) as typeof createPageLibrary;
    const lib = build({
      readSemantics: () => ({ nodes: rawNodes, ids: ['n1', 'n2', 'n3', 'n4'], truncated: false, frames: [{} as Window] }),
      encodeJsonTransfer: (value, base64) => encodeJsonTransfer(value as object, base64) as never,
      nodeOp: (() => null) as never,
      activeUnder: () => null,
      placeMasks: () => ({ count: 0, boxes: '', placed: true }),
      removeMasks: () => ({ count: 0, boxes: '', placed: true }),
      nextFrame: () => Promise.resolve(),
      closedShadowRootsKey: CLOSED_SHADOW_ROOTS_KEY,
      registryKey: REGISTRY_KEY,
    });
    const wire = lib.read(options, [], false);
    const encoded = wire[0] as string;
    const parsedWire = JSON.parse(encoded) as { packed: { t?: unknown; la?: unknown }[]; idBase?: number; ids?: string[] };
    expect(parsedWire).toHaveProperty('packed');
    expect(parsedWire).not.toHaveProperty('nodes');
    expect(parsedWire.idBase).toBe(1);
    expect(parsedWire.ids).toBeUndefined();
    expect(parsedWire.packed[1]?.t).toBe(1);
    expect(parsedWire.packed[2]?.t).toBe(2);
    expect(parsedWire.packed[2]?.la).toBe(1);

    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: unknown[] } };
        const result =
          params.arguments === undefined
            ? { type: 'object', handle: 'lib' }
            : { type: 'array', value: [{ type: 'string', value: encoded }, { type: 'window', value: { context: 'child-1' } }] };
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const answer = await pageRead(new BidiConnection(transport), 'top', options, [], false);
    expect(answer.frames).toEqual(['child-1']);
    expect(answer.ids).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(answer.nodes).toEqual(rawNodes);
  });

  it('falls back to explicit ids when node ids are non-contiguous', async () => {
    const rawNodes: RawObservedNode[] = [
      {
        parent: -1,
        role: 'document',
        name: 'Home',
        labels: null,
        text: null,
        value: null,
        selection: null,
        inputPurpose: 'none',
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        level: null,
        attributes: {},
        testId: null,
        rect: { x: 0, y: 0, width: 1280, height: 720 },
        origin: null,
      },
      {
        parent: 0,
        role: 'button',
        name: 'Save',
        labels: null,
        text: 'Save',
        value: null,
        selection: null,
        inputPurpose: 'none',
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        level: null,
        attributes: {},
        testId: null,
        rect: { x: 10, y: 10, width: 60, height: 24 },
        origin: null,
      },
    ];
    const nonContiguousIds = ['n1', 'n7'];
    const options: ReadOptions = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 100, idSeed: 1 } };
    const page = vm.createContext({
      Symbol,
      Reflect,
      Element: EventTarget,
      document: { documentElement: {}, title: 'Home', baseURI: 'http://app/' },
      location: { href: 'http://app/' },
      innerWidth: 1280,
      innerHeight: 720,
    });
    const build = vm.runInContext(`(${createPageLibrary.toString()})`, page) as typeof createPageLibrary;
    const lib = build({
      readSemantics: () => ({ nodes: rawNodes, ids: nonContiguousIds, truncated: false, frames: [] }),
      encodeJsonTransfer: (value, base64) => encodeJsonTransfer(value as object, base64) as never,
      nodeOp: (() => null) as never,
      activeUnder: () => null,
      placeMasks: () => ({ count: 0, boxes: '', placed: true }),
      removeMasks: () => ({ count: 0, boxes: '', placed: true }),
      nextFrame: () => Promise.resolve(),
      closedShadowRootsKey: CLOSED_SHADOW_ROOTS_KEY,
      registryKey: REGISTRY_KEY,
    });
    const wire = lib.read(options, [], false);
    const encoded = wire[0] as string;
    const parsedWire = JSON.parse(encoded) as { idBase?: number; ids?: string[] };
    expect(parsedWire.idBase).toBeUndefined();
    expect(parsedWire.ids).toEqual(nonContiguousIds);

    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { arguments?: unknown[] } };
        const result = params.arguments === undefined ? { type: 'object', handle: 'lib' } : { type: 'array', value: [{ type: 'string', value: encoded }] };
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', realm: 'r', result } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const answer = await pageRead(new BidiConnection(transport), 'top', options, [], false);
    expect(answer.ids).toEqual(nonContiguousIds);
    expect(answer.nodes).toEqual(rawNodes);
  });
});
