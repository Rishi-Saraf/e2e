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
  const element = (id: string): Node => {
    const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
    const found = registry === undefined ? undefined : registry.get(id)?.deref();
    if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document');
    return found;
  };
  const shadowOf = (el: Element): ShadowRoot | null => el.shadowRoot ?? closedRoots?.get(el) ?? null;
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
        const child: Element | undefined = at === null || match === null ? undefined : at.children[Number(match[2]) - 1];
        at = child !== undefined && match !== null && child.tagName.toLowerCase() === match[1] ? child : null;
      }
      found = at instanceof Element ? at : null;
    }
    return found;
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
      };
      const sent = encodeJsonTransfer(meta, base64);
      // The engine takes no structured read here: a page that replaced the serializer answers through its own.
      return [typeof sent === 'string' ? sent : JSON.stringify(meta), ...read.frames];
    },
    op<K extends keyof NodeOps>(id: string, name: K, args: Parameters<NodeOps[K]>) {
      return nodeOp(element(id), name, args);
    },
    tryOp<K extends keyof NodeOps>(
      id: string,
      name: K,
      args: Parameters<NodeOps[K]>,
    ): { readonly detached: true } | { readonly detached: false; readonly value: ReturnType<NodeOps[K]> } {
      const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
      const found = registry === undefined ? undefined : registry.get(id)?.deref();
      const owner = found === undefined ? null : found instanceof Element ? found : found.parentElement;
      if (owner === null || !owner.isConnected) return { detached: true };
      return { detached: false, value: nodeOp(found!, name, args) };
    },
    focused<K extends keyof NodeOps>(name: K, args: Parameters<NodeOps[K]>) {
      const active = activeUnder(document, closedRoots);
      return active === null ? null : nodeOp(active, name, args);
    },
    focusedFrame(): Window | null {
      const active = activeUnder(document, closedRoots);
      return active !== null && (active.localName === 'iframe' || active.localName === 'frame') ? (active as HTMLIFrameElement).contentWindow : null;
    },
    frameBox(selector: string, x?: number, y?: number): { readonly x: number; readonly y: number; readonly hit: boolean } | null {
      const frame = frameAt(selector);
      if (frame === null) return null;
      const box = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const left = box.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      const top = box.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      if (typeof x !== 'number' || typeof y !== 'number') return { x: left, y: top, hit: true };
      if (!frame.checkVisibility({ visibilityProperty: true })) return { x: left, y: top, hit: false };
      let at: Element | null = document.elementFromPoint(left + x, top + y);
      // Into open and closed shadow roots, where an iframe can sit inside a component.
      for (let depth = 0; at !== null && depth < 32; depth += 1) {
        const shadow = at.shadowRoot ?? closedRoots?.get(at);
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
