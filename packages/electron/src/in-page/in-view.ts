/**
 * Measuring how much of an element's box is visible inside the window and its
 * clipping ancestors, run in the engine's isolated world with the node as its
 * first argument. Measured synchronously from layout boxes rather than with an
 * `IntersectionObserver`, which answers at the page's next frame: a window the
 * app keeps hidden draws none. `devtools.ts` sends `viewportIntersection` as
 * source text (`toString()`), so it stays one self-contained function: no
 * imports beyond types, nothing referenced outside its body.
 */

/**
 * How much of `node`'s element box is inside the window, past every ancestor
 * that clips it as the page renders them. `chromiumMajor` is the major version
 * of the Chromium the page runs in, read from the user agent when not given.
 *
 * An ancestor clips the box only when it contains it: any ancestor for a box
 * in the flow, a positioned one for an absolute box, and for a fixed box only
 * one a transform, a filter, or containment makes its containing block. Paint
 * containment clips as `overflow: clip` does. `document.body` clips at its own
 * box when `document.documentElement` sets non-`visible` overflow on either
 * axis or either element has containment (CSS Overflow 3, section 3.3);
 * otherwise its overflow propagates to the viewport. `document.documentElement`
 * propagates its overflow to the viewport and clips at its own box only under
 * paint containment. An ancestor under `content-visibility: hidden` draws none
 * of its content.
 *
 * The walk follows the tree as drawn, through a slotted element's slot (an
 * open shadow root's: the isolated world sees no record of a closed one), and
 * stops at an element in the top layer (a modal dialog, an open popover, a
 * fullscreen element), which no ancestor clips or transforms. An ancestor that
 * lays out no box of its own (`display: contents`, an svg shape or group)
 * clips nothing, an inline one positions an absolute box but clips nothing and
 * draws no transform, and a table row, column, or group of them positions and
 * transforms but clips nothing. A nested svg clips at the box around its
 * viewport as drawn, on both axes when its `overflow-x` hides, scrolls, or
 * clips, as Blink does whatever its `overflow-y` says. A foreignObject clips at
 * its box as drawn, an outer svg at its content box, and one a transform
 * scales, turns, or mirrors at its padding box as drawn. One a 3D transform
 * draws clips at the box around it as drawn. One turned by other than a right
 * angle that clips only one of its axes clips nothing, as Chromium's
 * `IntersectionObserver` does.
 */
export function viewportIntersection(node: Node, chromiumMajor?: number): { readonly intersects: boolean; readonly ratio: number } {
  const owner = node instanceof Element ? node : node.parentElement;
  if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');

  const box = owner.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
  // Skips content hidden by `content-visibility: hidden` (where containment applies) and closed `<details>`, while keeping
  // `visibility: hidden` and `opacity: 0` elements. Called via the prototype so `<form><input name="checkVisibility">` cannot shadow it.
  if (!Element.prototype.checkVisibility.call(owner)) return { intersects: false, ratio: 0 };

  let { left, top, right, bottom } = box;
  // Chromium reports box edges as 32-bit floats, so two meeting edges reached through different boxes (such as a scaled
  // bordered wrapper and a child at `left: 100%`) can differ by a few float steps and leave a sub-layout-unit sliver.
  const same = (one: number, other: number): boolean => Math.abs(one - other) <= 4 * 2 ** -24 * Math.max(1, Math.abs(one), Math.abs(other));
  // Whether a clip moved an edge of each axis: only then can two edges meet through different float math, so an unclipped
  // sub-pixel element stays visible.
  let [clippedX, clippedY] = [false, false];
  const clip = (by: { left: number; top: number; right: number; bottom: number }, x: boolean, y: boolean): void => {
    const [fromLeft, fromTop, fromRight, fromBottom] = [left, top, right, bottom];
    if (x) [left, right] = [same(by.left, left) ? left : Math.max(left, by.left), same(by.right, right) ? right : Math.min(right, by.right)];
    if (y) [top, bottom] = [same(by.top, top) ? top : Math.max(top, by.top), same(by.bottom, bottom) ? bottom : Math.min(bottom, by.bottom)];
    clippedX ||= left !== fromLeft || right !== fromRight;
    clippedY ||= top !== fromTop || bottom !== fromBottom;
  };
  const set = (value: unknown): value is string => typeof value === 'string' && value !== '' && value !== 'none';
  // `containerType` is undefined before Chrome 105 (Electron 21), which has no container queries.
  const hasSizeContainer = (style: CSSStyleDeclaration): boolean =>
    (style.containerType ?? 'normal').split(' ').some((type) => type === 'size' || type === 'inline-size');
  const hasContentVisibility = (style: CSSStyleDeclaration): boolean =>
    style.contentVisibility === 'auto' || style.contentVisibility === 'hidden';
  const hasPaintContainment = (style: CSSStyleDeclaration): boolean =>
    style.contain.split(' ').some((token) => token === 'paint' || token === 'strict' || token === 'content') || hasContentVisibility(style);
  // Any containment on html or body stops body's overflow from propagating to the viewport (CSS Contain 2 / CSS Overflow 3).
  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || hasSizeContainer(style) || hasContentVisibility(style);
  // Rows, columns, and their groups: overflow and containment do not apply to them.
  const TABLE_PARTS = new Set(['table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-column', 'table-column-group']);
  // A box that is not laid out, or an inline box that is not replaced, draws no transform of its own.
  const transformable = (element: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || element instanceof SVGElement);
  const containable = (element: Element, style: CSSStyleDeclaration): boolean =>
    transformable(element, style) && !TABLE_PARTS.has(style.display);

  // Through Chrome 128 (Electron 32) a size container is the containing block of a fixed box, and from Chrome 130
  // (Electron 33) it is not. Without the version from the caller, it is read from the user agent: an app that sets
  // its own reads as newer.
  const sizeHoldsFixed = (chromiumMajor ?? Number.parseInt(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? '', 10)) < 130;
  // A property name in `will-change` matches in any case, and a `-webkit-` name is the property it aliases.
  const willChangeTokens = (style: CSSStyleDeclaration): string[] =>
    style.willChange.split(',').map((token) => token.trim().toLowerCase().replace(/^-webkit-/, ''));
  // A filter holds a fixed box on any box; a transform, motion path, or perspective only on one it draws, and containment only on one it applies to.
  const holdsFixed = (element: Element, style: CSSStyleDeclaration): boolean => {
    const changing = willChangeTokens(style);
    if ([style.filter, style.backdropFilter].some(set) || changing.some((token) => token === 'filter' || token === 'backdrop-filter')) return true;
    if (!transformable(element, style)) return false;
    if (
      [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.offsetPath].some(set) ||
      style.transformStyle === 'preserve-3d' ||
      changing.some((token) => ['transform', 'translate', 'rotate', 'scale', 'perspective', 'offset-path'].includes(token))
    ) {
      return true;
    }
    if (!containable(element, style)) return false;
    return (
      changing.includes('contain') ||
      style.contain.split(' ').some((token) => ['paint', 'layout', 'strict', 'content'].includes(token)) ||
      (sizeHoldsFixed && hasSizeContainer(style)) ||
      hasContentVisibility(style)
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

  const chain: { readonly parent: Element; readonly style: CSSStyleDeclaration }[] = [];
  for (let at = owner; !inTopLayer(at); ) {
    const root = at.getRootNode();
    const parent = at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (parent === null) break;
    chain.push({ parent, style: getComputedStyle(parent) });
    at = parent;
  }

  const AXES: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
  // The transforms an element's own style draws it with, in the order they apply, about its transform origin, but for
  // its offset, which moves it without turning or scaling it. Null when it sets none.
  const ownTransform = (style: CSSStyleDeclaration): DOMMatrix | null => {
    const parts: string[] = [];
    if (set(style.rotate)) {
      const rotation = style.rotate.split(' ');
      const angle = rotation.pop() ?? '0deg';
      const axis = rotation.length === 3 ? rotation.join(',') : AXES[rotation[0] ?? 'z'];
      parts.push(`rotate3d(${axis ?? '0,0,1'},${angle})`);
    }
    if (set(style.scale)) {
      const [x = '1', y = x, z = '1'] = style.scale.split(' ');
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
  chain.reduceRight<DOMMatrix | null>((outside, { parent, style }) => {
    const own = transformable(parent, style) ? ownTransform(style) : null;
    const drawn = own === null ? outside : (outside ?? new DOMMatrix()).multiply(own);
    if (drawn !== null) drawnAt.set(parent, drawn);
    flat &&= own === null || ([own.m13, own.m14, own.m23, own.m24, own.m31, own.m32, own.m34].every(near) && near(own.m33 - 1) && near(own.m44 - 1));
    if (!flat) tilted.add(parent);
    return drawn;
  }, null);

  // `body` propagates its overflow to the viewport when the root element has `visible` overflow on both axes and
  // neither element has containment; otherwise `body` establishes its own clipping container.
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = document.body !== null ? getComputedStyle(document.body) : null;
  const bodyPropagates =
    bodyStyle !== null &&
    rootStyle.overflowX === 'visible' &&
    rootStyle.overflowY === 'visible' &&
    !contained(rootStyle) &&
    !contained(bodyStyle);

  const svgViewport = (parent: SVGSVGElement) => {
    // A nested svg's viewport is its width and height at its x and y, drawn by its own transforms and those above it:
    // Chromium gives a nested svg the box of its content, so its own box tells nothing about where it clips. Its
    // screen matrix places its content, fitted to its viewBox: without that fit, it places the viewport.
    const placed = parent.getScreenCTM();
    const [width, height] = [parent.width.animVal.value, parent.height.animVal.value];
    if (placed === null || width <= 0 || height <= 0) return undefined;

    const viewBox = parent.viewBox.animVal;
    const fitted = new DOMMatrix();
    if (viewBox.width > 0 && viewBox.height > 0) {
      const { align, meetOrSlice } = parent.preserveAspectRatio.animVal;
      const stretched = align === SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_NONE;
      const fit = (meetOrSlice === SVGPreserveAspectRatio.SVG_MEETORSLICE_SLICE ? Math.max : Math.min)(width / viewBox.width, height / viewBox.height);
      const [scaleX, scaleY] = stretched ? [width / viewBox.width, height / viewBox.height] : [fit, fit];
      // The alignments from xMinYMin to xMaxYMax step x through min, mid, and max within each of y's, each step
      // half the room the fitted viewBox leaves.
      const [column, row] = stretched ? [0, 0] : [(align - 2) % 3, Math.floor((align - 2) / 3)];
      fitted.translateSelf((column / 2) * (width - viewBox.width * scaleX) - viewBox.x * scaleX, (row / 2) * (height - viewBox.height * scaleY) - viewBox.y * scaleY).scaleSelf(scaleX, scaleY);
    }

    const viewport = DOMMatrix.fromMatrix(placed).multiply(fitted.inverse());
    const corners = [new DOMPoint(0, 0), new DOMPoint(width, 0), new DOMPoint(0, height), new DOMPoint(width, height)].map((corner) => corner.matrixTransform(viewport));
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  };

  const containsBox = (parent: Element, style: CSSStyleDeclaration, position: string): boolean => {
    if (parent instanceof SVGForeignObjectElement) return true;
    if (position === 'fixed') return holdsFixed(parent, style);
    if (position !== 'absolute' || style.position !== 'static') return true;
    return willChangeTokens(style).includes('position') || holdsFixed(parent, style);
  };

  let position = getComputedStyle(owner).position;
  for (const { parent, style } of chain) {
    // An svg viewport (a nested svg, a foreignObject) has a box of its own; another svg element has none.
    if (style.display === 'contents' || (parent instanceof SVGElement && !(parent instanceof SVGSVGElement) && !(parent instanceof SVGForeignObjectElement))) continue;
    if (!containsBox(parent, style, position)) continue;
    position = style.position;
    if (TABLE_PARTS.has(style.display)) continue;
    if (parent === document.body && bodyPropagates) continue;

    if (parent instanceof SVGSVGElement && parent.ownerSVGElement !== null) {
      if (!['hidden', 'scroll', 'clip'].includes(style.overflowX)) continue;

      const viewport = svgViewport(parent);
      if (viewport === undefined) return { intersects: false, ratio: 0 };
      clip(viewport, true, true);
      continue;
    }

    const painted = hasPaintContainment(style);
    // The root element's overflow propagates to the viewport, so only paint containment clips it at its own box.
    const [clipsX, clipsY] =
      parent === document.documentElement ? [painted, painted] : [painted || style.overflowX !== 'visible', painted || style.overflowY !== 'visible'];
    if (!clipsX && !clipsY) continue;
    // A box turned by a right angle, or not at all, clips a screen axis where the axis of the box that runs along it
    // clips; one turned by another angle that clips both axes clips at the box around its padding box.
    const clipsAlong = (across: number, down: number): boolean => (!near(across) || !near(down)) && (near(across) || clipsX) && (near(down) || clipsY);
    const inner = parent.getBoundingClientRect();
    // A foreignObject clips at its box as drawn, which its style can size and place as well as its attributes.
    if (parent instanceof SVGForeignObjectElement) {
      // Chromium's screen matrix is an `SVGMatrix`, which holds only `a` to `f`: a `DOMMatrix` reads its `m11` to `m22` from them.
      const { m11, m12, m21, m22 } = DOMMatrix.fromMatrix(parent.getScreenCTM() ?? undefined);
      clip(inner, clipsAlong(m11, m21), clipsAlong(m12, m22));
      continue;
    }

    // An outer svg clips at its content box, as a replaced element does: inside its padding as well as its borders.
    const outermost = parent instanceof SVGSVGElement;
    if (style.display === 'inline' && !outermost) continue;
    const width = parent instanceof HTMLElement ? parent.offsetWidth : parent.clientLeft + parent.clientWidth + Number.parseFloat(style.borderRightWidth);
    const height = parent instanceof HTMLElement ? parent.offsetHeight : parent.clientTop + parent.clientHeight + Number.parseFloat(style.borderBottomWidth);
    const matrix = drawnAt.get(parent) ?? { m11: 1, m12: 0, m21: 0, m22: 1 };
    // A box with `overflow: clip` on both axes, or paint containment and no other overflow, clips `overflow-clip-margin`
    // outside the box that names, its padding box unless it names another, as Chromium does (except on the root element,
    // which clips at its padding box); one that clips an axis otherwise clips at its padding box, and an outer svg at its content box.
    const margin = style.overflowClipMargin.split(' ');
    const marginBox = margin.find((part) => part.endsWith('-box')) ?? 'padding-box';
    const marginWidth = Number.parseFloat(margin.find((part) => !part.endsWith('-box')) ?? '') || 0;
    const margined =
      parent !== document.documentElement &&
      [style.overflowX, style.overflowY].every((value) => value === 'clip' || (painted && value === 'visible'));
    const inset = (border: number, padding: number): number => {
      if (outermost) return border + padding;
      if (!margined) return border;
      if (marginBox === 'border-box') return -marginWidth;
      return border + (marginBox === 'content-box' ? padding : 0) - marginWidth;
    };
    // In CSSOM View, clientWidth/clientHeight on the root element (and on body in quirks mode) report the viewport size, not the element's own box.
    const viewportClient = parent === document.documentElement || (parent === document.body && document.compatMode === 'BackCompat');
    const borders = {
      left: inset(parent.clientLeft, Number.parseFloat(style.paddingLeft)),
      top: inset(parent.clientTop, Number.parseFloat(style.paddingTop)),
      right: inset(viewportClient ? Number.parseFloat(style.borderRightWidth) : width - parent.clientLeft - parent.clientWidth, Number.parseFloat(style.paddingRight)),
      bottom: inset(viewportClient ? Number.parseFloat(style.borderBottomWidth) : height - parent.clientTop - parent.clientHeight, Number.parseFloat(style.paddingBottom)),
    };
    // The borders are drawn turned, mirrored, and scaled with the box, so along a screen axis the padding box starts and
    // ends inside the drawn box by the borders' shares of that axis. A scale the styles do not show (an svg viewBox,
    // `zoom`) is the drawn box's size over theirs, which `offsetWidth` and `offsetHeight` round to whole pixels: a
    // difference within that rounding is no scale. The far edge is measured back from the drawn box's far edge, which
    // a sum from the near edge overshoots by a hair at a fractional width.
    const insets = (across: number, down: number, size: number): readonly [number, number] => {
      const span = Math.abs(across) * width + Math.abs(down) * height;
      const scale = span > 0 && Math.abs(size - span) > Math.abs(across) + Math.abs(down) ? size / span : 1;
      return [
        scale * ((across >= 0 ? across * borders.left : -across * borders.right) + (down >= 0 ? down * borders.top : -down * borders.bottom)),
        scale * ((across >= 0 ? across * borders.right : -across * borders.left) + (down >= 0 ? down * borders.bottom : -down * borders.top)),
      ];
    };
    const { m11, m12, m21, m22 } = matrix;
    const [clipX, clipY] = [clipsAlong(m11, m21), clipsAlong(m12, m22)];
    if (!clipX && !clipY) continue;
    // A box a 3D transform draws clips at the box around it as drawn, its borders inside it.
    if (tilted.has(parent)) {
      clip(inner, clipX, clipY);
      continue;
    }
    const [startX, endX] = insets(m11, m21, inner.width);
    const [startY, endY] = insets(m12, m22, inner.height);
    clip({ left: inner.left + startX, top: inner.top + startY, right: inner.right - endX, bottom: inner.bottom - endY }, clipX, clipY);
  }
  clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, true, true);
  const [wide, tall] = [right > left && !(clippedX && same(left, right)), bottom > top && !(clippedY && same(top, bottom))];
  const area = wide && tall ? (right - left) * (bottom - top) : 0;
  const ratio = Math.min(1, area / (box.width * box.height));
  return { intersects: area > 0, ratio };
}
