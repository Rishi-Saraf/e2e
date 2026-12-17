/** Shared error translation, filename, and swipe helpers for the Playwright engine. */

import { statSync, type Stats } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { ElementHandle, Frame, FrameLocator, Locator as PwLocator, Mouse, Page } from 'playwright-core';
import { Deadline, EngineError, pollCondition, withinCleanupBudget, type EngineCall, type ScrollDirection, type ViewportPoint, type ViewportSize } from '@e2e-dev/core/engine';
import { ConfigurationError, InfrastructureError, TestError } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';
import type { ClockHost } from './clock.ts';
import { CLOSED_SHADOW_ROOTS_KEY } from './closed-shadow.ts';

export const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

/**
 * The page's viewport in CSS pixels: the emulated size when one is set, else
 * the window's, measured in the page, since `viewport: null` follows the
 * window and Playwright then reports no size of its own.
 */
export async function currentViewport(page: Page): Promise<ViewportSize> {
  const emulated = page.viewportSize();
  if (emulated !== null) return emulated;
  return page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
}

/**
 * Moves `page` one entry back or forward through its history and waits for
 * the entry to load, within `operation`'s budget. With no entry to go to,
 * it throws `NOT_ACTIONABLE` and the tab stays.
 *
 * Chromium's history is read over CDP before the move. Playwright then
 * answers `null` both when there is no entry and when the entry brought no
 * response (an entry of the same document, `about:blank`), and only the
 * second navigates the main frame. A page that navigates itself during the
 * call, such as a router's `pushState` or `replaceState`, makes a call with
 * no entry resolve on Firefox and WebKit; on Chromium only a navigation by
 * the page that removes the forward entry between the read and the move,
 * such as `pushState`, does.
 */
export async function traverseHistory(page: Page, direction: 'back' | 'forward', browser: BrowserName, operation: EngineCall): Promise<void> {
  const noEntry = () => new EngineError('NOT_ACTIONABLE', `the tab has no page to go ${direction} to`, { retryable: false });
  let timeout = operation.timeoutMs;

  if (browser === 'chromium') {
    const deadline = Date.now() + operation.timeoutMs;
    const cdp = await page.context().newCDPSession(page);

    try {
      const { currentIndex, entries } = await cdp.send('Page.getNavigationHistory');
      if (entries[currentIndex + (direction === 'back' ? -1 : 1)] === undefined) throw noEntry();
    } finally {
      // FIXME: detaching waits until a pending cross-document navigation
      // commits, which would hold the move behind it and change its outcome.
      // Nothing awaits it, so the catch stops an unhandled rejection when
      // the tab closes first.
      void cdp.detach().catch(() => undefined);
    }

    // The read can outlast the step: a step that ended moves nothing.
    operation.signal.throwIfAborted();
    timeout = deadline - Date.now();
    if (timeout <= 0) throw new EngineError('OPERATION_TIMEOUT', 'navigation timed out', { retryable: false });
  }

  let navigated = false;
  const onNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) navigated = true;
  };

  page.on('framenavigated', onNavigated);

  try {
    const response = direction === 'back'
      ? await page.goBack({ waitUntil: 'load', timeout })
      : await page.goForward({ waitUntil: 'load', timeout });

    if (response === null && !navigated) throw noEntry();
  } finally {
    page.off('framenavigated', onNavigated);
  }
}

interface Point {
  x: number;
  y: number;
}

function centreOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function withinViewport(point: Point, viewport: { width: number; height: number }): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height;
}

/**
 * A resolved node is addressed either by a deterministic locator expression or
 * by an element handle made from one agent observation's element list.
 * Handles are always elements: the in-page observation walk records `Element`
 * nodes only.
 */
export type ActionTarget =
  | { readonly kind: 'locator'; readonly locator: PwLocator }
  | { readonly kind: 'element'; readonly element: ElementHandle<Element> };

/** Which step of `scrollIntoViewSettled` a page call runs, and how many frames the `settle` step waits at most. */
type ScrollStepOptions = { readonly step: 'settle' | 'scroll'; readonly frames: number };

/** What a step of `scrollIntoViewSettled` found: the element left the document, lays out no box, or is ready for the next step. */
type ScrollStepOutcome = 'detached' | 'no box' | 'ready';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Action surface Locator and ElementHandle share with identical signatures.
 * Operations whose behavior diverges between the two kinds (bounding box,
 * evaluate, page ownership, drag) have explicit helpers below so every fork is
 * visible at its call site instead of hidden behind a uniform interface.
 */
type Actionable = Pick<
  PwLocator,
  | 'click'
  | 'dblclick'
  | 'fill'
  | 'press'
  | 'hover'
  | 'selectOption'
  | 'setInputFiles'
>;

/** Narrows one action target to the shared Playwright action surface. */
export function asActionable(target: ActionTarget): Actionable {
  return target.kind === 'locator' ? target.locator : target.element;
}

/** Owning page of one action target. */
export async function targetPage(target: ActionTarget): Promise<Page> {
  if (target.kind === 'locator') return target.locator.page();
  const frame = await target.element.ownerFrame();
  if (frame === null) throw invalidState('element is detached from every frame');
  return frame.page();
}

/**
 * Bounding box of one action target. A locator waits up to `timeout` for its
 * element to resolve; an element handle is already resolved, so its box is
 * read immediately.
 */
function targetBoundingBox(target: ActionTarget, timeout: number): Promise<Rect | null> {
  return target.kind === 'locator'
    ? target.locator.boundingBox({ timeout })
    : target.element.boundingBox();
}

/** Minimal scroll that brings one target into view, without centring it. */
async function scrollIntoViewNearest(target: ActionTarget): Promise<void> {
  const scroll = (el: Element): void => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  if (target.kind === 'locator') await target.locator.evaluate(scroll);
  else await target.element.evaluate(scroll);
}

/**
 * The most frames a scroll into view waits for an element's box to stop
 * moving. A box at the end of a transition, or shifted once by content that
 * loaded above it, settles within a frame or two and scrolls to where it
 * stops. One with an endless animation, such as a spinner or a marquee, never
 * stops, and scrolls once these pass instead of failing at the timeout. Three
 * frames at 60 Hz is 50 ms, short against any action timeout.
 */
export const SCROLL_SETTLE_FRAMES = 3;

/**
 * Scrolls one target into view once it lays out a box, polling until
 * `timeout` for one. It waits up to `SCROLL_SETTLE_FRAMES` frames for the box
 * to stop moving, then centres it unless the whole box is in view already.
 * Playwright's `scrollIntoViewIfNeeded` centres the same way, but waits for
 * the box to stop moving until the timeout, which a box with an endless
 * animation never does. The wait and the scroll are separate page calls, so
 * nothing scrolls once `signal` aborts.
 */
export async function scrollIntoViewSettled(target: ActionTarget, timeout: number, signal: AbortSignal): Promise<void> {
  const run = (options: ScrollStepOptions): Promise<ScrollStepOutcome> => target.kind === 'locator'
    ? target.locator.evaluateAll(scrollStep, options)
    : target.element.evaluate(scrollStep, options);
  await pollCondition({
    deadline: new Deadline(timeout),
    signal,
    negated: false,
    evaluate: async () => {
      signal.throwIfAborted();
      let outcome = await run({ step: 'settle', frames: SCROLL_SETTLE_FRAMES });
      if (outcome === 'ready') {
        signal.throwIfAborted();
        outcome = await run({ step: 'scroll', frames: 0 });
      }
      if (outcome === 'detached') throw new EngineError('NODE_STALE', 'element is detached', { retryable: true });
      return outcome === 'ready';
    },
    onTimeout: () =>
      new EngineError('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it lays out no box (display: none, or not in the page)', { retryable: false }),
  });
}

/**
 * Page-side, one step of `scrollIntoViewSettled` on its element: a locator
 * passes its matches, which must be one element still in the document. An
 * element with `display: contents` shows where its content lays out a box.
 *
 * The `settle` step waits up to `frames` frames for the box to stop moving. A
 * hidden document renders no frames, so it doesn't wait. It runs in the
 * page's main world, so it takes the native timers Playwright's clock keeps.
 *
 * The `scroll` step centres the box, instantly whatever the page's
 * `scroll-behavior`, in each scroll container that doesn't hold all of it:
 * from the innermost out, and on through the pages above a same-origin
 * frame, as the browser's own scroll into view does. A box larger than a
 * container lines up with its start instead. `scrollIntoView` cannot take an
 * element's content, so the containers scroll by hand.
 */
async function scrollStep(subject: Element | Element[], { step, frames }: ScrollStepOptions): Promise<ScrollStepOutcome> {
  const elements = Array.isArray(subject) ? subject : [subject];
  const element = elements[0];
  if (elements.length !== 1 || element === undefined || !element.isConnected) return 'detached';

  // Content inside a display: none ancestor lays out no box either.
  const boxOf = (): DOMRect | null => {
    if (element.getClientRects().length > 0) return element.getBoundingClientRect();
    if (getComputedStyle(element).display !== 'contents') return null;
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    return range.getClientRects().length > 0 ? range.getBoundingClientRect() : null;
  };
  const box = boxOf();
  if (box === null) return 'no box';

  if (step === 'settle') {
    const clock: ClockHost['__pwClock'] = Reflect.get(window, '__pwClock');
    const native = clock?.builtins ?? window;
    // A window the app keeps hidden can hold back frames: one that doesn't come within 100 ms ends the wait.
    const nextFrame = () => new Promise<void>((resolve) => {
      const timer = native.setTimeout(() => {
        native.cancelAnimationFrame(request);
        resolve();
      }, 100);
      const request = native.requestAnimationFrame(() => {
        native.clearTimeout(timer);
        resolve();
      });
    });
    const place = (rect: DOMRect | null) => (rect === null ? '' : `${rect.x} ${rect.y} ${rect.width} ${rect.height}`);
    let before = place(box);
    for (let frame = 0; frame < frames && document.visibilityState !== 'hidden'; frame += 1) {
      await nextFrame();
      const after = place(boxOf());
      if (after === before) break;
      before = after;
    }
    return 'ready';
  }

  const outerFrames: Element[] = [];
  // The box in the viewport of the document the walk is in.
  const position = (): { left: number; top: number; right: number; bottom: number } | null => {
    const own = boxOf();
    if (own === null) return null;
    let { left, top } = own;
    for (const frame of outerFrames) {
      const rect = frame.getBoundingClientRect();
      left += rect.left + frame.clientLeft;
      top += rect.top + frame.clientTop;
    }
    return { left, top, right: left + own.width, bottom: top + own.height };
  };
  const parentOf = (at: Element): Element | null => {
    const root = at.getRootNode();
    return at.assignedSlot ?? at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };
  // How far a container scrolls along one axis to centre the box in it, or none when it holds the whole box.
  const along = (start: number, end: number, viewStart: number, viewEnd: number): number => {
    if (start >= viewStart && end <= viewEnd) return 0;
    if (end - start > viewEnd - viewStart) return start - viewStart;
    return (start + end - viewStart - viewEnd) / 2;
  };

  let from: Element = element;
  for (;;) {
    const doc = from.ownerDocument;
    // `body` scrolls the viewport, not itself, while the root element shows its overflow.
    const bodyIsViewport = getComputedStyle(doc.documentElement).overflow === 'visible';
    for (let at = parentOf(from); at !== null; at = parentOf(at)) {
      const page = at === doc.scrollingElement;
      if (!page && ((at === doc.body && bodyIsViewport) || !/auto|scroll|hidden|overlay/.test(getComputedStyle(at).overflow))) {
        continue;
      }
      const shown = position();
      if (shown === null) return 'no box';
      const outer = page ? { left: 0, top: 0 } : at.getBoundingClientRect();
      const left = outer.left + (page ? 0 : at.clientLeft);
      const top = outer.top + (page ? 0 : at.clientTop);
      at.scrollBy({
        left: along(shown.left, shown.right, left, left + at.clientWidth),
        top: along(shown.top, shown.bottom, top, top + at.clientHeight),
        behavior: 'instant',
      });
    }
    const frame = doc.defaultView?.frameElement;
    if (frame === null || frame === undefined) break;
    outerFrames.push(frame);
    from = frame;
  }
  return 'ready';
}
/**
 * Drags one target onto another with the pointer.
 *
 * `Locator.dragTo` exists but takes a locator on both sides, and a node the
 * agent reached through its observed reference is an element handle — which used
 * to make the whole verb unavailable for exactly the elements that have no
 * locator: an unlabelled thumbnail, an empty drop zone. Driving the pointer
 * works for both kinds because a handle has a bounding box like anything else.
 *
 */
export async function performPointerDrag(
  source: ActionTarget,
  destination: ActionTarget,
  timeout: number,
): Promise<void> {
  // Hover the source first: it auto-waits for actionability and scrolls the
  // source into view, and the gesture starts there, so its position is the one
  // that has to hold.
  await asActionable(source).hover({ timeout });
  const page = await targetPage(source);
  const viewport = await currentViewport(page);
  let from = await targetBoundingBox(source, timeout);
  let to = await targetBoundingBox(destination, timeout);

  // A pointer can only be put at a viewport coordinate, so a destination below
  // the fold has to be brought into view — `Locator.dragTo` scrolls both sides,
  // and a pointer sequence that skips it aims where no element is and drops
  // nothing.
  //
  // Neither obvious tool fits. `scrollIntoViewIfNeeded` centres the destination,
  // which pushes the source out and costs the position hovering just
  // established. `mouse.wheel` does not wait for the scroll it causes, so the
  // boxes read after it are a race. `scrollIntoView({ block: 'nearest' })`
  // scrolls the smallest amount that reveals the element, synchronously, which
  // keeps both endpoints on screen whenever they can be.
  if (to !== null && !withinViewport(centreOf(to), viewport)) {
    await scrollIntoViewNearest(destination);
    from = await targetBoundingBox(source, timeout);
    to = await targetBoundingBox(destination, timeout);
  }

  if (from === null || to === null) {
    throw new EngineError('NOT_ACTIONABLE', 'a drag endpoint has no visible bounding box', {
      retryable: false,
    });
  }
  const start = centreOf(from);
  const end = centreOf(to);
  // Endpoints that cannot be on screen together are reported rather than dragged
  // between: a pointer sequence aimed off-screen looks like a drag that ran and
  // leaves the page untouched, which surfaces later as a confusing assertion
  // instead of the drag failure it is.
  for (const [label, point] of [
    ['source', start],
    ['destination', end],
  ] as const) {
    if (!withinViewport(point, viewport)) {
      throw new EngineError(
        'NOT_ACTIONABLE',
        `the drag ${label} is outside the viewport at (${Math.round(point.x)}, ${Math.round(point.y)}) ` +
          `of ${viewport.width}x${viewport.height}: the two endpoints cannot be reached in one gesture`,
        { retryable: false },
      );
    }
  }
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // Two moves: HTML5 drag-and-drop commits on `dragover`, and one move into the
  // destination does not always produce one.
  await page.mouse.move(end.x, end.y, { steps: 2 });
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
}

/** Playwright colorizes call logs; escape codes are noise in reports. */
// oxlint-disable-next-line no-control-regex -- intentionally matches the ESC control character
const ANSI_PATTERN = /\u001b\[\d+(?:;\d+)*m/g;

/** A value as an error message shows it: a string quoted, another primitive as written, anything else by its kind, never serialized. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : typeof value;
}

/** A failure's message with terminal control sequences removed. */
export function message(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(ANSI_PATTERN, '');
}

/** Stats a caller-supplied path, or returns Node's error when it is missing or a directory on it may not be searched (`EACCES`). */
export function statPath(file: string): Stats | Error {
  try {
    return statSync(file);
  } catch (cause) {
    return cause as Error;
  }
}

/** Constrains a caller-supplied artifact label to a safe filename. */
export function sanitizeFilename(name: string): string {
  // Leading dots go, so the result is never `.` or `..`, nor a hidden file.
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || 'artifact';
}

export function isPwTimeout(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'TimeoutError';
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function cancelled(text: string): EngineError {
  return new EngineError('CANCELLED', text, { retryable: false });
}

/**
 * The handle's handlers on paths nobody awaits (native dialogs, route
 * handlers). A failure of one goes to `report` (the handle's `error` event)
 * as it happens, which core throws from the next step that enters the
 * handle, or from the settle when none does; `flush` waits for the handlers
 * still running.
 */
export class BackgroundHandlers {
  /** Each running handler, by its kind. */
  private readonly running = new Map<Promise<void>, string>();
  private abandoned = false;

  constructor(private readonly report: (error: unknown) => void = () => undefined) {}

  /** Reports one handler's failure. Dropped once `flush` gave up on a handler. */
  fail(error: Error): void {
    if (this.abandoned) return;
    this.send(error);
  }

  /** Tracks one unawaited `kind` of path (a route or dialog handler) until it settles, so `flush` can wait for it. Its own rejection is the caller's to report. */
  track(kind: string, work: Promise<void>): void {
    const tracked: Promise<void> = work.then(() => undefined, () => undefined);
    this.running.set(tracked, kind);
    void tracked.then(() => this.running.delete(tracked));
  }

  /**
   * Waits, within the call's budget, for every handler running when it was
   * called. Core flushes only while no failure waits for the settle, so a
   * handler that hangs never delays one. One that outlives the budget fails
   * closed: a `CLEANUP_TIMEOUT` naming it is reported, and whatever it fails
   * with afterwards is dropped here on purpose rather than landing on a
   * verdict already reached. A handler that starts during the wait is left
   * to the next flush. Never throws.
   */
  async flush(call: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    if (this.abandoned || this.running.size === 0) return;
    const waited = [...this.running.keys()];
    await withinCleanupBudget(Promise.all(waited), call);
    const outlived = waited.filter((path) => this.running.has(path));
    if (outlived.length === 0) return;
    const kinds = [...new Set(outlived.map((path) => this.running.get(path)))].toSorted().join(' and ');
    this.running.clear();
    this.send(new InfrastructureError('CLEANUP_TIMEOUT', `a ${kinds} handler was still running when the cleanup budget ended; anything it throws now is dropped`));
    this.abandoned = true;
  }

  private send(error: Error): void {
    try {
      this.report(error);
    } catch {
      // The harness's listener never fails the engine.
    }
  }
}

/**
 * The runner error classes as their `name` reads. A project can load this
 * engine against a copy of `e2e` other than the one the runner's core runs
 * from (and e2e before 0.17 always loaded config in a module realm of its
 * own), so a runner error reaching the engine can be a `TestError` this
 * module never imported: `instanceof` says no while `name` and `code` still
 * tell the truth.
 */
const CLASSIFIED_NAMES: ReadonlySet<string> = new Set([
  'EngineError',
  'TestError',
  'ConfigurationError',
  'InfrastructureError',
]);

/**
 * True for an error that already carries its classification: an `EngineError`
 * or a runner error (policy, validation, timeout) from any module copy. Those
 * must cross the boundary untouched; re-wrapping one would turn a
 * `POLICY_DENIED` into an infrastructure failure.
 */
export function isClassified(cause: unknown): cause is Error {
  if (cause instanceof EngineError || cause instanceof TestError) return true;
  if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) return true;
  return cause instanceof Error && CLASSIFIED_NAMES.has(cause.name);
}

/**
 * True for a `TestError` carrying `code`, from this module copy or another.
 * A matcher that reads a node it may be early for asks this before deciding
 * whether the miss is one more poll or the assertion's failure.
 */
export function isTestErrorCode(cause: unknown, code: string): cause is Error & { readonly code: string } {
  return cause instanceof Error && cause.name === 'TestError' && (cause as { code?: unknown }).code === code;
}

/**
 * How a Playwright failure maps onto the error contract. Every translator in
 * this package and in `actions.ts` follows this table:
 *
 * | Playwright failure                                              | Code                      |
 * | --------------------------------------------------------------- | ------------------------- |
 * | already an EngineError / runner error                           | passed through untouched  |
 * | `TimeoutError` on a read, navigation, or artifact call          | OPERATION_TIMEOUT         |
 * | `TimeoutError` on an action, log ends before the input dispatch | NOT_ACTIONABLE            |
 * | `TimeoutError` on an action, log shows the dispatch started     | ACTION_MAY_HAVE_COMMITTED |
 * | operation deadline cut off an action, pointer, or keyboard call | ACTION_MAY_HAVE_COMMITTED |
 * | element detached / not attached / no element / resolved hidden  | NODE_STALE (retryable)    |
 * | execution context destroyed / frame detached by a navigation    | NODE_STALE (retryable)    |
 * | strict mode violation, log ends before the input dispatch       | NODE_STALE (retryable)    |
 * | strict mode violation, log shows the dispatch started           | ACTION_MAY_HAVE_COMMITTED |
 * | not an input / not editable / not checkable                     | NOT_ACTIONABLE            |
 * | a selector Playwright cannot parse                             | INVALID_LOCATOR           |
 * | anything else                                                   | ENGINE_FAILURE            |
 *
 * The action split is read from the call log Playwright appends to a timeout
 * or strict mode message: `performing <x> action`, `<x> action done`, and
 * `waiting for scheduled navigations to finish` are only logged once the input
 * is being (or has been) dispatched, so a failure whose log reaches them is
 * uncertain and the harness must not blindly repeat it. Every earlier line
 * (`waiting for element to be visible, enabled and stable`, `scrolling into
 * view if needed`, `retrying <x> action`) precedes dispatch and is a plain
 * actionability miss. Only whole `- ` log lines count, so a locator or element
 * text quoting those words never does.
 */
export const POST_DISPATCH_PATTERN =
  /^\s*- (performing \w+ action|[\w ]+ action done|waiting for scheduled navigations to finish)\s*$/im;

/**
 * Whether a failed Playwright action had dispatched its input, read from its
 * call log: in the message for a timeout, in `log` for an error such as a
 * page closing under the action.
 */
export function dispatchedInput(cause: unknown): boolean {
  const log = typeof cause === 'object' && cause !== null && 'log' in cause && Array.isArray(cause.log) ? cause.log : [];
  return POST_DISPATCH_PATTERN.test([message(cause), ...log.filter((line): line is string => typeof line === 'string')].join('\n'));
}

/** Translates an unexpected Playwright error at the contract boundary. */
export function translatePwError(cause: unknown, operation: string): Error {
  if (isClassified(cause)) return cause;
  if (isPwTimeout(cause)) {
    return new EngineError('OPERATION_TIMEOUT', `${operation} timed out: ${message(cause)}`, {
      retryable: false,
      cause,
    });
  }
  if (isSelectorParseError(cause)) {
    return new TestError('INVALID_LOCATOR', `${operation} failed: ${message(cause)}`, { cause });
  }
  return new EngineError('ENGINE_FAILURE', `${operation} failed: ${message(cause)}`, {
    retryable: false,
    cause,
  });
}

/**
 * Whether Playwright refused to parse the selector it was given. A selector
 * is parsed lazily, inside the call that first uses it, so a typo (`button[`,
 * `nope=x`, `div >>`) arrives as an ordinary error naming the phrase below
 * rather than as a validation step of its own. `Malformed selector:` and the
 * `while parsing selector` phrases are Playwright's own; the unknown-engine
 * message already contains the latter.
 */
const SELECTOR_PARSE_PATTERN = /while parsing (?:css )?selector|Malformed selector:/i;

/**
 * The browser's XPath parser and JavaScript's regex parser report a bad
 * `xpath=` or `text=/.../` with a generic message, so the locator call
 * Playwright prefixes keeps an unrelated `Invalid regular expression` or
 * XPath failure out of `INVALID_LOCATOR`.
 */
const LOCATOR_EXPRESSION_PARSE_PATTERN = /\blocator\.\w+:.*(?:is not a valid XPath expression|Invalid regular expression)/i;

/** Whether a failure is the engine refusing a selector it cannot parse, a test-code mistake rather than an engine fault. */
export function isSelectorParseError(cause: unknown): boolean {
  const text = message(cause);
  return SELECTOR_PARSE_PATTERN.test(text) || LOCATOR_EXPRESSION_PARSE_PATTERN.test(text);
}

const STALE_PATTERN = /detached|not attached|resolved to hidden|no element|not found/i;

/**
 * A read that raced a navigation: the document it was reading was replaced
 * mid-flight. Nothing was dispatched, so the read is repeatable against the
 * new document — the same condition as a stale node, reported as one.
 */
const NAVIGATION_RACE_PATTERN =
  /execution context was destroyed|because of a navigation|navigating and changing the content|frame was detached|frame got detached|node is detached from document/i;

/** Whether a Playwright failure describes a read that lost its document to a navigation. */
export function isNavigationRace(cause: unknown): boolean {
  return NAVIGATION_RACE_PATTERN.test(message(cause));
}

/**
 * The failure of an operation whose in-page code the page's own scripts broke,
 * as `EVALUATE_FAILED`, or undefined when something else failed. A page that
 * deletes or replaces a JavaScript built-in (`Map`, `Object`) breaks every
 * script Playwright runs in its main world, e2e's locate reads included. Told
 * apart by asking the frame in both worlds: Playwright's utility world still
 * reads the document before and after a main-world query that runs no e2e
 * code fails, so the frame lives throughout and e2e's own code is not the
 * cause.
 */
export async function pageScriptFailure(
  scope: Page | FrameLocator,
  cause: unknown,
  operation: string,
  timeoutMs: number,
): Promise<TestError | undefined> {
  if (isClassified(cause) || isPwTimeout(cause) || isNavigationRace(cause)) return undefined;
  const root = scope.locator(':root');
  /** Whether Playwright's utility world still reads the frame's document. */
  const alive = (): Promise<boolean> => root.count().then(() => true, () => false);
  if (!(await alive())) return undefined;
  try {
    await root.evaluate(() => 0, undefined, { timeout: Math.max(timeoutMs, 1) });
    return undefined;
  } catch (probe) {
    if (isPwTimeout(probe) || isNavigationRace(probe)) return undefined;
  }
  // A crash or a closed target between the two probes fails this read too.
  if (!(await alive())) return undefined;
  return new TestError(
    'EVALUATE_FAILED',
    `${operation} failed: the page deleted or replaced a JavaScript built-in that in-page automation code needs: ${message(cause)}`,
    { cause },
  );
}

/**
 * Like translatePwError, but a read that lost its document to a navigation
 * becomes retryable NODE_STALE so the runner re-reads the new document instead
 * of failing the call. Timeouts keep their meaning: an observation that cannot
 * be captured in time is not a race.
 */
export function navigationStaleOr(cause: unknown, operation: string): Error {
  if (!isClassified(cause) && !isPwTimeout(cause) && isNavigationRace(cause)) {
    return new EngineError('NODE_STALE', `${operation}: ${message(cause)}`, {
      retryable: true,
      cause,
    });
  }
  return translatePwError(cause, operation);
}

/**
 * Like translatePwError, but detachment/miss failures become retryable
 * NODE_STALE. A timeout stays a timeout: `locate` resolves once and never
 * waits, so a `TimeoutError` there is a budget that ran out, not a miss.
 */
export function staleOr(cause: unknown, operation: string): Error {
  if (isClassified(cause) || isPwTimeout(cause)) return translatePwError(cause, operation);
  // Before the stale words are read: an unparsable selector is a test-code mistake whatever else its message says.
  if (isSelectorParseError(cause)) return translatePwError(cause, operation);
  const text = message(cause);
  if (STALE_PATTERN.test(text) || isNavigationRace(cause)) {
    return new EngineError('NODE_STALE', `${operation}: ${text}`, { retryable: true, cause });
  }
  return translatePwError(cause, operation);
}

/**
 * Sends a wheel event at `point` for `distance` of the scroll container
 * under it. The container is the nearest element there that scrolls toward
 * `direction`, or the viewport if none does. The event lands on that
 * container, scrolling the same element a user's wheel would. Once
 * `signal` aborts, it sends no further input.
 */
export async function performPointSwipe(
  page: Page,
  point: ViewportPoint,
  direction: ScrollDirection,
  distance: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await page.mouse.move(point.x, point.y);
  signal?.throwIfAborted();
  const extent = await page.evaluate(scrollExtent, { direction, at: point, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY });
  signal?.throwIfAborted();
  const [deltaX, deltaY] = wheelDelta(direction, Math.max(1, Math.round(extent * distance)));
  await wheelRendered(page, deltaX, deltaY);
}

/**
 * The browser truncates a fractional pointer coordinate, so a point composed
 * from a fractional box (`tap({ position })` on a node at y 148.875) would
 * land on the pixel before the one asked for; it is rounded to the nearest
 * CSS pixel instead.
 */
export function nearestPixel(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/** A pointer drag from one viewport point to another, on whole pixels, with an intermediate move so drag handlers see motion; paced over `durationMs` when given. */
export async function performPointDrag(
  mouse: Mouse,
  start: ViewportPoint,
  end: ViewportPoint,
  durationMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  const from = nearestPixel(start);
  const to = nearestPixel(end);
  const middle = nearestPixel({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
  await mouse.move(from.x, from.y);
  await mouse.down();
  try {
    if (durationMs !== undefined) {
      const steps = Math.max(2, Math.round(durationMs / 16));
      const startedAt = performance.now();
      for (let step = 1; step <= steps; step += 1) {
        const due = startedAt + (durationMs * step) / steps;
        await setTimeout(Math.max(0, due - performance.now()), undefined, { signal });
        await mouse.move(
          from.x + ((to.x - from.x) * step) / steps,
          from.y + ((to.y - from.y) * step) / steps,
        );
      }
    } else {
      await mouse.move(middle.x, middle.y);
      await mouse.move(to.x, to.y);
    }
  } finally {
    await mouse.up();
  }
}

export async function performElementSwipe(
  target: ActionTarget,
  direction: ScrollDirection,
  distance: number,
  timeout: number,
): Promise<void> {
  // A node the pointer already hovers takes the wheel where it is; one hit at
  // its centre takes it there, at the box that hit test read; otherwise hover
  // waits for it to be actionable, scrolls it into view, and reports whatever
  // intercepts the pointer.
  const aimed = await (target.kind === 'locator'
    ? target.locator.evaluate(wheelAim, undefined, { timeout })
    : target.element.evaluate(wheelAim));
  if (aimed.aim === 'blocked') await asActionable(target).hover({ timeout });
  const box = aimed.aim === 'blocked' ? await targetBoundingBox(target, timeout) : aimed.box;
  if (box === null) {
    throw new EngineError('NOT_ACTIONABLE', 'element has no visible bounding box', {
      retryable: false,
    });
  }
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const [deltaX, deltaY] = wheelDelta(direction, Math.max(1, Math.round(extent * distance)));
  const page = await targetPage(target);
  if (aimed.aim === 'centre') await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await wheelRendered(page, deltaX, deltaY);
}

/**
 * Wheels the page and resolves once a frame rendered the scroll it caused.
 * The scroll lands on the compositor and reaches script on the next frame, so
 * a read right after a bare `mouse.wheel` can see the document it left. A
 * hidden document renders no frames, so it resolves at once.
 */
async function wheelRendered(page: Page, deltaX: number, deltaY: number): Promise<void> {
  await page.mouse.wheel(deltaX, deltaY);
  await page.evaluate(nextRenderedFrame);
}

/**
 * Page-side: resolves after the next rendered frame, or at once in a hidden
 * document. It runs in the page's main world, where Playwright's clock
 * replaces the timers, so it takes the native ones the clock keeps: a paused
 * clock would otherwise hold every scroll until its timeout.
 */
function nextRenderedFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  // oxlint-disable-next-line no-underscore-dangle -- Playwright's name for its page clock, which keeps the native timers
  const native = (window as ClockHost).__pwClock?.builtins ?? window;
  return new Promise((resolve) => native.requestAnimationFrame(() => native.setTimeout(resolve, 0)));
}

/** Where a wheel reaches a node, and the box it read when it was not blocked. */
type WheelAim =
  | { readonly aim: 'pointer' | 'centre'; readonly box: { x: number; y: number; width: number; height: number } }
  | { readonly aim: 'blocked' };

/**
 * Page-side: where a wheel reaches `element` in a top-level document, whose
 * box is the page's: at the pointer when it already hovers the element, at
 * its centre when the hit target there is the element or inside it, or
 * `blocked` when neither holds.
 */
function wheelAim(element: Element): WheelAim {
  if (window !== window.top || element.getClientRects().length === 0) return { aim: 'blocked' };
  const rect = element.getBoundingClientRect();
  const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  if (element.matches(':hover')) return { aim: 'pointer', box };
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return hit !== null && element.contains(hit) ? { aim: 'centre', box } : { aim: 'blocked' };
}

/**
 * Runs in the page and returns the client size along the swipe axis of the
 * container scrolled by a wheel event at `at`. Starting at the element at
 * that point, it finds the nearest ancestor (or itself) that overflows and
 * scrolls on that axis. A container already at its end in `direction` is
 * passed over, since the browser chains the wheel to the next one up, unless
 * its `overscroll-behavior` on that axis stops the chain. More than a pixel
 * must be left to scroll, as a zoomed page can leave a fractional offset.
 *
 * The element at the point is found inside open and closed shadow roots. On
 * the way up, the walk goes from a slotted element to its slot, and from a
 * shadow root to its host, as `scrollTo` finds its container. The viewport's
 * size is returned when no element scrolls, and for a pane inside an iframe.
 */
export function scrollExtent({ direction, at, closedRootsKey }: { direction: ScrollDirection; at: ViewportPoint; closedRootsKey: string }): number {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  const closedRoots = (globalThis as Record<symbol, unknown>)[Symbol.for(closedRootsKey)] as WeakMap<Element, ShadowRoot> | undefined;
  let node = document.elementFromPoint(at.x, at.y);
  while (node !== null) {
    const root: ShadowRoot | null | undefined = node.shadowRoot ?? closedRoots?.get(node);
    const inner = root?.elementFromPoint(at.x, at.y) ?? null;
    if (inner === null || inner === node) break;
    node = inner;
  }

  // The root element scrolls the viewport. `body` does too unless the root
  // element sets an `overflow` other than `visible` on either axis (CSS
  // Overflow 3, section 3.3), or either has containment, in which case
  // `body` scrolls independently. A container type applies containment
  // without showing in `contain`, except `scroll-state`, and an older
  // browser has no `containerType`.
  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
    && !contained(rootStyle) && !contained(getComputedStyle(document.body));

  // A closed shadow root hides its slots from `assignedSlot`; the registry of closed roots finds them.
  const slotOf = (element: Element): Element | null => {
    if (element.assignedSlot !== null) return element.assignedSlot;
    const root = element.parentElement === null ? undefined : closedRoots?.get(element.parentElement);
    return root === undefined ? null : [...root.querySelectorAll('slot')].find((slot) => slot.assignedNodes().includes(element)) ?? null;
  };
  const parentOf = (element: Element): Element | null => {
    const slot = slotOf(element);
    if (slot !== null) return slot;
    if (element.parentElement !== null) return element.parentElement;
    const parent = element.parentNode;
    // A shadow root by its node type: a page can replace the global `ShadowRoot`.
    return parent !== null && parent.nodeType === 11 && 'host' in parent ? (parent as ShadowRoot).host : null;
  };

  while (node !== null && node !== document.documentElement) {
    const clientExtent = vertical ? node.clientHeight : node.clientWidth;
    const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
    const style = getComputedStyle(node);
    const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
    if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
      // A right-to-left container's `scrollLeft` runs from 0 at its right
      // edge to negative values, so its end is to the left.
      const offset = Math.abs(vertical ? node.scrollTop : node.scrollLeft);
      const towardEnd = (direction === 'down' || direction === 'right') !== (!vertical && style.direction === 'rtl');
      const room = towardEnd ? scrollSize - clientExtent - offset : offset;
      if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') return clientExtent;
    }
    node = parentOf(node);
  }
  return vertical ? window.innerHeight : window.innerWidth;
}

function wheelDelta(direction: ScrollDirection, distance: number): [number, number] {
  switch (direction) {
    case 'down':
      return [0, distance];
    case 'up':
      return [0, -distance];
    case 'right':
      return [distance, 0];
    case 'left':
      return [-distance, 0];
  }
}
