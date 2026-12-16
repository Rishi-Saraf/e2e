/**
 * Self-contained page-side node operations for the CDP chromiumEngine.
 * Serialized with `.toString()` into isolated/main worlds, so every exported
 * function has zero runtime imports and references nothing outside its body.
 */

/** Result of a readiness check on a DOM node. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Option descriptor for `<select>` selection. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Operations executed on a resolved DOM node inside its frame's isolated world. */
export interface NodeOps {
  checkConnected(): Readiness;
  checkEnabled(enabled: boolean): Readiness;
  hitTest(x: number, y: number): Readiness;
  scrollIntoView(): void;
  scrollIntoViewIfNeeded(label?: boolean): boolean;
  labelPoint(): { readonly x: number; readonly y: number } | null;
  focus(): 'held' | 'moved' | 'none';
  blur(): void;
  checkEditable(): Readiness;
  setValue(value: string): Readiness | null;
  selectContents(): 'selected' | 'empty' | 'moved';
  followLabel(): Element | null;
  checkControlEnabled(): Readiness;
  readChecked(): boolean | null;
  readCheckedAsLeft(): boolean | null;
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  checkFileInput(): Readiness;
  takesFiles(count: number): Readiness;
  takesDirectory(): boolean;
  clearFiles(inDocument: boolean): void;
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[], inDocument: boolean): void;
  isNativeRadio(): boolean;
  isFileInput(): boolean;
  takesText(): boolean;
  viewportIntersection(): Promise<{ readonly intersects: boolean; readonly ratio: number } | 'detached' | 'unsupported'>;
  box(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  stableBox(): Promise<{ readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly moving: boolean }>;
  scrollToEdge(edge: 'top' | 'bottom' | 'left' | 'right'): { readonly atEdge: boolean; readonly moved: boolean };
}

/** Executes one named operation from `NodeOps` on `node`. Self-contained for `toString()`. */
export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const owner = node instanceof Element ? node : node.parentElement;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  const TYPEAHEAD_ROLES = new Set([
    'listbox', 'option', 'tree', 'treeitem', 'menu', 'menubar', 'menuitem',
    'combobox', 'grid', 'gridcell', 'radiogroup', 'tablist', 'tab',
  ]);
  const TYPED_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]';

  const live = (): Element => {
    if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  const labelled = (): Element => {
    const element = live();
    if (element.matches(FOLLOW_LABEL_STOPS) || (element instanceof HTMLElement && element.isContentEditable)) return element;
    return element.closest('label')?.control ?? element;
  };
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) {
      while (host.parentElement?.isContentEditable === true) host = host.parentElement;
    }
    return host;
  };
  const stillThere = (element: Element): void => {
    if (!element.isConnected) throw new Error('Node is detached: it is no longer in the document');
  };
  const fileInput = (inDocument: boolean): HTMLInputElement => {
    if (inDocument) live();
    if (owner instanceof HTMLInputElement && owner.type === 'file') return owner;
    throw new Error(
      `the input no longer takes files: it is ${owner instanceof HTMLInputElement ? `a ${owner.type} input` : owner === null ? 'no element' : `a <${owner.tagName.toLowerCase()}>`}`,
    );
  };
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (target.getAttribute('type') ?? '').toLowerCase());
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = at.assignedSlot ?? at.parentElement ?? (at.getRootNode() as ShadowRoot).host ?? null) {
      if (at.matches(selector)) return at;
    }
    return null;
  };
  const isDisabled = (target: Element): boolean => {
    const control = target.closest('button, input, select, textarea, option, optgroup');
    if (control?.matches(':disabled') === true) return true;
    return above(target, '[aria-disabled]')?.getAttribute('aria-disabled')?.toLowerCase() === 'true';
  };
  const isInert = (target: Element): boolean => {
    for (let at: Element | null = target; at !== null; ) {
      if (at.hasAttribute('inert')) return true;
      if (at.matches('dialog:modal')) return false;
      const root = at.getRootNode();
      at = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = target.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly index: number } | Readiness => {
    const options = [...select.options];
    const byLabel = options.findIndex((option) => option.label === wanted.label);
    let index: number;
    if (wanted.index !== undefined) index = wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    else if (wanted.value !== undefined) index = options.findIndex((option) => option.value === wanted.value);
    else index = byLabel >= 0 ? byLabel : options.findIndex((option) => !option.hasAttribute('label') && option.text.trim() === wanted.label);
    const option = options[index];
    if (option === undefined) {
      const byValue =
        wanted.label !== undefined && options.some((each) => each.value === wanted.label)
          ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }`
          : '';
      return {
        ok: false,
        reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(each.label)).join(', ')}${byValue}`,
      };
    }
    if (option.matches(':disabled')) return { ok: false, reason: `option ${JSON.stringify(option.label)} is disabled` };
    return { index };
  };
  const fire = (target: Element): void => {
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const rectBox = (target: Element): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    for (const rect of target.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }
    const r = target.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
  };
  const standInLabel = (target: Element): HTMLLabelElement | null => {
    if (!(target instanceof HTMLInputElement) || (target.type !== 'checkbox' && target.type !== 'radio')) return null;
    const own = target.getBoundingClientRect();
    if (own.width > 0 && own.height > 0) return null;
    for (const label of target.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return label;
    }
    return null;
  };
  const nativeRaf = (): ((cb: FrameRequestCallback) => number) => {
    const pw = Reflect.get(globalThis, '__pwClock') as { builtins?: { requestAnimationFrame?: typeof requestAnimationFrame } } | undefined;
    return pw?.builtins?.requestAnimationFrame ?? requestAnimationFrame;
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
      const element = live();
      const root = element.getRootNode();
      const hit = (root instanceof ShadowRoot ? root : document).elementFromPoint(x, y);
      if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
      for (
        let at: Node | null = hit;
        at !== null;
        at = at instanceof Element && at.assignedSlot !== null ? at.assignedSlot : (at.parentNode ?? (at instanceof ShadowRoot ? at.host : null))
      ) {
        if (at === element) return { ok: true };
      }
      const label = hit.closest('label');
      if (label !== null && label.control === element && !label.contains(hit.closest(INTERACTIVE))) return { ok: true };
      return { ok: false, reason: `another element (${hit.tagName.toLowerCase()}${hit.id === '' ? '' : `#${hit.id}`}) would receive the click` };
    },
    labelPoint() {
      const element = live();
      if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return null;
      const own = element.getBoundingClientRect();
      if (own.width > 0 && own.height > 0) return null;
      for (const label of element.labels ?? []) {
        if (!label.checkVisibility({ visibilityProperty: true })) continue;
        label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const box = label.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
      }
      return null;
    },
    scrollIntoView() {
      const element = live();
      const target = standInLabel(element) ?? element;
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    },
    scrollIntoViewIfNeeded(label = false) {
      const element = live();
      const target = label ? (standInLabel(element) ?? element) : element;
      const rects = target.getClientRects();
      if (rects.length === 0) return false;
      const rect = target.getBoundingClientRect();
      const inView = rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
      if (!inView) target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return true;
    },
    focus() {
      const target = live();
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      target.addEventListener('focus', onFocus, { once: true });
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus();
      target.removeEventListener('focus', onFocus);
      if (holdsFocus(target)) return 'held';
      const root = target.getRootNode();
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      const view = target.ownerDocument.defaultView;
      if (view === null) return;
      if (target instanceof view.HTMLElement) view.HTMLElement.prototype.blur.call(target);
      else if (target instanceof view.SVGElement) view.SVGElement.prototype.blur.call(target);
      else if (typeof view.MathMLElement === 'function' && target instanceof view.MathMLElement) view.MathMLElement.prototype.blur.call(target);
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field =
        element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type)))
          ? element
          : undefined;
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'it is not a text field' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      const readOnly = (at: Element): boolean => at.getAttribute('aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) {
        return { ok: false, reason: 'it is read-only' };
      }
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      const refused: Readiness = { ok: false, reason: `the ${type} input does not take ${JSON.stringify(value)}` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return refused;
      if (!SET_VALUE_TYPES.has(type)) return null;
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        if (probe.value !== set) return refused;
      }
      element.focus();
      stillThere(element);
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      stillThere(target);
      if (!holdsFocus(host)) return 'moved';
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return 'selected';
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (target.textContent === '' && target.firstElementChild === null) return 'empty';
      return selection?.isCollapsed === false ? 'selected' : 'empty';
    },
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(live()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      if (!CHECKED_ROLES.has(target.getAttribute('role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = target.getAttribute('aria-checked')?.toLowerCase();
      return aria === 'true' ? true : aria === 'false' || aria === 'mixed' ? false : null;
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },
    checkSelect(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'it is not a <select>' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      const found = findOption(element, wanted);
      return 'index' in found ? { ok: true } : found;
    },
    selectOption(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'it is not a <select>' };
      element.focus();
      live();
      const found = findOption(element, wanted);
      if (!('index' in found)) return found;
      element.selectedIndex = found.index;
      fire(element);
      return { ok: true };
    },
    checkFileInput() {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { ok: false, reason: 'it is not a file input' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      return { ok: true };
    },
    takesFiles(count) {
      const input = live();
      if (count > 1 && input instanceof HTMLInputElement && !input.multiple) {
        return { ok: false, reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      }
      return { ok: true };
    },
    takesDirectory() {
      return owner instanceof HTMLInputElement && owner.webkitdirectory;
    },
    clearFiles(inDocument) {
      const input = fileInput(inDocument);
      if (input.files === null || input.files.length === 0) return;
      input.value = '';
      fire(input);
    },
    setFiles(files, inDocument) {
      const input = fileInput(inDocument);
      const transfer = new DataTransfer();
      for (const file of files) {
        transfer.items.add(new File([Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))], file.name, { type: file.mimeType }));
      }
      input.files = transfer.files;
      fire(input);
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
    isFileInput() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'file';
    },
    viewportIntersection() {
      const element = owner;
      if (element?.isConnected !== true) return Promise.resolve('detached');
      if (element.getClientRects().length === 0) return Promise.resolve({ intersects: false, ratio: 0 });
      const view = element.ownerDocument.defaultView;
      if (view === null || typeof view.IntersectionObserver !== 'function') return Promise.resolve('unsupported');
      return new Promise((resolve) => {
        const observer = new view.IntersectionObserver((entries) => {
          observer.disconnect();
          if (!element.isConnected) {
            resolve('detached');
            return;
          }
          const entry = entries.at(-1);
          const box = entry?.boundingClientRect;
          if (entry === undefined || box === undefined || box.width <= 0 || box.height <= 0) {
            resolve({ intersects: false, ratio: 0 });
            return;
          }
          const ratio = Math.min(1, Math.max(0, entry.intersectionRatio));
          resolve({ intersects: ratio > 0, ratio });
        });
        observer.observe(element);
        nativeRaf()(() => {});
      });
    },
    takesText() {
      const active = live();
      if (active.tagName === 'IFRAME' || active.tagName === 'FRAME' || active.tagName === 'WEBVIEW') return false;
      if (active instanceof HTMLElement && active.isContentEditable) return true;
      if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
      if (TYPEAHEAD_ROLES.has(active.getAttribute('role') ?? '')) return true;
      if (active instanceof HTMLInputElement) return (TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active))) && !active.readOnly && !active.disabled;
      if (active === active.ownerDocument.body || active === active.ownerDocument.documentElement) return false;
      return !(active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
    box() {
      return rectBox(live());
    },
    stableBox() {
      const element = live();
      const measure = () => {
        const target = standInLabel(element) ?? element;
        const r = target.getBoundingClientRect();
        const b = rectBox(element) ?? (target !== element ? rectBox(target) : null);
        return { r, b };
      };
      const first = measure();
      return new Promise((resolve) => {
        const raf = nativeRaf();
        raf(() => {
          if (!element.isConnected) {
            resolve({ box: null, moving: true });
            return;
          }
          const second = measure();
          const moved =
            Math.abs(first.r.left - second.r.left) > 0.5 ||
            Math.abs(first.r.top - second.r.top) > 0.5 ||
            Math.abs(first.r.width - second.r.width) > 0.5 ||
            Math.abs(first.r.height - second.r.height) > 0.5;
          resolve({ box: second.b, moving: moved });
        });
      });
    },
    scrollToEdge(edge) {
      const element = live();
      const vertical = edge === 'top' || edge === 'bottom';
      const canScroll = (el: Element): boolean => {
        const style = getComputedStyle(el);
        const overflow = vertical ? style.overflowY : style.overflowX;
        const scrollableStyle = el === document.scrollingElement || overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
        if (!scrollableStyle) return false;
        return vertical ? el.scrollHeight > el.clientHeight + 1 : el.scrollWidth > el.clientWidth + 1;
      };
      let container: Element | null = element;
      while (container !== null && !canScroll(container)) {
        const root = container.getRootNode();
        container = container.assignedSlot ?? container.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      if (container === null) container = document.scrollingElement ?? document.documentElement;
      const before = vertical ? container.scrollTop : container.scrollLeft;
      const maxScroll = vertical ? Math.max(0, container.scrollHeight - container.clientHeight) : Math.max(0, container.scrollWidth - container.clientWidth);
      const target = edge === 'top' || edge === 'left' ? 0 : maxScroll;
      container.scrollTo({ ...(vertical ? { top: target } : { left: target }), behavior: 'instant' });
      const after = vertical ? container.scrollTop : container.scrollLeft;
      const atEdge = Math.abs(after - target) <= 1;
      return { atEdge, moved: Math.abs(after - before) > 0.5 };
    },
  };
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/** Finds the focused element under a document or shadow root through open shadow roots. Self-contained. */
export function activeUnder(root: Node): Element | null {
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active?.shadowRoot?.activeElement != null) active = active.shadowRoot.activeElement;
  return active;
}

/** Queries CSS or XPath selectors across the document and all open and recorded closed shadow roots. Self-contained. */
export function queryAll(selector: string): Element[] {
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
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
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    found.push(...root.querySelectorAll(css));
    const all = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i]!;
      const shadow = el.shadowRoot ?? closed?.get(el) ?? null;
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return found;
}

/** Resolves after one animation frame (or immediately when hidden). Self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  const pw = Reflect.get(globalThis, '__pwClock') as { builtins?: { requestAnimationFrame?: typeof requestAnimationFrame; setTimeout?: typeof setTimeout } } | undefined;
  const raf = pw?.builtins?.requestAnimationFrame ?? requestAnimationFrame;
  const st = pw?.builtins?.setTimeout ?? setTimeout;
  return new Promise((resolve) => raf(() => st(resolve, 0)));
}

/** Returns the document's CSS viewport dimensions. Self-contained. */
export function viewportSize(): { readonly width: number; readonly height: number } {
  return { width: innerWidth, height: innerHeight };
}

/** Returns `window.devicePixelRatio`. Self-contained. */
export function pixelRatio(): number {
  return devicePixelRatio;
}

/** Hides the text caret using an adopted stylesheet without mutating inline styles. Self-contained. */
export function hideCaretInPage(): () => void {
  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(':focus, :focus [contenteditable] { caret-color: transparent !important; }');
  const roots = new Set<Document | ShadowRoot>();
  const watched = new Set<EventTarget>();
  const watch = (target: EventTarget): void => {
    if (watched.has(target)) return;
    watched.add(target);
    target.addEventListener('focusin', follow, true);
  };
  const follow = (): void => {
    let root: Document | ShadowRoot = document;
    let active = root.activeElement;
    while (active !== null) {
      const shadow = active.shadowRoot ?? closed?.get(active);
      if (shadow) watch(shadow);
      if (!shadow?.activeElement) break;
      root = shadow;
      active = shadow.activeElement;
    }
    const editable =
      active !== null &&
      (active.localName === 'input' || active.localName === 'textarea' || (active as Partial<HTMLElement>).isContentEditable === true);
    if (!editable || roots.has(root)) return;
    roots.add(root);
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  };
  watch(globalThis);
  follow();
  return () => {
    for (const target of watched) target.removeEventListener('focusin', follow, true);
    for (const root of roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet);
  };
}
