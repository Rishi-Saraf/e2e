import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeUnder, nodeOp } from '../../src/in-page/node-ops.ts';

// The page functions run in a browser; these tests give them the few DOM classes and members each case reaches.

class FakeDocument {
  activeElement: FakeElement | null = null;
  /** The node whose contents each range the selection holds covers. */
  selected: unknown[] = [];
  createElement(tag: string): FakeElement {
    return tag === 'input' ? new FakeInput(this) : new FakeHTMLElement(tag, this);
  }
  createRange(): { contents: unknown; selectNodeContents(node: unknown): void } {
    return {
      contents: undefined,
      selectNodeContents(node: unknown) {
        this.contents = node;
      },
    };
  }
  getSelection(): { removeAllRanges(): void; addRange(range: { contents: unknown }): void } {
    return {
      removeAllRanges: () => {
        this.selected = [];
      },
      addRange: (range) => {
        this.selected.push(range.contents);
      },
    };
  }
}

class FakeShadowRoot {
  activeElement: FakeElement | null = null;
}

class FakeElement {
  parentElement: FakeElement | null = null;
  isConnected = true;
  shadowRoot: FakeShadowRoot | null = null;
  readonly attributes = new Map<string, string>();
  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  getRootNode(): FakeDocument {
    return this.ownerDocument;
  }
  dispatchEvent(): boolean {
    return true;
  }
}

class FakeHTMLElement extends FakeElement {
  isContentEditable = false;
  /** Whether `focus()` gives the element focus: a span takes none. */
  focusable = true;
  /** The app's focus handler. */
  onFocus: (() => void) | undefined;
  focus(): void {
    if (this.focusable) this.ownerDocument.activeElement = this;
    this.onFocus?.();
  }
}

class FakeInput extends FakeHTMLElement {
  type = 'text';
  value = '';
  checked = false;
  constructor(owner: FakeDocument) {
    super('INPUT', owner);
  }
}

class FakeOption {
  constructor(
    readonly label: string,
    readonly value = label,
  ) {}
  get text(): string {
    return this.label;
  }
  hasAttribute(): boolean {
    return false;
  }
  matches(): boolean {
    return false;
  }
}

class FakeSelect extends FakeHTMLElement {
  options: FakeOption[] = [];
  selectedIndex = -1;
  constructor(owner: FakeDocument) {
    super('SELECT', owner);
  }
}

/** An element with a box, its computed style, and a scroll range of `[min, min + max]` on each axis. */
class FakeBox extends FakeHTMLElement {
  computed = { position: 'static', overflowX: 'visible', overflowY: 'visible' };
  rect = { left: 0, top: 0, width: 0, height: 0 };
  clientLeft = 0;
  clientTop = 0;
  clientWidth = 0;
  clientHeight = 0;
  scrollWidth = 0;
  scrollHeight = 0;
  /** The lowest scroll offset: negative for content that overflows leftward or upward. */
  min = 0;
  /** Whether a plain assignment starts an animation, as `scroll-behavior: smooth` makes it, rather than moving now. */
  smooth = false;
  scrolledIntoView = false;
  /** Whether the element lays out a box, as `display: none` makes it not. */
  rendered = true;
  private left = 0;
  private top = 0;
  constructor(owner: FakeDocument) {
    super('DIV', owner);
  }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    const { left, top, width, height } = this.rect;
    return { left, top, right: left + width, bottom: top + height, width, height };
  }
  getClientRects(): { left: number; top: number; right: number; bottom: number; width: number; height: number }[] {
    return this.rendered ? [this.getBoundingClientRect()] : [];
  }
  get scrollLeft(): number {
    return this.left;
  }
  set scrollLeft(value: number) {
    if (!this.smooth) this.left = this.clamp(value, this.scrollWidth - this.clientWidth);
  }
  get scrollTop(): number {
    return this.top;
  }
  set scrollTop(value: number) {
    if (!this.smooth) this.top = this.clamp(value, this.scrollHeight - this.clientHeight);
  }
  scrollTo(options: { left?: number; top?: number; behavior?: string }): void {
    if (this.smooth && options.behavior !== 'instant') return;
    if (options.left !== undefined) this.left = this.clamp(options.left, this.scrollWidth - this.clientWidth);
    if (options.top !== undefined) this.top = this.clamp(options.top, this.scrollHeight - this.clientHeight);
  }
  scrollIntoView(): void {
    this.scrolledIntoView = true;
  }
  private clamp(value: number, max: number): number {
    return Math.min(this.min + max, Math.max(this.min, value));
  }
}

class FakeTextArea extends FakeHTMLElement {}
class FakeSVGElement extends FakeElement {}

/** A fake handed to the page function as the DOM node it stands for. */
function asNode(fake: FakeElement): Node {
  return fake as unknown as Node;
}

let doc: FakeDocument;

beforeEach(() => {
  doc = new FakeDocument();
  vi.stubGlobal('Document', FakeDocument);
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('HTMLInputElement', FakeInput);
  vi.stubGlobal('HTMLSelectElement', FakeSelect);
  vi.stubGlobal('HTMLTextAreaElement', FakeTextArea);
  vi.stubGlobal('SVGElement', FakeSVGElement);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('getComputedStyle', (element: FakeElement) => (element instanceof FakeBox ? element.computed : { position: 'static', overflowX: 'visible', overflowY: 'visible' }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nodeOp', () => {
  it('reads aria-checked on the first token of a role list, in any case', () => {
    const toggle = new FakeHTMLElement('DIV', doc);
    toggle.attributes.set('role', ' Switch checkbox');
    toggle.attributes.set('aria-checked', 'TRUE');
    expect(nodeOp(asNode(toggle), 'readChecked', [])).toBe(true);
  });

  it('selects the option there after a focus handler reordered them', () => {
    const select = new FakeSelect(doc);
    select.options = [new FakeOption('A'), new FakeOption('B')];
    select.onFocus = () => {
      select.options = [new FakeOption('B'), new FakeOption('A')];
    };
    expect(nodeOp(asNode(select), 'selectOption', [{ label: 'B' }])).toEqual({ ok: true });
    expect(select.selectedIndex).toBe(0);
  });

  it('selects nothing in a select its focus handler replaced', () => {
    const select = new FakeSelect(doc);
    select.options = [new FakeOption('A')];
    select.onFocus = () => {
      select.isConnected = false;
    };
    expect(() => nodeOp(asNode(select), 'selectOption', [{ label: 'A' }])).toThrow(/detached/);
    expect(select.selectedIndex).toBe(-1);
  });

  it('sets no value on an input its focus handler replaced', () => {
    const input = new FakeInput(doc);
    input.type = 'date';
    input.onFocus = () => {
      input.isConnected = false;
    };
    expect(() => nodeOp(asNode(input), 'setValue', ['2024-01-02'])).toThrow(/detached/);
    expect(input.value).toBe('');
  });

  it('focuses the editing host for an element inside it, and selects the element there', () => {
    const host = new FakeHTMLElement('DIV', doc);
    host.isContentEditable = true;
    const span = new FakeHTMLElement('SPAN', doc);
    span.isContentEditable = true;
    span.focusable = false;
    span.parentElement = host;
    doc.selected = [host];
    expect(nodeOp(asNode(span), 'selectContents', [])).toBe(true);
    expect(doc.activeElement).toBe(host);
    expect(doc.selected).toEqual([span]);
  });
});

describe('scrolling', () => {
  /** A container 200 pixels wide over 1000 of content that scrolls sideways. */
  function sideways(): FakeBox {
    const scroller = new FakeBox(doc);
    scroller.computed = { ...scroller.computed, overflowX: 'auto', overflowY: 'hidden' };
    Object.assign(scroller, { clientWidth: 200, scrollWidth: 1000, clientHeight: 100, scrollHeight: 100 });
    return scroller;
  }

  it('reaches both edges of content that overflows leftward', () => {
    const scroller = sideways();
    // Right-to-left content: the scroll offset runs from -800 at the left edge to 0 at the right.
    scroller.min = -800;
    expect(nodeOp(asNode(scroller), 'scrollToEdge', ['left'])).toEqual({ atEdge: true });
    expect(scroller.scrollLeft).toBe(-800);
    expect(nodeOp(asNode(scroller), 'scrollToEdge', ['right'])).toEqual({ atEdge: true });
    expect(scroller.scrollLeft).toBe(0);
  });

  it('reaches the edge of a smooth-scrolling container before reading it', () => {
    const scroller = sideways();
    scroller.smooth = true;
    expect(nodeOp(asNode(scroller), 'scrollToEdge', ['right'])).toEqual({ atEdge: true });
    expect(scroller.scrollLeft).toBe(800);
  });

  it('scrolls a box into view that the window holds but its scrolling container hides', () => {
    const scroller = new FakeBox(doc);
    scroller.computed = { ...scroller.computed, overflowX: 'hidden', overflowY: 'auto' };
    Object.assign(scroller, { rect: { left: 0, top: 0, width: 400, height: 200 }, clientWidth: 400, clientHeight: 200 });
    const row = new FakeBox(doc);
    row.parentElement = scroller;
    row.rect = { left: 0, top: 300, width: 100, height: 20 };
    nodeOp(asNode(row), 'scrollIntoViewIfNeeded', []);
    expect(row.scrolledIntoView).toBe(true);
  });

  it('leaves a box in place that shows whole', () => {
    const scroller = new FakeBox(doc);
    scroller.computed = { ...scroller.computed, overflowX: 'hidden', overflowY: 'auto' };
    Object.assign(scroller, { rect: { left: 0, top: 0, width: 400, height: 200 }, clientWidth: 400, clientHeight: 200 });
    const row = new FakeBox(doc);
    row.parentElement = scroller;
    row.rect = { left: 0, top: 50, width: 100, height: 20 };
    nodeOp(asNode(row), 'scrollIntoViewIfNeeded', []);
    expect(row.scrolledIntoView).toBe(false);
  });

  it('scrolls an element of no size into view, which counts as laid out', () => {
    const empty = new FakeBox(doc);
    empty.rect = { left: 0, top: 2020, width: 1280, height: 0 };
    expect(nodeOp(asNode(empty), 'scrollIntoViewIfNeeded', [])).toBe(true);
    expect(empty.scrolledIntoView).toBe(true);
  });

  it('scrolls nothing for an element that lays out no box', () => {
    const hidden = new FakeBox(doc);
    hidden.rendered = false;
    hidden.rect = { left: 0, top: 2020, width: 0, height: 0 };
    expect(nodeOp(asNode(hidden), 'scrollIntoViewIfNeeded', [])).toBe(false);
    expect(hidden.scrolledIntoView).toBe(false);
  });

  it("scrolls a hidden checkbox's label into view for a pointer action", () => {
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.rect = { left: 100, top: 2050, width: 40, height: 20 };
    checkbox.labels = [label];
    expect(nodeOp(asNode(checkbox), 'scrollIntoViewIfNeeded', [true])).toBe(true);
    expect(label.scrolledIntoView).toBe(true);
  });

  it("leaves a hidden checkbox's label in place when it is fully in view", () => {
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.rect = { left: 100, top: 50, width: 40, height: 20 };
    checkbox.labels = [label];
    expect(nodeOp(asNode(checkbox), 'scrollIntoViewIfNeeded', [true])).toBe(true);
    expect(label.scrolledIntoView).toBe(false);
  });

  it("scrolls a hidden checkbox's label into view when a scrollable container clips it", () => {
    const panel = new FakeBox(doc);
    panel.computed = { ...panel.computed, overflowX: 'hidden', overflowY: 'auto' };
    Object.assign(panel, { rect: { left: 0, top: 0, width: 400, height: 200 }, clientWidth: 400, clientHeight: 200 });
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.parentElement = panel;
    label.rect = { left: 0, top: 300, width: 40, height: 20 };
    checkbox.labels = [label];
    expect(nodeOp(asNode(checkbox), 'scrollIntoViewIfNeeded', [true])).toBe(true);
    expect(label.scrolledIntoView).toBe(true);
  });
});

/** A checkbox of no size that its labels draw, as a styled checkbox's hidden input is. */
class FakeCheckbox extends FakeInput {
  override type = 'checkbox';
  labels: FakeBox[] = [];
  /** No size until a test lays one out. */
  rect = { left: 0, top: 0, width: 0, height: 0 };
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    const { left, top, width, height } = this.rect;
    return { left, top, right: left + width, bottom: top + height, width, height };
  }
  getClientRects(): { left: number; top: number; right: number; bottom: number; width: number; height: number }[] {
    return this.rect.width > 0 && this.rect.height > 0 ? [this.getBoundingClientRect()] : [];
  }
}

/** A label with a box, shown unless a test hides it. */
class FakeLabel extends FakeBox {
  visible = true;
  checkVisibility(): boolean {
    return this.visible;
  }
}

/** A link over two lines: its first line holds still while the second grows, which only the bounding rect shows. */
class FakeWrappedLink extends FakeBox {
  line = { x: 0, y: 0, width: 100, height: 20 };

  override getClientRects(): { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number }[] {
    const { x, y, width, height } = this.line;
    return [{ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height }];
  }
}

describe('stableBox', () => {
  /** Renders each frame soon after it is asked for, running `between` first, as the page changes from one frame to the next. */
  function frames(between: () => void = () => undefined): { requested: () => number } {
    let requested = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      requested += 1;
      return setTimeout(() => {
        between();
        callback();
      }, 0);
    });
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    return { requested: () => requested };
  }

  it('answers moving when the box is elsewhere in the next frame', async () => {
    const box = new FakeBox(doc);
    box.rect = { left: 0, top: 0, width: 100, height: 20 };
    frames(() => {
      box.rect = { ...box.rect, left: box.rect.left + 10 };
    });
    await expect(nodeOp(asNode(box), 'stableBox', [])).resolves.toMatchObject({ moving: true });
  });

  it('answers moving when the box changes only in the second frame', async () => {
    const box = new FakeBox(doc);
    box.rect = { left: 0, top: 0, width: 100, height: 20 };
    let frame = 0;
    frames(() => {
      frame += 1;
      if (frame === 2) box.rect = { ...box.rect, top: box.rect.top + 10 };
    });
    await expect(nodeOp(asNode(box), 'stableBox', [])).resolves.toMatchObject({ moving: true });
  });

  it('answers still when the box is the same in both frames', async () => {
    const box = new FakeBox(doc);
    box.rect = { left: 0, top: 0, width: 100, height: 20 };
    frames();
    await expect(nodeOp(asNode(box), 'stableBox', [])).resolves.toMatchObject({ moving: false });
  });

  it('answers moving when only the second line of a wrapped link changes', async () => {
    const link = new FakeWrappedLink(doc);
    link.rect = { left: 0, top: 0, width: 100, height: 40 };
    frames(() => {
      link.rect = { ...link.rect, width: link.rect.width + 0.5 };
    });
    await expect(nodeOp(asNode(link), 'stableBox', [])).resolves.toMatchObject({ moving: true });
  });

  it('answers moving when the first line of a wrapped link moves inside a bounding rect that holds still', async () => {
    const link = new FakeWrappedLink(doc);
    link.rect = { left: 0, top: 0, width: 100, height: 40 };
    frames(() => {
      link.line = { ...link.line, x: link.line.x + 10, width: link.line.width - 10 };
    });
    await expect(nodeOp(asNode(link), 'stableBox', [])).resolves.toMatchObject({ moving: true });
  });

  it('reads at once in a hidden document, which renders no frame', async () => {
    Object.assign(doc, { visibilityState: 'hidden' });
    const box = new FakeBox(doc);
    box.rect = { left: 0, top: 0, width: 100, height: 20 };
    const { requested } = frames();
    await expect(nodeOp(asNode(box), 'stableBox', [])).resolves.toMatchObject({ moving: false });
    expect(requested()).toBe(0);
  });

  it('answers after 100 ms per missing frame', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('requestAnimationFrame', () => 1);
      vi.stubGlobal('cancelAnimationFrame', () => undefined);
      const box = new FakeBox(doc);
      box.rect = { left: 0, top: 0, width: 100, height: 20 };
      let answered = false;
      const read = nodeOp(asNode(box), 'stableBox', []).then((answer) => {
        answered = true;
        return answer;
      });
      await vi.advanceTimersByTimeAsync(199);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(read).resolves.toMatchObject({ moving: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("aims at the center of a zero-size checkbox's label without scrolling", async () => {
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.rect = { left: 100, top: 50, width: 40, height: 20 };
    checkbox.labels = [label];
    frames();
    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({ box: { x: 119.5, y: 59.5, width: 1, height: 1 }, moving: false });
    expect(label.scrolledIntoView).toBe(false);
  });

  it('answers moving when the label widens around a fixed center', async () => {
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.rect = { left: 100, top: 50, width: 40, height: 20 };
    checkbox.labels = [label];
    frames(() => {
      label.rect = { ...label.rect, left: label.rect.left - 5, width: label.rect.width + 10 };
    });
    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toMatchObject({ moving: true });
  });

  it("answers no box when the checkbox's label disappears by the second frame", async () => {
    const checkbox = new FakeCheckbox(doc);
    const label = new FakeLabel(doc);
    label.rect = { left: 100, top: 50, width: 40, height: 20 };
    checkbox.labels = [label];
    let frame = 0;
    frames(() => {
      frame += 1;
      if (frame === 2) label.visible = false;
    });
    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({ box: null, moving: false });
  });

  it('answers no box without a frame when an element has no box or label', async () => {
    const hidden = new FakeBox(doc);
    hidden.rendered = false;
    const { requested } = frames();
    await expect(nodeOp(asNode(hidden), 'stableBox', [])).resolves.toEqual({ box: null, moving: false });
    expect(requested()).toBe(0);
  });
});

describe('activeUnder', () => {
  it('follows focus into a closed shadow root the preload recorded', () => {
    const host = new FakeHTMLElement('X-FIELD', doc);
    const inner = new FakeInput(doc);
    const root = new FakeShadowRoot();
    root.activeElement = inner;
    doc.activeElement = host;
    const closed = new WeakMap<FakeElement, FakeShadowRoot>([[host, root]]);
    expect(activeUnder(doc as unknown as Node, closed as unknown as WeakMap<Element, ShadowRoot>)).toBe(inner);
  });
});
