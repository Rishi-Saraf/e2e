/**
 * The engine's page-side library: the semantic reader, the node operations,
 * the screenshot masks, and the selector queries, each a self-contained
 * function in `in-page/`, sent as source text. A call names one entry and
 * passes its arguments as one JSON string; the entry answers JSON, except
 * `read`, whose answer also carries each iframe's window, which the
 * protocol answers as that frame's browsing context.
 *
 * It runs in the page's own realm, as the web engine's reader does: the
 * closed shadow roots the preload script records are only reachable there.
 * The source goes to each document once: the library is built there, and
 * the protocol hands the engine a handle to it that no page script can
 * reach (`callFunction`).
 */

import { BidiError, type BidiConnection, type BidiEventParams } from './protocol/connection.ts';
import { checkInputWindow, holdInput } from './input-window.ts';
import { activeUnder, nextFrame, nodeOp, type NodeOps } from './in-page/node-ops.ts';
import {
  CLOSED_SHADOW_ROOTS_KEY,
  decodeJsonTransfer,
  encodeJsonTransfer,
  placeMasks,
  READER_INIT_SCRIPTS,
  readSemanticsFunction,
  REGISTRY_KEY,
  removeMasks,
  type MaskState,
  type RawObservedNode,
  type SemanticMode,
} from '@e2e-dev/dom';

/**
 * Registers the scripts every page runs before its own, for one `userContext`
 * or for every user context of the browser session when `userContext` is
 * omitted. The worker opens each browser session through this, and standalone
 * readers can still scope it to one user context.
 */
export async function installPreloadScripts(connection: BidiConnection, userContext?: string): Promise<void> {
  await Promise.all(
    READER_INIT_SCRIPTS.map((script) =>
      connection.send('script.addPreloadScript', { functionDeclaration: `() => { ${script} }`, ...(userContext === undefined ? {} : { userContexts: [userContext] }) }),
    ),
  );
}

/** The library's entries, by name, with the arguments each takes and what it answers. */
export interface PageLibrary {
  /** Reads the document; with `selectors`, also the ids of the elements each one matches; `base64` as `encodeJsonTransfer` takes it. */
  read(options: ReadOptions, selectors: readonly string[], base64: boolean): ReadAnswer;
  /** Runs one node operation on the element a read stamped with `id`. */
  op<K extends keyof NodeOps>(id: string, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]>;
  /** Runs one node operation on the focused element, through open and recorded shadow roots; null when nothing holds focus. */
  focused<K extends keyof NodeOps>(name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> | null;
  /** The window of the iframe that holds this document's focus, which answers as that frame's browsing context; null when focus is in this document. */
  focusedFrame(): Window | null;
  /**
   * Where the frame's content starts in this document's viewport, and, for a
   * point of the frame's own viewport, whether the frame is what a click at
   * that point reaches here: shown, and not covered.
   */
  frameBox(selector: string, x?: number, y?: number): { readonly x: number; readonly y: number; readonly hit: boolean } | null;
  placeMasks(selector: string): MaskState;
  removeMasks(selector: string): MaskState;
  /** The viewport, the page's size, and where it is scrolled to, in CSS pixels. */
  metrics(): PageMetrics;
  /** Resolves after the next frame renders. */
  nextFrame(): void;
  /** The document's readiness. */
  readyState(): string;
  /**
   * An HTML drag from one viewport point to another, as the drag events a
   * person's drag fires (`dragstart` through `dragend`, with one
   * `DataTransfer`): `none` when nothing draggable is at `from` and
   * `cancelled` when the app cancelled `dragstart`, so the drag is the
   * pointer's; `refused` when the element under `to` took no drop.
   */
  htmlDrag(fromX: number, fromY: number, toX: number, toY: number): 'none' | 'cancelled' | 'dropped' | 'refused';
}

export interface PageMetrics {
  readonly width: number;
  readonly height: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly devicePixelRatio: number;
}

export interface ReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
}

/** One document's read, as the page answers it. */
export interface ReadAnswer {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
  readonly href: string;
  readonly title: string;
  readonly baseURI: string;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The ids of the elements each selector matched, by selector, in document order. */
  readonly selected: Record<string, string[]>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
  /** Each listed iframe's browsing context, by `RawObservedNode.frame`; null for a frame with no window. */
  readonly frames: (string | null)[];
}

/** The library as one expression. */
const LIBRARY = `(() => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const nodeOp = ${nodeOp.toString()};
  const activeUnder = ${activeUnder.toString()};
  const placeMasks = ${placeMasks.toString()};
  const removeMasks = ${removeMasks.toString()};
  const nextFrame = ${nextFrame.toString()};
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const element = (id) => {
    const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
    const found = registry === undefined ? undefined : registry.get(id)?.deref();
    if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document');
    return found;
  };
  const shadowOf = (el) => el.shadowRoot ?? closedRoots?.get(el) ?? null;
  const queryAll = (selector) => {
    const xpath = selector.startsWith('xpath=') ? selector.slice(6) : selector.startsWith('/') || selector.startsWith('(') ? selector : undefined;
    if (xpath !== undefined) {
      const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const found = [];
      for (let index = 0; index < result.snapshotLength; index += 1) {
        const node = result.snapshotItem(index);
        if (node instanceof Element) found.push(node);
      }
      return found;
    }
    const css = selector.startsWith('css=') ? selector.slice(4) : selector;
    const found = [];
    const visit = (root) => {
      found.push(...root.querySelectorAll(css));
      for (const el of root.querySelectorAll('*')) {
        const shadow = shadowOf(el);
        if (shadow !== null) visit(shadow);
      }
    };
    visit(document);
    if (found.length < 2) return found;
    const ordered = new Set(found);
    return [...ordered].sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  };
  // An iframe the reader listed, by its selector: the path in the document, then the positions inside each shadow root
  // on the way, joined by ' >>> '. A separator inside an attribute value has a quote after it; the positions have none.
  const frameAt = (selector) => {
    const [outer, ...inner] = selector.split(/ >>> (?=[^"]*$)/);
    let found = document.querySelector(outer);
    for (const segment of inner) {
      let at = found === null ? null : shadowOf(found);
      for (const step of segment.split(' > ')) {
        const match = /^(.+):nth-child\\((\\d+)\\)$/.exec(step);
        const child = at === null || match === null ? undefined : at.children[Number(match[2]) - 1];
        at = child !== undefined && child.tagName.toLowerCase() === match[1] ? child : null;
      }
      found = at;
    }
    return found;
  };
  const REF_KEY = Symbol.for('e2e.observation.ref');
  return {
    read(options, selectors, base64) {
      // No prototype: __proto__ is a selector too, and an entry like any other.
      const matched = Object.create(null);
      const invalid = Object.create(null);
      const keep = new Set();
      for (const selector of selectors) {
        try {
          matched[selector] = queryAll(selector);
          for (const el of matched[selector]) keep.add(el);
        } catch (error) {
          invalid[selector] = error instanceof Error ? error.message : String(error);
        }
      }
      const read = readSemantics(document.documentElement, { ...options, registry: ${JSON.stringify(REGISTRY_KEY)}, keep });
      const listed = new Set(read.ids);
      const selected = Object.create(null);
      for (const selector in matched) selected[selector] = matched[selector].map((el) => el[REF_KEY]).filter((id) => listed.has(id));
      const meta = {
        nodes: read.nodes,
        ids: read.ids,
        truncated: read.truncated,
        href: location.href,
        title: document.title,
        baseURI: document.baseURI,
        viewport: { width: innerWidth, height: innerHeight },
        selected,
        invalid,
      };
      const sent = encodeJsonTransfer(meta, base64);
      // The engine takes no structured read here: a page that replaced the serializer answers through its own.
      return [typeof sent === 'string' ? sent : JSON.stringify(meta), ...read.frames];
    },
    op(id, name, args) {
      return nodeOp(element(id), name, args);
    },
    focused(name, args) {
      const active = activeUnder(document, closedRoots);
      return active === null ? null : nodeOp(active, name, args);
    },
    focusedFrame() {
      const active = activeUnder(document, closedRoots);
      return active !== null && (active.localName === 'iframe' || active.localName === 'frame') ? active.contentWindow : null;
    },
    frameBox(selector, x, y) {
      const frame = frameAt(selector);
      if (frame === null) return null;
      const box = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const left = box.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      const top = box.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      if (typeof x !== 'number' || typeof y !== 'number') return { x: left, y: top, hit: true };
      if (!frame.checkVisibility({ visibilityProperty: true })) return { x: left, y: top, hit: false };
      let at = document.elementFromPoint(left + x, top + y);
      // Into open and closed shadow roots, where an iframe can sit inside a component.
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      for (let depth = 0; at !== null && depth < 32; depth += 1) {
        const shadow = at.shadowRoot ?? closed?.get(at);
        const inner = shadow?.elementFromPoint(left + x, top + y) ?? null;
        if (inner === null || inner === at) break;
        at = inner;
      }
      return { x: left, y: top, hit: at === frame };
    },
    placeMasks,
    removeMasks,
    metrics() {
      const root = document.scrollingElement ?? document.documentElement;
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, pageWidth: Math.max(root.scrollWidth, innerWidth), pageHeight: Math.max(root.scrollHeight, innerHeight), devicePixelRatio };
    },
    nextFrame,
    readyState() {
      return document.readyState;
    },
    htmlDrag(fromX, fromY, toX, toY) {
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      const deepAt = (x, y) => {
        let at = document.elementFromPoint(x, y);
        for (let depth = 0; at !== null && depth < 32; depth += 1) {
          const shadow = at.shadowRoot ?? closed?.get(at);
          const inner = shadow?.elementFromPoint(x, y) ?? null;
          if (inner === null || inner === at) break;
          at = inner;
        }
        return at;
      };
      let source = deepAt(fromX, fromY);
      // An iframe's document gets its own drag; the pointer drags into it.
      if (source?.localName === 'iframe') return 'none';
      while (source !== null && source.draggable !== true) {
        const root = source.getRootNode();
        source = source.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      if (source === null) return 'none';
      const data = new DataTransfer();
      const fire = (target, type, x, y) =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!fire(source, 'dragstart', fromX, fromY)) return 'cancelled';
      fire(source, 'drag', toX, toY);
      const target = deepAt(toX, toY);
      let result = 'refused';
      if (target !== null) {
        fire(target, 'dragenter', toX, toY);
        // A drop target accepts by cancelling dragover.
        if (!fire(target, 'dragover', toX, toY)) {
          fire(target, 'drop', toX, toY);
          result = 'dropped';
        } else fire(target, 'dragleave', toX, toY);
      }
      fire(source, 'dragend', toX, toY);
      return result;
    },
  };
})()`;

/**
 * Builds the library in the realm it is called in and answers its
 * dispatcher, a function that runs one entry by name. Building it hands
 * neither the dispatcher nor the library to any method a page can replace,
 * and the engine reaches the dispatcher only through the protocol's handle.
 * A function's behavior cannot be changed from outside it, so even a page
 * that gets hold of the dispatcher holds only what it could build itself.
 */
const LIBRARY_INSTALL = `function () {
  const lib = ${LIBRARY};
  return async (name, json) => {
    const value = await lib[name](...JSON.parse(json));
    return name === 'read' || name === 'focusedFrame' ? value : JSON.stringify(value === undefined ? null : value);
  };
}`;

/**
 * The function a call sends to a document whose library the engine holds a
 * handle to: the handle is the call's `this`, so the call runs only in the
 * realm that built it, and answers `no such handle` in any other. It calls
 * the dispatcher directly, through no method a page can replace.
 */
const LIBRARY_BY_HANDLE = 'function (name, json) { return this(name, json); }';

/**
 * The function a call sends when it has no handle to send: it builds the
 * library and runs one entry, as every call did before the library was
 * kept. A call falls back to it when the protocol answered an install with
 * no handle, or when the document a handle was made for changed twice in a
 * row under the call.
 */
export const LIBRARY_CALL = `async function (name, json) {
  return (${LIBRARY_INSTALL})()(name, json);
}`;

/**
 * The library's handle in each browsing context's current document, by
 * context, per connection, or the install still on its way. A navigation
 * replaces the document and its realm, and the old handle answers `no such
 * handle` there, never another document's answer: the call installs again.
 */
const libraries = new WeakMap<BidiConnection, Map<string, Promise<string | undefined>>>();

/** The handles kept for `connection`'s contexts; a context the browser destroyed drops its own. */
function librariesOf(connection: BidiConnection): Map<string, Promise<string | undefined>> {
  let kept = libraries.get(connection);
  if (kept === undefined) {
    const map = new Map<string, Promise<string | undefined>>();
    const forget = (info: BidiEventParams<'browsingContext.contextDestroyed'>): void => {
      map.delete(info.context);
      for (const child of info.children ?? []) forget(child);
    };
    connection.on('browsingContext.contextDestroyed', forget);
    libraries.set(connection, map);
    kept = map;
  }
  return kept;
}

/**
 * Builds the library in the context's current document and answers the
 * handle to it, or undefined when the protocol answered none: the caller
 * then sends the whole library with its call instead.
 */
async function installLibrary(connection: BidiConnection, context: string): Promise<string | undefined> {
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: LIBRARY_INSTALL,
    target: { context },
    awaitPromise: false,
    resultOwnership: 'root',
    serializationOptions: { maxObjectDepth: 0, maxDomDepth: 0 },
  });
  if (answer.type !== 'success') return undefined;
  const handle = (answer.result as { handle?: unknown }).handle;
  return typeof handle === 'string' ? handle : undefined;
}

/** A page call that threw: its message is the page's exception text. */
class PageCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageCallError';
  }
}

interface RemoteValue {
  readonly type: string;
  readonly value?: unknown;
}

/** Runs one entry of the library in a browsing context, the top-level document of a tab or a frame's. */
export async function pageCall<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(
  connection: BidiConnection,
  context: string,
  name: K,
  ...args: Parameters<PageLibrary[K]>
): Promise<Awaited<ReturnType<PageLibrary[K]>>> {
  const result = await callFunction(connection, context, name, args);
  if (result.type !== 'string' || typeof result.value !== 'string') return null as Awaited<ReturnType<PageLibrary[K]>>;
  // oxlint-disable-next-line e2e/no-unchecked-json -- the library's own JSON answer
  return JSON.parse(result.value) as Awaited<ReturnType<PageLibrary[K]>>;
}

/** The browsing context of the iframe that holds a document's focus; null when focus is in the document itself. */
export async function focusedFrame(connection: BidiConnection, context: string): Promise<string | null> {
  const result = await callFunction(connection, context, 'focusedFrame', []);
  const value = result.value as { context?: unknown } | undefined;
  return result.type === 'window' && typeof value?.context === 'string' ? value.context : null;
}

/** Reads one document of a browsing context. */
export async function pageRead(connection: BidiConnection, context: string, options: ReadOptions, selectors: readonly string[], base64: boolean): Promise<ReadAnswer> {
  const result = await callFunction(connection, context, 'read', [options, selectors, base64]);
  const items = result.type === 'array' && Array.isArray(result.value) ? (result.value as RemoteValue[]) : [];
  const first = items[0];
  if (first?.type !== 'string' || typeof first.value !== 'string') throw new PageCallError('the page answered the read with no data');
  // The reader's own answer; the ids and nodes alignment is checked by the caller.
  const meta = decodeJsonTransfer<Omit<ReadAnswer, 'frames'>>(first.value);
  const frames = items.slice(1).map((item) => {
    const value = item.value as { context?: unknown } | undefined;
    return item.type === 'window' && typeof value?.context === 'string' ? value.context : null;
  });
  return { ...meta, frames };
}

/**
 * Runs one entry in the context's current document through the library's
 * handle there, installing the library first when the engine holds none
 * for the context or the one it holds was made for a document that is
 * gone. Every path runs the entry in the document the context shows when
 * the call arrives, as a call that sends the whole library does.
 */
async function callFunction(connection: BidiConnection, context: string, name: string, args: readonly unknown[]): Promise<RemoteValue> {
  const kept = librariesOf(connection);
  const json = JSON.stringify(args);
  // Taken before the first await: an input whose operation ends during the install reached nothing in the page.
  const sending = holdInput();
  // Two tries: a navigation can replace the document between the install and the call once; a second time, the call sends the whole library.
  for (let tries = 0; tries < 2; tries += 1) {
    let install = kept.get(context);
    if (install === undefined) {
      install = installLibrary(connection, context);
      kept.set(context, install);
      // An install that failed leaves nothing behind for the next call to reuse.
      install.catch(() => (kept.get(context) === install ? kept.delete(context) : undefined));
    }
    const handle = await install;
    if (handle === undefined) {
      if (kept.get(context) === install) kept.delete(context);
      break;
    }
    try {
      return await sendCall(connection, context, sending, LIBRARY_BY_HANDLE, name, json, handle);
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such handle')) throw cause;
      if (kept.get(context) === install) kept.delete(context);
    }
  }
  return sendCall(connection, context, sending, LIBRARY_CALL, name, json);
}

/**
 * Sends one library call, with the library's handle as `this` when there is
 * one. The call may follow an install it waited for, and the input it is
 * part of may have ended meanwhile: then it is never sent, so nothing
 * reaches the page after the caller stopped waiting. Otherwise the input
 * counts as sent from here (`sending`).
 */
async function sendCall(connection: BidiConnection, context: string, sending: () => void, declaration: string, name: string, json: string, handle?: string): Promise<RemoteValue> {
  checkInputWindow();
  sending();
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: declaration,
    target: { context },
    ...(handle === undefined ? {} : { this: { handle } }),
    arguments: [
      { type: 'string', value: name },
      { type: 'string', value: json },
    ],
    awaitPromise: true,
    resultOwnership: 'none',
    serializationOptions: { maxObjectDepth: 1, maxDomDepth: 0 },
  });
  if (answer.type === 'exception') throw new PageCallError(answer.exceptionDetails.text);
  return answer.result as RemoteValue;
}
