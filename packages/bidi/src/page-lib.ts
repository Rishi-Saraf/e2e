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
import { createPageLibrary } from './in-page/library.ts';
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
   * How the frame's viewport maps into this document's as rendered: a point
   * p of it is at the start plus p times the scale here, a negative scale
   * for a frame a transform mirrors. `exact` is false for a frame a
   * transform rotates, skews, or tilts, which no start and scale describe.
   * For a point of the frame's own viewport, `hit` says whether the frame is
   * what a click there reaches here: shown, and not covered.
   */
  frameBox(selector: string, x?: number, y?: number, withVisible?: boolean): FrameBox | null;
  /**
   * How the box a swipe on the element with `id` scrolls along the vertical
   * or horizontal axis is drawn in this document, as `frameBox` maps a frame:
   * a negative scale for an axis a transform mirrors.
   */
  drawn(id: string, vertical: boolean): DrawnFrame;
  /**
   * The widths of the borders drawn at the right and bottom of the elements
   * with these ids, scaled and mirrored with each one's box, for each one
   * with a border.
   */
  farBorders(ids: readonly string[]): Readonly<Record<string, FarBorders>>;
  placeMasks(selector: string): MaskState;
  removeMasks(selector: string): MaskState;
  /** The viewport, the page's size, and where it is scrolled to, in CSS pixels. */
  metrics(): PageMetrics;
  /** Resolves after the next frame renders. */
  nextFrame(): void;
  /** The document's readiness. */
  readyState(): string;
  /**
   * Resolves and captures the HTML draggable element at `(fromX, fromY)` (or
   * `sourceId`) before target resolution can scroll it offscreen. Returns a
   * one-shot token for `htmlDrag`, or `'none'` when no HTML draggable element
   * owns the press.
   */
  prepareHtmlDrag(fromX: number, fromY: number, sourceId?: string): string | 'none';
  /**
   * An HTML drag from one viewport point to another, as the drag events a
   * person's drag fires (`dragstart` through `dragend`, with one
   * `DataTransfer`): `none` when nothing draggable is at `from` (or a
   * default-draggable `<a>`/`<img>` was refused at a different point so
   * pointer drag can run) and `cancelled` when the app cancelled `dragstart`,
   * so the drag is the pointer's; `refused` when the element under `to` took
   * no drop.
   */
  htmlDrag(fromX: number, fromY: number, toX: number, toY: number, sourceId?: string): 'none' | 'cancelled' | 'dropped' | 'refused';
}

/** How a frame's viewport maps into its parent document's as rendered (`PageLib.frameBox`). */
export interface DrawnFrame {
  readonly x: number;
  readonly y: number;
  /** The frame's viewport size in its own pixels, with the fractions `clientWidth` and `clientHeight` round away. */
  readonly width: number;
  readonly height: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly exact: boolean;
}

export interface FrameBox extends DrawnFrame {
  readonly hit: boolean;
  /** With `withVisible`, the part of the frame element its ancestors and this document's viewport leave in view, in this document's viewport; null when none of it is, or when not asked for. */
  readonly visible: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
}

export interface FarBorders {
  readonly right: number;
  readonly bottom: number;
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
  /** How each listed iframe with a box is drawn, by its index in `nodes`. */
  readonly drawnFrames: Readonly<Record<number, DrawnFrame>>;
}

/** The library as one expression, built from the self-contained functions under `in-page/`. */
const LIBRARY = `(${createPageLibrary.toString()})({readSemantics:${readSemanticsFunction.toString()},encodeJsonTransfer:${encodeJsonTransfer.toString()},nodeOp:${nodeOp.toString()},activeUnder:${activeUnder.toString()},placeMasks:${placeMasks.toString()},removeMasks:${removeMasks.toString()},nextFrame:${nextFrame.toString()},closedShadowRootsKey:${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)},registryKey:${JSON.stringify(REGISTRY_KEY)}})`;

/**
 * Builds the library in the realm it is called in and answers its
 * dispatcher, a function that runs one entry by name. Building it hands
 * neither the dispatcher nor the library to any method a page can replace,
 * and the engine reaches the dispatcher only through the protocol's handle.
 * A function's behavior cannot be changed from outside it, so even a page
 * that gets hold of the dispatcher holds only what it could build itself.
 */
const LIBRARY_INSTALL = `function () {const lib = ${LIBRARY};return async (name, json) => {const value = await lib[name](...JSON.parse(json));return name === 'read' || name === 'focusedFrame' ? value : JSON.stringify(value === undefined ? null : value);};}`;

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

/** The handles kept for `connection`'s contexts; a context the browser destroyed or started navigating drops its own. */
function librariesOf(connection: BidiConnection): Map<string, Promise<string | undefined>> {
  let kept = libraries.get(connection);
  if (kept === undefined) {
    const map = new Map<string, Promise<string | undefined>>();
    const forget = (info: BidiEventParams<'browsingContext.contextDestroyed'>): void => {
      map.delete(info.context);
      for (const child of info.children ?? []) forget(child);
    };
    connection.on('browsingContext.contextDestroyed', forget);
    // Evict on navigationStarted rather than load so a handle installed between DOMContentLoaded and load stays cached.
    connection.on('browsingContext.navigationStarted', (info) => {
      map.delete(info.context);
    });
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

/** Compact wire encoding of one `RawObservedNode` sent from the page (`packNode` in `in-page/library.ts`). */
interface PackedObservedNode {
  readonly p: number;
  readonly b?: number;
  readonly r?: string;
  readonly n?: string;
  readonly la?: string[] | 1;
  readonly t?: string | 1 | 2;
  readonly v?: string;
  readonly se?: string;
  readonly ip?: RawObservedNode['inputPurpose'];
  readonly lv?: number;
  readonly ti?: string;
  readonly a?: Record<string, string>;
  readonly rc?: readonly [number, number, number, number];
  readonly or?: readonly [number, number];
  readonly f?: number;
  readonly fs?: string;
  readonly fi?: readonly [number, number, number, number];
}

function tristate(bits: number, shift: number): boolean | null {
  const encoded = (bits >> shift) & 3;
  return encoded === 0 ? null : encoded === 2;
}

function unpackNode(packed: PackedObservedNode, decoded: readonly RawObservedNode[]): RawObservedNode {
  const bits = packed.b ?? 0;
  const name = packed.n ?? null;
  let text: string | null;
  if (packed.t === 2) text = name;
  else if (packed.t === 1) text = packed.p >= 0 && packed.p < decoded.length ? (decoded[packed.p]?.text ?? null) : null;
  else text = packed.t ?? null;
  const labels = packed.la === 1 ? (name === null ? null : [name]) : (packed.la ?? null);
  const node: RawObservedNode = {
    parent: packed.p,
    role: packed.r ?? null,
    name,
    labels,
    text,
    value: packed.v ?? null,
    selection: packed.se ?? null,
    inputPurpose: packed.ip ?? 'none',
    states: {
      checked: tristate(bits, 5),
      disabled: (bits & 1) !== 0,
      selected: tristate(bits, 7),
      expanded: tristate(bits, 9),
      pressed: tristate(bits, 11),
      focused: (bits & 2) !== 0,
      hidden: (bits & 4) !== 0,
      secure: (bits & 8) !== 0,
      readonly: tristate(bits, 13),
      empty: tristate(bits, 15),
    },
    level: packed.lv ?? null,
    attributes: packed.a ?? {},
    testId: packed.ti ?? null,
    rect: packed.rc === undefined ? null : { x: packed.rc[0], y: packed.rc[1], width: packed.rc[2], height: packed.rc[3] },
    origin: packed.or === undefined ? null : { x: packed.or[0], y: packed.or[1] },
  };
  if (packed.f !== undefined) node.frame = packed.f;
  if (packed.fs !== undefined) node.frameSelector = packed.fs;
  if (packed.fi !== undefined) node.frameInset = { x: packed.fi[0], y: packed.fi[1], width: packed.fi[2], height: packed.fi[3] };
  if ((bits & 16) !== 0) node.ariaHidden = true;
  return node;
}

/** Decodes the `nodes` list of a `read` payload, unpacking compact wire nodes when present. */
export function decodeReadNodes(meta: { readonly nodes?: RawObservedNode[]; readonly packed?: PackedObservedNode[] }): RawObservedNode[] {
  if (meta.packed === undefined) return meta.nodes ?? [];
  const out: RawObservedNode[] = [];
  for (let index = 0; index < meta.packed.length; index += 1) out.push(unpackNode(meta.packed[index]!, out));
  return out;
}

/** Reads one document of a browsing context. */
export async function pageRead(connection: BidiConnection, context: string, options: ReadOptions, selectors: readonly string[], base64: boolean): Promise<ReadAnswer> {
  const result = await callFunction(connection, context, 'read', [options, selectors, base64]);
  const items = result.type === 'array' && Array.isArray(result.value) ? (result.value as RemoteValue[]) : [];
  const first = items[0];
  if (first?.type !== 'string' || typeof first.value !== 'string') throw new PageCallError('the page answered the read with no data');
  // The reader's own answer; the ids and nodes alignment is checked by the caller.
  const meta = decodeJsonTransfer<Omit<ReadAnswer, 'frames' | 'nodes' | 'ids'> & { readonly ids?: string[]; readonly idBase?: number; readonly nodes?: RawObservedNode[]; readonly packed?: PackedObservedNode[] }>(first.value);
  const nodes = decodeReadNodes(meta);
  const ids = meta.idBase !== undefined ? Array.from({ length: nodes.length }, (_, index) => `n${meta.idBase! + index}`) : (meta.ids ?? []);
  const frames = items.slice(1).map((item) => {
    const value = item.value as { context?: unknown } | undefined;
    return item.type === 'window' && typeof value?.context === 'string' ? value.context : null;
  });
  return {
    nodes,
    ids,
    truncated: meta.truncated,
    href: meta.href,
    title: meta.title,
    baseURI: meta.baseURI,
    viewport: meta.viewport,
    selected: meta.selected,
    invalid: meta.invalid,
    frames,
    drawnFrames: meta.drawnFrames,
  };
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
