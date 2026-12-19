/**
 * How an iframe is drawn against its layout. A child document's boxes are
 * placed through the frame element's box, as if the browser drew the frame
 * unscaled and upright, so a frame drawn any other way shows its document
 * somewhere its boxes do not say until they are drawn the same way.
 */

import type { SemanticNode } from '@e2e-dev/core/engine';
import type { FrameChild, RawNodeData } from '@e2e-dev/dom';

/** How much a frame is drawn enlarged or shrunk along each axis: never mirrored. */
export interface FrameScale {
  readonly x: number;
  readonly y: number;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** An iframe as `readFrame` reads it in the document around it. */
export interface FrameRead {
  /** The frame's border box width as laid out, before any transform draws it: `box` is the border box as drawn. */
  readonly width: number;
  /** The frame's border box height as laid out, before any transform draws it: `box` is the border box as drawn. */
  readonly height: number;
  /** The frame's border box in its own document's viewport (`getBoundingClientRect`); null when it lays out no box (`display: none`). */
  readonly box: Rect | null;
  /** Where the frame's content box sits inside its border box, unscaled (past border and padding). */
  readonly inset: Rect;
  /** The frame's scale when CSS alone, or the browser's drawing of an upright frame, says it, else null. */
  readonly scale: FrameScale | null;
}

/**
 * Page-side: the iframe's laid-out border box, its local border box and
 * unscaled content inset, and how much it is drawn enlarged or shrunk when it
 * and every element above it that draws a transform only scale it up or down
 * and move it in the plane; null scale when one does anything else (turns,
 * mirrors, skews, or moves along z, or follows a motion path), which only the
 * browser's drawing can place. Sent to the page as source text: self-contained.
 */
export function readFrame(frame: Element): FrameRead {
  // A computed value's components, split at the spaces outside parentheses: `calc(10% + 2px) 3px` is two.
  const components = (value: string): string[] => {
    const found: string[] = [];
    let current = '';
    let depth = 0;
    for (const char of value) {
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      if (char === ' ' && depth === 0) {
        found.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    return [...found, current];
  };
  const plain = (style: CSSStyleDeclaration): boolean => {
    const matrix = /^matrix\((.*)\)$/.exec(style.transform)?.[1]?.split(',').map(Number);
    const [a = 0, b = Number.NaN, c = Number.NaN, d = 0] = matrix ?? [];
    const scales = style.scale === 'none' ? [] : components(style.scale).map(Number);
    return (
      // Full-turn transforms like `rotate(360deg)` leave floating-point trig residue (~1e-16) in the off-diagonal terms.
      (style.transform === 'none' || (matrix !== undefined && a > 0 && d > 0 && Math.abs(b) < 1e-6 * a && Math.abs(c) < 1e-6 * d)) &&
      // A turn by no angle, about any axis, draws the frame as it is: its computed value keeps the zero, `0deg` or `x 0deg`.
      (style.rotate === 'none' || Number.parseFloat(components(style.rotate).at(-1) ?? '') === 0) &&
      scales.length <= 2 &&
      scales.every((each) => each > 0) &&
      (style.translate === 'none' || components(style.translate).length <= 2) &&
      ['', 'none'].includes(style.getPropertyValue('offset-path'))
    );
  };
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  // The element above `node` in the tree as drawn: a slotted node's slot, which a closed root's `assignedSlot` hides, then its parent or host.
  const drawnParent = (node: Element): Element | null => {
    const shadow: unknown = node.parentElement === null ? undefined : closed?.get(node.parentElement);
    const slot = node.assignedSlot ?? (shadow instanceof ShadowRoot ? ([...shadow.querySelectorAll('slot')].find((each) => each.assignedElements().includes(node)) ?? null) : null);
    return slot ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
  };
  // A box that is not laid out, or an inline box that is not replaced, draws no transform: the browser ignores it.
  const drawsTransform = (node: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || node === frame || node instanceof SVGElement);
  // Check each top-layer pseudo-class once so an older browser lacking one (such as `:popover-open`) still matches the rest.
  const topSelector = [':modal', ':popover-open', ':fullscreen'].filter((selector) => {
    try {
      // A form's field named `matches` hides the form's own method.
      Element.prototype.matches.call(frame, selector);
      return true;
    } catch {
      return false;
    }
  }).join(', ');
  let flat = true;
  // An element in the top layer (a modal dialog, an open popover, a fullscreen element) is drawn by its own transform only.
  for (let node: Element | null = frame, top = false; node !== null && !top && flat; node = drawnParent(node)) {
    top = topSelector !== '' && Element.prototype.matches.call(node, topSelector);
    const style = getComputedStyle(node);
    flat = !drawsTransform(node, style) || plain(style);
  }
  // The laid-out border box from the computed size, which keeps the fractions `offsetWidth` rounds away.
  const style = getComputedStyle(frame);
  const sides = (...names: string[]): number => (style.boxSizing === 'border-box' ? 0 : names.reduce((sum, name) => sum + (Number.parseFloat(style.getPropertyValue(name)) || 0), 0));
  const width = (Number.parseFloat(style.width) || 0) + sides('padding-left', 'padding-right', 'border-left-width', 'border-right-width');
  const height = (Number.parseFloat(style.height) || 0) + sides('padding-top', 'padding-bottom', 'border-top-width', 'border-bottom-width');
  // The computed size keeps three decimals and the drawn box is in layout units, 1/64 px in Chromium and 1/60 px in
  // Firefox, so a frame no transform scales, such as one `33.3333%` wide, reads as drawn larger or smaller by under a
  // hundredth of a pixel: a size that close is not scaled. A scale of 1.0005 on a frame 2000 pixels wide draws it a
  // pixel wider, which is.
  const ratio = (drawn: number, laid: number): number => (laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1);
  const rect = frame.getBoundingClientRect();
  // The same inset and box rule as `frameInsetOf` and `describe` in `@e2e-dev/dom`'s `read-semantics.ts`: keep them in step.
  const left = Number.parseFloat(style.paddingLeft) || 0;
  const top = Number.parseFloat(style.paddingTop) || 0;
  const right = Number.parseFloat(style.paddingRight) || 0;
  const bottom = Number.parseFloat(style.paddingBottom) || 0;
  const inset = {
    x: frame.clientLeft + left,
    y: frame.clientTop + top,
    width: Math.max(0, frame.clientWidth - left - right),
    height: Math.max(0, frame.clientHeight - top - bottom),
  };
  const box = rect.width > 0 || rect.height > 0 || frame.getClientRects().length > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
  return { width, height, box, inset, scale: flat ? { x: ratio(rect.width, width), y: ratio(rect.height, height) } : null };
}

/** `drawn` against `laid`, as `readFrame` compares them. */
export function drawnRatio(drawn: number, laid: number): number {
  return laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1;
}

/**
 * The iframe node `raw` at the border box `box` that `readFrame` read with
 * the frame's inset and scale, so a frame a transition moves or scales and
 * its document are placed from one moment. Its padding-box corner moves
 * with it, and a node the document read with no box keeps none.
 */
export function withFrameBox<Node extends RawNodeData>(raw: Node, box: Rect | null): Node {
  if (raw.rect === null) return raw;
  const origin = box === null || raw.origin === null ? null : { x: raw.origin.x + box.x - raw.rect.x, y: raw.origin.y + box.y - raw.rect.y };
  return { ...raw, rect: box, origin };
}

/** `rect` as a frame drawn at `scale` shows it, from the frame's content box. */
export function scaleRect(rect: Rect, scale: FrameScale): Rect {
  return { x: rect.x * scale.x, y: rect.y * scale.y, width: rect.width * scale.x, height: rect.height * scale.y };
}

/**
 * A child document's tree as a frame drawn at `scale` shows it: every box
 * and padding-box corner scaled from the frame's content box, and the
 * content box's inset inside the frame's border box scaled the same, so the
 * projection's shift and clip place each node where it shows.
 */
export function scaledChild(child: FrameChild, scale: FrameScale): FrameChild {
  if (scale.x === 1 && scale.y === 1) return child;
  const place = (node: FrameChild['tree']): FrameChild['tree'] => {
    const { rect, origin, children, ...rest } = node;
    return {
      ...rest,
      ...(rect === undefined ? {} : { rect: scaleRect(rect, scale) }),
      ...(origin === undefined ? {} : { origin: { x: origin.x * scale.x, y: origin.y * scale.y } }),
      ...(children === undefined ? {} : { children: children.map(place) }),
    };
  };
  return { tree: place(child.tree), inset: scaleRect(child.inset, scale) };
}

/** The tree with no boxes: a document drawn where no box placed through its frame's layout, or a scale of it, says. */
export function withoutBoxes(node: SemanticNode): SemanticNode {
  const { rect: _rect, origin: _origin, children, ...rest } = node;
  return { ...rest, ...(children === undefined ? {} : { children: children.map(withoutBoxes) }) };
}
