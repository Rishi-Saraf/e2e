/**
 * Hides the text caret for the duration of a screenshot without touching the
 * `style` attribute of an editable element.
 *
 * Playwright's `caret: 'hide'` writes an inline `caret-color` on every
 * editable element and restores it after the frame, so a framework hydrating
 * at that moment reads the written style as a server mismatch. A constructed
 * stylesheet changes no element's style, and unlike a `<style>` element it is
 * not blocked by a `style-src` policy.
 */

import { withTimeout } from '@e2e-dev/core/engine';
import type { Frame, JSHandle, Page } from 'playwright-core';

/** The most one frame may hold the capture while taking or giving back the sheet. */
const FRAME_BUDGET_MS = 1_000;

/**
 * Runs in the page. A caret shows only in the focused editable, so the sheet
 * goes to the one root holding it, found by following `activeElement` through
 * shadow hosts; closed roots come from the record the init script keeps. A
 * sheet restyles its whole root, milliseconds each way on a large document, so
 * an unfocused page gets none and the rule matches only the focused element
 * and the `[contenteditable]` elements inside it, which may set their own
 * caret color. Focus that moves
 * during the capture takes the sheet along; `focusin` between two elements of
 * one shadow tree stops at that tree, so every root on the focus chain is
 * watched too. Returns the function that takes it back.
 */
function hideCaret(): () => void {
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
    const editable = active !== null
      && (active.localName === 'input' || active.localName === 'textarea' || (active as Partial<HTMLElement>).isContentEditable === true);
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

/** Best effort: a frame that stalls or navigated away must not hold the capture. */
async function inFrame<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await withTimeout(work, FRAME_BUDGET_MS, () => new Error('screenshot caret stylesheet timed out'));
  } catch {
    return undefined;
  }
}

/**
 * Adopts the sheet in one frame. The evaluate cannot be cancelled, so one that
 * lands after the budget has its undo handle run at once: a late setup result
 * must not leave the sheet adopted and the caret hidden.
 */
async function adoptInFrame(frame: Frame): Promise<JSHandle<() => void> | undefined> {
  const work = frame.evaluateHandle(hideCaret);
  const undo = await inFrame(work);
  if (undo !== undefined) return undo;
  void work
    .then((late) => late.evaluate((show) => show()).then(() => late.dispose()))
    .catch(() => undefined);
  return undefined;
}

/**
 * Runs `capture` with the caret stylesheet adopted in every frame, and takes
 * it back afterwards whatever the capture does.
 */
export async function withHiddenCaret<T>(page: Page, capture: () => Promise<T>): Promise<T> {
  const undos = await Promise.all(page.frames().map(adoptInFrame));
  try {
    return await capture();
  } finally {
    await Promise.all(
      undos.map(async (undo) => {
        if (undo === undefined) return;
        await inFrame(undo.evaluate((show) => show()).finally(() => undo.dispose()));
      }),
    );
  }
}
