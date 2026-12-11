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
  assignedSlot: FakeElement | null = null;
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
  /** Whether the element matches a selector: none here is in the top layer. */
  matches(_selector: string): boolean {
    return false;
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

/** The computed style of an untransformed block that clips nothing. */
const PLAIN_STYLE = {
  position: 'static',
  display: 'block',
  overflowX: 'visible',
  overflowY: 'visible',
  overflowClipMargin: '0px',
  transform: 'none',
  translate: 'none',
  rotate: 'none',
  scale: 'none',
  perspective: 'none',
  filter: 'none',
  backdropFilter: 'none',
  contain: 'none',
  willChange: 'auto',
  contentVisibility: 'visible',
};

/** An element with a box, its computed style, and a scroll range of `[min, min + max]` on each axis. */
class FakeBox extends FakeHTMLElement {
  computed = PLAIN_STYLE;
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
  /** The laid-out width, which an untransformed box draws at. */
  get offsetWidth(): number {
    return this.rect.width;
  }
  /** The laid-out height, which an untransformed box draws at. */
  get offsetHeight(): number {
    return this.rect.height;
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
class FakeLabelElement extends FakeBox {
  control: FakeElement | null = null;
  matches(): boolean {
    return false;
  }
}
class FakeSlotElement extends FakeBox {
  assigned: FakeElement[] = [];
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  assignedElements(): FakeElement[] {
    return this.assigned;
  }
}
class FakeSVGSVGElement extends FakeSVGElement {}
class FakeSVGForeignObjectElement extends FakeSVGElement {}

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
  vi.stubGlobal('HTMLLabelElement', FakeLabelElement);
  vi.stubGlobal('HTMLSlotElement', FakeSlotElement);
  vi.stubGlobal('SVGElement', FakeSVGElement);
  vi.stubGlobal('SVGSVGElement', FakeSVGSVGElement);
  vi.stubGlobal('SVGForeignObjectElement', FakeSVGForeignObjectElement);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('getComputedStyle', (element: FakeElement) => (element instanceof FakeBox ? element.computed : PLAIN_STYLE));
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

  /** A row in a 400 by 200 container that clips it, whose bottom edge is `bottom`. */
  function rowEndingAt(bottom: number): FakeBox {
    const clipper = new FakeBox(doc);
    clipper.computed = { ...clipper.computed, overflowX: 'hidden', overflowY: 'hidden' };
    Object.assign(clipper, { rect: { left: 0, top: 0, width: 400, height: 200 }, clientWidth: 400, clientHeight: 200 });
    const row = new FakeBox(doc);
    row.parentElement = clipper;
    row.rect = { left: 0, top: bottom - 20, width: 100, height: 20 };
    return row;
  }

  it('counts a box whole that a clip edge cuts only by a step of a 32-bit float, as Firefox reads SVG', () => {
    // 2 ** -16 is one step of a 32-bit float at 200.
    expect(nodeOp(asNode(rowEndingAt(200 + 2 ** -16)), 'viewportIntersection', [])).toEqual({ intersects: true, ratio: 1 });
  });

  it('counts a box a transform draws thinner than a 128th of a pixel whole when all of it shows', () => {
    const row = rowEndingAt(100);
    row.rect = { ...row.rect, width: 0.005 };
    expect(nodeOp(asNode(row), 'viewportIntersection', [])).toEqual({ intersects: true, ratio: 1 });
  });

  it('counts a box just past a clip edge as outside when the edges meet but for a step of a 32-bit float', () => {
    // 2 ** -16 is one step of a 32-bit float at 200.
    const row = rowEndingAt(220 - 2 ** -16);
    expect(nodeOp(asNode(row), 'viewportIntersection', [])).toEqual({ intersects: false, ratio: 0 });
  });

  it('counts a box cut by one layout unit as not whole', () => {
    const { ratio } = nodeOp(asNode(rowEndingAt(200 + 1 / 64)), 'viewportIntersection', []);
    expect(ratio).toBeLessThan(1);
    expect(ratio).toBeCloseTo(1 - 1 / 64 / 20, 6);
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

describe('probeActionable', () => {
  class FakeActionable extends FakeBox {
    disabled = false;
    onScroll: (() => void) | undefined;
    constructor(owner: FakeDocument) {
      super(owner);
      Object.assign(this.computed, { display: 'block', visibility: 'visible' });
    }
    closest(selector: string): FakeActionable | null {
      return selector.includes('button') ? this : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    matches(selector: string): boolean {
      return selector === ':disabled' ? this.disabled : false;
    }
    contains(other: unknown): boolean {
      return other === this;
    }
    checkVisibility(): boolean {
      return true;
    }
    override getClientRects(): { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number }[] {
      const rect = this.getBoundingClientRect();
      return this.rendered ? [{ x: rect.left, y: rect.top, ...rect }] : [];
    }
    override scrollIntoView(): void {
      super.scrollIntoView();
      this.onScroll?.();
    }
  }

  function stubFrames(): void {
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  }

  it('does not scroll a disabled element', async () => {
    stubFrames();
    const button = new FakeActionable(doc);
    button.disabled = true;
    button.rect = { left: 100, top: 2000, width: 40, height: 20 };
    await expect(nodeOp(asNode(button), 'probeActionable', [true, false])).resolves.toEqual({ ok: false, reason: 'it is disabled' });
    expect(button.scrolledIntoView).toBe(false);
  });

  it('re-checks enabled state after scroll and stability settle', async () => {
    stubFrames();
    const button = new FakeActionable(doc);
    button.rect = { left: 100, top: 2000, width: 40, height: 20 };
    button.onScroll = () => {
      button.rect = { left: 100, top: 200, width: 40, height: 20 };
      button.disabled = true;
    };
    await expect(nodeOp(asNode(button), 'probeActionable', [true, false])).resolves.toEqual({ ok: false, reason: 'it is disabled' });
    expect(button.scrolledIntoView).toBe(true);
  });

  it('clips an oversized element box to the document viewport before hit-testing', async () => {
    stubFrames();
    vi.stubGlobal('innerWidth', 200);
    vi.stubGlobal('innerHeight', 100);
    const button = new FakeActionable(doc);
    button.rect = { left: 0, top: 0, width: 200, height: 420 };
    const hitPoints: [number, number][] = [];
    Object.assign(doc, {
      elementFromPoint: (x: number, y: number) => {
        hitPoints.push([x, y]);
        return button;
      },
    });
    await expect(nodeOp(asNode(button), 'probeActionable', [true, false])).resolves.toEqual({
      ok: true,
      point: { x: 100, y: 50 },
      ownBox: { x: 0, y: 0, width: 200, height: 420 },
    });
    expect(hitPoints).toEqual([[100, 50]]);
  });

  it('returns ownBox: null when a zero-size checkbox is drawn only by its label', async () => {
    stubFrames();
    const checkbox = new FakeCheckbox(doc);
    Object.assign(checkbox, {
      closest: () => null,
      hasAttribute: () => false,
      matches: (selector: string) => selector.includes('input'),
      contains: () => false,
      checkVisibility: () => true,
    });
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    label.rect = { left: 100, top: 50, width: 40, height: 20 };
    Object.assign(label, {
      assignedSlot: null,
      parentNode: null,
      checkVisibility: () => true,
      closest: (selector: string) => (selector === 'label' ? label : null),
      contains: () => false,
    });
    checkbox.labels = [label];
    vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));
    Object.assign(doc, { elementFromPoint: () => label });
    await expect(nodeOp(asNode(checkbox), 'probeActionable', [true, false])).resolves.toEqual({
      ok: true,
      point: { x: 120, y: 60 },
      ownBox: null,
    });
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

describe('Shadow DOM hitTest', () => {
  class FakeHitElement extends FakeHTMLElement {
    id = '';
    parentNode: FakeElement | FakeShadowRoot | null = null;
    root: FakeDocument | FakeShadowRoot;
    constructor(tag: string, owner: FakeDocument, root: FakeDocument | FakeShadowRoot = owner) {
      super(tag, owner);
      this.root = root;
    }
    override getRootNode(): FakeDocument {
      return this.root as unknown as FakeDocument;
    }
    matches(): boolean {
      return false;
    }
    closest(): null {
      return null;
    }
  }

  it('reports a light-DOM overlay covering a shadow host even when shadowRoot.elementFromPoint returns the shadow element', () => {
    const host = new FakeHitElement('DIV', doc);
    const shadow = new FakeShadowRoot();
    Object.assign(shadow, { host, elementFromPoint: () => button });
    host.shadowRoot = shadow;
    const button = new FakeHitElement('BUTTON', doc, shadow);
    button.parentNode = shadow;
    const overlay = new FakeHitElement('DIV', doc);
    overlay.id = 'shield';
    Object.assign(doc, { elementFromPoint: () => overlay });

    expect(nodeOp(asNode(button), 'hitTest', [10, 10])).toEqual({
      ok: false,
      reason: 'another element (div#shield) would receive the click',
    });

    Object.assign(doc, { elementFromPoint: () => host });
    expect(nodeOp(asNode(button), 'hitTest', [10, 10])).toEqual({ ok: true });
  });

  it('follows closed shadow slots in hitTest when a slotted element sits over a shadow button', () => {
    const host = new FakeHitElement('X-BUTTON', doc);
    const shadow = new FakeShadowRoot();
    const button = new FakeHitElement('BUTTON', doc, shadow);
    const slot = new FakeSlotElement(doc);
    slot.parentElement = button;
    Object.assign(shadow, { host, slotAssignment: 'named', querySelectorAll: () => [slot], elementFromPoint: () => null });
    const labelSpan = new FakeHitElement('SPAN', doc);
    labelSpan.parentElement = host;
    Object.assign(doc, { elementFromPoint: () => labelSpan });

    const key = Symbol.for('e2e.closedShadowRoots');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    (globalThis as Record<symbol, unknown>)[key] = new WeakMap([[host, shadow]]);
    try {
      expect(nodeOp(asNode(button), 'hitTest', [10, 10])).toEqual({ ok: true });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });

  it('activates a control through its label when a shadow-root icon is at the click point, but rejects interactive shadow descendants', () => {
    const checkbox = new FakeInput(doc);
    checkbox.type = 'checkbox';
    Object.assign(checkbox, { matches: (selector: string) => selector.includes('input') });
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    const iconHost = new FakeHitElement('X-ICON', doc);
    iconHost.parentElement = label;
    const iconShadow = new FakeShadowRoot();
    const svgPath = new FakeHitElement('PATH', doc, iconShadow);
    Object.assign(iconShadow, { host: iconHost, elementFromPoint: () => svgPath });
    iconHost.shadowRoot = iconShadow;
    Object.assign(doc, { elementFromPoint: () => iconHost });

    expect(nodeOp(asNode(checkbox), 'hitTest', [10, 10])).toEqual({ ok: true });

    const shadowLink = new FakeHitElement('A', doc, iconShadow);
    Object.assign(shadowLink, { matches: (selector: string) => selector.split(',').includes('a') });
    Object.assign(iconShadow, { elementFromPoint: () => shadowLink });
    expect(nodeOp(asNode(checkbox), 'hitTest', [10, 10])).toMatchObject({ ok: false });
  });
});

describe('slotted Shadow DOM intersection and scrolling', () => {
  it('clips viewportIntersection and resolves scrollToEdge through assignedSlot into a shadow scroller', () => {
    const host = new FakeBox(doc);
    host.rect = { left: 0, top: 0, width: 300, height: 100 };
    const scroller = new FakeBox(doc);
    scroller.rect = { left: 0, top: 0, width: 300, height: 100 };
    scroller.clientWidth = 300;
    scroller.clientHeight = 100;
    scroller.scrollWidth = 300;
    scroller.scrollHeight = 500;
    scroller.computed = { ...PLAIN_STYLE, overflowY: 'auto' };
    const slot = new FakeBox(doc);
    slot.rect = { left: 0, top: 0, width: 300, height: 100 };
    slot.parentElement = scroller;
    const slottedItem = new FakeBox(doc);
    slottedItem.rect = { left: 10, top: 250, width: 100, height: 30 };
    slottedItem.parentElement = host;
    Object.assign(slottedItem, { assignedSlot: slot });

    expect(nodeOp(asNode(slottedItem), 'viewportIntersection', [])).toEqual({ intersects: false, ratio: 0 });
    expect(nodeOp(asNode(slottedItem), 'scrollToEdge', ['bottom'])).toEqual({ atEdge: true });
    expect(scroller.scrollTop).toBe(400);
  });

  it('ignores non-HTMLSlotElement <svg><slot/></svg> nodes in closed shadow roots and skips clipping for display: contents slots', () => {
    const host = new FakeBox(doc);
    host.rect = { left: 0, top: 0, width: 300, height: 100 };
    const scroller = new FakeBox(doc);
    scroller.rect = { left: 0, top: 0, width: 300, height: 100 };
    scroller.clientWidth = 300;
    scroller.clientHeight = 100;
    scroller.scrollWidth = 300;
    scroller.scrollHeight = 500;
    scroller.computed = { ...PLAIN_STYLE, overflowY: 'auto' };
    const svgSlot = new FakeSVGElement('slot', doc);
    const realSlot = new FakeSlotElement(doc);
    realSlot.rect = { left: 0, top: 0, width: 0, height: 0 };
    realSlot.computed = { ...PLAIN_STYLE, overflowX: 'hidden', overflowY: 'hidden', display: 'contents' };
    realSlot.parentElement = scroller;
    const slottedItem = new FakeBox(doc);
    slottedItem.rect = { left: 10, top: 10, width: 100, height: 30 };
    slottedItem.parentElement = host;
    realSlot.assigned = [slottedItem];

    const shadow = new FakeShadowRoot();
    Object.assign(shadow, { host, slotAssignment: 'manual', querySelectorAll: () => [svgSlot, realSlot] });
    const key = Symbol.for('e2e.closedShadowRoots');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    (globalThis as Record<symbol, unknown>)[key] = new WeakMap([[host, shadow]]);
    try {
      expect(nodeOp(asNode(slottedItem), 'viewportIntersection', [])).toEqual({ intersects: true, ratio: 1 });

      // A `display: contents; position: fixed` slot generates no box, so it must not stop clipping at the outer scroller.
      realSlot.computed = { ...PLAIN_STYLE, position: 'fixed', overflowX: 'hidden', overflowY: 'hidden', display: 'contents' };
      slottedItem.rect = { left: 10, top: 250, width: 100, height: 30 };
      expect(nodeOp(asNode(slottedItem), 'viewportIntersection', [])).toEqual({ intersects: false, ratio: 0 });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });
});

describe('modal dialog inertness', () => {
  class FakeModalElement extends FakeHTMLElement {
    modal = false;
    visible = true;
    get localName(): string {
      return this.tagName.toLowerCase();
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    matches(selector: string): boolean {
      return selector === 'dialog:modal' && this.modal;
    }
    closest(): null {
      return null;
    }
    checkVisibility(): boolean {
      return this.visible;
    }
  }

  it('marks background controls inert behind an open modal dialog while keeping controls inside it live', () => {
    const dialog = new FakeModalElement('DIALOG', doc);
    dialog.modal = true;
    const inside = new FakeModalElement('BUTTON', doc);
    inside.parentElement = dialog;
    const outside = new FakeModalElement('BUTTON', doc);
    Object.assign(doc, { querySelectorAll: () => [dialog, inside, outside] });
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));

    expect(nodeOp(asNode(inside), 'checkEnabled', [true])).toEqual({ ok: true });
    expect(nodeOp(asNode(outside), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
  });

  it('marks a lower stacked modal inert using modalDialogOrder when a newer modal is on top', () => {
    const first = new FakeModalElement('DIALOG', doc);
    first.modal = true;
    const second = new FakeModalElement('DIALOG', doc);
    second.modal = true;
    const inFirst = new FakeModalElement('BUTTON', doc);
    inFirst.parentElement = first;
    const inSecond = new FakeModalElement('BUTTON', doc);
    inSecond.parentElement = second;
    Object.assign(doc, { querySelectorAll: () => [first, second, inFirst, inSecond] });
    const order = new WeakMap<Element, number>([
      [first as unknown as Element, 1],
      [second as unknown as Element, 2],
    ]);
    const key = Symbol.for('e2e.modalDialogOrder');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    (globalThis as Record<symbol, unknown>)[key] = order;
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));
    try {
      expect(nodeOp(asNode(inSecond), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(inFirst), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });

  it('prefers modalDialogOrder over activeElement when an inner nested dialog opened before its enclosing modal', () => {
    const outer = new FakeModalElement('DIALOG', doc);
    outer.modal = true;
    const inner = new FakeModalElement('DIALOG', doc);
    inner.modal = true;
    inner.parentElement = outer;
    const innerButton = new FakeModalElement('BUTTON', doc);
    innerButton.parentElement = inner;
    const outerSibling = new FakeModalElement('BUTTON', doc);
    outerSibling.parentElement = outer;
    doc.activeElement = innerButton;
    Object.assign(doc, { querySelectorAll: () => [outer, inner, innerButton, outerSibling] });
    const key = Symbol.for('e2e.modalDialogOrder');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    (globalThis as Record<symbol, unknown>)[key] = new WeakMap<Element, number>([
      [inner as unknown as Element, 1],
      [outer as unknown as Element, 2],
    ]);
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));
    try {
      expect(nodeOp(asNode(outerSibling), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(innerButton), 'checkEnabled', [true])).toEqual({ ok: true });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });

  it('resolves closed shadow root slots inside a modal dialog for both isInert and topModalIn', () => {
    const host = new FakeModalElement('X-MODAL', doc);
    const shadow = new FakeShadowRoot();
    const dialog = new FakeModalElement('DIALOG', doc);
    dialog.modal = true;
    dialog.getRootNode = () => shadow as unknown as FakeDocument;
    const slot = new FakeSlotElement(doc);
    slot.parentElement = dialog;
    const slottedSelect = new FakeModalElement('SELECT', doc);
    slottedSelect.parentElement = host;
    const otherDialog = new FakeModalElement('DIALOG', doc);
    otherDialog.modal = true;
    const inOther = new FakeModalElement('BUTTON', doc);
    inOther.parentElement = otherDialog;
    const backgroundButton = new FakeModalElement('BUTTON', doc);
    // Focus sits inside the slotted control while a second modal is open, with no modalOrder or hit-test result,
    // so topModalIn must walk through the closed shadow root slot to identify `dialog` as topmost.
    doc.activeElement = slottedSelect;
    Object.assign(shadow, { host, slotAssignment: 'named', querySelectorAll: (selector: string) => (selector === 'slot' ? [slot] : [dialog, slot]) });
    Object.assign(doc, { querySelectorAll: () => [host, slottedSelect, otherDialog, inOther, backgroundButton], elementFromPoint: () => null });

    const key = Symbol.for('e2e.closedShadowRoots');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    (globalThis as Record<symbol, unknown>)[key] = new WeakMap([[host, shadow]]);
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));
    try {
      expect(nodeOp(asNode(slottedSelect), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(inOther), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
      expect(nodeOp(asNode(backgroundButton), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });

  it('resolves full-viewport nested show-modal dialogs after blur and conservatively blocks ambiguous unresolvable modals', () => {
    const first = new FakeModalElement('DIALOG', doc);
    first.modal = true;
    const second = new FakeModalElement('DIALOG', doc);
    second.modal = true;
    const inFirst = new FakeModalElement('BUTTON', doc);
    inFirst.parentElement = first;
    const inSecond = new FakeModalElement('BUTTON', doc);
    inSecond.parentElement = second;
    const outside = new FakeModalElement('BUTTON', doc);
    doc.activeElement = null;
    Object.assign(doc, {
      querySelectorAll: () => [first, second, inFirst, inSecond, outside],
      elementFromPoint: () => second,
    });
    const key = Symbol.for('e2e.modalDialogOrder');
    const prev = (globalThis as Record<symbol, unknown>)[key];
    // Even if `first` has a higher stale order than `second`, unambiguous top-layer hit testing picks `second`.
    (globalThis as Record<symbol, unknown>)[key] = new WeakMap<Element, number>([
      [first as unknown as Element, 5],
      [second as unknown as Element, 2],
    ]);
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', position: 'static', overflowX: 'visible', overflowY: 'visible' }));
    try {
      expect(nodeOp(asNode(inSecond), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(inFirst), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });

      // Full-viewport nested unrecorded `show-modal` dialog covering `(0, 0)` after blur: every hit lands inside `inner`,
      // so `inner` resolves as topmost and `outer`'s controls are inert.
      const outer = new FakeModalElement('DIALOG', doc);
      outer.modal = true;
      Object.assign(outer, { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) });
      const inner = new FakeModalElement('DIALOG', doc);
      inner.modal = true;
      inner.parentElement = outer;
      Object.assign(inner, { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) });
      const innerSelect = new FakeModalElement('SELECT', doc);
      innerSelect.parentElement = inner;
      const outerSelect = new FakeModalElement('SELECT', doc);
      outerSelect.parentElement = outer;
      doc.activeElement = null;
      (globalThis as Record<symbol, unknown>)[key] = new WeakMap<Element, number>([[outer as unknown as Element, 1]]);
      Object.assign(doc, {
        querySelectorAll: () => [outer, inner, innerSelect, outerSelect, outside],
        elementFromPoint: () => inner,
      });
      expect(nodeOp(asNode(innerSelect), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(outerSelect), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
      expect(nodeOp(asNode(outside), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });

      // When both nested modals have a complete recorded `modalOrder` and `outer` opened last (e.g. with a
      // pointer-transparent backdrop so every hit lands inside the full-viewport `inner`), complete `modalOrder`
      // must beat the nested-hit fallback so live controls in `outer` stay actionable.
      (globalThis as Record<symbol, unknown>)[key] = new WeakMap<Element, number>([
        [inner as unknown as Element, 1],
        [outer as unknown as Element, 2],
      ]);
      expect(nodeOp(asNode(outerSelect), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(innerSelect), 'checkEnabled', [true])).toEqual({ ok: true });
      expect(nodeOp(asNode(outside), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });

      // Restore partial `modalOrder` to test unambiguous outer hit and fully ambiguous fallback.
      (globalThis as Record<symbol, unknown>)[key] = new WeakMap<Element, number>([[outer as unknown as Element, 1]]);

      // When `outer` is topmost over `inner`, `(0, 0)` hits `outer` alone, keeping `outerSelect` live.
      Object.assign(doc, { elementFromPoint: () => outer });
      expect(nodeOp(asNode(outerSelect), 'checkEnabled', [true])).toEqual({ ok: true });

      // When no signal can determine which modal is topmost, conservatively block mutations on lower/ambiguous modals.
      Object.assign(doc, { elementFromPoint: () => null });
      expect(nodeOp(asNode(outerSelect), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
      expect(nodeOp(asNode(outside), 'checkEnabled', [true])).toEqual({ ok: false, reason: 'it is inert (a modal or the app blocks it)' });
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = prev;
    }
  });
});

describe('sr-only checkbox label fallback', () => {
  it('aims at the associated label for a 1x1 clipped sr-only checkbox whose own point does not hit the input or label', async () => {
    const checkbox = new FakeInput(doc);
    checkbox.type = 'checkbox';
    Object.assign(checkbox, { matches: (selector: string) => selector.includes('input') });
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    label.rect = { left: 120, top: 60, width: 80, height: 24 };
    Object.assign(label, { checkVisibility: () => true });
    const unrelated = new FakeHTMLElement('DIV', doc);
    Object.assign(unrelated, { matches: () => false });
    Object.assign(checkbox, {
      labels: [label],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
      getClientRects: () => [{ x: 0, y: 0, width: 1, height: 1 }],
    });
    Object.assign(doc, {
      visibilityState: 'hidden',
      elementFromPoint: (x: number, y: number) => (x >= 120 && x < 200 && y >= 60 && y < 84 ? label : unrelated),
    });
    vi.stubGlobal('getComputedStyle', (element: FakeElement) =>
      element === checkbox
        ? { position: 'absolute', overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden', clip: 'rect(0px, 0px, 0px, 0px)', clipPath: 'none', pointerEvents: 'auto' }
        : { position: 'static', overflowX: 'visible', overflowY: 'visible' },
    );

    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({
      box: { x: 159.5, y: 71.5, width: 1, height: 1 },
      moving: false,
    });
  });

  it('keeps a clipped checkbox own box when its own center already hits the wrapping label', async () => {
    const checkbox = new FakeInput(doc);
    checkbox.type = 'checkbox';
    Object.assign(checkbox, { matches: (selector: string) => selector.includes('input') });
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    label.rect = { left: 10, top: 10, width: 200, height: 24 };
    Object.assign(label, { checkVisibility: () => true });
    const link = new FakeHTMLElement('A', doc);
    link.parentElement = label;
    Object.assign(link, { matches: (selector: string) => selector.split(',').includes('a') });
    Object.assign(checkbox, {
      labels: [label],
      getBoundingClientRect: () => ({ left: 12, top: 12, right: 13, bottom: 13, width: 1, height: 1 }),
      getClientRects: () => [{ x: 12, y: 12, width: 1, height: 1 }],
    });
    Object.assign(doc, {
      visibilityState: 'hidden',
      // Own point (13, 13) hits the label, while label center (110, 22) hits a link inside the label.
      elementFromPoint: (x: number) => (x > 80 ? link : label),
    });
    vi.stubGlobal('getComputedStyle', (element: FakeElement) =>
      element === checkbox
        ? { position: 'absolute', overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden', clip: 'rect(0px, 0px, 0px, 0px)', clipPath: 'none', pointerEvents: 'auto' }
        : { position: 'static', overflowX: 'visible', overflowY: 'visible' },
    );

    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({
      box: { x: 12, y: 12, width: 1, height: 1 },
      moving: false,
    });
  });

  it('avoids a shadow-hosted link at the label center and picks a verified non-interactive point on the label', async () => {
    const checkbox = new FakeInput(doc);
    checkbox.type = 'checkbox';
    Object.assign(checkbox, { matches: (selector: string) => selector.includes('input') });
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    label.rect = { left: 100, top: 40, width: 200, height: 24 };
    Object.assign(label, { checkVisibility: () => true });
    const linkHost = new FakeHTMLElement('X-LINK', doc);
    linkHost.parentElement = label;
    Object.assign(linkHost, { matches: () => false });
    const linkShadow = new FakeShadowRoot();
    const shadowAnchor = new FakeHTMLElement('A', doc);
    shadowAnchor.getRootNode = () => linkShadow as unknown as FakeDocument;
    Object.assign(shadowAnchor, { matches: (selector: string) => selector.split(',').includes('a') });
    Object.assign(linkShadow, { host: linkHost, elementFromPoint: () => shadowAnchor });
    linkHost.shadowRoot = linkShadow;
    const unrelated = new FakeHTMLElement('DIV', doc);
    Object.assign(unrelated, { matches: () => false });
    Object.assign(checkbox, {
      labels: [label],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
      getClientRects: () => [{ x: 0, y: 0, width: 1, height: 1 }],
    });
    Object.assign(doc, {
      visibilityState: 'hidden',
      // Center (200, 52) hits the shadow-hosted link; left quarter (150, 52) hits the label text.
      elementFromPoint: (x: number, y: number) => {
        if (y < 40 || y >= 64 || x < 100 || x >= 300) return unrelated;
        return x >= 170 && x <= 230 ? linkHost : label;
      },
    });
    vi.stubGlobal('getComputedStyle', (element: FakeElement) =>
      element === checkbox
        ? { position: 'absolute', overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden', clip: 'rect(0px, 0px, 0px, 0px)', clipPath: 'none', pointerEvents: 'auto' }
        : { position: 'static', overflowX: 'visible', overflowY: 'visible' },
    );

    // Center is rejected because of the shadow-hosted <a>, so stableBox picks the verified quarter point (150, 52).
    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({
      box: { x: 149.5, y: 51.5, width: 1, height: 1 },
      moving: false,
    });
    expect(nodeOp(asNode(checkbox), 'hitTest', [200, 52])).toMatchObject({ ok: false });
    expect(nodeOp(asNode(checkbox), 'hitTest', [150, 52])).toEqual({ ok: true });
  });

  it('does not redirect a full-size checkbox with pointer-events: none to its label', async () => {
    const checkbox = new FakeInput(doc);
    checkbox.type = 'checkbox';
    const label = new FakeLabelElement(doc);
    label.control = checkbox;
    label.rect = { left: 120, top: 60, width: 80, height: 24 };
    Object.assign(label, { checkVisibility: () => true });
    Object.assign(checkbox, {
      labels: [label],
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }),
      getClientRects: () => [{ x: 10, y: 10, width: 20, height: 20 }],
    });
    Object.assign(doc, { visibilityState: 'hidden' });
    vi.stubGlobal('getComputedStyle', (element: FakeElement) =>
      element === checkbox
        ? { position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', clip: 'auto', clipPath: 'none', pointerEvents: 'none' }
        : { position: 'static', overflowX: 'visible', overflowY: 'visible' },
    );

    await expect(nodeOp(asNode(checkbox), 'stableBox', [])).resolves.toEqual({
      box: { x: 10, y: 10, width: 20, height: 20 },
      moving: false,
    });
  });

  it('hit-tests targets nested deeper than 32 shadow roots without truncating traversal', () => {
    let outermost: FakeHTMLElement | undefined;
    let parentShadow: FakeShadowRoot | undefined;
    for (let depth = 0; depth < 35; depth += 1) {
      const host = new FakeHTMLElement('X-WRAP', doc);
      if (parentShadow !== undefined) {
        const hostShadow = parentShadow;
        host.getRootNode = () => hostShadow as unknown as FakeDocument;
        Object.assign(hostShadow, { elementFromPoint: () => host });
      } else {
        outermost = host;
      }
      const shadow = new FakeShadowRoot();
      Object.assign(shadow, { host });
      host.shadowRoot = shadow;
      parentShadow = shadow;
    }
    const deepButton = new FakeHTMLElement('BUTTON', doc);
    deepButton.getRootNode = () => parentShadow as unknown as FakeDocument;
    Object.assign(deepButton, { matches: () => false, closest: () => deepButton });
    Object.assign(parentShadow!, { elementFromPoint: () => deepButton });
    Object.assign(doc, { elementFromPoint: () => outermost });

    expect(nodeOp(asNode(deepButton), 'hitTest', [10, 10])).toEqual({ ok: true });
  });
});

describe('range input validation', () => {
  it('rejects non-numeric, empty, and non-HTML floating-point values on range inputs without mutating the element', () => {
    const range = new FakeInput(doc);
    range.type = 'range';
    range.value = '25';
    for (const invalid of ['not-a-range', '', 'Infinity', '+25', '0x10', '5.', '1e500']) {
      expect(nodeOp(asNode(range), 'setValue', [invalid])).toMatchObject({ ok: false });
    }
    expect(range.value).toBe('25');

    expect(nodeOp(asNode(range), 'setValue', [' 75 '])).toEqual({ ok: true });
    expect(range.value).toBe('75');
    expect(nodeOp(asNode(range), 'setValue', ['.5'])).toEqual({ ok: true });
    expect(range.value).toBe('.5');
    expect(nodeOp(asNode(range), 'setValue', ['-1.5e2'])).toEqual({ ok: true });
    expect(range.value).toBe('-1.5e2');
  });
});
