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
  readonly createSelectorEngine: () => (selector: string, scopeElements?: readonly Element[]) => Element[];
  readonly closedShadowRootsKey: string;
  readonly registryKey: string;
}

/** Builds the page-side library object in the current document realm. Self-contained: serialized via `toString()`. */
export function createPageLibrary(deps: PageLibraryDeps) {
  const { readSemantics, encodeJsonTransfer, nodeOp, activeUnder, placeMasks, removeMasks, nextFrame, createSelectorEngine, closedShadowRootsKey, registryKey } = deps;
  const closedRoots = Reflect.get(globalThis, Symbol.for(closedShadowRootsKey)) as WeakMap<Element, ShadowRoot> | undefined;
  const querySelectorEngine = createSelectorEngine();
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
  /** Whether `el` is hidden by CSS/HTML/ARIA (`display: none`, `visibility: hidden`, `[hidden]`, closed `<details>`, or `aria-hidden="true"`), NOT merely 0x0 size (matching Playwright `getByRole`). */
  const isRoleHidden = (el: Element): boolean => {
    let cur: Element | null = el;
    let first = true;
    while (cur !== null) {
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      if (cur instanceof HTMLElement || cur instanceof SVGElement) {
        const style = getComputedStyle(cur);
        if (style.display === 'none') return true;
        if (first && (style.visibility === 'hidden' || style.visibility === 'collapse') && cur.localName !== 'option') return true;
      }
      const parent: Element | null = cur.parentElement;
      // An unslotted light-DOM child of a shadow host is not rendered in the flat tree.
      if (parent !== null && shadowOf(parent) !== null && cur.assignedSlot === null) return true;
      if (parent !== null && parent.localName === 'details' && !(parent as HTMLDetailsElement).open && cur.localName !== 'summary') {
        return true;
      }
      first = false;
      const root = cur.getRootNode();
      cur = parent ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  const queryAll = (selector: string): Element[] => querySelectorEngine(selector);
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
      for (const selector of selectors) {
        try {
          matched[selector] = queryAll(selector);
          for (const el of matched[selector]!) keep.add(el);
        } catch (error) {
          invalid[selector] = error instanceof Error ? error.message : String(error);
        }
      }
      // Under a role candidate filter, keep 0x0 ARIA-visible elements (such as closed <select> <option>s and empty [role] elements) so Playwright's getByRole finds them.
      if (options.mode.kind === 'all' && options.mode.filter?.kind === 'role') {
        const wantedRole = options.mode.filter.role;
        for (const root of collectRoots()) {
          const all = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : root.querySelectorAll('*');
          for (let index = 0; index < all.length; index += 1) {
            const el = all[index]!;
            if ((wantedRole === 'option' && el.localName === 'option') || el.getAttribute('role') === wantedRole) {
              if (!isRoleHidden(el)) keep.add(el);
            }
          }
        }
      }
      const read = readSemantics(document.documentElement, { ...options, registry: registryKey, keep });
      const listed = new Set(read.ids);
      const selected: Record<string, string[]> = Object.create(null);
      for (const selector in matched) {
        selected[selector] = matched[selector]!.map((el) => Reflect.get(el, REF_KEY) as string).filter((id) => listed.has(id));
      }
      const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
      const roleVisible: string[] = [];
      const mixedChecked: string[] = [];
      const mixedPressed: string[] = [];
      if (options.mode.kind === 'all' && registry !== undefined) {
        for (let index = 0; index < read.ids.length; index += 1) {
          const id = read.ids[index]!;
          const raw = read.nodes[index]!;
          const node = registry.get(id)?.deref();
          if (!(node instanceof Element)) continue;
          if (raw.states.hidden && !isRoleHidden(node)) roleVisible.push(id);
          if ((node instanceof HTMLInputElement && node.type === 'checkbox' && node.indeterminate) || node.getAttribute('aria-checked') === 'mixed') {
            mixedChecked.push(id);
          }
          if (node.getAttribute('aria-pressed') === 'mixed') {
            mixedPressed.push(id);
          }
        }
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
        ...(roleVisible.length === 0 ? {} : { roleVisible }),
        ...(mixedChecked.length === 0 ? {} : { mixedChecked }),
        ...(mixedPressed.length === 0 ? {} : { mixedPressed }),
      };
      const sent = encodeJsonTransfer(meta, base64);
      // The engine takes no structured read here: a page that replaced the serializer answers through its own.
      return [typeof sent === 'string' ? sent : JSON.stringify(meta), ...read.frames];
    },
    readWholeTexts(ids: readonly string[]): Record<string, string> {
      const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
      const out: Record<string, string> = Object.create(null);
      if (registry === undefined) return out;
      for (const id of ids) {
        const node = registry.get(id)?.deref();
        if (node instanceof Element) {
          out[id] = node instanceof HTMLInputElement && (node.type === 'button' || node.type === 'submit' || node.type === 'reset')
            ? node.value
            : (node.textContent ?? '');
        }
      }
      return out;
    },
    queryScoped(scopeIds: readonly string[], selector: string): { readonly ids: string[]; readonly invalid?: string } {
      const registry = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Node>> | undefined;
      const scopeElements: Element[] = [];
      if (registry !== undefined) {
        for (const id of scopeIds) {
          const node = registry.get(id)?.deref();
          if (node instanceof Element && node.isConnected) scopeElements.push(node);
        }
      }
      try {
        const found = querySelectorEngine(selector, scopeElements);
        const ids: string[] = [];
        for (const el of found) {
          const id = Reflect.get(el, REF_KEY) as string | undefined;
          if (typeof id === 'string') ids.push(id);
        }
        return { ids };
      } catch (error) {
        return { ids: [], invalid: error instanceof Error ? error.message : String(error) };
      }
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
