/**
 * The engine's page-side work on one node, run in its isolated world with
 * the node as its first argument. `devtools.ts` sends `nodeOp` as source text
 * (`toString()`), so it stays one self-contained function: no imports beyond
 * types, nothing referenced outside its body.
 */

/** A page-side check's answer: ok, or why the node cannot take the action yet. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** The option `selectOption` names: by label (the default), value, or position. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Every operation `nodeOp` runs, by name. A text node acts through its element. */
export interface NodeOps {
  /** In the document. */
  checkConnected(): Readiness;
  /** In the document, visible, and enabled when `enabled` asks. */
  checkEnabled(enabled: boolean): Readiness;
  /** Whether a click at the viewport point lands on the element, a node inside it, or a label for it. */
  hitTest(x: number, y: number): Readiness;
  scrollIntoView(): void;
  /**
   * For a checkbox or radio with no box that a label of its own draws: the
   * viewport point at that label's centre, scrolled into view, which a click
   * reaches the control through. Null for any other node.
   */
  labelPoint(): { readonly x: number; readonly y: number } | null;
  /** Focuses the element: `held` when it holds focus after, `moved` when the app sent focus elsewhere, `none` when it cannot take focus and focus stayed where it was, `closed` when the app closed the window as it took focus. */
  focus(): 'held' | 'moved' | 'none' | 'closed';
  blur(): void;
  /** A text field or editing host that is enabled and not read-only. */
  checkEditable(): Readiness;
  /**
   * Sets the value of an input that takes no typed text, with its input and
   * change events; null when the value is to be typed instead.
   */
  setValue(value: string): Readiness | null;
  /**
   * Focuses the element and selects its whole content: `selected`, or
   * `empty` when an element in an editing host has no content and the
   * selection is a caret (a key that deletes would take what follows it),
   * or `moved` when the app moved focus away.
   */
  selectContents(): 'selected' | 'empty' | 'moved';
  /**
   * The label's control when a field action needs to switch elements.
   * Null keeps the node's own backend id without another protocol call.
   */
  followLabel(): Element | null;
  /** Not disabled, whether or not it shows: the control a label names can be hidden while the label draws it. */
  checkControlEnabled(): Readiness;
  /** A checkbox's or radio's checked state, or `aria-checked` on a role that has one; null when it has none (a toggle button's `aria-pressed` is not a checked state, as on the web). */
  readChecked(): boolean | null;
  /** A native checkbox's or radio's checked state, read whether or not it is still in the document; null for any other node. */
  readCheckedAsLeft(): boolean | null;
  /**
   * Calls the `binding` this world has with `id` once the native box's
   * checked state becomes `want` on its change event (which a click the app
   * cancels never fires) after a trusted click that landed before the window
   * started to close. It reports once, unless `ms` passes or the stop it
   * keeps under `id` in the map at `Symbol.for(watches)` runs first. A
   * control that is no native checkbox or radio holds no listener and never
   * reports. True when the watch was set up.
   */
  watchChecked(binding: string, watches: string, id: string, want: boolean, ms: number): boolean;
  /** A `<select>` that is enabled and holds the option, enabled. */
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  /** An enabled file input. */
  checkFileInput(): Readiness;
  /** Whether the file input takes `count` files: more than one needs `multiple`. */
  takesFiles(count: number): Readiness;
  /** Whether the file input takes a directory, the files under it, as one with `webkitdirectory` does; whether or not it is still in the document, as a chooser's input need not be. */
  takesDirectory(): boolean;
  /** Empties a file input, with its input and change events; `inDocument` fails it as detached once the document dropped it. */
  clearFiles(inDocument: boolean): void;
  /** Sets a file input's files, made here from their bytes, with its input and change events; `inDocument` as for `clearFiles`. */
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[], inDocument: boolean): void;
  /** A native radio: one a click never clears. A custom one clears if its app says so. */
  isNativeRadio(): boolean;
  /** Whether the node is a file input, which takes files itself. */
  isFileInput(): boolean;
  /** Whether the node, the focused element, takes typed text, typed keys as a widget's typeahead, or keys the app handles itself. */
  takesText(): boolean;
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
  /**
   * What a field action on a node inside a label acts on itself, not
   * retargeted to the label's control: Playwright's follow-label list, which
   * differs from `INTERACTIVE` on purpose (a contenteditable is checked by
   * `isContentEditable`, which covers its descendants too).
   */
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]';
  /** The node's element. A node the document dropped fails as one: the harness locates it again, where a reason would only wait out the deadline. */
  const live = (): Element => {
    if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  /**
   * The element a field action works on: the node, or, for a node inside a
   * label that is no control itself (the label's own text), the label's
   * control, as Playwright's follow-label retargeting does for web(). Read
   * once, by `followLabel`: the checks and the writes after it take the
   * control's own node, so a label that comes to name another control in
   * between cannot send the write past the checks.
   */
  const labelled = (): Element => {
    const element = live();
    if (element.matches(FOLLOW_LABEL_STOPS) || (element instanceof HTMLElement && element.isContentEditable)) return element;
    return element.closest('label')?.control ?? element;
  };
  /** The editing host an element in a contenteditable sits in, which takes focus for it: the element itself otherwise. */
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) while (host.parentElement?.isContentEditable === true) host = host.parentElement;
    return host;
  };
  /** Fails as `live` does for an element a handler took out of the document while the action ran. */
  const stillThere = (element: Element): void => {
    if (!element.isConnected) throw new Error('Node is detached: it is no longer in the document');
  };
  /**
   * The file input to give files to, read again right before they are given:
   * the click that opened a file chooser can run a handler that makes the
   * input a text one, which would take no files and still fire its events.
   * An input the test named must still be in the document, as for any other
   * action. A chooser's input need not be (`inDocument` false): the app can
   * make one and click it without placing it, as DOM.setFileInputFiles allows.
   */
  const fileInput = (inDocument: boolean): HTMLInputElement => {
    if (inDocument) live();
    if (owner instanceof HTMLInputElement && owner.type === 'file') return owner;
    if (owner === null) throw new Error('the input no longer takes files: it is no element');
    const description = owner instanceof HTMLInputElement ? `a ${owner.type} input` : `a <${owner.tagName.toLowerCase()}>`;
    throw new Error(`the input no longer takes files: it is ${description}`);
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
  /**
   * Whether an `inert` element holds the element in the tree as rendered:
   * through the slot it is assigned to and the shadow host of each root it
   * sits in. An open modal dialog is in the top layer, out of reach of an
   * `inert` above it, though not of its own. What a modal dialog makes inert
   * has no attribute to show it, and only Chromium orders the top layer:
   * `waitReady` asks it.
   */
  const isInert = (target: Element): boolean => {
    for (let at: Element | null = target; at !== null; ) {
      if (at.hasAttribute('inert')) return true;
      if (at.matches('dialog:modal')) return false;
      const root = at.getRootNode();
      at = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  /** Whether the element holds focus within its own document or shadow root. */
  const holdsFocus = (target: Element): boolean => {
    const root = target.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  /** Prefer an explicit index or value. A label match wins over a trimmed text match. */
  const optionIndex = (options: readonly HTMLOptionElement[], wanted: WantedOption): number => {
    if (wanted.index !== undefined) return wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    if (wanted.value !== undefined) return options.findIndex((option) => option.value === wanted.value);
    const byLabel = options.findIndex((option) => option.label === wanted.label);
    if (byLabel >= 0) return byLabel;
    return options.findIndex((option) => !option.hasAttribute('label') && option.text.trim() === wanted.label);
  };

  /**
   * The index of the option `wanted` names, or a reason it cannot be chosen. A
   * label matches an option's label, which is its text unless it has a label
   * attribute: then its text never matches, as on the web.
   */
  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly index: number } | Readiness => {
    const options = [...select.options];
    const index = optionIndex(options, wanted);
    const option = options[index];
    if (option === undefined) {
      const byValue = wanted.label !== undefined && options.some((each) => each.value === wanted.label) ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }` : '';
      return { ok: false, reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(each.label)).join(', ')}${byValue}` };
    }
    // :disabled covers an option a disabled group holds.
    if (option.matches(':disabled')) return { ok: false, reason: `option ${JSON.stringify(option.label)} is disabled` };
    return { index };
  };
  const fire = (target: Element): void => {
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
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
      // Walk up from the hit through slots, parents, and shadow hosts: Node.contains stops at a slot and a shadow root.
      let at: Node | null = hit;
      while (at !== null) {
        if (at === element) return { ok: true };
        if (at instanceof Element && at.assignedSlot !== null) at = at.assignedSlot;
        else at = at.parentNode ?? (at instanceof ShadowRoot ? at.host : null);
      }
      // A click inside the label of the element reaches it, unless it presses another control the label holds. Only
      // the control the label activates: a link in the same label, covered, is not what the click would press.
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
      live().scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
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
      if (window.closed) return 'closed';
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
      if (target instanceof HTMLElement || target instanceof SVGElement) target.blur();
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'it is not a text field' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      // An editing host says so itself: it has no readOnly of its own. An element inside one is as read-only as its host.
      const readOnly = (at: Element): boolean => at.getAttribute('aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) return { ok: false, reason: 'it is read-only' };
      // A value can be set on a field no user reaches; typing into one would fail on its own.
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
      // As Playwright's fill: the value trimmed, a color in the lower case the input keeps, a range clamped by the input.
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        // Tried on a detached input of the same type first: the field would sanitize a malformed value to "" and lose what it held.
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        if (probe.value !== set) return refused;
      }
      element.focus();
      // A focus handler that rendered a new input leaves this one detached, and no value is set: the action fails as
      // selectOption's does for a replaced select.
      stillThere(element);
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      // An element inside an editing host takes no focus of its own: the host does, and the target's contents are selected in it.
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      // A focus handler that replaced the element, or its whole host, leaves nothing of it to select: the focus already
      // reached the app, so the action fails as detached, not as focus lost. A host still there that handed focus on is
      // focus lost.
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
      // A range around only a comment or an empty text node is not collapsed, but the caret it leaves is, and a Delete
      // there would take the text after it: an element with no text and no child element has nothing to select.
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
      // A role list names the role first and a fallback after it; ARIA's values are read in any case.
      if (!CHECKED_ROLES.has(target.getAttribute('role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = target.getAttribute('aria-checked')?.toLowerCase();
      // A mixed checkbox is not checked: check() clicks it.
      if (aria === 'true') return true;
      return aria === 'false' || aria === 'mixed' ? false : null;
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },
    watchChecked(binding, watches, id, want, ms) {
      const target = live();
      if (!(target instanceof HTMLInputElement) || (target.type !== 'checkbox' && target.type !== 'radio')) return false;
      const report: unknown = Reflect.get(globalThis, binding);
      if (typeof report !== 'function') throw new Error(`this world has no ${binding} binding to report through`);
      const registry = Symbol.for(watches);
      const stops: Map<string, () => void> = Reflect.get(globalThis, registry) ?? new Map();
      Reflect.set(globalThis, registry, stops);
      // A change in the document bubbles on to its window, the last stop. One in a shadow root stops at that root: the
      // event is not composed.
      const root = target.getRootNode();
      const last = root instanceof Document ? (root.defaultView ?? root) : root;
      // A window already closing as the click landed closed first, as on a box that closes it on mousedown: the click
      // still lands, since the window closes only after it. A click from script, as a label handler's that cancels the
      // engine's click, says nothing of the engine's click: every change waits for a trusted click on an open window.
      let landedOpen = false;
      const clicked = (event: Event): void => {
        landedOpen = event.isTrusted && !window.closed;
      };
      // The change event fires after the click's own handlers and the input event, which can close the window as they
      // take the change. It is read as it bubbles to its last stop, after the app's own change handlers, which can
      // take the change back and close the window in one go. Only the browser's own change of the box counts: one a
      // click handler dispatches itself reads the box before a click it then cancels is rolled back. An app that
      // stops it on the way leaves no report, so a box whose window then closes is not taken as checked.
      // A change handler can dispatch a change of its own on another control, as a "select all" box does on the boxes
      // it sets, which bubbles past this listener before the box's own change does: the listener stays until the box's
      // own change reports.
      const changed = (event: Event): void => {
        if (!landedOpen || !event.isTrusted || event.target !== target || target.checked !== want) return;
        report(id);
        stop();
      };
      // The DOM copies a target's listener list at the start of each phase on it, so a bubble listener added as the
      // change arrives runs after every listener added before then, such as one a click handler adds to undo the box
      // and close the window. It is removed first: adding a listener already there keeps its place, which a change
      // that a second click sets off inside the first would leave ahead of a listener that click's handler adds. One a
      // change handler adds during this same event still runs after it.
      const arriving = (event: Event): void => {
        if (!event.isTrusted || event.target !== target) return;
        last.removeEventListener('change', changed);
        last.addEventListener('change', changed);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = (): void => {
        clearTimeout(timer);
        stops.delete(id);
        target.removeEventListener('click', clicked, true);
        last.removeEventListener('change', arriving, true);
        last.removeEventListener('change', changed);
      };
      target.addEventListener('click', clicked, true);
      last.addEventListener('change', arriving, true);
      stops.set(id, stop);
      timer = setTimeout(stop, Math.min(Math.max(1, ms), 2 ** 31 - 1));
      return true;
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
      // Focused first: a focus handler can reorder the options, and the option is the one there after it. One that replaced
      // the select leaves this one detached, and nothing is selected: the focus already went out, so the action fails as
      // ACTION_MAY_HAVE_COMMITTED, which the harness does not retry.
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
      if (count > 1 && input instanceof HTMLInputElement && !input.multiple) return { ok: false, reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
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
      for (const file of files) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))], file.name, { type: file.mimeType }));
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
  };
  // TypeScript cannot tie `args` to the method `name` picks; `NodeOps` holds the two together for callers.
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/**
 * The focused element under a document or shadow root, through every open
 * shadow root; it stops at a closed root's host. Its answer is a handle, which
 * only the protocol can hold, so it is no `NodeOps` entry: those answer in
 * JSON. Sent as source text: self-contained.
 */
export function activeUnder(root: Node): Element | null {
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active?.shadowRoot?.activeElement != null) active = active.shadowRoot.activeElement;
  return active;
}

/**
 * The elements a CSS selector matches in the document and in each shadow
 * root, open or recorded by the reader's script as closed, in no order across
 * roots: the caller orders them by the tree it read. It never enters a frame.
 * Sent as source text: self-contained.
 */
export function queryAll(selector: string): Element[] {
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    found.push(...root.querySelectorAll(selector));
    for (const element of root.querySelectorAll('*')) {
      const shadow = element.shadowRoot ?? closed?.get(element) ?? null;
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return found;
}

/** Resolves after the next frame renders, or at once when the document reports hidden, since it renders none then. Sent as source text: self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

/** The window's inner size in CSS pixels. Sent as source text: self-contained. */
export function viewportSize(): { readonly width: number; readonly height: number } {
  return { width: innerWidth, height: innerHeight };
}

/** How many device pixels one CSS pixel covers. */
export function pixelRatio(): number {
  return devicePixelRatio;
}
