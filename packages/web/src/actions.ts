/** Locator action dispatch for the Playwright engine. */

import type { ElementHandle, Page } from 'playwright-core';
import { Deadline, EngineError, pollCondition, TestError, type KeyModifier, type LocatorAction, type NodeRef, type PointerAction, type SelectOption, type ViewportPoint } from '@e2e-dev/core/engine';
import {
  asActionable,
  describe,
  isClassified,
  isNavigationRace,
  isPwTimeout,
  isSelectorParseError,
  message,
  nearestPixel,
  performElementSwipe,
  performPointDrag,
  performPointerDrag,
  performViewportSwipe,
  POST_DISPATCH_PATTERN,
  statPath,
  translatePwError,
  targetPage,
  type ActionTarget,
} from './support.ts';
import type { ConnectionBudget } from './operation-budget.ts';
import { scrollToEdge } from './scroll-to.ts';
import {
  actionablePoint,
  performTouchElementDrag,
  performTouchElementSwipe,
  performTouchLongPress,
  performTouchPathSwipe,
  performTouchPointDrag,
  performTouchPointSwipe,
  requireUprightFramesAt,
  tapTouchPoints,
  withModifiers,
} from './touch.ts';

/** How long a long press holds the button when the action names no duration. */
const DEFAULT_LONG_PRESS_MS = 500;

/** The keys a click holds, as Playwright's `modifiers` takes them; the contract spells them the same. */
function heldKeys(action: Extract<LocatorAction, { kind: 'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap' }>): { modifiers?: KeyModifier[] } {
  return action.modifiers === undefined ? {} : { modifiers: [...action.modifiers] };
}

/** Playwright's words for an element handle whose element left the DOM. */
const DETACHED_PATTERN = /element (is |was )?(detached|not attached)/i;

/**
 * Sets a checkbox, switch, or radio to `checked` with one click, as
 * Playwright's `check` does, apart from the reads after the click. Playwright
 * reads the state once; here it is polled until the operation's deadline, so
 * a control that commits its new state after an await or a timer passes, and
 * one that never changes fails at the deadline. A control that is gone by
 * the first read (an app that swaps a picked radio for its selected view, or
 * navigates on change) took the click, so the action is done, where
 * Playwright reports it detached as if the click never happened. One that
 * goes later, still in its old state, may have been replaced for any reason,
 * so it fails rather than passing on a click the app rejected. Whatever took
 * its place is not read: the next observation or assertion shows it, as it
 * does after a tap. A page that closes once the click went out, as a popup
 * whose Done checkbox closes it does, fails the reads as an input that may
 * have committed, which the surface takes as done when the tab closed as a
 * tab does.
 * The reads and the click share one element, so the state before and after
 * the click is one control's.
 */
async function setChecked(target: ActionTarget, checked: boolean, operation: ConnectionBudget, touchscreen?: Page): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  // Playwright reads a timeout of 0 as no timeout at all.
  const remaining = (): number => Math.max(1, deadline.remaining());
  const element =
    target.kind === 'element' ? target.element : await target.locator.elementHandle({ timeout: operation.timeoutMs });
  const verb = checked ? 'check' : 'uncheck';
  try {
    if ((await element.isChecked()) === checked) return;
    const radio = checked ? undefined : await radioKind(element);
    const page = await targetPage({ kind: 'element', element });
    if (radio === 'native') {
      throw new EngineError('NOT_ACTIONABLE', 'uncheck cannot clear a radio button; select another radio in its group', {
        retryable: false,
      });
    }
    if (touchscreen === undefined) await clickControl({ kind: 'element', element }, verb, { timeout: remaining(), signal: operation.signal });
    else await touchTapControlCount(touchscreen, { kind: 'element', element }, verb, 1, { timeout: remaining(), signal: operation.signal });
    const hint = radio === 'aria' ? '; a radio usually clears only when another radio in its group is selected' : '';
    const unchanged = (detail = ''): EngineError =>
      new EngineError('NOT_ACTIONABLE', `${verb} clicked the control but its checked state did not change${detail}${hint}`, {
        retryable: false,
      });
    let firstRead = true;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: async () => {
        const first = firstRead;
        firstRead = false;
        try {
          return (await element.isChecked()) === checked;
        } catch (cause) {
          if (page.isClosed()) {
            // A control an earlier read found unchanged refused the click: a page that closes after that closed for another reason.
            if (!first) throw unchanged(' before its page closed');
            throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} clicked the control, and its page closed before its state was read`, { retryable: false, cause });
          }
          if (!DETACHED_PATTERN.test(message(cause)) && !isNavigationRace(cause)) throw cause;
          if (first) return true;
          throw unchanged(' before the control was replaced');
        }
      },
      onTimeout: () => unchanged(),
    });
  } finally {
    if (target.kind === 'locator') void element.dispose().catch(() => undefined);
  }
}

/**
 * What the page throws while a checkbox or radio and every one of its labels
 * are unrendered, so a click could reach none of them yet.
 */
const UNRENDERED = 'the control and its labels are not visible';

/**
 * Runs in the page. A component library (Element Plus) hides a native
 * checkbox or radio under its label's styled spans with `z-index: -1`, or
 * gives it no box at all, so Playwright refuses the input itself (`<span>
 * intercepts pointer events`, `element is not visible`) though a user's click
 * there reaches it through the label. Returns that label, or null to click the
 * control itself. The choice reads the control and its labels only, past
 * anything else on top (a loading mask, a modal): Playwright's checks on the
 * label wait that out, or fail on it. Throws `UNRENDERED` while none of them
 * is rendered (a dialog not open yet), since nothing tells the two apart then.
 */
function pickStandIn(node: Element, unrendered: string): HTMLLabelElement | null {
  if (!(node instanceof HTMLInputElement) || (node.type !== 'checkbox' && node.type !== 'radio') || node.matches(':disabled')) {
    return null;
  }
  const labels = [...(node.labels ?? [])];
  const root = node.getRootNode();
  if (labels.length === 0 || (!(root instanceof Document) && !(root instanceof ShadowRoot))) return null;
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  const hasBox = ({ width, height }: DOMRect): boolean => width > 0 && height > 0;
  const centre = ({ left, top, width, height }: DOMRect): [number, number] => [left + width / 2, top + height / 2];
  const topmost = (x: number, y: number): Element | undefined =>
    root.elementsFromPoint(x, y).find((hit) => hit === node || labels.some((label) => label.contains(hit)));
  const pressesInteractive = (label: HTMLLabelElement, hit: Element | undefined): boolean =>
    label.contains(hit?.closest(INTERACTIVE) ?? null);
  node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const box = node.getBoundingClientRect();
  if (!hasBox(box)) {
    const shown = labels.filter((label) => hasBox(label.getBoundingClientRect()) && label.checkVisibility({ visibilityProperty: true }));
    if (shown.length === 0) throw new Error(unrendered);
    return (
      shown.find((label) => {
        label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return !pressesInteractive(label, topmost(...centre(label.getBoundingClientRect())));
      }) ?? null
    );
  }
  const [x, y] = centre(box);
  const hit = topmost(x, y);
  if (hit === undefined) throw new Error(unrendered);
  const label = labels.find((own) => own.contains(hit));
  if (label === undefined || pressesInteractive(label, hit)) return null;
  const outer = label.getBoundingClientRect();
  return x >= outer.left && x <= outer.right && y >= outer.top && y <= outer.bottom ? label : null;
}

/**
 * Runs in the page: where a click on the label lands, the centre of its
 * control relative to the label, or none for a control with no box, which
 * takes the label's centre.
 */
function controlPoint(label: HTMLLabelElement): { x: number; y: number } | null {
  const box = label.control?.getBoundingClientRect();
  if (box === undefined || box.width === 0 || box.height === 0) return null;
  const outer = label.getBoundingClientRect();
  return { x: box.left + box.width / 2 - outer.left, y: box.top + box.height / 2 - outer.top };
}

/** Polls `pickStandIn` until the control or a visible stand-in label renders, within `deadline`. */
async function resolveControlStandIn(
  target: ActionTarget,
  verb: string,
  deadline: Deadline,
  signal: AbortSignal,
): Promise<ElementHandle<HTMLLabelElement> | undefined> {
  const remaining = (): number => Math.max(1, deadline.remaining());
  let label: ElementHandle<HTMLLabelElement> | undefined;
  let firstRead = true;
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      const first = firstRead;
      firstRead = false;
      try {
        const handle =
          target.kind === 'locator'
            ? await target.locator.evaluateHandle(pickStandIn, UNRENDERED, { timeout: remaining() })
            : await target.element.evaluateHandle(pickStandIn, UNRENDERED);
        label = handle.asElement() ?? undefined;
        if (label === undefined) void handle.dispose().catch(() => undefined);
        return true;
      } catch (cause) {
        if (message(cause).includes(UNRENDERED)) return undefined;
        // A read after one that found nothing rendered times out only at the deadline, which ends the poll.
        if (!first && isPwTimeout(cause)) return undefined;
        throw cause;
      }
    },
    onTimeout: () =>
      new EngineError('NOT_ACTIONABLE', `${verb} did not become actionable in time: ${UNRENDERED}`, { retryable: false }),
  });
  return label;
}

/**
 * Clicks a control with Playwright's actionability checks, through its own
 * label when `pickStandIn` names one. The checks then run on the label, so
 * anything else on top, such as a modal, still fails NOT_ACTIONABLE. The
 * choice is read again until the control or a label renders, within the
 * deadline.
 */
async function clickControl(
  target: ActionTarget,
  verb: 'tap' | 'check' | 'uncheck',
  options: { timeout: number; signal: AbortSignal; modifiers?: KeyModifier[] },
): Promise<void> {
  const { signal, ...click } = options;
  const deadline = new Deadline(options.timeout);
  const remaining = (): number => Math.max(1, deadline.remaining());
  const label = await resolveControlStandIn(target, verb, deadline, signal);
  // The operation abandons this call when cancelled; a read still in flight then must not lead to a click.
  try {
    const receiver = label ?? asActionable(target);
    const position = label === undefined ? null : await label.evaluate(controlPoint);
    signal.throwIfAborted();
    await receiver.click({ ...click, timeout: remaining(), ...(position === null ? {} : { position }) });
  } finally {
    void label?.dispose().catch(() => undefined);
  }
}

/**
 * Checks actionability once on `target`, or its stand-in label, as `tap()`
 * does, and sends `count` touchscreen taps at the point it checked,
 * `modifiers` held.
 */
async function touchTapControlCount(
  page: Page,
  target: ActionTarget,
  verb: 'tap' | 'doubleTap' | 'multiTap' | 'check' | 'uncheck',
  count: number,
  options: { timeout: number; signal: AbortSignal; modifiers?: KeyModifier[] },
): Promise<void> {
  const { signal } = options;
  const deadline = new Deadline(options.timeout);
  // Pressed before the label and the point are resolved: a page that moves its controls, or points a label at another
  // control, when a modifier goes down is tapped as it is then.
  await withModifiers(page, options.modifiers, verb, signal, async () => {
    const label = await resolveControlStandIn(target, verb, deadline, signal);
    try {
      const position = label === undefined ? null : await label.evaluate(controlPoint);
      const receiver: ActionTarget = label === undefined ? target : { kind: 'element', element: label };
      const { point } = await actionablePoint(receiver, verb, page, deadline, signal, { enabled: true, scroll: true, ...(position === null ? {} : { position }) });
      await tapTouchPoints(page, point, count, verb, signal);
    } finally {
      void label?.dispose().catch(() => undefined);
    }
  });
}

/** Checks actionability on `target` as `tap()` does, then holds a touch point where it checked. */
async function touchLongPressControl(page: Page, target: ActionTarget, durationMs: number, operation: ConnectionBudget): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  const { point } = await actionablePoint(target, 'longPress', page, deadline, operation.signal, { enabled: true, scroll: true });
  await performTouchLongPress(page, point, durationMs, deadline, operation.signal);
}

/**
 * Which kind of radio a checkable element is, if any. A native radio can be
 * selected but never cleared by a click. An ARIA radio is clicked like any
 * control, as Playwright does: its script decides what a click does.
 */
function radioKind(element: ElementHandle<Element>): Promise<'native' | 'aria' | undefined> {
  return element.evaluate((node) => {
    if (node instanceof HTMLInputElement && node.type === 'radio') return 'native';
    return node.getAttribute('role') === 'radio' ? 'aria' : undefined;
  });
}

/**
 * Attaches files to a file input, or to a control that opens a native file
 * chooser when clicked, such as a button over a hidden input. A file input,
 * or a node inside a `<label>` for one, takes the files directly, as
 * Playwright retargets a label to its control. Anything else is clicked,
 * or on a touchscreen tapped after the checks `tap()` makes, with the
 * chooser already awaited, and fails if no chooser opens. Every
 * step shares the operation's deadline, and a cancelled operation sets no
 * files, even when its chooser opens after the cancel. A path that does not
 * exist or sits under a directory the runner cannot search fails before
 * anything is clicked.
 */
async function uploadFiles(
  target: ActionTarget,
  files: Parameters<ElementHandle['setInputFiles']>[0],
  operation: ConnectionBudget,
  touchscreen?: Page,
): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  const remaining = (): number => Math.max(1, deadline.remaining());
  const element =
    target.kind === 'element' ? target.element : await target.locator.elementHandle({ timeout: operation.timeoutMs });
  try {
    if (await isFileInput(element)) {
      operation.signal.throwIfAborted();
      await element.setInputFiles(files, { timeout: remaining() });
      return;
    }
    const page = await targetPage(target);
    operation.signal.throwIfAborted();
    const opened = page.waitForEvent('filechooser', { timeout: remaining() });
    opened.catch(() => undefined);
    if (touchscreen === undefined) {
      await element.click({ timeout: remaining() });
    } else {
      const { point } = await actionablePoint({ kind: 'element', element }, 'setInputFiles', touchscreen, deadline, operation.signal, { enabled: true, scroll: true });
      await tapTouchPoints(touchscreen, point, 1, 'setInputFiles', operation.signal);
    }
    const chooser = await opened.catch((cause: unknown) => {
      if (!isPwTimeout(cause)) throw cause;
      throw new EngineError('NOT_ACTIONABLE', 'upload clicked the control but it opened no file chooser', {
        retryable: false,
        cause,
      });
    });
    operation.signal.throwIfAborted();
    await chooser.setFiles(files, { timeout: remaining() });
  } finally {
    if (target.kind === 'locator') void element.dispose().catch(() => undefined);
  }
}

/** Whether an element is a file input, or labels one, so `setInputFiles` can take it directly. */
function isFileInput(element: ElementHandle<Element>): Promise<boolean> {
  return element.evaluate((node) => {
    const control = node instanceof HTMLInputElement ? node : node.closest('label')?.control;
    return control instanceof HTMLInputElement && control.type === 'file';
  });
}

/**
 * Dispatches one deterministic locator action onto a Playwright target with the
 * platform's own actionability checks. `lookup` resolves the second ref of a
 * drag; everything else needs only the target. `touchscreen` is the tab's
 * page when the target emulates a touchscreen: touch gestures then use
 * touchscreen input there unless `pointer: 'mouse'` was set (`click()`,
 * `dblclick()`).
 */
export async function dispatchLocatorAction(
  target: ActionTarget,
  action: LocatorAction,
  operation: ConnectionBudget,
  lookup: (ref: NodeRef) => Promise<ActionTarget>,
  touchscreen?: Page,
): Promise<void> {
  const timeout = operation.timeoutMs;
  const locator = asActionable(target);
  switch (action.kind) {
    case 'tap':
      if (touchscreen !== undefined && action.pointer !== 'mouse') {
        await touchTapControlCount(touchscreen, target, 'tap', 1, { timeout, signal: operation.signal, ...heldKeys(action) });
      } else {
        await clickControl(target, 'tap', { timeout, signal: operation.signal, ...heldKeys(action) });
      }
      return;
    case 'doubleTap':
      if (touchscreen !== undefined && action.pointer !== 'mouse') {
        await touchTapControlCount(touchscreen, target, 'doubleTap', 2, { timeout, signal: operation.signal, ...heldKeys(action) });
      } else {
        await locator.dblclick({ timeout, ...heldKeys(action) });
      }
      return;
    case 'multiTap':
      if (touchscreen !== undefined && action.pointer !== 'mouse') {
        await touchTapControlCount(touchscreen, target, 'multiTap', action.count, { timeout, signal: operation.signal, ...heldKeys(action) });
      } else {
        // One click sequence with a rising `detail`, as a person's triple click is.
        await locator.click({ clickCount: action.count, timeout, ...heldKeys(action) });
      }
      return;
    case 'secondaryTap':
      await locator.click({ button: 'right', timeout, ...heldKeys(action) });
      return;
    case 'longPress':
      if (touchscreen !== undefined) await touchLongPressControl(touchscreen, target, action.durationMs ?? DEFAULT_LONG_PRESS_MS, operation);
      else await locator.click({ timeout, delay: action.durationMs ?? DEFAULT_LONG_PRESS_MS });
      return;
    case 'fill':
      await locator.fill(action.value, { timeout });
      return;
    case 'clear':
      await locator.fill('', { timeout });
      return;
    case 'press':
      // Playwright spells keys as the contract grammar does; the harness has
      // already refused anything outside it, so the key is pressed as given.
      await locator.press(action.key, { timeout });
      return;
    case 'check':
    case 'uncheck':
      await setChecked(target, action.kind === 'check', operation, touchscreen);
      return;
    case 'focus':
      // ElementHandle.focus takes no timeout: the element is already resolved.
      if (target.kind === 'locator') await target.locator.focus({ timeout });
      else await target.element.focus();
      return;
    case 'blur':
      if (target.kind === 'locator') await target.locator.blur({ timeout });
      else {
        const attached = await target.element.evaluate((node) => {
          const view = node.ownerDocument.defaultView;
          if (!node.isConnected || view === null) return false;
          // Bypass instance overrides. Prototype overrides still apply in the page world.
          if (node instanceof view.HTMLElement) view.HTMLElement.prototype.blur.call(node);
          else if (node instanceof view.SVGElement) view.SVGElement.prototype.blur.call(node);
          else if (typeof view.MathMLElement === 'function' && node instanceof view.MathMLElement) {
            view.MathMLElement.prototype.blur.call(node);
          }
          return true;
        });
        if (!attached) throw new EngineError('NODE_STALE', 'element is detached', { retryable: true });
      }
      return;
    case 'hover':
      await locator.hover({ timeout });
      return;
    case 'scrollIntoView':
      await locator.scrollIntoViewIfNeeded({ timeout });
      return;
    case 'selectOption': {
      const value = action.value;
      if (typeof value === 'string') {
        await locator.selectOption({ label: value }, { timeout });
      } else if (value.index !== undefined) {
        await locator.selectOption({ index: value.index }, { timeout });
      } else if (value.value !== undefined) {
        await locator.selectOption({ value: value.value }, { timeout });
      } else {
        await locator.selectOption({ label: value.label }, { timeout });
      }
      return;
    }
    case 'setInputFiles':
      for (const file of action.paths) {
        const stats = statPath(file);
        if (stats instanceof Error) throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${stats.message}`);
      }
      await uploadFiles(target, [...action.paths], operation, touchscreen);
      return;
    case 'setInputFilePayloads': {
      const files = action.files.map((file) => ({
        ...file, buffer: Buffer.from(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength),
      }));
      await uploadFiles(target, files, operation, touchscreen);
      return;
    }
    case 'dragTo': {
      const other = await lookup(action.target);
      operation.signal.throwIfAborted();
      if (touchscreen !== undefined) {
        await performTouchElementDrag(touchscreen, target, other, operation);
        return;
      }
      // Playwright's own drag when both sides are locators: it waits for
      // actionability on each and reports better failures than a pointer
      // sequence can. Anything else - an observed reference on either side -
      // is dragged with the pointer.
      if (target.kind === 'locator' && other.kind === 'locator') {
        await target.locator.dragTo(other.locator, { timeout });
      } else {
        await performPointerDrag(target, other, timeout);
      }
      return;
    }
    case 'swipe':
      if (touchscreen !== undefined) {
        await performTouchElementSwipe(touchscreen, target, action.direction, action.momentum ?? 'none', operation);
      } else {
        // The agent's node scroll and `screen` swipes both arrive here: a wheel
        // gesture over the node, sized by its own box.
        await performElementSwipe(target, action.direction, action.momentum ?? 'none', timeout);
      }
      return;
    case 'scrollTo':
      await scrollToEdge(await targetPage(target), target, action.edge, operation);
      return;
  }
}

/**
 * Dispatches one pointer action at a viewport point with nothing resolved
 * behind it: no actionability wait, because there is no element to wait on,
 * and the page decides what the gesture lands on, as it does for a person.
 * When `touch` is set, touch gestures use touchscreen input unless
 * `pointer: 'mouse'` was set (`click({ position })`), and a touch tap in a
 * frame the browser does not draw upright is refused before any input
 * (`requireUprightFramesAt`).
 */
export async function dispatchPointerAction(
  page: Page,
  at: ViewportPoint,
  action: PointerAction,
  operation: ConnectionBudget,
  touch = false,
): Promise<void> {
  const { mouse } = page;
  const { signal } = operation;
  const point = nearestPixel(at);
  switch (action.kind) {
    case 'tap':
      if (touch && action.pointer !== 'mouse') {
        await requireUprightFramesAt(page, point, 'tap');
        await tapTouchPoints(page, point, 1, 'tap', signal);
      } else {
        await mouse.click(point.x, point.y);
      }
      return;
    case 'doubleTap':
      if (touch) {
        await requireUprightFramesAt(page, point, 'doubleTap');
        await tapTouchPoints(page, point, 2, 'doubleTap', signal);
      } else {
        await mouse.dblclick(point.x, point.y);
      }
      return;
    case 'secondaryTap':
      await mouse.click(point.x, point.y, { button: 'right' });
      return;
    case 'longPress':
      if (touch) await performTouchLongPress(page, point, action.durationMs ?? DEFAULT_LONG_PRESS_MS, new Deadline(operation.timeoutMs), signal);
      else await mouse.click(point.x, point.y, { delay: action.durationMs ?? DEFAULT_LONG_PRESS_MS });
      return;
    case 'hover':
      await mouse.move(point.x, point.y);
      return;
    case 'dragTo':
      if (touch) await performTouchPointDrag(page, point, action.target, operation);
      else await performPointDrag(mouse, point, action.target, undefined, signal);
      return;
    case 'swipeTo':
      if (touch) {
        await performTouchPathSwipe(page, point, action.target, {
          deadline: new Deadline(operation.timeoutMs),
          signal,
          ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
        });
      } else {
        await performPointDrag(mouse, point, action.target, action.durationMs, signal);
      }
      return;
    case 'swipe':
      if (touch) {
        await performTouchPointSwipe(page, point, action.direction, action.momentum ?? 'none', operation);
      } else {
        // The pointer moves to the point first so the scrollable under it receives the wheel.
        await mouse.move(point.x, point.y);
        await performViewportSwipe(page, action.direction, action.momentum ?? 'none');
      }
      return;
  }
}

/**
 * An input operation the operation deadline cut off: Playwright never
 * answered, so whether the input reached the page is unknown, and it must not
 * be repeated blindly.
 */
function inputCutOff(cause: unknown, label: string): EngineError | undefined {
  if (!(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') return undefined;
  return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label} timed out before the page answered; its input may have been dispatched`, {
    retryable: false,
    cause,
  });
}

/** Translates the failure of an input operation with no element behind it: a pointer action at a point, or a keystroke. */
export function classifyInputError(cause: unknown, label: string): Error {
  return inputCutOff(cause, label) ?? translatePwError(cause, label);
}

/**
 * Whether a failure of this action may carry the value it was given. A
 * sensitive fill's plaintext must never leave the engine: its message is
 * scrubbed and the raw Playwright error - whose stack the report would
 * otherwise print - is not attached as a cause.
 */
function isSensitive(action: LocatorAction): action is LocatorAction & { kind: 'fill'; sensitive: true } {
  return action.kind === 'fill' && action.sensitive;
}

/** Scrubs a sensitive fill value out of text that is about to leave the engine. */
function redactSensitive(text: string, action: LocatorAction): string {
  if (!isSensitive(action) || action.value.length === 0) return text;
  return text.replaceAll(action.value, '[redacted]');
}

/** A call-log line naming what kept a node from being acted on: an element over it, a state it never reached, or a disabled option to select. */
const BLOCKER_PATTERN =
  /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport|inert)$|^option being selected is not enabled$| intercepts pointer events$/i;

/**
 * A fractional timeout in the headline Playwright writes for an API call,
 * `<call>: Timeout <ms>ms exceeded`. `scrollIntoViewIfNeeded` on a locator
 * resolves the element first and hands the element call the time left on a
 * float clock, which its timeout error prints as is:
 * `Timeout 1622.4099999999999ms`. Only the headline matches: the call log
 * below it quotes page text and locators.
 */
const FRACTIONAL_TIMEOUT_PATTERN = /^([\w.]+: Timeout )(\d+\.\d+)(ms exceeded)/;

/**
 * A Playwright timeout's text with the fractional timeout in its headline
 * rounded up to whole milliseconds.
 */
function roundTimeoutHeadline(text: string): string {
  return text.replace(
    FRACTIONAL_TIMEOUT_PATTERN,
    (_match, head: string, ms: string, tail: string) => `${head}${Math.ceil(Number(ms))}${tail}`,
  );
}

/**
 * The last blocker in Playwright's call log explains the timeout. A select
 * can become disabled after a missing option, or vice versa. Keep the log
 * for a missing option or an unknown blocker, and condense repeated
 * actionability failures to the headline and the blocker.
 */
function actionabilitySummary(text: string, action: LocatorAction): string {
  const [headline = text, ...log] = text.split('\n');
  const prefix = `${action.kind} did not become actionable in time: `;
  for (const line of log.toReversed()) {
    const entry = line.trim();
    if (action.kind === 'selectOption' && entry === '- did not find some options') {
      return `selectOption found no option ${wantedOption(action.value)}: ${text}`;
    }
    const blocker = entry.replace(/^- /, '');
    if (BLOCKER_PATTERN.test(blocker)) return `${prefix}${headline} ${blocker}`;
  }
  return prefix + text;
}

/** What `selectOption` was asked for, in the words of the headline: `labeled "Poland"`, `with value "pl"`, `at index 9`. */
function wantedOption(value: SelectOption): string {
  if (typeof value === 'string') return `labeled ${describe(value)}`;
  if (value.index !== undefined) return `at index ${describe(value.index)}`;
  if (value.value !== undefined) return `with value ${describe(value.value)}`;
  return `labeled ${describe(value.label)}`;
}

/**
 * Classifies a failed action onto the error contract (see the table above
 * `POST_DISPATCH_PATTERN` in support.ts): stale, not actionable, possibly
 * committed, or an engine fault. A strict mode violation is a located match
 * that turned ambiguous: stale like a detached one before any input, so the
 * runner locates again and reports the ambiguity or acts on the one match
 * left; possibly committed once input went out, as the second side of a drag
 * resolves after the press.
 */
export function classifyActionError(rawCause: unknown, action: LocatorAction): Error {
  // `scrollTo` reports its own budget with the reason it ran out, which core
  // quotes; a scroll toward an edge is safe to repeat, so it is not input to guard.
  if (action.kind === 'scrollTo' && rawCause instanceof EngineError) return rawCause;
  const cut = inputCutOff(rawCause, action.kind);
  if (cut !== undefined) return cut;
  if (isClassified(rawCause)) return rawCause;
  const text = redactSensitive(message(rawCause), action);
  const cause = isSensitive(action) ? undefined : rawCause;
  // A selector the engine cannot parse says nothing about the element, so it is decided before every message-shaped branch: a selector that happens to contain "not found" or "not editable" is not read as stale or unactionable.
  if (isSelectorParseError(rawCause)) {
    return new TestError('INVALID_LOCATOR', `${action.kind} failed: ${text}`, cause === undefined ? {} : { cause });
  }
  if (/strict mode violation/i.test(text)) {
    if (POST_DISPATCH_PATTERN.test(text)) {
      return new EngineError(
        'ACTION_MAY_HAVE_COMMITTED',
        `${action.kind} matched more than one element after its input was dispatched: ${text}`,
        { retryable: false, cause },
      );
    }
    return new EngineError('NODE_STALE', text, { retryable: true, cause });
  }
  if (DETACHED_PATTERN.test(text)) {
    return new EngineError('NODE_STALE', text, { retryable: true, cause });
  }
  if (/Timeout .*exceeded/i.test(text) || isPwTimeout(rawCause)) {
    if (POST_DISPATCH_PATTERN.test(text)) {
      return new EngineError(
        'ACTION_MAY_HAVE_COMMITTED',
        `${action.kind} timed out after its input was dispatched: ${text}`,
        { retryable: false, cause },
      );
    }
    // Rounded after redaction, and only on Playwright's own timeout: page
    // text that merely reads like one keeps its digits.
    const shown = isPwTimeout(rawCause) ? roundTimeoutHeadline(text) : text;
    return new EngineError('NOT_ACTIONABLE', actionabilitySummary(shown, action), { retryable: false, cause });
  }
  if (/not an? <?(input|checkbox|radio|select)|not editable|not checkable/i.test(text)) {
    return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  }
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}
