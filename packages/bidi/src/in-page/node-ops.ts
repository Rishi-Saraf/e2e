/**
 * The engine's page-side work on one node, with the node as its first
 * argument: `@e2e-dev/electron`'s set (`packages/electron/src/in-page/node-ops.ts`),
 * which reads the DOM alone, plus the boxes and scrolling the DevTools
 * protocol answered there and WebDriver BiDi has no command for.
 * `page-lib.ts` sends `nodeOp` as source text (`toString()`), so it stays one
 * self-contained function: no imports beyond types, nothing referenced
 * outside its body.
 */

/** A page-side check's answer: ok, or why the node cannot take the action yet. */
/** Whether a node can take an action now. `final` marks a refusal no wait changes, such as the wrong kind of element. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly final?: true };

/** The option `selectOption` names: by label (the default), value, or position. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Result of `probeActionable`: the viewport point and the element's own box (null when drawn only by a label), or why it cannot be acted on yet. */
type ActionableProbe =
  | {
      readonly ok: true;
      readonly point: { readonly x: number; readonly y: number };
      readonly ownBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    }
  | { readonly ok: false; readonly reason: string; readonly covered?: true };

/** Outcome of a combined `fillValue` operation on an editable element. */
type FillOutcome =
  | { readonly kind: 'set'; readonly result: Readiness }
  | { readonly kind: 'inserted' }
  | { readonly kind: 'type' }
  | { readonly kind: 'lostFocus' };

/** Outcome of checking a control before toggling its checked state. */
type CheckState = { readonly kind: 'none' | 'already' | 'radio' | 'toggle' };

/** A point in viewport or box coordinates, x then y. */
type Point = readonly [number, number];

/** Outcome of checking a node for `setInputFiles`. */
type FileInputState =
  | { readonly kind: 'chooser' }
  | { readonly kind: 'notReady'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'ready' };

/** Every operation `nodeOp` runs, by name. A text node acts through its element. */
export interface NodeOps {
  /** In the document. */
  checkConnected(): Readiness;
  /** In the document, visible, and enabled when `enabled` asks. */
  checkEnabled(enabled: boolean): Readiness;
  /** Whether a click at the viewport point lands on the element, a node inside it, or a label for it. */
  hitTest(x: number, y: number): Readiness;
  /** Scrolls the element to the viewport's centre, or the label that draws it (see `stableBox`). */
  scrollIntoView(): void;
  /** Focuses the element: `held` when it holds focus after, `moved` when the app sent focus elsewhere, `none` when it cannot take focus and focus stayed where it was. */
  focus(): 'held' | 'moved' | 'none';
  blur(): void;
  /** A text field or editing host that is enabled and not read-only. */
  checkEditable(): Readiness;
  /**
   * Sets the value of an input that takes no typed text, with its input and
   * change events; null when the value is to be typed instead.
   */
  setValue(value: string): Readiness | null;
  /** Focuses the element and selects its whole content; false when the app moved focus away. */
  selectContents(): boolean;
  /**
   * Replaces the selection in the focused node with `text` the way an IME or
   * a paste does: `beforeinput` and `input`, no key events. False when the
   * browser refused, so the caller types the text instead.
   */
  insertText(text: string): boolean;
  /** A checkbox's or radio's checked state, or `aria-checked` on a role that has one; null when it has none (a toggle button's `aria-pressed` is not a checked state, as on the web). */
  readChecked(): boolean | null;
  /** A `<select>` that is enabled and holds the option, enabled. */
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  /** Empties a file input, with its input and change events. */
  clearFiles(): void;
  /** A native radio: one a click never clears. A custom one clears if its app says so. */
  isNativeRadio(): boolean;
  /** Whether the node, the focused element, takes typed text, typed keys as a widget's typeahead, or keys the app handles itself. */
  takesText(): boolean;
  /** How much of the element's box is inside the window, past what its scrolling ancestors clip. */
  viewportIntersection(): { readonly intersects: boolean; readonly ratio: number };
  /** The element's first box with an area, in its document's viewport; null when it lays out none. */
  box(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** The part of the element's box its overflow-clipping ancestors and the viewport leave in view, in viewport CSS pixels; null when none of it is. */
  visibleBox(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /**
   * The box a pointer action aims at: the element's `box`, else, for a
   * checkbox or radio with no box that a label of its own draws, the
   * one-pixel box at that label's centre, which a click reaches the control
   * through; null when it has neither. `moving` when, between two
   * consecutive frames, the bounding rect of the element or of that label
   * differs, or the element's `box` does (as when it lays one out, or a
   * wrapped line moves), as in a transition or animation. The box is the
   * second frame's. Reads only: it scrolls nothing.
   */
  stableBox(): Promise<{ readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly moving: boolean }>;
  /**
   * Scrolls the element to the viewport's centre unless its whole box is in
   * view already. Whether the element lays out a box, one of no size
   * included; an element that lays out none (`display: none`) is not scrolled.
   * With `label`, a checkbox or radio a label draws (see `stableBox`) scrolls
   * that label into view instead.
   */
  scrollIntoViewIfNeeded(label?: boolean): boolean;
  /** Selects the whole content of the element, which holds focus: a field's value, or an editing host's text. False, with nothing selected, when the element takes no text (focus fell back to the page) or is a frame, whose content is another document's. */
  selectAll(): boolean;
  /**
   * Scrolls by a distance the element's scroll container along that axis:
   * the element when it scrolls, else its nearest ancestor that does, else
   * the document. Whether anything moved.
   */
  scrollBy(dx: number, dy: number): { readonly moved: boolean };
  /** Scrolls the element's container to an edge, as far as it goes; whether it is there now. */
  scrollToEdge(edge: 'top' | 'bottom' | 'left' | 'right'): { readonly atEdge: boolean };
  /** Checks enabled/visible, scrolls into view (to the centre with `center`, not at all without `scroll`), waits for a stable box, re-checks enabled, clips to the document viewport, and hit-tests in one call. */
  probeActionable(enabled: boolean, center: boolean, scroll?: boolean): Promise<ActionableProbe>;
  /** Runs `setValue`, else `selectContents` + `insertText`, in one call. */
  fillValue(value: string): FillOutcome;
  /** Reads checked state and native-radio refusal for `check`/`uncheck` in one call. */
  checkState(want: boolean): CheckState;
  /** Checks whether a node is a file chooser trigger, a busy file input, an invalid file input, or ready for `count` files. */
  fileInputState(count: number): FileInputState;
}

/** Runs one of `NodeOps` on `node`. */
export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const owner = node instanceof Element ? node : node.parentElement;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  /** Input types whose value is set rather than typed. */
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  /** Roles whose `aria-checked` is a checked state, as the web reads them. */
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  /** Widgets that take typed keys as typeahead: a key moves to the item it starts. */
  const TYPEAHEAD_ROLES = new Set(['listbox', 'option', 'tree', 'treeitem', 'menu', 'menubar', 'menuitem', 'combobox', 'grid', 'gridcell', 'radiogroup', 'tablist', 'tab']);
  /** Of those, the ones that also take typed text: digits a key at a time. */
  const TYPED_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
  /** What a click inside a label presses instead of the label's own control. */
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  /** The node's element. A node the document dropped fails as one: the harness locates it again, where a reason would only wait out the deadline. */
  const live = (): Element => {
    if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  /** An input's type as the browser reads it (an unknown type is `text`); another element's type attribute. */
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (target.getAttribute('type') ?? '').toLowerCase());
  /**
   * The nearest element matching `selector`, from `target` up the tree it is
   * drawn in, as Chromium's tree reads it: a slotted element's slot, and the
   * host of each shadow root (`closest` stops at a root and skips the slot).
   */
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = at.assignedSlot ?? at.parentElement ?? (at.getRootNode() as ShadowRoot).host ?? null) {
      if (at.matches(selector)) return at;
    }
    return null;
  };
  /**
   * Whether the element is disabled, as Chromium's tree and Playwright read
   * it: its nearest form control's :disabled (a disabled fieldset disables its
   * controls, not a link in it), or the nearest aria-disabled attribute above
   * it saying true (a nearer aria-disabled="false" enables it again).
   */
  const isDisabled = (target: Element): boolean => {
    const control = target.closest('button, input, select, textarea, option, optgroup');
    if (control?.matches(':disabled') === true) return true;
    return above(target, '[aria-disabled]')?.getAttribute('aria-disabled')?.toLowerCase() === 'true';
  };
  const closedRoots = (globalThis as Record<symbol, (WeakMap<Element, ShadowRoot> & { readonly count?: number }) | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[Symbol.for('e2e.modalDialogOrder')];
  const hasClosedRoots = closedRoots !== undefined && closedRoots.count !== 0;
  const shadowOf = (el: Element): ShadowRoot | null => el.shadowRoot ?? (hasClosedRoots ? closedRoots.get(el) ?? null : null);
  /** An element's parent in the flat tree: its slot (open or tracked closed shadow root), parentElement, or shadow host. */
  const flatParent = (at: Element): Element | null => {
    if (at.assignedSlot != null) return at.assignedSlot;
    if (at.parentElement !== null) {
      const closed = hasClosedRoots ? closedRoots.get(at.parentElement) : undefined;
      if (closed !== undefined && typeof closed.querySelectorAll === 'function') {
        const wanted = at.getAttribute('slot') ?? '';
        for (const slot of closed.querySelectorAll('slot')) {
          if (!(slot instanceof HTMLSlotElement)) continue;
          if (closed.slotAssignment === 'manual') {
            if (slot.assignedElements().includes(at)) return slot;
          } else if ((slot.getAttribute('name') ?? '') === wanted) {
            return slot;
          }
        }
      }
      return at.parentElement;
    }
    const root = at.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  };
  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    if (typeof root.querySelectorAll === 'function') {
      try {
        for (const el of root.querySelectorAll('dialog:modal')) {
          if (el.localName === 'dialog' && el.matches('dialog:modal')) found.push(el);
        }
      } catch {
        // A browser without `:modal` support leaves no modal dialog to block on.
      }
    }
    const elements = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : typeof root.querySelectorAll === 'function' ? root.querySelectorAll('*') : [];
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      const shadow = shadowOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };
  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    if (typeof doc.elementFromPoint !== 'function') return undefined;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowOf(hit);
      if (shadow === null || typeof shadow.elementFromPoint !== 'function') break;
      const inner = shadow.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (open.has(at)) ancestors.push(at);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };
  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      // Only one open modal contains the hit: inert lower modals cannot be hit, so this modal is guaranteed topmost.
      if (res.ancestors.length === 1) return res.ancestors[0];
      // For nested modals, hitting the inner dialog outside its own border box means we hit its `::backdrop`, which
      // only the topmost modal receives.
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost && typeof innermost.getBoundingClientRect === 'function') {
        const rect = innermost.getBoundingClientRect();
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      // Track a consistent innermost nested modal as a fallback for full-viewport unrecorded `show-modal` dialogs,
      // without overriding complete recorded `modalOrder` (an enclosing modal opened last can leave inner hits live).
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? probeAt(Math.floor(innerWidth / 2), Math.floor(innerHeight / 2));
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = dialog.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(innerWidth, rect.right);
      const bottom = Math.min(innerHeight, rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };
  const topModalIn = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
    if (dialogs.length <= 1) return dialogs[0];
    const open = new Set(dialogs);
    // Prefer an unambiguous native top-layer hit-test first: it reflects completed top-layer insertion even for
    // `show-modal` invokers or reentrant `beforetoggle` handlers.
    const hit = hitTopModalIn(doc, open, dialogs);
    if (hit.definite !== undefined) return hit.definite;
    // Next, use recorded showModal() order when every open modal has one: a nested dialog opened before its enclosing
    // dialog can still hold focus or cover the viewport even though the outer dialog is topmost in the top layer.
    let top: Element | undefined;
    let topOrder = 0;
    let complete = true;
    for (const dialog of dialogs) {
      const order = modalOrder?.get(dialog);
      if (order === undefined) {
        complete = false;
        break;
      }
      if (order > topOrder) {
        top = dialog;
        topOrder = order;
      }
    }
    if (complete && top !== undefined) return top;
    // Fall back to focus only when focus sits inside a single open modal: if multiple nested modals contain focus and
    // neither an unambiguous hit nor a complete order disambiguated them, fall back to a consistent nested hit.
    let active = doc.activeElement;
    while (active !== null) {
      const inner = shadowOf(active)?.activeElement ?? null;
      if (inner === null) break;
      active = inner;
    }
    const focusedModals: Element[] = [];
    for (let at: Element | null = active; at !== null; at = flatParent(at)) {
      if (open.has(at)) focusedModals.push(at);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };
  // Compute modal state at most once per `nodeOp` invocation so repeated checks inside one op do not re-scan the DOM.
  let modalState: { readonly doc: Document; readonly hasModals: boolean; readonly topModal: Element | undefined } | undefined;
  const resolveModalState = (doc: Document): { readonly hasModals: boolean; readonly topModal: Element | undefined } => {
    if (modalState !== undefined && modalState.doc === doc) return modalState;
    const modals = openModalDialogsIn(doc);
    modalState = { doc, hasModals: modals.length > 0, topModal: modals.length > 0 ? topModalIn(doc, modals) : undefined };
    return modalState;
  };
  /**
   * Whether an `inert` attribute or an open modal `<dialog>` blocks the
   * element in the tree as rendered: through the slot it is assigned to and
   * the shadow host of each root it sits in. The topmost modal dialog is in
   * the top layer, out of reach of an `inert` above it (though not of its own),
   * and makes everything outside it - including lower modal dialogs - inert.
   */
  const isInert = (target: Element): boolean => {
    const { hasModals, topModal } = resolveModalState(target.ownerDocument);
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (at.hasAttribute('inert')) return true;
      if (hasModals) {
        // Only the resolved topmost modal stays live; if multiple open modals cannot be ordered by any signal,
        // conservatively treat them as inert so actions never mutate a lower modal behind an undecided top modal.
        if (topModal !== undefined && at === topModal) return false;
      } else if (at.matches('dialog:modal')) {
        return false;
      }
    }
    return hasModals;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = target.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  /**
   * The index of the option `wanted` names, or a reason it cannot be chosen. A
   * label matches an option's label, which is its text unless it has a label
   * attribute: then its text never matches, as on the web.
   */
  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly index: number } | Readiness => {
    const options = [...select.options];
    const byLabel = options.findIndex((option) => option.label === wanted.label);
    let index: number;
    if (wanted.index !== undefined) index = wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    else if (wanted.value !== undefined) index = options.findIndex((option) => option.value === wanted.value);
    else index = byLabel >= 0 ? byLabel : options.findIndex((option) => !option.hasAttribute('label') && option.text.trim() === wanted.label);
    const option = options[index];
    if (option === undefined) {
      const byValue = wanted.label !== undefined && options.some((each) => each.value === wanted.label) ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }` : '';
      return { ok: false, reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(each.label)).join(', ')}${byValue}` };
    }
    // :disabled covers an option a disabled group holds.
    if (option.matches(':disabled')) return { ok: false, reason: `option being selected is not enabled: ${JSON.stringify(option.label)} is disabled` };
    return { index };
  };
  /** The editing host an element in a contenteditable sits in, which takes focus for it: the element itself otherwise. */
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) while (host.parentElement?.isContentEditable === true) host = host.parentElement;
    return host;
  };
  /**
   * The element's box, the part of it its overflow-clipping ancestors and
   * the viewport leave in view, and the area of that part, as the page
   * renders them. An ancestor
   * clips the box only when it contains it: any ancestor for a box in the
   * flow, a positioned one for an absolute box, and for a fixed box only one
   * a transform, a filter, or containment makes its containing block. Paint
   * containment clips as `overflow: clip` does. The
   * walk follows the tree as drawn, through a slotted element's slot (a
   * closed shadow root's too, through the reader's record of it), and stops
   * at an element in the top layer (a modal dialog, an open popover, a
   * fullscreen element), which no ancestor clips or transforms. An ancestor
   * that lays out no box of its own (`display: contents`, an svg shape or
   * group) clips nothing, an inline one positions an absolute box but clips
   * nothing and draws no transform, an svg viewport (a nested svg, a
   * foreignObject) clips at its viewport as its own transforms place it,
   * an outer svg clips at its content box, and one a transform scales,
   * turns, or mirrors clips at its padding box as drawn. One a 3D transform
   * draws clips at the box around it as drawn.
   */
  const inView = (target: Element): { readonly box: DOMRect; readonly shown: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly area: number } => {
    const box = target.getBoundingClientRect();
    let { left, top, right, bottom } = box;
    // FIXME: a browser can compute two edges that meet through different 32-bit float math (Firefox does for SVG),
    // so they differ by a step of a 32-bit float, as an svg's clip edge at 100.0000076 does from the edge at 100 of the
    // link it holds whole. Edges within four such steps are the same edge: a clip edge the same as the box's own cuts
    // nothing, and a box a clip left with edges the same has no area. A real edge is a layout unit or more from another, 1/64
    // px in Chromium and 1/60 px in Firefox: at 100 px that is 0.0156 px against 0.00002, so only a transform that
    // shrinks the box about a thousandfold could bring one that close.
    const same = (one: number, other: number): boolean => Math.abs(one - other) <= 4 * 2 ** -24 * Math.max(1, Math.abs(one), Math.abs(other));
    // Whether a clip moved an edge of each axis: only then can two edges meet through different float math.
    let [clippedX, clippedY] = [false, false];
    const clip = (by: { left: number; top: number; right: number; bottom: number }, x: boolean, y: boolean): void => {
      const [fromLeft, fromTop, fromRight, fromBottom] = [left, top, right, bottom];
      if (x) [left, right] = [same(by.left, left) ? left : Math.max(left, by.left), same(by.right, right) ? right : Math.min(right, by.right)];
      if (y) [top, bottom] = [same(by.top, top) ? top : Math.max(top, by.top), same(by.bottom, bottom) ? bottom : Math.min(bottom, by.bottom)];
      clippedX ||= left !== fromLeft || right !== fromRight;
      clippedY ||= top !== fromTop || bottom !== fromBottom;
    };
    const set = (value: unknown): value is string => typeof value === 'string' && value !== '' && value !== 'none';
    // A transform, perspective, or containment on an inline box that is not replaced does not apply, so it holds no fixed box; a filter does.
    const holdsFixed = (style: CSSStyleDeclaration, transformable: boolean): boolean => {
      // A property name matches in any case, and a `-webkit-` name is the property it aliases.
      const changing = style.willChange.split(',').map((token) => token.trim().toLowerCase().replace(/^-webkit-/, ''));
      if ([style.filter, style.backdropFilter].some(set) || changing.some((token) => token === 'filter' || token === 'backdrop-filter')) return true;
      if (!transformable) return false;
      return (
        [style.transform, style.translate, style.rotate, style.scale, style.perspective].some(set) ||
        style.transformStyle === 'preserve-3d' ||
        changing.some((token) => ['transform', 'translate', 'rotate', 'scale', 'perspective', 'contain'].includes(token)) ||
        style.contain.split(' ').some((token) => ['paint', 'layout', 'strict', 'content'].includes(token)) ||
        style.contentVisibility === 'auto' ||
        style.contentVisibility === 'hidden'
      );
    };
    // `:modal` and `:popover-open` are not selectors before Chrome 114 (Electron 25), where `matches` throws on them:
    // tried one at a time, an element that cannot match one is taken as outside the top layer.
    const inTopLayer = (element: Element): boolean =>
      [':modal', ':popover-open', ':fullscreen'].some((selector) => {
        try {
          return element.matches(selector);
        } catch {
          return false;
        }
      });
    const chain: Element[] = [];
    for (let at = target; !inTopLayer(at); ) {
      const parent = flatParent(at);
      if (parent === null) break;
      chain.push(parent);
      at = parent;
    }
    const AXES: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
    // A computed value's components, split at the spaces outside parentheses: `calc(50% + 10px) 3px` is two.
    const components = (value: string): string[] => {
      const found: string[] = [];
      let current = '';
      let depth = 0;
      for (const char of value) {
        depth += char === '(' ? 1 : char === ')' ? -1 : 0;
        if (char === ' ' && depth === 0) {
          found.push(current);
          current = '';
        } else {
          current += char;
        }
      }
      return [...found, current];
    };
    // The transforms an element's own style draws it with, in the order they apply, about its transform origin; its
    // offset only when `size` gives the box the offset's percentages are of. Null when it sets none.
    const ownTransform = (style: CSSStyleDeclaration, size?: { readonly width: number; readonly height: number }): DOMMatrix | null => {
      const parts: string[] = [];
      if (size !== undefined && set(style.translate)) {
        const [x = '0px', y = '0px', z = '0px'] = components(style.translate);
        // A percentage, alone or in a `calc()`, is of the reference box; with it resolved, a matrix reads the rest.
        const length = (value: string, of: number): string => value.replace(/(-?[\d.]+)%/g, (_, share: string) => `${(Number.parseFloat(share) / 100) * of}px`);
        parts.push(`translate3d(${length(x, size.width)},${length(y, size.height)},${z})`);
      }
      if (set(style.rotate)) {
        const rotation = components(style.rotate);
        const axis = rotation.length === 1 ? AXES['z'] : rotation.length === 2 ? AXES[rotation[0] ?? ''] : rotation.slice(0, 3).join(',');
        parts.push(`rotate3d(${axis ?? '0,0,1'},${rotation.at(-1) ?? '0deg'})`);
      }
      if (set(style.scale)) {
        const [x = '1', y = x, z = '1'] = components(style.scale);
        parts.push(`scale3d(${x},${y},${z})`);
      }
      if (set(style.transform)) parts.push(style.transform);
      return parts.length === 0 ? null : new DOMMatrix(parts.join(' '));
    };
    const near = (value: number): boolean => Math.abs(value) < 1e-9;
    // How each ancestor's box is drawn turned, mirrored, and scaled, by its own transform and those of the elements above it.
    const drawnAt = new Map<Element, DOMMatrix>();
    // The ancestors a transform that tilts out of the page's plane or adds a perspective draws, with those inside them: a
    // perspective then draws the near side of a box larger than the far side, which no 2D matrix holds. A move along z
    // alone leaves the box flat, at most scaled by an ancestor's perspective, as its drawn size shows.
    const tilted = new Set<Element>();
    let flat = true;
    chain.reduceRight<DOMMatrix | null>((outside, parent) => {
      const style = getComputedStyle(parent);
      // A box that is not laid out, or an inline box that is not replaced, draws no transform of its own.
      const own = style.display !== 'contents' && (style.display !== 'inline' || parent instanceof SVGElement) ? ownTransform(style) : null;
      const drawn = own === null ? outside : (outside ?? new DOMMatrix()).multiply(own);
      if (drawn !== null) drawnAt.set(parent, drawn);
      flat &&= own === null || ([own.m13, own.m14, own.m23, own.m24, own.m31, own.m32, own.m34].every(near) && near(own.m33 - 1) && near(own.m44 - 1));
      if (!flat) tilted.add(parent);
      return drawn;
    }, null);
    // The part of a polygon on the side of a line where `inside` is not negative, the line's crossings included.
    const cut = (points: readonly Point[], inside: (point: Point) => number): Point[] =>
      points.flatMap((point, index): Point[] => {
        const next = points.at((index + 1) % points.length) ?? point;
        const [here, there] = [inside(point), inside(next)];
        const kept: Point[] = here >= 0 ? [point] : [];
        if (here >= 0 === there >= 0) return kept;
        const share = here / (here - there);
        const crossing: Point = [point[0] + share * (next[0] - point[0]), point[1] + share * (next[1] - point[1])];
        return [...kept, crossing];
      });
    // A strip clip leaves a turned polygon, and the box around it holds area outside it: cut by another strip, that
    // box could keep a part no point of the polygon is in. The polygon is carried instead, cut to the edges the clips
    // since have left when the next strip or the end needs it, and only its box moves the edges.
    let outline: Point[] | null = null;
    const within = (points: Point[]): Point[] =>
      [(point: Point) => point[0] - left, (point: Point) => right - point[0], (point: Point) => point[1] - top, (point: Point) => bottom - point[1]].reduce(cut, points);
    // A polygon with no area shows nothing, though its box has one: two strips that only meet leave the line along both
    // edges, which a turn draws as a diagonal. Its thickness, its area over its box's longer side, within the float
    // steps that make two edges the same edge is no thickness. Returns the polygon's area.
    const clipAround = (points: readonly Point[]): number => {
      const [xs, ys] = [points.map((point) => point[0]), points.map((point) => point[1])];
      const [fromX, fromY, toX, toY] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const doubled = points.reduce((sum, [x, y], index) => {
        const [nextX, nextY] = points.at((index + 1) % points.length) ?? [x, y];
        return sum + x * nextY - nextX * y;
      }, 0);
      const thickness = Math.abs(doubled) / 2 / Math.max(toX - fromX, toY - fromY);
      if (points.length === 0 || !(thickness > 0) || same(fromX, fromX + thickness)) [right, bottom] = [left, top];
      else clip({ left: fromX, top: fromY, right: toX, bottom: toY }, true, true);
      return Math.abs(doubled) / 2;
    };
    let position = getComputedStyle(target).position;
    for (const parent of chain) {
      const style = getComputedStyle(parent);
      // An svg viewport (a nested svg, a foreignObject) has a box of its own; another svg element has none.
      if (style.display === 'contents' || (parent instanceof SVGElement && !(parent instanceof SVGSVGElement) && !(parent instanceof SVGForeignObjectElement))) continue;
      const transformable = style.display !== 'inline' || parent instanceof SVGElement;
      const contains = parent instanceof SVGForeignObjectElement || (position === 'fixed' ? holdsFixed(style, transformable) : position !== 'absolute' || style.position !== 'static' || holdsFixed(style, transformable));
      if (!contains) continue;
      position = style.position;
      const inner = parent.getBoundingClientRect();
      const painted = style.contain.split(' ').some((token) => ['paint', 'strict', 'content'].includes(token));
      const [clipsX, clipsY] = [painted || style.overflowX !== 'visible', painted || style.overflowY !== 'visible'];
      // A box turned by a right angle, or not at all, clips a screen axis where the axis of the box that runs along it
      // clips; one turned by another angle that clips both axes clips at the box around its padding box.
      const clipsAlong = (across: number, down: number): boolean => (!near(across) || !near(down)) && (near(across) || clipsX) && (near(down) || clipsY);
      const nearest = parent instanceof SVGSVGElement ? parent.ownerSVGElement : null;
      const outer = parent.parentElement;
      const outerCtm = nearest !== null && outer instanceof SVGGraphicsElement ? outer.getScreenCTM() : null;
      if (parent instanceof SVGSVGElement && nearest !== null && outerCtm !== null) {
        // A nested svg's viewport is its x, y, width, and height in the coordinates of the element above it, drawn by its
        // own transforms: Chromium gives a nested svg the box of its content, so its own box tells nothing about where it
        // clips, and the browsers disagree on whether its screen matrix holds its x and y. Its transform origin and
        // offset's percentages are on its reference box, the nearest viewport's viewBox at the origin of the coordinates
        // it sets (null in Firefox when it has none), or its own bounding box. Nothing is consolidated, which would
        // rewrite the app's transform list, and a turned viewport clips at the box around all four corners.
        const viewBox: SVGRect | null = nearest.viewBox.animVal;
        const reference =
          style.transformBox === 'view-box'
            ? { x: 0, y: 0, width: viewBox?.width || nearest.width.animVal.value, height: viewBox?.height || nearest.height.animVal.value }
            : parent.getBBox();
        const [x, y, width, height] = [parent.x.animVal.value, parent.y.animVal.value, parent.width.animVal.value, parent.height.animVal.value];
        const own = ownTransform(style, reference);
        const ctm = DOMMatrix.fromMatrix(outerCtm);
        if (own !== null) {
          const [originX = 0, originY = 0] = style.transformOrigin.split(' ').map((value) => Number.parseFloat(value));
          const origin = new DOMMatrix().translate(reference.x + originX, reference.y + originY);
          ctm.multiplySelf(origin).multiplySelf(own).multiplySelf(origin.inverse());
        }
        const corners = [new DOMPoint(x, y), new DOMPoint(x + width, y), new DOMPoint(x, y + height), new DOMPoint(x + width, y + height)].map((corner) => corner.matrixTransform(ctm));
        const xs = corners.map((corner) => corner.x);
        const ys = corners.map((corner) => corner.y);
        clip({ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }, clipsAlong(ctm.m11, ctm.m21), clipsAlong(ctm.m12, ctm.m22));
        continue;
      }
      // An outer svg clips at its content box, as a replaced element does: inside its padding as well as its borders.
      const outermost = parent instanceof SVGSVGElement && nearest === null;
      // A foreignObject clips at its box as drawn, which its style can size and place as well as its attributes.
      if (parent instanceof SVGElement && !outermost) {
        clip(inner, clipsX, clipsY);
        continue;
      }
      if (style.display === 'inline' && !outermost) continue;
      if (parent === document.documentElement || parent === document.body) continue;
      const width = parent instanceof HTMLElement ? parent.offsetWidth : parent.clientLeft + parent.clientWidth + Number.parseFloat(style.borderRightWidth);
      const height = parent instanceof HTMLElement ? parent.offsetHeight : parent.clientTop + parent.clientHeight + Number.parseFloat(style.borderBottomWidth);
      const matrix = drawnAt.get(parent) ?? { m11: 1, m12: 0, m21: 0, m22: 1 };
      // A box with `overflow: clip` on both axes, or paint containment and no other overflow, clips `overflow-clip-margin`
      // outside the box that names, its padding box unless it names another, as Chromium does; one that clips an axis
      // otherwise clips at its padding box, and an outer svg at its content box.
      // FIXME(ENG-1800): Firefox applies the margin to an axis that clips alone, so there an element only that margin
      // leaves in view reads as out of view.
      const margin = style.overflowClipMargin.split(' ');
      const marginBox = margin.find((part) => part.endsWith('-box')) ?? 'padding-box';
      const marginWidth = Number.parseFloat(margin.find((part) => !part.endsWith('-box')) ?? '') || 0;
      const margined = [style.overflowX, style.overflowY].every((value) => value === 'clip' || (painted && value === 'visible'));
      const inset = (border: number, padding: number): number =>
        outermost ? border + padding : !margined ? border : (marginBox === 'border-box' ? 0 : border) + (marginBox === 'content-box' ? padding : 0) - marginWidth;
      const borders = {
        left: inset(parent.clientLeft, Number.parseFloat(style.paddingLeft)),
        top: inset(parent.clientTop, Number.parseFloat(style.paddingTop)),
        right: inset(width - parent.clientLeft - parent.clientWidth, Number.parseFloat(style.paddingRight)),
        bottom: inset(height - parent.clientTop - parent.clientHeight, Number.parseFloat(style.paddingBottom)),
      };
      // The borders are drawn turned, mirrored, and scaled with the box, so along a screen axis the padding box starts and
      // ends inside the drawn box by the borders' shares of that axis. A scale the styles do not show (an svg viewBox,
      // `zoom`) is the drawn box's size over theirs, which `offsetWidth` and `offsetHeight` round to whole pixels: a
      // difference within that rounding is no scale. The far edge is measured back from the drawn box's far edge, which
      // a sum from the near edge overshoots by a hair at a fractional width.
      const scaleOf = (across: number, down: number, size: number): number => {
        const span = Math.abs(across) * width + Math.abs(down) * height;
        return span > 0 && Math.abs(size - span) > Math.abs(across) + Math.abs(down) ? size / span : 1;
      };
      const insets = (across: number, down: number, size: number): readonly [number, number] => {
        const scale = scaleOf(across, down, size);
        return [
          scale * ((across >= 0 ? across * borders.left : -across * borders.right) + (down >= 0 ? down * borders.top : -down * borders.bottom)),
          scale * ((across >= 0 ? across * borders.right : -across * borders.left) + (down >= 0 ? down * borders.bottom : -down * borders.top)),
        ];
      };
      const { m11, m12, m21, m22 } = matrix;
      // A box a 3D transform draws clips at the box around it as drawn, its borders inside it.
      if (tilted.has(parent)) {
        clip(inner, clipsAlong(m11, m21), clipsAlong(m12, m22));
        continue;
      }
      const aligned = (near(m12) && near(m21)) || (near(m11) && near(m22));
      const determinant = m11 * m22 - m21 * m12;
      if (aligned || clipsX === clipsY || near(determinant)) {
        const [startX, endX] = insets(m11, m21, inner.width);
        const [startY, endY] = insets(m12, m22, inner.height);
        clip({ left: inner.left + startX, top: inner.top + startY, right: inner.right - endX, bottom: inner.bottom - endY }, clipsAlong(m11, m21), clipsAlong(m12, m22));
        continue;
      }
      // A box turned by other than a right angle that clips one axis only clips a strip across it, which no screen axis
      // runs along: the shown part is taken into the box's own coordinates, where the strip's two edges cut it, and what
      // is left is drawn back. A point of the box is drawn at its turn, scaled as the drawn box is, from the drawn box's corner.
      const [scaleX, scaleY] = [scaleOf(m11, m21, inner.width), scaleOf(m12, m22, inner.height)];
      const [fromX, fromY] = [Math.min(0, m11 * width) + Math.min(0, m21 * height), Math.min(0, m12 * width) + Math.min(0, m22 * height)];
      const toBox = ([x, y]: Point): Point => {
        const [across, down] = [(x - inner.left) / scaleX + fromX, (y - inner.top) / scaleY + fromY];
        return [(m22 * across - m21 * down) / determinant, (m11 * down - m12 * across) / determinant];
      };
      const toScreen = ([x, y]: Point): Point => [inner.left + scaleX * (m11 * x + m21 * y - fromX), inner.top + scaleY * (m12 * x + m22 * y - fromY)];
      const along = clipsX ? 0 : 1;
      const [from, to] = clipsX ? [borders.left, width - borders.right] : [borders.top, height - borders.bottom];
      const corners: Point[] = outline === null ? [[left, top], [right, top], [right, bottom], [left, bottom]] : within(outline);
      // A strip with no width, as a box with none has, shows nothing: cut to it, the box would keep the line along it,
      // which a turn draws with an area.
      outline = to > from ? cut(cut(corners.map(toBox), (point) => point[along] - from), (point) => to - point[along]).map(toScreen) : [];
      clipAround(outline);
    }
    clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, true, true);
    const polygon = outline === null ? null : clipAround(within(outline));
    const [wide, tall] = [right > left && !(clippedX && same(left, right)), bottom > top && !(clippedY && same(top, bottom))];
    const around = (right - left) * (bottom - top);
    // The polygon's area within the float steps of its box's is its box's: cut and drawn back, a box no strip cuts
    // comes back a hair smaller.
    return {
      box,
      shown: wide && tall ? { x: left, y: top, width: right - left, height: bottom - top } : null,
      area: !wide || !tall ? 0 : polygon === null || same(polygon, around) ? around : polygon,
    };
  };
  const fire = (target: Element): void => {
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };
  /** Hit-test `element` at `(x, y)` from the document down through open and closed shadow roots. */
  const hitTestFor = (element: Element, x: number, y: number): Readiness => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return { ok: false, reason: 'its centre is outside the window' };
    let hit = element.ownerDocument.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = hit.shadowRoot ?? closedRoots?.get(hit) ?? null;
      if (shadow === null || typeof shadow.elementFromPoint !== 'function') break;
      const inner = shadow.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
    // A part of a button or link is pressed through it, as Playwright retargets one: a hit on the control (its
    // part may have pointer-events: none) reaches the part too. A field is never retargeted.
    const control = element.matches('input, textarea, select') ? element : (element.closest('button, [role=button], a, [role=link]') ?? element);
    // Walk up from the hit through slots, parents, and shadow hosts: Node.contains stops at a slot and a shadow root.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at === element || at === control) return { ok: true };
    }
    // A click inside the label of the element reaches it, unless it presses another control the label holds, including
    // interactive controls inside shadow roots within the label.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at instanceof HTMLLabelElement) {
        if (at.control === element) return { ok: true };
        break;
      }
      if (at.matches(INTERACTIVE)) break;
    }
    return { ok: false, reason: `another element (${hit.tagName.toLowerCase()}${hit.id === '' ? '' : `#${hit.id}`}) would receive the click` };
  };
  /** Whether `element` is a checkbox or radio hidden or visually clipped away (such as `display: none` or `.sr-only`). */
  const isClippedHiddenCheckbox = (element: Element): element is HTMLInputElement => {
    if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return false;
    const own = element.getBoundingClientRect();
    if (own.width <= 0 || own.height <= 0) return true;
    const style = getComputedStyle(element);
    return (
      style.clip === 'rect(0px, 0px, 0px, 0px)' ||
      style.clip === 'rect(0px 0px 0px 0px)' ||
      /^inset\(\s*(?:50%|100%)\s*\)$/.test(style.clipPath ?? '') ||
      (own.width <= 1 && own.height <= 1 && (style.overflow === 'hidden' || style.overflow === 'clip' || style.overflowX === 'hidden' || style.overflowX === 'clip'))
    );
  };
  const visibleLabels = (element: HTMLInputElement): HTMLLabelElement[] => {
    const found: HTMLLabelElement[] = [];
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) found.push(label);
    }
    return found;
  };
  /** Picks a whole-pixel viewport point inside `label` whose deep hit-test activates `element` without hitting an interactive descendant. */
  const verifiedLabelPoint = (element: HTMLInputElement, label: HTMLLabelElement): { readonly x: number; readonly y: number } | null => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return null;
    const rect = label.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right <= left || bottom <= top) return null;
    const width = right - left;
    const height = bottom - top;
    const clampX = (value: number): number => Math.min(Math.floor(right - 0.001), Math.max(Math.ceil(left), Math.round(value)));
    const clampY = (value: number): number => Math.min(Math.floor(bottom - 0.001), Math.max(Math.ceil(top), Math.round(value)));
    const cx = clampX(left + width / 2);
    const cy = clampY(top + height / 2);
    const candidates: readonly (readonly [number, number])[] = [
      [cx, cy],
      [clampX(left + width * 0.25), cy],
      [clampX(left + width * 0.75), cy],
      [clampX(left + 2), cy],
      [clampX(right - 2), cy],
      [cx, clampY(top + 2)],
      [cx, clampY(bottom - 2)],
    ];
    const seen = new Set<string>();
    for (const [x, y] of candidates) {
      const key = `${x},${y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hitTestFor(element, x, y).ok) return { x, y };
    }
    return null;
  };
  /** Whether the element's own viewport-clipped center already activates `element` or its label. */
  const ownPointReachable = (element: HTMLInputElement, own: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): boolean => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return false;
    const left = Math.max(0, own.x);
    const top = Math.max(0, own.y);
    const right = Math.min(innerWidth, own.x + own.width);
    const bottom = Math.min(innerHeight, own.y + own.height);
    if (right <= left || bottom <= top) return false;
    return hitTestFor(element, Math.round(left + (right - left) / 2), Math.round(top + (bottom - top) / 2)).ok;
  };
  /** Finds a visible associated label for a clipped/hidden checkbox or radio, preferring one with a verified reachable activation point. */
  const labelFallback = (element: HTMLInputElement): { readonly label: HTMLLabelElement; readonly point: { readonly x: number; readonly y: number } | null } | null => {
    const labels = visibleLabels(element);
    if (labels.length === 0) return null;
    for (const label of labels) {
      const point = verifiedLabelPoint(element, label);
      if (point !== null) return { label, point };
    }
    return { label: labels[0]!, point: null };
  };
  /** The label to scroll into view when a hidden or clipped checkbox/radio cannot be reached at its own box. */
  const drawingLabel = (element: Element): Element | null => {
    if (!isClippedHiddenCheckbox(element)) return null;
    const own = ops.box();
    if (own !== null && ownPointReachable(element, own)) return null;
    return labelFallback(element)?.label ?? null;
  };
  /** How much of `target`'s box is inside the window, past what its overflow-clipping ancestors clip. */
  const intersection = (target: Element): { readonly intersects: boolean; readonly ratio: number } => {
    const { box, area } = inView(target);
    if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
    const ratio = Math.min(1, area / (box.width * box.height));
    return { intersects: area > 0, ratio };
  };
  const ops: NodeOps = {
    checkConnected() {
      live();
      return { ok: true };
    },
    checkEnabled(enabled) {
      const element = live();
      if (enabled && isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (getComputedStyle(element).visibility !== 'visible') return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    hitTest(x, y) {
      return hitTestFor(live(), x, y);
    },
    scrollIntoView() {
      const element = live();
      const target = drawingLabel(element) ?? element;
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    },
    focus() {
      const target = live();
      // Whether the element took focus at all, even for a moment: an app's focus handler can send it on at once.
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      target.addEventListener('focus', onFocus, { once: true });
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus();
      target.removeEventListener('focus', onFocus);
      if (holdsFocus(target)) return 'held';
      // A composite widget hands focus to a part of itself (a grid row to its editor): the element holds it through
      // that part, and what is typed next goes where a person who tabbed here would type.
      const root = target.getRootNode();
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      // The prototype's blur, so an override on the element (or a missing method on MathML) cannot skip it.
      if (target instanceof HTMLElement) HTMLElement.prototype.blur.call(target);
      else if (target instanceof SVGElement) SVGElement.prototype.blur.call(target);
      else if (typeof MathMLElement === 'function' && target instanceof MathMLElement) MathMLElement.prototype.blur.call(target);
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      // Playwright's wording, which tests written against it match on.
      if (element instanceof HTMLInputElement && field === undefined) return { ok: false, reason: `Input of type ${JSON.stringify(type)} cannot be filled`, final: true };
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'Element is not an <input>, <textarea> or [contenteditable] element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      // An editing host says so itself: it has no readOnly of its own.
      if (field?.readOnly === true || (field === undefined && element.getAttribute('aria-readonly')?.toLowerCase() === 'true')) return { ok: false, reason: 'it is read-only' };
      // A value can be set on a field no user reaches; typing into one would fail on its own.
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      const refused: Readiness = { ok: false, reason: `the ${type} input does not take ${JSON.stringify(value)}` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return { ok: false, reason: `Cannot type text into input[type=number]: the number input does not take ${JSON.stringify(value)}` };
      if (!SET_VALUE_TYPES.has(type)) return null;
      // As Playwright's fill: the value trimmed, a color in the lower case the input keeps, a range clamped by the input.
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        // Tried on a detached input of the same type first: the field would sanitize a malformed value to "" and lose what it held.
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        // A malformed value sanitizes to "" (a color to black); a well-formed one may come back normalized, such as seconds of :00 dropped.
        if (type === 'color' ? probe.value !== set : set !== '' && probe.value === '') return refused;
      }
      element.focus();
      // A focus handler that rendered a new input leaves this one detached, and no value is set on it.
      live();
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      // An element inside an editing host takes no focus of its own: the host does, and the target's contents are selected in it.
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      live();
      if (!holdsFocus(host)) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return true;
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    insertText(text) {
      const target = live();
      if (!holdsFocus(editingHost(target))) return false;
      const doc = target.ownerDocument;
      const before = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target.value : target.textContent;
      // An empty value deletes the selection; deleting nothing from an empty field changes nothing, which is the fill asked for.
      if (text === '') return doc.execCommand('delete', false) || before === '';
      return doc.execCommand('insertText', false, text);
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      // A role list names the role first and a fallback after it; ARIA's values are read in any case.
      if (!CHECKED_ROLES.has(target.getAttribute('role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = target.getAttribute('aria-checked')?.toLowerCase();
      // A mixed checkbox is not checked, and neither is one with no aria-checked (ARIA's default): check() clicks it.
      return aria === 'true';
    },
    checkSelect(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      const found = findOption(element, wanted);
      return 'index' in found ? { ok: true } : found;
    },
    selectOption(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      // Focused first: a focus handler can reorder the options, and the option is the one there after it. One that
      // replaced the select leaves this one detached, and nothing is selected.
      element.focus();
      live();
      const found = findOption(element, wanted);
      if (!('index' in found)) return found;
      element.selectedIndex = found.index;
      fire(element);
      return { ok: true };
    },
    clearFiles() {
      const input = live();
      if (!(input instanceof HTMLInputElement) || input.files === null || input.files.length === 0) return;
      input.value = '';
      fire(input);
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
    // Measured from the boxes rather than with an IntersectionObserver, which answers at the page's next frame: a
    // window the app keeps hidden draws none.
    viewportIntersection() {
      return intersection(live());
    },
    visibleBox() {
      return inView(live()).shown;
    },
    box() {
      const element = live();
      for (const rect of Array.from(element.getClientRects())) {
        if (rect.width > 0 && rect.height > 0) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
      return null;
    },
    async stableBox() {
      const element = live();
      // Picked again in each frame: a checkbox can lay out a box of its own as it scrolls in, and its label can hide or leave.
      const read = () => {
        const ownBox = ops.box();
        if (!isClippedHiddenCheckbox(element)) {
          if (ownBox === null) return null;
          const { left, top, width, height } = element.getBoundingClientRect();
          return { own: ownBox, point: null, left, top, width, height };
        }
        // Keep the input's own box when a hit at its center already activates the input or its wrapping label.
        if (ownBox !== null && ownPointReachable(element, ownBox)) {
          const { left, top, width, height } = element.getBoundingClientRect();
          return { own: ownBox, point: null, left, top, width, height };
        }
        const fallback = labelFallback(element);
        if (fallback !== null) {
          const { left, top, width, height } = fallback.label.getBoundingClientRect();
          return { own: null, point: fallback.point, left, top, width, height };
        }
        if (ownBox === null) return null;
        const { left, top, width, height } = element.getBoundingClientRect();
        return { own: ownBox, point: null, left, top, width, height };
      };
      if (read() === null) return { box: null, moving: false };
      // Read in two consecutive frames, as Playwright's stable check does: a transition started since the last frame has its
      // start time set by the next one, so a read now and one a frame later both see where it starts. A hidden window renders
      // no frame, and reads twice at once. Chromium renders no frame either in a cross-origin frame scrolled out of view,
      // until the probe's hit test finds it covered and scrolls it in, so a frame that does not come in 100 ms is not waited for.
      const frame = () => {
        if (document.visibilityState === 'hidden') return Promise.resolve();
        return new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            cancelAnimationFrame(request);
            resolve();
          }, 100);
          const request = requestAnimationFrame(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      };
      await frame();
      const before = read();
      await frame();
      const after = read();
      if (after === null) return { box: null, moving: false };
      // The box aimed at is compared too: a wrapped link can move its first line while its bounding rect holds.
      const moving =
        before === null ||
        before.left !== after.left ||
        before.top !== after.top ||
        before.width !== after.width ||
        before.height !== after.height ||
        before.own?.x !== after.own?.x ||
        before.own?.y !== after.own?.y ||
        before.own?.width !== after.own?.width ||
        before.own?.height !== after.own?.height ||
        before.point?.x !== after.point?.x ||
        before.point?.y !== after.point?.y;
      if (after.own !== null) return { box: after.own, moving };
      const aimX = after.point?.x ?? Math.round(after.left + after.width / 2);
      const aimY = after.point?.y ?? Math.round(after.top + after.height / 2);
      return { box: { x: aimX - 0.5, y: aimY - 0.5, width: 1, height: 1 }, moving };
    },
    scrollIntoViewIfNeeded(label = false) {
      const element = live();
      const target = (label ? drawingLabel(element) : null) ?? element;
      if (target.getClientRects().length === 0) return false;
      const rect = target.getBoundingClientRect();
      const inside = rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
      // A box the window holds whole can still sit past the visible part of a scrolling ancestor.
      const clipped = rect.width > 0 && rect.height > 0 && intersection(target).ratio < 1;
      if (!inside || clipped) target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return true;
    },
    selectAll() {
      const target = live();
      // A frame takes the keys, but its content is another document's to select: a selection here would leave the Delete nothing to remove there.
      if (!ops.takesText() || ['IFRAME', 'FRAME', 'WEBVIEW'].includes(target.tagName)) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        try {
          target.select();
        } catch {
          // An input type with no selection (a number in some browsers) is replaced as a whole by the keys that follow.
        }
        return true;
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    scrollBy(dx, dy) {
      const scrolls = (at: Element, horizontal: boolean): boolean => {
        const style = getComputedStyle(at);
        const overflow = horizontal ? style.overflowX : style.overflowY;
        const room = horizontal ? at.scrollWidth - at.clientWidth : at.scrollHeight - at.clientHeight;
        const page = at === at.ownerDocument.scrollingElement;
        return room > 1 && (page ? overflow !== 'hidden' : overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay');
      };
      const horizontal = dx !== 0;
      let container: Element | null = live();
      while (container !== null && !scrolls(container, horizontal)) container = flatParent(container);
      const target = container ?? document.scrollingElement ?? document.documentElement;
      const before = [target.scrollLeft, target.scrollTop];
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      return { moved: target.scrollLeft !== before[0] || target.scrollTop !== before[1] };
    },
    scrollToEdge(edge) {
      const horizontal = edge === 'left' || edge === 'right';
      const scrolls = (at: Element): boolean => {
        const style = getComputedStyle(at);
        const overflow = horizontal ? style.overflowX : style.overflowY;
        const room = horizontal ? at.scrollWidth - at.clientWidth : at.scrollHeight - at.clientHeight;
        const page = at === at.ownerDocument.scrollingElement;
        return room > 1 && (page ? overflow !== 'hidden' : overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay');
      };
      let container: Element | null = live();
      while (container !== null && !scrolls(container)) container = flatParent(container);
      if (container === null) return { atEdge: true };
      const max = horizontal ? container.scrollWidth - container.clientWidth : container.scrollHeight - container.clientHeight;
      // Content that overflows leftward or upward (right-to-left text, a reversed flex column) scrolls over [-max, 0], not
      // [0, max]. The scroll asks for a point past either range, the browser stops it at the edge, and where it stopped
      // says which range it is. Instant, so a smooth-scrolling container is at the edge when it is read.
      const toward = edge === 'top' || edge === 'left' ? -1 : 1;
      const past = toward * 2 * (max + 1);
      container.scrollTo(horizontal ? { left: past, behavior: 'instant' } : { top: past, behavior: 'instant' });
      const now = horizontal ? container.scrollLeft : container.scrollTop;
      const goal = toward < 0 ? (now < -1 ? -max : 0) : now > 1 ? max : 0;
      return { atEdge: Math.abs(now - goal) <= 1 };
    },
    takesText() {
      const active = live();
      if (active.tagName === 'IFRAME' || active.tagName === 'WEBVIEW') return true;
      if (active instanceof HTMLElement && active.isContentEditable) return true;
      if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
      if (TYPEAHEAD_ROLES.has(active.getAttribute('role') ?? '')) return true;
      // A date or time input takes typed digits; a range or color picker takes none.
      if (active instanceof HTMLInputElement) return (TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active))) && !active.readOnly && !active.disabled;
      // Keys to the page itself, a select, a button, or a link (HTML or SVG) are lost or click. Any other element the app made
      // focusable (a canvas, a widget with a tabindex and key handlers of its own) opted into keys, as on the web.
      if (active === active.ownerDocument.body || active === active.ownerDocument.documentElement) return false;
      return !(active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
    async probeActionable(enabled, center, scroll = true) {
      const ready = ops.checkEnabled(enabled);
      if (!ready.ok) return { ok: false, reason: ready.reason };
      if (scroll && center) ops.scrollIntoView();
      else if (scroll) ops.scrollIntoViewIfNeeded(true);
      const { box, moving } = await ops.stableBox();
      if (box === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
      if (moving) return { ok: false, reason: 'it is still moving' };
      // Checked again once the box holds still: an app can disable or block the element as it scrolls in or settles.
      modalState = undefined;
      const settledState = ops.checkEnabled(enabled);
      if (!settledState.ok) return { ok: false, reason: settledState.reason };
      // Clip against the element's own document viewport so oversized or partially scrolled elements inside an iframe hit-test their visible area.
      const left = Math.max(0, box.x);
      const top = Math.max(0, box.y);
      const right = Math.min(innerWidth, box.x + box.width);
      const bottom = Math.min(innerHeight, box.y + box.height);
      if (right <= left || bottom <= top) return { ok: false, reason: 'it is outside the viewport' };
      const centre = { x: Math.round(left + (right - left) / 2), y: Math.round(top + (bottom - top) / 2) };
      const hit = ops.hitTest(centre.x, centre.y);
      if (!hit.ok) return { ok: false, reason: hit.reason, covered: true };
      return { ok: true, point: centre, ownBox: ops.box() };
    },
    fillValue(value) {
      const set = ops.setValue(value);
      if (set !== null) return { kind: 'set', result: set };
      if (!ops.selectContents()) return { kind: 'lostFocus' };
      return ops.insertText(value) ? { kind: 'inserted' } : { kind: 'type' };
    },
    checkState(want) {
      const now = ops.readChecked();
      if (now === null) return { kind: 'none' };
      if (now === want) return { kind: 'already' };
      if (!want && ops.isNativeRadio()) return { kind: 'radio' };
      return { kind: 'toggle' };
    },
    fileInputState(count) {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { kind: 'chooser' };
      if (isDisabled(element)) return { kind: 'notReady', reason: 'it is disabled' };
      if (isInert(element)) return { kind: 'notReady', reason: 'it is inert (a modal or the app blocks it)' };
      if (count > 1 && !element.multiple) return { kind: 'invalid', reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      return { kind: 'ready' };
    },
  };
  // TypeScript cannot tie `args` to the method `name` picks; `NodeOps` holds the two together for callers.
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/**
 * The focused element under a document or shadow root, through every open
 * shadow root and every closed one `closed` records (the preload's map, keyed
 * by host). Its answer is a handle, which only the protocol can hold, so it
 * is no `NodeOps` entry: those answer in JSON. Sent as source text:
 * self-contained.
 */
export function activeUnder(root: Node, closed?: WeakMap<Element, ShadowRoot>): Element | null {
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active !== null) {
    const inner = (active.shadowRoot ?? closed?.get(active) ?? null)?.activeElement ?? null;
    if (inner === null) break;
    active = inner;
  }
  return active;
}

/** Resolves after the next frame renders, or at once in a hidden window, which renders none. Sent as source text: self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

