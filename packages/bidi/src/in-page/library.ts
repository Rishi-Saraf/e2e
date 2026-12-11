/**
 * The page-side library factory run inside each document (`page-lib.ts`).
 * Kept as one self-contained function with type-only imports so `page-lib.ts`
 * can serialize it with `toString()`, `tsc` typechecks it, and the package
 * build compacts it with `@swc-next/transformer`.
 */

import type { MaskState, RawObservedNode, RegistryObservation, SemanticMode } from '@e2e-dev/dom';
import type { NodeOps } from './node-ops.ts';

/** Inputs injected into the page library when `page-lib.ts` builds it in a document. */
interface PageLibraryDeps {
  readonly readSemantics: (
    element: Element,
    options: {
      testIdAttribute: string;
      secureFieldSelector: string;
      mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
      registry: string;
      keep: ReadonlySet<Element>;
    },
  ) => RegistryObservation;
  readonly encodeJsonTransfer: <T>(value: T, base64: boolean) => string | T;
  readonly nodeOp: <K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  readonly activeUnder: (root: Node, closed?: WeakMap<Element, ShadowRoot>) => Element | null;
  readonly placeMasks: (selector: string) => MaskState;
  readonly removeMasks: (selector: string) => MaskState;
  readonly nextFrame: () => Promise<void>;
  readonly closedShadowRootsKey: string;
  readonly registryKey: string;
}

/** Builds the page-side library object in the current document realm. Self-contained: serialized via `toString()`. */
export function createPageLibrary(deps: PageLibraryDeps) {
  const { readSemantics, encodeJsonTransfer, nodeOp, activeUnder, placeMasks, removeMasks, nextFrame, closedShadowRootsKey, registryKey } = deps;
  const closedRoots = Reflect.get(globalThis, Symbol.for(closedShadowRootsKey)) as WeakMap<Element, ShadowRoot> | undefined;
  const registered = (id: string): Node | undefined => {
    const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
    const found = registry === undefined ? undefined : registry.get(id)?.deref();
    return found?.isConnected === true ? found : undefined;
  };
  const element = (id: string): Node => {
    const found = registered(id);
    if (found === undefined) throw new Error('Node is detached: it is no longer in the document');
    return found;
  };
  const shadowOf = (el: Element): ShadowRoot | null => el.shadowRoot ?? closedRoots?.get(el) ?? null;
  // A form answers `children` with its control of that name, so walks ask the prototype's own getter.
  const elementChildren = typeof Element === 'function' ? Object.getOwnPropertyDescriptor(Element.prototype, 'children')?.get : undefined;
  const childrenOf = (parent: Element | ShadowRoot): HTMLCollection =>
    elementChildren !== undefined && parent instanceof Element ? (elementChildren.call(parent) as HTMLCollection) : parent.children;
  // The slot a closed shadow root assigns an element to, which assignedSlot hides outside the root: its slots still list it.
  const closedSlot = (el: Element): HTMLSlotElement | null => {
    const shadow = el.parentElement === null ? null : (closedRoots?.get(el.parentElement) ?? null);
    return shadow === null ? null : (Array.from(shadow.querySelectorAll('slot')).find((slot) => slot.assignedElements().includes(el)) ?? null);
  };
  const collectRoots = (): (Document | ShadowRoot)[] => {
    const roots: (Document | ShadowRoot)[] = [document];
    const visit = (root: Document | ShadowRoot): void => {
      const all = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : root.querySelectorAll('*');
      for (let index = 0; index < all.length; index += 1) {
        const shadow = shadowOf(all[index]!);
        if (shadow !== null) {
          roots.push(shadow);
          visit(shadow);
        }
      }
    };
    visit(document);
    return roots;
  };
  const queryAll = (selector: string, getRoots: () => (Document | ShadowRoot)[]): Element[] => {
    const xpath = selector.startsWith('xpath=') ? selector.slice(6) : selector.startsWith('/') || selector.startsWith('(') ? selector : undefined;
    if (xpath !== undefined) {
      const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const found: Element[] = [];
      for (let index = 0; index < result.snapshotLength; index += 1) {
        const node = result.snapshotItem(index);
        if (node instanceof Element) found.push(node);
      }
      return found;
    }
    const css = selector.startsWith('css=') ? selector.slice(4) : selector;
    const roots = getRoots();
    if (roots.length === 1) return [...document.querySelectorAll(css)];
    const found: Element[] = [];
    for (let index = 0; index < roots.length; index += 1) found.push(...roots[index]!.querySelectorAll(css));
    if (found.length < 2) return found;
    const ordered = new Set(found);
    return [...ordered].toSorted((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  };
  // An iframe the reader listed, by its selector: the path in the document, then the positions inside each shadow root
  // on the way, joined by ' >>> '. A separator inside an attribute value has a quote after it; the positions have none.
  const frameAt = (selector: string): Element | null => {
    const [outer, ...inner] = selector.split(/ >>> (?=[^"]*$)/);
    let found: Element | null = document.querySelector(outer!);
    for (const segment of inner) {
      let at: Element | ShadowRoot | null = found === null ? null : shadowOf(found);
      for (const step of segment.split(' > ')) {
        const match = /^(.+):nth-child\((\d+)\)$/.exec(step);
        const child: Element | undefined = at === null || match === null ? undefined : childrenOf(at)[Number(match[2]) - 1];
        at = child !== undefined && match !== null && child.tagName.toLowerCase() === match[1] ? child : null;
      }
      found = at instanceof Element ? at : null;
    }
    return found;
  };
  /** The HTML elements whose box is replaced content, which draw a transform even when inline. */
  const REPLACED = new Set(['iframe', 'frame', 'object', 'embed', 'img', 'video', 'canvas']);
  /**
   * How a frame element's viewport maps into this document's as rendered:
   * a point p of it is at the start plus p times the scale, a negative scale
   * for a frame a transform mirrors, and the viewport is `width` by `height`
   * of its own pixels. `exact` is false for a frame a transform rotates,
   * skews, or tilts, which no start and scale describe.
   */
  const drawnFrame = (frame: Element): { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly scaleX: number; readonly scaleY: number; readonly exact: boolean } => {
    const box = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    // The transforms of the frame and of every element above it in the tree as drawn (a slotted frame's slot, a closed
    // root's too, and the shadow tree around it), as one map: whether they only scale each axis, and which axes they mirror. The scale itself is the rendered box against the laid-out size, zoom included.
    // An element in the top layer (a modal dialog, an open popover, a fullscreen element) is drawn by its own transform only: the walk stops there.
    const near = (value: number): boolean => Math.abs(value) < 1e-6;
    let linear = new DOMMatrix();
    // Under a box that keeps its children in 3D (preserve-3d), the boxes it keeps are drawn as one 3D scene, which
    // overflow, opacity, and other grouping properties can still flatten: the walk does not read that, so a frame in such
    // a run that any box of it tilts has no mapping. A motion path turns a box along the path's direction, which only
    // the path's geometry gives, so a frame on one has no mapping either.
    let deepTilt = false;
    // Whether the box the walk came from, or a box of the 3D run it keeps, tilts.
    let tiltBelow = false;
    let onPath = false;
    const axes: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
    for (let node: Element | null = frame, top = false; node !== null && !top; node = node.assignedSlot ?? closedSlot(node) ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)) {
      // The prototype's method: a form's named control, such as <input name="matches">, shadows the form's own.
      top = Element.prototype.matches.call(node, ':modal, :popover-open, :fullscreen');
      const own = getComputedStyle(node);
      // A box that is not laid out, or an inline box that is not replaced, draws no transform of its own: the browser ignores it.
      if (own.display === 'contents' || (own.display === 'inline' && !REPLACED.has(node.localName) && !(node instanceof SVGElement))) continue;
      if (node !== frame) {
        // A box draws its children under its perspective, then flat in its own plane unless it keeps them in 3D.
        if (own.perspective !== 'none') linear = new DOMMatrix('perspective(' + own.perspective + ')').multiply(linear);
        if (own.transformStyle === 'preserve-3d') {
          if (tiltBelow) deepTilt = true;
        } else {
          linear.m13 = linear.m23 = linear.m43 = 0;
          tiltBelow = false;
        }
      }
      if (own.offsetPath !== 'none') onPath = true;
      let local = new DOMMatrix();
      if (own.rotate !== 'none') {
        // Serialized with its axis when it turns about another than z: "y 180deg", "1 0 0 0deg".
        const parts = own.rotate.split(' ');
        const axis = parts.length === 1 ? '0,0,1' : parts.length === 2 ? axes[parts[0] ?? ''] : parts.slice(0, 3).join(',');
        local = local.multiply(new DOMMatrix('rotate3d(' + (axis ?? '0,0,1') + ',' + (parts.at(-1) ?? '0deg') + ')'));
      }
      if (own.scale !== 'none') {
        const [scaleX = 1, scaleY = scaleX] = own.scale.split(' ').map(Number);
        local = local.scale(scaleX, scaleY);
      }
      if (own.transform !== 'none') local = local.multiply(new DOMMatrix(own.transform));
      tiltBelow ||= [local.m13, local.m23, local.m31, local.m32].some((value) => !near(value));
      linear = local.multiply(linear);
    }
    // The frame lies in the plane z = 0, which the z column (m31, m32, m33, m34) never touches: a perspective alone
    // leaves it flat. A tilt moves x or y into z (m13, m23), which the screen drops, so a turn about x or y with no
    // perspective draws the frame flat and narrower. Under a perspective it also moves them into w (m14, m24).
    const exact = !onPath && !deepTilt && [linear.m12, linear.m21, linear.m14, linear.m24].every(near);
    // The laid-out border box from the computed size, which keeps the fractions offsetWidth rounds away: a frame 100.5 pixels wide is not scaled.
    const sides = (start: 'Left' | 'Top', end: 'Right' | 'Bottom'): number =>
      (parseFloat(style[`padding${start}`]) || 0) + (parseFloat(style[`padding${end}`]) || 0) + (parseFloat(style[`border${start}Width`]) || 0) + (parseFloat(style[`border${end}Width`]) || 0);
    const laidWidth = (parseFloat(style.width) || 0) + (style.boxSizing === 'border-box' ? 0 : sides('Left', 'Right'));
    const laidHeight = (parseFloat(style.height) || 0) + (style.boxSizing === 'border-box' ? 0 : sides('Top', 'Bottom'));
    // The computed size keeps three decimals and the drawn box is in layout units, 1/64 px in Chromium and 1/60 px in
    // Firefox, so a frame no transform scales, such as one 33.3333% wide, reads as drawn larger or smaller by under a
    // hundredth of a pixel: a size that close is not scaled. A scale of 1.0005 on a frame 2000 pixels wide draws it a
    // pixel wider, which is.
    const ratio = (drawn: number, laid: number): number => (laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1);
    const scaleX = ratio(box.width, laidWidth) * (linear.m11 < 0 ? -1 : 1);
    const scaleY = ratio(box.height, laidHeight) * (linear.m22 < 0 ? -1 : 1);
    // A mirrored axis draws the frame's start at the far edge of its box.
    const left = (scaleX < 0 ? box.right : box.left) + (frame.clientLeft + (parseFloat(style.paddingLeft) || 0)) * scaleX;
    const top = (scaleY < 0 ? box.bottom : box.top) + (frame.clientTop + (parseFloat(style.paddingTop) || 0)) * scaleY;
    // The viewport's size with the same fractions, which clientWidth and clientHeight round away.
    return { x: left, y: top, width: laidWidth - sides('Left', 'Right'), height: laidHeight - sides('Top', 'Bottom'), scaleX, scaleY, exact };
  };
  const packNode = (node: RawObservedNode, all: readonly RawObservedNode[]): Record<string, unknown> => {
    const states = node.states;
    let bits = (states.disabled ? 1 : 0) | (states.focused ? 2 : 0) | (states.hidden ? 4 : 0) | (states.secure ? 8 : 0) | (node.ariaHidden === true ? 16 : 0);
    if (states.checked !== null) bits |= (states.checked ? 2 : 1) << 5;
    if (states.selected !== null) bits |= (states.selected ? 2 : 1) << 7;
    if (states.expanded !== null) bits |= (states.expanded ? 2 : 1) << 9;
    if (states.pressed !== null) bits |= (states.pressed ? 2 : 1) << 11;
    if (states.readonly !== null) bits |= (states.readonly ? 2 : 1) << 13;
    if (states.empty !== null) bits |= (states.empty ? 2 : 1) << 15;
    const packed: Record<string, unknown> = bits === 0 ? { p: node.parent } : { p: node.parent, b: bits };
    if (node.role !== null) packed['r'] = node.role;
    if (node.name !== null) packed['n'] = node.name;
    if (node.labels !== null) packed['la'] = node.labels.length === 1 && node.name !== null && node.labels[0] === node.name ? 1 : node.labels;
    if (node.text !== null) {
      if (node.name !== null && node.text === node.name) packed['t'] = 2;
      else if (node.parent >= 0 && all[node.parent]?.text === node.text) packed['t'] = 1;
      else packed['t'] = node.text;
    }
    if (node.value !== null) packed['v'] = node.value;
    if (node.selection !== null) packed['se'] = node.selection;
    if (node.inputPurpose !== 'none') packed['ip'] = node.inputPurpose;
    if (node.level !== null) packed['lv'] = node.level;
    if (node.testId !== null) packed['ti'] = node.testId;
    if (node.rect !== null) packed['rc'] = [node.rect.x, node.rect.y, node.rect.width, node.rect.height];
    if (node.origin !== null) packed['or'] = [node.origin.x, node.origin.y];
    if (node.frame !== undefined) packed['f'] = node.frame;
    if (node.frameSelector !== undefined) packed['fs'] = node.frameSelector;
    if (node.frameInset !== undefined) packed['fi'] = [node.frameInset.x, node.frameInset.y, node.frameInset.width, node.frameInset.height];
    for (const _ in node.attributes) {
      packed['a'] = node.attributes;
      break;
    }
    return packed;
  };
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const PREPARED_DRAGS_KEY = Symbol.for('e2e.bidi.preparedDrags');
  type PreparedDragStore = {
    seq: number;
    readonly map: Map<string, { readonly source: WeakRef<Element>; readonly located: WeakRef<Element> | null; readonly startX: number; readonly startY: number }>;
  };
  const getPreparedDrags = (): PreparedDragStore => {
    let store = Reflect.get(globalThis, PREPARED_DRAGS_KEY) as PreparedDragStore | undefined;
    if (store === undefined) {
      store = { seq: 0, map: new Map() };
      Reflect.set(globalThis, PREPARED_DRAGS_KEY, store);
    }
    return store;
  };
  const deepAt = (x: number, y: number): Element | null => {
    let at: Element | null = document.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (at !== null && !visited.has(at)) {
      visited.add(at);
      const shadow = at.shadowRoot ?? closedRoots?.get(at);
      const inner = shadow?.elementFromPoint(x, y) ?? null;
      if (inner === null || inner === at) break;
      at = inner;
    }
    return at;
  };
  const dragParentOf = (el: Element): Element | null => {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    return el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };
  const isContainedIn = (child: Element, ancestor: Element): boolean => {
    for (let at: Element | null = child; at !== null; at = dragParentOf(at)) {
      if (at === ancestor) return true;
    }
    return false;
  };
  const findDraggable = (start: Element | null, explicitOnly: boolean): Element | null => {
    for (let at: Element | null = start; at !== null; at = dragParentOf(at)) {
      if (explicitOnly ? at.getAttribute?.('draggable')?.toLowerCase() === 'true' : (at as HTMLElement).draggable === true) return at;
    }
    return null;
  };
  const clippedCenter = (el: Element): { readonly x: number; readonly y: number } | null => {
    if (typeof el.getBoundingClientRect !== 'function') return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : Number.POSITIVE_INFINITY;
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : Number.POSITIVE_INFINITY;
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(vw, rect.left + rect.width);
    const bottom = Math.min(vh, rect.top + rect.height);
    if (right > left && bottom > top) return { x: left + (right - left) / 2, y: top + (bottom - top) / 2 };
    return null;
  };
  const MIN_POINTER_DRAG_DISTANCE = 5;
  const enclosingLink = (el: Element | null): Element | null => {
    for (let at: Element | null = el; at !== null; at = dragParentOf(at)) {
      if (at.localName === 'a' && (typeof at.hasAttribute !== 'function' || at.hasAttribute('href'))) return at;
    }
    return null;
  };
  const elementPoint = (el: Element): { readonly x: number; readonly y: number } | null => {
    const center = clippedCenter(el);
    if (center !== null) return center;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  };
  const resolveHtmlDragSource = (
    fromX: number,
    fromY: number,
    sourceId?: string,
  ): { readonly source: Element; readonly located: Element | null; readonly startX: number; readonly startY: number } | null => {
    const located = sourceId === undefined ? deepAt(fromX, fromY) : (element(sourceId) as Element);
    // An iframe's document gets its own drag; the pointer drags into it.
    if (located?.localName === 'iframe') return null;
    let startX = fromX;
    let startY = fromY;
    // Re-measure `located` (not the walked-up draggable ancestor) clipped to the visible viewport so offscreen target
    // scrolling refreshes the press point without moving it outside the viewport or shifting a handle to its outer card.
    if (sourceId !== undefined && located !== null) {
      const pt = clippedCenter(located);
      if (pt !== null) {
        startX = pt.x;
        startY = pt.y;
      }
    }
    let source: Element | null = null;
    if (sourceId !== undefined && located !== null) {
      // Prefer an explicit draggable="true" descendant at the press point inside `located` before walking out to an
      // outer draggable ancestor, while skipping default-draggable `<a>`/`<img>` descendants so pointer cards fall back.
      const hit = deepAt(startX, startY);
      if (hit !== null && isContainedIn(hit, located)) {
        const child = findDraggable(hit, true);
        if (child !== null && isContainedIn(child, located)) source = child;
      }
    }
    source ??= findDraggable(located, false);
    return source === null ? null : { source, located, startX, startY };
  };
  return {
    read(options: { testIdAttribute: string; secureFieldSelector: string; mode: Extract<SemanticMode, { kind: 'tree' | 'all' }> }, selectors: readonly string[], base64: boolean) {
      // No prototype: __proto__ is a selector too, and an entry like any other.
      const matched: Record<string, Element[]> = Object.create(null);
      const invalid: Record<string, string> = Object.create(null);
      const keep = new Set<Element>();
      let roots: (Document | ShadowRoot)[] | undefined;
      const getRoots = (): (Document | ShadowRoot)[] => (roots ??= collectRoots());
      for (const selector of selectors) {
        try {
          matched[selector] = queryAll(selector, getRoots);
          for (const el of matched[selector]!) keep.add(el);
        } catch (error) {
          invalid[selector] = error instanceof Error ? error.message : String(error);
        }
      }
      const read = readSemantics(document.documentElement, { ...options, registry: registryKey, keep });
      const listed = new Set(read.ids);
      const selected: Record<string, string[]> = Object.create(null);
      for (const selector in matched) {
        selected[selector] = matched[selector]!.map((el) => Reflect.get(el, REF_KEY) as string).filter((id) => listed.has(id));
      }
      let idBase: number | undefined;
      if (read.ids.length > 0 && /^n\d+$/.test(read.ids[0]!)) {
        const base = Number(read.ids[0]!.slice(1));
        let sequential = true;
        for (let index = 1; index < read.ids.length; index += 1) {
          if (read.ids[index] !== `n${base + index}`) {
            sequential = false;
            break;
          }
        }
        if (sequential) idBase = base;
      }
      const packedNodes: Record<string, unknown>[] = [];
      for (let index = 0; index < read.nodes.length; index += 1) packedNodes.push(packNode(read.nodes[index]!, read.nodes));
      // How each listed frame with a box is drawn, by node index, measured with the read so entering it takes no call of its own.
      const drawnFrames: Record<number, ReturnType<typeof drawnFrame>> = {};
      for (const [index, node] of read.nodes.entries()) {
        const id = read.ids[index];
        const frame = node.frameSelector === undefined || node.rect === null || id === undefined ? undefined : registered(id);
        if (frame instanceof Element) drawnFrames[index] = drawnFrame(frame);
      }
      const meta = {
        packed: packedNodes,
        ...(idBase === undefined ? { ids: read.ids } : { idBase }),
        truncated: read.truncated,
        href: location.href,
        title: document.title,
        baseURI: document.baseURI,
        viewport: { width: innerWidth, height: innerHeight },
        selected,
        invalid,
        drawnFrames,
      };
      const sent = encodeJsonTransfer(meta, base64);
      // The engine takes no structured read here: a page that replaced the serializer answers through its own.
      return [typeof sent === 'string' ? sent : JSON.stringify(meta), ...read.frames];
    },
    op<K extends keyof NodeOps>(id: string, name: K, args: Parameters<NodeOps[K]>) {
      return nodeOp(element(id), name, args);
    },
    focused<K extends keyof NodeOps>(name: K, args: Parameters<NodeOps[K]>) {
      const active = activeUnder(document, closedRoots);
      return active === null ? null : nodeOp(active, name, args);
    },
    focusedFrame(): Window | null {
      const active = activeUnder(document, closedRoots);
      return active !== null && (active.localName === 'iframe' || active.localName === 'frame') ? (active as HTMLIFrameElement).contentWindow : null;
    },
    frameBox(
      selector: string,
      x?: number,
      y?: number,
      withVisible?: boolean,
    ): { readonly x: number; readonly y: number; readonly scaleX: number; readonly scaleY: number; readonly exact: boolean; readonly hit: boolean; readonly visible: ReturnType<NodeOps['visibleBox']> } | null {
      const frame = frameAt(selector);
      if (frame === null) return null;
      const mapped = { ...drawnFrame(frame), visible: withVisible === true ? nodeOp(frame, 'visibleBox', []) : null };
      if (typeof x !== 'number' || typeof y !== 'number') return { ...mapped, hit: true };
      if (!frame.checkVisibility({ visibilityProperty: true })) return { ...mapped, hit: false };
      const atX = mapped.x + x * mapped.scaleX;
      const atY = mapped.y + y * mapped.scaleY;
      let at: Element | null = document.elementFromPoint(atX, atY);
      // Into open and closed shadow roots, where an iframe can sit inside a component.
      for (let depth = 0; at !== null && depth < 32; depth += 1) {
        const shadow = at.shadowRoot ?? closedRoots?.get(at);
        const inner = shadow?.elementFromPoint(atX, atY) ?? null;
        if (inner === null || inner === at) break;
        at = inner;
      }
      return { ...mapped, hit: at === frame };
    },
    drawn(id: string, vertical: boolean): ReturnType<typeof drawnFrame> {
      const node = element(id);
      // A swipe moves the content of the box that scrolls, so that box's transform and its ancestors' decide which way
      // it moves on screen. A transform on the node, or on a box between it and that box, turns only what it draws.
      let at: Element | null = node instanceof Element ? node : node.parentElement;
      while (at !== null) {
        const overflow = getComputedStyle(at)[vertical ? 'overflowY' : 'overflowX'];
        const room = vertical ? at.scrollHeight > at.clientHeight : at.scrollWidth > at.clientWidth;
        if (room && (overflow === 'auto' || overflow === 'scroll')) break;
        // Up the tree as drawn, as `drawnFrame` walks it: a slotted node is drawn inside its slot's box, a scroller's too.
        const parent: Node | null = at.parentNode;
        at = at.assignedSlot ?? closedSlot(at) ?? (parent instanceof ShadowRoot ? parent.host : at.parentElement);
      }
      return drawnFrame(at ?? document.documentElement);
    },
    farBorders(ids: readonly string[]): Readonly<Record<string, { readonly right: number; readonly bottom: number }>> {
      const far: Record<string, { readonly right: number; readonly bottom: number }> = {};
      for (const id of ids) {
        // A node removed since the read keeps the borders the read found.
        const node = registered(id);
        if (!(node instanceof Element)) continue;
        const style = getComputedStyle(node);
        const width = (side: 'Left' | 'Top' | 'Right' | 'Bottom'): number => Number.parseFloat(style[`border${side}Width`]) || 0;
        const [right, bottom] = [width('Right'), width('Bottom')];
        if (right === 0 && bottom === 0 && width('Left') === 0 && width('Top') === 0) continue;
        // A border is drawn scaled with its box, by the element's own transform or an ancestor's: the scale is the drawn
        // size over the laid-out one, which `offsetWidth` and `offsetHeight` round to whole pixels, so a difference
        // within that rounding is no scale.
        const drawn = node.getBoundingClientRect();
        const scaleOf = (size: number, laid: number): number => (laid > 0 && Math.abs(size - laid) > 1 ? size / laid : 1);
        const [scaleX, scaleY] = node instanceof HTMLElement ? [scaleOf(drawn.width, node.offsetWidth), scaleOf(drawn.height, node.offsetHeight)] : [1, 1];
        // A mirrored axis draws the border across from it at the far edge: the left border on the right, the top one at
        // the bottom.
        const mirrored = drawnFrame(node);
        far[id] = { right: (mirrored.scaleX < 0 ? width('Left') : right) * scaleX, bottom: (mirrored.scaleY < 0 ? width('Top') : bottom) * scaleY };
      }
      return far;
    },
    placeMasks,
    removeMasks,
    metrics() {
      const root = document.scrollingElement ?? document.documentElement;
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, pageWidth: Math.max(root.scrollWidth, innerWidth), pageHeight: Math.max(root.scrollHeight, innerHeight), devicePixelRatio };
    },
    nextFrame,
    readyState(): string {
      return document.readyState;
    },
    prepareHtmlDrag(fromX: number, fromY: number, sourceId?: string): string | 'none' {
      const resolved = resolveHtmlDragSource(fromX, fromY, sourceId);
      if (resolved === null) return 'none';
      const store = getPreparedDrags();
      if (store.map.size >= 16) store.map.clear();
      store.seq += 1;
      const token = `e2e-drag:${String(store.seq)}`;
      store.map.set(token, {
        source: new WeakRef(resolved.source),
        // Preserve the caller's supplied origin for coordinate-based drags (`sourceId === undefined`) instead of
        // re-centering on the hit element's bounding box.
        located: sourceId === undefined || resolved.located === null ? null : new WeakRef(resolved.located),
        startX: resolved.startX,
        startY: resolved.startY,
      });
      return token;
    },
    htmlDrag(fromX: number, fromY: number, toX: number, toY: number, sourceId?: string): 'none' | 'cancelled' | 'dropped' | 'refused' {
      let source: Element;
      let startX: number;
      let startY: number;
      let originX: number;
      let originY: number;
      const store = getPreparedDrags();
      if (sourceId !== undefined && store.map.has(sourceId)) {
        const entry = store.map.get(sourceId)!;
        store.map.delete(sourceId);
        const liveSource = entry.source.deref();
        if (liveSource === undefined || !liveSource.isConnected) throw new Error('Node is detached: it is no longer in the document');
        source = liveSource;
        const liveLocated = entry.located?.deref();
        const connected = liveLocated !== undefined && liveLocated.isConnected ? liveLocated : null;
        // Keep the captured viewport press point for `dragstart` when offscreen target scrolling moves the source out
        // of view, and measure fallback distance separately against the element's current bounding box.
        const refreshed = connected === null ? null : clippedCenter(connected);
        startX = refreshed?.x ?? entry.startX;
        startY = refreshed?.y ?? entry.startY;
        const distanceOrigin = connected === null ? null : elementPoint(connected);
        originX = distanceOrigin?.x ?? startX;
        originY = distanceOrigin?.y ?? startY;
      } else {
        const resolved = resolveHtmlDragSource(fromX, fromY, sourceId);
        if (resolved === null) return 'none';
        ({ source, startX, startY } = resolved);
        const distanceOrigin = sourceId !== undefined && resolved.located !== null ? elementPoint(resolved.located) : null;
        originX = distanceOrigin?.x ?? startX;
        originY = distanceOrigin?.y ?? startY;
      }
      const data = new DataTransfer();
      const fire = (target: Element, type: string, x: number, y: number): boolean =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!fire(source, 'dragstart', startX, startY)) return 'cancelled';
      fire(source, 'drag', toX, toY);
      const target = deepAt(toX, toY);
      let result: 'dropped' | 'refused' = 'refused';
      if (target !== null) {
        fire(target, 'dragenter', toX, toY);
        // A drop target accepts by cancelling dragover.
        if (!fire(target, 'dragover', toX, toY)) {
          fire(target, 'drop', toX, toY);
          result = 'dropped';
        } else fire(target, 'dragleave', toX, toY);
      }
      fire(source, 'dragend', toX, toY);
      // When a default-draggable <a> or <img> without explicit draggable="true" is refused by HTML5 drop targets and
      // dragged past the browser drag threshold outside the same link, fall back to pointer drag so pointer-driven
      // link/image cards still work without triggering a click/navigation on sub-threshold or in-link drags.
      const isDefaultDraggable =
        (source.localName === 'a' || source.localName === 'img') &&
        source.getAttribute?.('draggable')?.toLowerCase() !== 'true';
      const sourceLink = enclosingLink(source);
      const landsInSameLink = sourceLink !== null && target !== null && enclosingLink(target) === sourceLink;
      if (result === 'refused' && isDefaultDraggable && !landsInSameLink && Math.hypot(toX - originX, toY - originY) >= MIN_POINTER_DRAG_DISTANCE) {
        return 'none';
      }
      return result;
    },
  };
}
