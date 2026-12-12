import vm from 'node:vm';
import { sleep } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { CLOSED_SHADOW_ROOTS_KEY, READER_INIT_SCRIPTS, SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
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
