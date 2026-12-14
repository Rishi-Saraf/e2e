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
    stabilizeCapture(): void {
      const KEY = Symbol.for('e2e.bidi.captureStabilizer');
      if (Reflect.get(globalThis, KEY) !== undefined) return;
      const adoptedRoots: (Document | ShadowRoot)[] = [];
      let sheet: CSSStyleSheet | undefined;
      try {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(':focus, :focus [contenteditable] { caret-color: transparent !important; }');
        for (const root of collectRoots()) {
          if ('adoptedStyleSheets' in root) {
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
            adoptedRoots.push(root);
          }
        }
      } catch {
        sheet = undefined;
      }
      const paused: Animation[] = [];
      try {
        if (typeof document.getAnimations === 'function') {
          for (const animation of document.getAnimations()) {
            if (animation.playState === 'running') {
              animation.pause();
              paused.push(animation);
            }
          }
        }
      } catch {
        // Ignore realms without Web Animations API.
      }
      Reflect.set(globalThis, KEY, () => {
        if (sheet !== undefined) {
          for (const root of adoptedRoots) {
            try {
              root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet);
            } catch {
              // Root detached.
            }
          }
        }
        for (const animation of paused) {
          try {
            animation.play();
          } catch {
            // Animation gone.
          }
        }
      });
    },
    restoreCapture(): void {
      const KEY = Symbol.for('e2e.bidi.captureStabilizer');
      const undo = Reflect.get(globalThis, KEY) as (() => void) | undefined;
      if (undo !== undefined) {
        Reflect.deleteProperty(globalThis, KEY);
        undo();
      }
    },
    metrics() {
      const root = document.scrollingElement ?? document.documentElement;
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, pageWidth: Math.max(root.scrollWidth, innerWidth), pageHeight: Math.max(root.scrollHeight, innerHeight), devicePixelRatio };
    },
    nextFrame,
    readyState(): string {
      return document.readyState;
    },
    htmlDrag(fromX: number, fromY: number, toX: number, toY: number): 'none' | 'cancelled' | 'dropped' | 'refused' {
      const deepAt = (x: number, y: number): Element | null => {
        let at: Element | null = document.elementFromPoint(x, y);
        for (let depth = 0; at !== null && depth < 32; depth += 1) {
          const shadow = at.shadowRoot ?? closedRoots?.get(at);
          const inner = shadow?.elementFromPoint(x, y) ?? null;
          if (inner === null || inner === at) break;
          at = inner;
        }
        return at;
      };
      let source = deepAt(fromX, fromY);
      // An iframe's document gets its own drag; the pointer drags into it.
      if (source?.localName === 'iframe') return 'none';
      while (source !== null && (source as HTMLElement).draggable !== true) {
        const root = source.getRootNode();
        source = source.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      if (source === null) return 'none';
      const data = new DataTransfer();
      const fire = (target: Element, type: string, x: number, y: number): boolean =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!fire(source, 'dragstart', fromX, fromY)) return 'cancelled';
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
      return result;
    },
  };
}
