/**
 * Page-side halves of a masked screenshot: a black box painted over every
 * element a selector matches, with the caret hidden and animations stopped,
 * and the cleanup that takes it all away again. They reach the closed shadow
 * roots an engine's preload script records, when they run in the realm that
 * holds the record. Sent as source text: each function is self-contained.
 */

/** What the masks cover: how many elements, and where each one is. */
export interface MaskState {
  readonly count: number;
  /** The masked elements' boxes in the viewport, as one comparable string. */
  readonly boxes: string;
  /** Whether the masks were in place, whole, on top, and over every element: false once their document is gone, or the page took one away. */
  readonly placed: boolean;
}

/**
 * Paints a black box over every element `selector` matches in the document
 * and in each open shadow root, hides the text caret, and stops animations:
 * a finite one jumps to its end, an endless one to its start, so a field an
 * animation moves stays under the box measured for it.
 */
export function placeMasks(selector: string): MaskState {
  // The cleanup of masks still in place, kept on the global of the realm the masks run in between the two calls. In the page's own realm, where closed shadow roots are recorded, the page can reach it too.
  const earlier: unknown = Reflect.get(globalThis, 'e2eRemoveMasks');
  if (typeof earlier === 'function') earlier();
  const elements: Element[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  // The caret is hidden by a constructed sheet in the document and every shadow root: it changes no element's style, a
  // style-src policy does not block it, and a shadow root that resets inherited styles (`:host { all: initial }`) gets it too.
  const caret = new CSSStyleSheet();
  // Every element, not only fields and editing hosts: a document in design mode has a caret anywhere. The second
  // rule carries the weight of three ids it never has to match, so the app's own `!important` caret colour loses to
  // it; a browser with no `:is()` drops that rule alone and keeps the first.
  // The same sheet takes away the backdrop of the masks' own popover, which their inline style cannot reach: an app
  // rule for every popover's backdrop would dim the whole capture.
  caret.replaceSync([
    '* { caret-color: transparent !important; } :is(*, #e2e#e2e#e2e) { caret-color: transparent !important; }',
    '[data-e2e-mask]::backdrop { display: none !important; } [data-e2e-mask]:is(*, #e2e#e2e#e2e)::backdrop { display: none !important; }',
  ].join(' '));
  const rawShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const adopted: (Document | ShadowRoot)[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    adopted.push(root);
    elements.push(...root.querySelectorAll(selector));
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);

  const resume: Animation[] = [];
  const layer = document.createElement('div');
  /** Takes back what a placement left in the page: the sheets, the layer, and the animations it cancelled. One it finished stays at its end. */
  const undo = (): void => {
    for (const root of adopted) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => sheet !== caret);
    layer.remove();
    for (const animation of resume) {
      try {
        animation.play();
      } catch {
        // The animation's element is gone.
      }
    }
  };
  // From here the page is changed, and the cleanup is kept only at the end: a placement that throws on the way takes
  // back what it did, since nothing else could.
  try {
    for (const root of adopted) root.adoptedStyleSheets = [...root.adoptedStyleSheets, caret];
    // Animations inside shadow roots do not appear in document.getAnimations().
    const animations = new Set<Animation>();
    for (const root of adopted) {
      for (const animation of root.getAnimations()) animations.add(animation);
    }
    for (const animation of animations) {
      // A paused animation holds still already; one the capture cancelled is played again after it, which would start it.
      if (animation.effect === null || animation.playbackRate === 0 || animation.playState === 'paused') continue;
      const end = animation.effect.getComputedTiming().endTime;
      try {
        if (Number.isFinite(Number(end))) {
          animation.finish();
        } else {
          animation.cancel();
          resume.push(animation);
        }
      } catch {
        // An animation that cannot be finished or cancelled is left running.
      }
    }

    // Every declaration is !important: the app's own rule for a div or a popover, however it is marked, loses to an
    // inline one that is.
    const important = (declarations: readonly string[]): string => declarations.map((declaration) => `${declaration} !important;`).join(' ');
    // A popover is in the top layer, above a modal dialog and anything else the app put there before it. An Electron
    // older than 25 has none: the layer is then the topmost of the page's own, and anything in the top layer is over it.
    // It is opened only over something to cover: an open popover matches the app's own `:popover-open` rules.
    const popover = elements.length > 0 && typeof layer.showPopover === 'function';
    if (popover) {
      layer.popover = 'manual';
      layer.setAttribute('data-e2e-mask', '');
    }
    layer.style.cssText = important([
      'all: initial',
      'display: block',
      'position: fixed',
      'inset: 0',
      'width: 100%',
      'height: 100%',
      'margin: 0',
      'border: 0',
      'padding: 0',
      'background: transparent',
      'overflow: visible',
      'opacity: 1',
      'visibility: visible',
      'z-index: 2147483647',
      'pointer-events: none',
    ]);
    document.documentElement.append(layer);
    let covered = true;
    if (popover) {
      layer.showPopover();
    } else if (elements.length > 0) {
      // What the app holds in the top layer would paint over the masks: there is no telling pixels under one are covered.
      try {
        covered = document.querySelector('dialog:modal, :fullscreen') === null;
      } catch {
        covered = false;
      }
    }
    // A zoom on the root scales the layer's own lengths, which the measured boxes already include. Where the page
    // cannot say its zoom, the boxes are measured below all the same, and one that misses its element withholds the capture.
    const zoom = (layer as { readonly currentCSSZoom?: number }).currentCSSZoom ?? 1;
    const boxes: string[] = [];
    for (const element of elements) {
      const { x, y, width, height } = rawRect.call(element);
      boxes.push([x, y, width, height].map(Math.round).join(','));
      const box = document.createElement('div');
      box.style.cssText = important(['all: initial', 'display: block', 'position: fixed', `left: ${x / zoom}px`, `top: ${y / zoom}px`, `width: ${width / zoom}px`, `height: ${height / zoom}px`, 'background: #000000', 'opacity: 1', 'visibility: visible']);
      layer.append(box);
      // Measured, not assumed: a page can lay the layer out in ways no formula here foresees.
      const drawn = box.getBoundingClientRect();
      covered &&= drawn.left <= x + 1 && drawn.top <= y + 1 && drawn.right >= x + width - 1 && drawn.bottom >= y + height - 1;
    }
    const painted = layer.outerHTML;
    Reflect.set(globalThis, 'e2eRemoveMasks', (): boolean => {
      // A page script can reach the masks through the document: they count only as painted, each one, to the end.
      const whole = layer.parentNode === document.documentElement && (!popover || layer.matches(':popover-open')) && layer.outerHTML === painted;
      undo();
      Reflect.deleteProperty(globalThis, 'e2eRemoveMasks');
      return whole;
    });
    return { count: elements.length, boxes: boxes.join(';'), placed: covered };
  } catch (cause) {
    undo();
    throw cause;
  }
}

/** Takes the masks away, and says what `selector` matches now: an element that appeared or moved since was not under one. */
export function removeMasks(selector: string): MaskState {
  const remove: unknown = Reflect.get(globalThis, 'e2eRemoveMasks');
  const placed = typeof remove === 'function' && remove() === true;
  const boxes: string[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const rawShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of root.querySelectorAll(selector)) {
      const { x, y, width, height } = rawRect.call(element);
      boxes.push([x, y, width, height].map(Math.round).join(','));
    }
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return { count: boxes.length, boxes: boxes.join(';'), placed };
}

