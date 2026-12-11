/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the operation's budget, as
 * `@e2e-dev/electron`'s actions do (`packages/electron/src/actions.ts`). A
 * node action finds the point to act at and makes the gesture a point action
 * makes there. Page-side checks run in the node's own document; points are
 * moved into the tab's viewport through the frames between.
 */

import { statSync, type Stats } from 'node:fs';
import path from 'node:path';
import {
  EngineError,
  pollCondition,
  withTimeout,
  sleep,
  TestError,
  type Deadline,
  type LocatorAction,
  type Momentum,
  type EngineCall,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { REGISTRY_KEY } from '@e2e-dev/dom';
import type { BrowsingContext, Script } from 'webdriver-bidi-protocol';
import { answerOr, type Budget } from './budget.ts';
import { closingWindow, WaitEnded, withInputWindow } from './input-window.ts';
import { closedTab, invalidState, isGone, lostFocus, notActionable, stale, unsupported } from './errors.ts';
import { parseChord, type MouseButton } from './input.ts';
import type { NodeOps, Readiness } from './in-page/node-ops.ts';
import { pageCall } from './page-lib.ts';
import { fromTab, toTab, type FrameMap, type NodeHome, type Tab } from './tab.ts';

/** How long a long press holds by default. */
const LONG_PRESS_MS = 800;
/** How long before its operation ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** How long a paced drag (`swipeTo`) takes by default. */
const SWIPE_TO_MS = 300;
/** How long an input whose tab closed under it waits for the browser to confirm that it destroyed that tab. */
const CLOSE_CONFIRM_MS = 1_000;
/** How long an input at a point waits for the frames of its tab to start watching it: a frame still loading answers late. */
const FRAME_WATCH_MS = 100;

/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** The share of a box one wheel scroll covers, by momentum, as the web engine scrolls. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };
/** How far a finger moves before Chromium starts to scroll the content under it; the content never makes it up. */
const TOUCH_SLOP_PX = 15;
/** How long a touch drag holds its finger on the source before it moves, as the mobile engine's iOS drag does (agent-device's `coordinateDragHoldDuration`). */
const DRAG_HOLD_MS = 50;
/** How many moves an unpaced touch drag makes: enough for the browser to read a pan and its speed. */
const TOUCH_STEPS = 8;
/** The shortest touch swipe the browser reads as a pan rather than a tap. */
const MIN_TOUCH_SWIPE_PX = 16;
/** How long a swipe without `fast` momentum rests before its last move, until Chromium takes the finger to have stopped: the speed it lifts with is then read from that move alone. */
const TOUCH_REST_MS = 60;

/** Why a node in a frame a transform turns takes no pointer action. */
const TURNED_FRAME = 'a transform rotates, skews, or tilts the frame it is in, so no point of the frame maps to one point of the screen';

/** The direction opposite each swipe direction. */
const OPPOSITE: Readonly<Record<ScrollDirection, ScrollDirection>> = { up: 'down', down: 'up', left: 'right', right: 'left' };

/**
 * Watches a document for an input's own press: it reports the first trusted
 * `type` event after the first `skip`, which a modifier's keydown before the
 * key takes, then stops watching, as it does after `ms`.
 */
const WATCH_PRESS = `(report, type, skip, ms) => { let seen = 0; const stop = () => removeEventListener(type, heard, true); const heard = (event) => { if (!event.isTrusted || ++seen <= skip) return; report(true); stop(); }; addEventListener(type, heard, true); setTimeout(stop, ms); }`;

/**
 * Watches the node with page id `id` for its checked state to become `want`:
 * a native box's on its change event, which a click the app cancels never
 * fires and which leaves no shadow root, and a custom control's when its app
 * sets `aria-checked`. It reports
 * each time, until `ms` passes.
 */
const WATCH_CHECKED = `(report, id, key, want, ms) => { const node = globalThis[Symbol.for(key)]?.get(id)?.deref(); if (!(node instanceof Element)) return; const observer = new MutationObserver(() => check()); const stop = () => { observer.disconnect(); node.removeEventListener('change', check, true); }; const check = () => { const now = node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio') ? node.checked : node.getAttribute('aria-checked')?.toLowerCase() === 'true'; if (now === want) report(true); }; observer.observe(node, { attributes: true, attributeFilter: ['aria-checked'] }); node.addEventListener('change', check, true); setTimeout(stop, ms); }`;

/** How many page watches this process started: each reports on a channel of its own. */
let watches = 0;

/** What every action reads beside its tab. */
export interface ActionContext {
  readonly projectRoot: string;
  /** Whether touch operations send touch input rather than the mouse's (`bidi({ touchscreen: true })`). */
  readonly touch: boolean;
  /** Where another node of the attempt lives, for a drag's target. */
  home(ref: { readonly id: string }): NodeHome;
}

/** One node an action waits on: where it is, and the deadline the wait gives up at. */
interface WaitTarget {
  readonly home: NodeHome;
  readonly call: EngineCall;
  readonly deadline: Deadline;
}

/** One action on one node: the node it waits on, and the budget its input goes through. */
interface Step extends WaitTarget {
  readonly context: ActionContext;
  readonly budget: Budget;
}

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/**
 * An input's own press, which `WATCH_PRESS` watches for: in the document of
 * `context`, and with `frames` in the frames inside it too, the first `type`
 * event after the first `skip`.
 */
interface Press {
  readonly context: string;
  readonly frames: boolean;
  readonly type: 'pointerdown' | 'keydown';
  readonly skip: number;
}

/** A watch in the page: whether it reported, and the end of listening for it. */
interface PageWatch {
  readonly reported: () => boolean;
  /** Drops the reports so far, as a read that finds the page back in its old state does: a report the page sends later still counts. */
  readonly undo: () => void;
  readonly stop: () => void;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What `probeActionable` answers. */
type ActionableProbe = Awaited<ReturnType<NodeOps['probeActionable']>>;

/** How `actionableTarget` waits: whether it scrolls the node into view, and whether the frames the node is in must hold still too. */
type ActionableOptions = { readonly scroll?: boolean; readonly stable?: boolean };

/** A finger's path from one viewport point to another. */
interface SwipePath {
  readonly from: ViewportPoint;
  readonly to: ViewportPoint;
}

type SwipeAction = { readonly direction: ScrollDirection; readonly momentum?: Momentum };

/** Puts one finger down at a point and lifts it, after `held` when given: one touch of a touch gesture. */
type Touch = (at: ViewportPoint, held?: () => Promise<void>) => Promise<void>;

/** The checks `waitReady` runs: the `NodeOps` that answer `Readiness`. */
type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

function op<K extends keyof NodeOps>(target: Pick<WaitTarget, 'home'>, name: K, ...args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>>> {
  return target.home.tab.op(target.home, name, ...args);
}

/** What `whileWaiting` answers for a call its wait ended before. */
const ENDED = Symbol('ended');

/**
 * Runs a wait's own page call, such as a scroll, only while the wait runs:
 * until its deadline passes or its call is cancelled. A page call that
 * waited for the page library's install past that is never sent, and
 * answers `ended`, which the wait reads as its time running out.
 */
async function whileWaiting<T>(target: WaitTarget, send: () => Promise<T>): Promise<T | typeof ENDED> {
  try {
    return await withInputWindow(
      closingWindow(() => !target.deadline.expired() && !target.call.signal.aborted),
      send,
    );
  } catch (cause) {
    if (cause instanceof WaitEnded) return ENDED;
    throw cause;
  }
}


/** Performs a locator action on a node. */
export function performOnNode(context: ActionContext, home: NodeHome, action: LocatorAction, budget: Budget): Promise<void> {
  const step: Step = { context, home, call: budget.call, deadline: budget.waits, budget };
  const { tab } = home;
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => hover(budget, tab, point));
    case 'longPress':
      if (context.touch) return touchLongPress(budget, tab, home.context, false, () => actionablePoint(step, true, { stable: true }), action.durationMs);
      return actionablePoint(step, true).then((point) => longPress(budget, tab, point, action.durationMs));
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => budget.send(() => op(step, 'blur')));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return fill(step, action.kind === 'fill' ? action.value : '');
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action);
    case 'selectOption':
      return selectOption(step, action);
    case 'setInputFiles':
      return setInputFiles(step, action);
    case 'setInputFilePayloads':
      throw unsupported('setInputFilePayloads is not supported; pass file paths to setInputFiles');
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action);
  }
}

/** A pointer action at a viewport point of the tab, a touch one when `touch` says the engine emulates a touchscreen. */
export async function performAtPoint(tab: Tab, point: ViewportPoint, action: PointerAction, budget: Budget, touch: boolean): Promise<void> {
  const at = whole(point);
  const here = (): Promise<ViewportPoint> => Promise.resolve(at);
  switch (action.kind) {
    case 'tap':
      return touch && action.pointer !== 'mouse' ? touchTap(budget, tab, tab.context, true, here, 1, []) : click(budget, tab, tab.context, at, { frames: true });
    case 'doubleTap':
      return touch ? touchTap(budget, tab, tab.context, true, here, 2, []) : click(budget, tab, tab.context, at, { clickCount: 2, frames: true });
    case 'secondaryTap':
      return click(budget, tab, tab.context, at, { button: 'right', frames: true });
    case 'hover':
      return hover(budget, tab, at);
    case 'longPress':
      return touch ? touchLongPress(budget, tab, tab.context, true, here, action.durationMs) : longPress(budget, tab, at, action.durationMs);
    case 'dragTo':
      if (touch) return touchDrag(budget, tab, tab.context, true, { from: at, to: whole(action.target) }, { holdMs: DRAG_HOLD_MS });
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), undefined, tab.context);
    case 'swipeTo': {
      const to = whole(action.target);
      if (!touch) return drag(budget, tab, at, () => Promise.resolve(to), action.durationMs ?? SWIPE_TO_MS, tab.context);
      if (tooShort({ from: at, to })) throw notActionable('the requested touch swipe path is too short for the browser to read as a pan');
      return touchDrag(budget, tab, tab.context, true, { from: at, to }, { durationMs: action.durationMs ?? SWIPE_TO_MS });
    }
    case 'swipe':
      if (touch) return touchSwipeTab(budget, tab, action, at);
      return swipe(budget, tab, at, await tab.call('metrics'), action);
  }
}

/**
 * A swipe on the tab itself: a wheel where the pointer is, as the web engine
 * sends it, so a scrollable pane under the viewport's centre does not take a
 * gesture meant for the page. A pointer outside the viewport wheels from its
 * centre. With `touch`, a finger swipes across the middle of the viewport.
 */
export async function swipeTab(tab: Tab, action: ActionOf<'swipe'>, budget: Budget, touch: boolean): Promise<void> {
  if (touch) return await touchSwipeTab(budget, tab, action);
  const metrics = await tab.call('metrics');
  const { x, y } = tab.mouse.position;
  const inside = x >= 0 && y >= 0 && x < metrics.width && y < metrics.height;
  await swipe(budget, tab, inside ? { x, y } : whole({ x: metrics.width / 2, y: metrics.height / 2 }), metrics, action);
}

/** `scrollTo` on the tab itself: the document's scrolling, to an edge. */
export async function scrollTabTo(tab: Tab, edge: ActionOf<'scrollTo'>['edge'], budget: Budget): Promise<void> {
  if (tab.rootPageId === undefined) throw stale('the page has not been read yet');
  const home: NodeHome = { tab, context: tab.context, pageId: tab.rootPageId };
  await budget.send(() => tab.op(home, 'scrollToEdge', edge));
}

/** Types into the focused element, one character at a time: no key goes out once the caller stopped waiting. */
export async function typeText(tab: Tab, text: string, replace: boolean, budget: Budget): Promise<void> {
  if ((await tab.focused('takesText')) !== true) throw notActionable('nothing that takes text has keyboard focus; tap the field first');
  if (replace) {
    // Selected in the page rather than with a shortcut, which a browser driven this way does not run on every platform.
    // Focus that left between the check and here would send the Delete to whatever holds it now.
    if ((await budget.send(() => tab.focused('selectAll'))) !== true) throw lostFocus();
    await budget.send(() => tab.keyboard.press('Delete'));
  }
  await typeKeys(tab, text, 0, budget);
}

/** Types text into whatever holds focus, key by key, `delayMs` apart. */
async function typeKeys(tab: Tab, text: string, delayMs: number, budget: Budget): Promise<void> {
  if (delayMs <= 0) {
    await budget.send(() => tab.keyboard.type(text));
    return;
  }
  let first = true;
  for (const character of text) {
    if (!first) await sleep(delayMs, budget.call.signal);
    first = false;
    await budget.send(() => tab.keyboard.type(character));
  }
}

/** Presses a key in the tab, wherever focus is. */
export async function pressKey(tab: Tab, key: string, budget: Budget): Promise<void> {
  const chord = keyChord(key);
  await budget.send(() => tab.keyboard.pressChord(chord.key, chord.modifiers));
}

// --- waits ---

/** Waits until a page-side check passes, for actions that need no point. Gives up with the check's last reason at the deadline. */
async function waitReady<K extends ReadinessCheck>(target: WaitTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const state = (await op(target, check, ...args)) as Readiness;
      if (state.ok) return true;
      if (state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
      reason = state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

/**
 * Waits until the node can take a pointer action, then returns the point to
 * send it to, in the tab's viewport: in the document, enabled when
 * `enabled` asks, scrolled into view unless `scroll` is false, laid out with
 * a box that holds still for a frame, still enabled then, the frames it is
 * in holding still for a frame too and the node enabled after that when
 * `stable` asks, and the topmost thing at its centre (or a label for it).
 */
async function actionableTarget(target: WaitTarget, enabled: boolean, { scroll = true, stable = false }: ActionableOptions = {}): Promise<{ readonly point: ViewportPoint; readonly ownBox: Box | null }> {
  let reason = 'it never became actionable';
  let foundTarget: { readonly point: ViewportPoint; readonly ownBox: Box | null } | undefined;
  let covered = false;
  const topLevel = target.home.context === target.home.tab.context;
  const probe = async (): Promise<{ readonly point: ViewportPoint; readonly ownBox: Box | null } | string> => {
    // After a read where something covered the element, it is scrolled to the centre, clear of sticky chrome at an edge.
    const recenter = covered;
    covered = false;
    // The probe may wait for the page library's install first, and goes out only while the wait still runs so nothing scrolls after the wait ended.
    // Its stability check waits up to two frames: one that would end past the wait's deadline leaves it to report what it waited for.
    const checked = await answerOr<ActionableProbe | typeof ENDED>(
      whileWaiting<ActionableProbe>(target, () => op(target, 'probeActionable', enabled, recenter, scroll)),
      target.deadline.remaining(),
      ENDED,
    );
    if (checked === ENDED || target.call.signal.aborted) return reason;
    if (!checked.ok) {
      covered = checked.covered === true;
      return checked.reason;
    }
    if (topLevel) return { point: checked.point, ownBox: checked.ownBox };
    if (stable) {
      // The frames' stability check waits a frame: as with the probe's, one that would end past the wait's deadline leaves it to report what it waited for.
      const frames = await answerOr<Readiness | typeof ENDED>(framesStill(target), target.deadline.remaining(), ENDED);
      if (frames === ENDED || target.call.signal.aborted) return reason;
      if (!frames.ok) return frames.reason;
      // The probe checked the node a frame before: an app that disabled it in that frame would have it touched all the same,
      // and one that moved its content would have the finger land on something else.
      const state = await op(target, 'checkEnabled', enabled);
      if (!state.ok) return state.reason;
      const hit = await op(target, 'hitTest', checked.point.x, checked.point.y);
      if (!hit.ok) {
        covered = true;
        return hit.reason;
      }
    }
    const map = await target.home.tab.frameMap(target.home.context, checked.point);
    if (map === undefined) throw stale('the frame the element is in went away');
    // A transform can settle: the frame is read again until the deadline, as an element that moves is.
    if (!map.exact) return TURNED_FRAME;
    if (!map.hit) {
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    }
    // Input goes out in whole pixels: where a scaled frame draws the centre at a fraction, the whole point is hit-tested
    // again, in the element's document and in every frame around it, so the click lands where the checks looked.
    const point = whole(toTab(map, checked.point));
    const inFrame = { x: (point.x - map.x) / map.scaleX, y: (point.y - map.y) / map.scaleY };
    if (inFrame.x === checked.point.x && inFrame.y === checked.point.y) return { point, ownBox: checked.ownBox };
    const hit = await op(target, 'hitTest', inFrame.x, inFrame.y);
    if (!hit.ok) {
      covered = true;
      return hit.reason;
    }
    const landed = await target.home.tab.frameMap(target.home.context, inFrame);
    if (landed === undefined) throw stale('the frame the element is in went away');
    if (!landed.hit) {
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    }
    return { point, ownBox: checked.ownBox };
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      foundTarget = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (foundTarget === undefined) throw notActionable(`the element cannot take the action: ${reason}`);
  return foundTarget;
}

async function actionablePoint(target: WaitTarget, enabled: boolean, options: ActionableOptions = {}): Promise<ViewportPoint> {
  return (await actionableTarget(target, enabled, options)).point;
}

/**
 * Whether a touch at a point of the tab's viewport lands on the node, through
 * every frame on the way, each where it was when the point was mapped into it.
 * A frame a transform turns maps no point to one point, and a frame drawn
 * with no width or height maps none at all: neither is reached until it
 * settles to one that does, as `actionableTarget` waits for it.
 */
async function reaches(target: WaitTarget, at: ViewportPoint): Promise<Readiness> {
  const { tab, context } = target.home;
  const map = await tab.frameMap(context);
  if (map === undefined) throw stale('the frame the element is in went away');
  if (!map.exact) return { ok: false, reason: TURNED_FRAME };
  if (map.scaleX === 0 || map.scaleY === 0) return { ok: false, reason: 'the frame it is in is drawn with no width or height' };
  const local = fromTab(map, at);
  const hit = await op(target, 'hitTest', local.x, local.y);
  if (!hit.ok) return hit;
  const through = await tab.frameMap(context, local);
  if (through === undefined) throw stale('the frame the element is in went away');
  if (!through.exact) return { ok: false, reason: TURNED_FRAME };
  // A frame that moved since the point was mapped would take the finger somewhere the hit test did not check.
  if (!samePlace(map, through)) return { ok: false, reason: 'the frame it is in moved' };
  return through.hit ? { ok: true } : { ok: false, reason: 'the frame it is in is hidden, or something covers the frame there' };
}

/**
 * Whether the frames the node is in hold still on screen: the map from its
 * frame into the tab the same across one of the tab's frames. A node at rest
 * in a frame that slides moves on screen all the same.
 */
async function framesStill(target: WaitTarget): Promise<Readiness> {
  const { tab, context } = target.home;
  if (context === tab.context) return { ok: true };
  const before = await tab.frameMap(context);
  await tab.call('nextFrame');
  const after = await tab.frameMap(context);
  if (before === undefined || after === undefined) throw stale('the frame the element is in went away');
  return samePlace(before, after) ? { ok: true } : { ok: false, reason: 'the frame it is in is still moving' };
}

/** Whether two maps of one frame put it at the same place and scale. */
function samePlace(one: FrameMap, other: FrameMap): boolean {
  return one.x === other.x && one.y === other.y && one.scaleX === other.scaleX && one.scaleY === other.scaleY;
}

/** Rounds a point to whole CSS pixels. */
function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/** The part of a box inside a viewport of the given size, or undefined when none of it is. */
function clip(box: Box, width: number, height: number): Box | undefined {
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(width, box.x + box.width);
  const bottom = Math.min(height, box.y + box.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const clickCount = action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1;
  const modifiers = action.modifiers ?? [];
  // `click()` and `dblclick()` ask for the mouse, and a secondary tap is a right click.
  if (step.context.touch && action.kind !== 'secondaryTap' && action.pointer !== 'mouse') {
    return await touchTap(step.budget, step.home.tab, step.home.context, false, () => actionablePoint(step, true, { stable: true }), clickCount, modifiers);
  }
  const point = await actionablePoint(step, true);
  await click(step.budget, step.home.tab, step.home.context, point, { clickCount, button: action.kind === 'secondaryTap' ? 'right' : 'left', modifiers });
}

/** One primary tap on the node: a finger on a touchscreen, once the node stops moving, else the left button. */
async function primaryTap(step: Step): Promise<void> {
  if (step.context.touch) return await touchTap(step.budget, step.home.tab, step.home.context, false, () => actionablePoint(step, true, { stable: true }), 1, []);
  await click(step.budget, step.home.tab, step.home.context, await actionablePoint(step, true), {});
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await step.budget.send(() => op(step, 'focus'))) === 'moved') throw lostFocus();
}

/**
 * Scrolls the element into view once it lays out a box, as Playwright does:
 * one of no size counts, and it is scrolled once. Waiting for a box with an
 * area instead scrolled again whenever the first scroll made the page grow,
 * such as a lazy loader that fills the element when it comes into view.
 */
async function scrollIntoView(step: Step): Promise<void> {
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    // A poll's scroll may wait for the page library's install first, and goes out only while the wait still runs.
    evaluate: async () => (await whileWaiting(step, () => op(step, 'scrollIntoViewIfNeeded'))) === true,
    onTimeout: () => notActionable('the element cannot be scrolled into view: it lays out no box (display: none, or not in the page)'),
  });
}

async function fill(step: Step, value: string): Promise<void> {
  const { budget, home } = step;
  await waitReady(step, 'checkEditable');
  // Date/time/color/range inputs set their value directly; text fields focus, select, and insert text in one round-trip.
  const outcome = await budget.send(() => op(step, 'fillValue', value));
  if (outcome.kind === 'set') {
    if (!outcome.result.ok) throw notActionable(outcome.result.reason);
    return;
  }
  if (outcome.kind === 'lostFocus') throw lostFocus();
  if (outcome.kind === 'inserted') return;
  // A browser that refuses the insertion gets the keys typed; an empty value is a Delete key.
  if (value === '') await budget.send(() => home.tab.keyboard.press('Delete'));
  else await budget.send(() => home.tab.keyboard.type(value));
}

async function setChecked(step: Step, want: boolean): Promise<void> {
  const kind = want ? 'check' : 'uncheck';
  const initial = await op(step, 'checkState', want);
  if (initial.kind === 'none') throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${kind}`);
  if (initial.kind === 'already') return;
  if (initial.kind === 'radio') throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  const { tab, context, pageId } = step.home;
  const changed = await watchPage(tab, context, WATCH_CHECKED, [
    { type: 'string', value: pageId },
    { type: 'string', value: REGISTRY_KEY },
    { type: 'boolean', value: want },
    { type: 'number', value: step.budget.deadline.remaining() },
  ]);
  let read = false;
  try {
    await primaryTap(step);
    await pollCondition({
      deadline: step.deadline,
      signal: step.call.signal,
      negated: false,
      evaluate: async () => {
        let state: boolean | null;
        try {
          state = await op(step, 'readChecked');
        } catch (cause) {
          // A box whose change closes its popup, as a consent dialog's does, did its work once the browser destroyed that tab,
          // when the page reported the change before it closed. Firefox drops what a page reports once it called `window.close()`,
          // as an app that saves the box and then closes in one callback does: with no report, the input fails as it did.
          if ((tab.closed || closedTab(cause)) && (await tabDestroyed(tab, step.budget, context)) && changed.reported()) return true;
          // The control left the page before its state was read: a todo list removes a row once its box is checked, but an
          // app can also cancel the click and render an unchecked copy. A native box is read as it left the page; a custom
          // control, whose state no detached node keeps, is taken to have done its work, as the Electron engine does.
          if (read || !isGone(cause)) throw cause;
          if ((await leftChecked(step)) !== !want) return true;
          throw notActionable(`clicking the element did not ${kind} it: it left the page ${want ? 'unchecked' : 'checked'}`);
        }
        read = true;
        // A report arrives before a read the page answers after it, so this read is the newer: an app can take the change
        // back after its box reported it.
        if (state !== want) changed.undo();
        return state === want;
      },
      onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
    });
  } finally {
    changed.stop();
  }
}

/**
 * The checked state a native checkbox or radio had when it left the page, or
 * null when the node is no such input or the page no longer holds it. Read
 * from the page's registry directly: a node op refuses a detached node.
 */
async function leftChecked(step: Step): Promise<boolean | null> {
  const answer = await step.home.tab.connection
    .send('script.callFunction', {
      functionDeclaration: `(id, key) => { const found = globalThis[Symbol.for(key)]?.get(id)?.deref(); return found instanceof HTMLInputElement && (found.type === 'checkbox' || found.type === 'radio') ? found.checked : null; }`,
      target: { context: step.home.context },
      arguments: [{ type: 'string', value: step.home.pageId }, { type: 'string', value: REGISTRY_KEY }],
      awaitPromise: false,
      resultOwnership: 'none',
    })
    .catch((cause: unknown) => {
      if (isGone(cause)) return undefined;
      throw cause;
    });
  // A probe that threw proves nothing about the box; the click already ran, so it is not tried again.
  if (answer?.type === 'exception') throw new EngineError('ENGINE_FAILURE', `the element left the page and its checked state could not be read: ${answer.exceptionDetails.text}`, { retryable: false });
  return answer?.type === 'success' && answer.result.type === 'boolean' && typeof answer.result.value === 'boolean' ? answer.result.value : null;
}

async function press(step: Step, action: ActionOf<'press'>): Promise<void> {
  const chord = keyChord(action.key);
  await waitReady(step, 'checkConnected');
  await step.budget.send(() => op(step, 'focus'));
  const { budget, home } = step;
  const { keyboard } = home.tab;
  // The key's own keydown follows one for each modifier that goes down before it.
  const ownPress: Press = { context: home.context, frames: false, type: 'keydown', skip: keyboard.unheldValues(chord.modifiers).length };
  await closingOwnTab(budget, home.tab, ownPress, () => budget.send(() => keyboard.pressChord(chord.key, chord.modifiers)));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
  const outcome = await step.budget.send(() => op(step, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

/**
 * Files for a file input, through the protocol's `input.setFiles`; for a
 * control that opens a file chooser (a button over a hidden input), the
 * control is tapped and the files go to the input the chooser was opened for.
 */
async function setInputFiles(step: Step, action: ActionOf<'setInputFiles'>): Promise<void> {
  const files = action.paths.map((file) => path.resolve(step.context.projectRoot, file));
  // The protocol attaches a directory as a file named after it: only regular files go out.
  for (const file of files) {
    const stat = statOf(file);
    if (stat === undefined) throw new TestError('INVALID_ARGUMENT', `setInputFiles: no file at ${file}`);
    if (stat.isDirectory()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is a directory; pass the files themselves`);
    if (!stat.isFile()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is not a regular file; pass the files themselves`);
  }
  let reason = '';
  let state: 'chooser' | 'ready' | undefined;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const checked = await op(step, 'fileInputState', files.length);
      if (checked.kind === 'notReady') {
        reason = checked.reason;
        return false;
      }
      if (checked.kind === 'invalid') throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${checked.reason}`);
      state = checked.kind;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (state === 'chooser') return await chooseFiles(step, files);
  if (files.length === 0) {
    await step.budget.send(() => op(step, 'clearFiles'));
    return;
  }
  const element = await sharedReference(step);
  await step.budget.send(() => step.home.tab.connection.send('input.setFiles', { context: step.home.context, element, files }));
}

/**
 * What is at a path to upload, or undefined when nothing is. A path the file
 * system refuses to read (too long, a link loop, no permission) is the test's
 * argument to fix, as a missing file is.
 */
function statOf(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
    throw new TestError('INVALID_ARGUMENT', `setInputFiles: cannot read ${file}${code === undefined ? '' : ` (${code})`}`, { cause });
  }
}

/**
 * Taps a control and sets `files` on the file input whose chooser the tap
 * opened, reported as `input.fileDialogOpened` (the session dismisses the
 * dialog itself). `ACTION_FAILED` when no chooser opens before the deadline.
 */
async function chooseFiles(step: Step, files: readonly string[]): Promise<void> {
  const { tab } = step.home;
  let opened!: (info: { readonly context: string; readonly element?: { readonly sharedId: string } }) => void;
  const chooser = new Promise<{ readonly context: string; readonly element?: { readonly sharedId: string } }>((resolve) => {
    opened = resolve;
  });
  const stop = tab.connection.on('input.fileDialogOpened', (info) => {
    if (info.context === step.home.context || info.context === tab.context) opened(info);
  });
  try {
    await primaryTap(step);
    const waitMs = Math.max(1, step.deadline.remaining());
    const info = await withTimeout(chooser, waitMs, () => new TestError('ACTION_FAILED', `the control opened no file chooser within ${waitMs}ms of the tap`));
    if (info.element === undefined) throw unsupported('the file chooser the control opened names no file input to take the files');
    const element = { sharedId: info.element.sharedId };
    await step.budget.send(() => tab.connection.send('input.setFiles', { context: info.context, element, files: [...files] }));
  } finally {
    stop();
  }
}

/**
 * The protocol's reference to the node's element, which only commands that
 * take an element (`input.setFiles`) need: the page hands the element back
 * from its registry, and the browser names it.
 */
async function sharedReference(step: Step): Promise<{ sharedId: string }> {
  const answer = await step.home.tab.connection.send('script.callFunction', {
    functionDeclaration: `(id, key) => { const found = globalThis[Symbol.for(key)]?.get(id)?.deref(); if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document'); return found; }`,
    target: { context: step.home.context },
    arguments: [{ type: 'string', value: step.home.pageId }, { type: 'string', value: REGISTRY_KEY }],
    awaitPromise: false,
    resultOwnership: 'none',
    serializationOptions: { maxDomDepth: 0 },
  });
  if (answer.type === 'exception') throw new Error(answer.exceptionDetails.text);
  const shared = (answer.result as { sharedId?: unknown }).sharedId;
  if (typeof shared !== 'string') throw new EngineError('ENGINE_FAILURE', 'the browser gave the element no shared id', { retryable: false });
  return { sharedId: shared };
}

async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const target = step.context.home(action.target);
  // The drag runs on the source tab's mouse: a point measured in another tab's viewport would drop somewhere else.
  if (target.tab !== step.home.tab) throw notActionable('the drop target is in another tab than the element dragged');
  if (step.context.touch) return await touchDragTo(step, target);
  await drag(
    step.budget,
    step.home.tab,
    await actionablePoint(step, true),
    () =>
      actionablePoint({ ...step, home: target }, false).catch((cause: unknown) => {
        if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
        }
        throw cause;
      }),
    undefined,
    step.home.context === target.context ? step.home.context : undefined,
    step.home.context === target.context ? step.home.pageId : undefined,
    () => actionablePoint(step, true),
  );
}

/**
 * Drags the node onto `target` with a finger, as XCUITest's
 * `press(forDuration:thenDragTo:)` does: the source is scrolled into view and
 * waited on, then the target is waited on where it is, since a finger that
 * holds the source cannot scroll to it. Both must be on screen, still, and
 * the topmost element at their points before the finger goes down; it then
 * holds `DRAG_HOLD_MS`, moves to the target, measured again then, and lifts.
 */
async function touchDragTo(step: Step, target: NodeHome): Promise<void> {
  await actionablePoint(step, true, { stable: true });
  const measure = (): Promise<ViewportPoint> => actionablePoint({ ...step, home: target }, false, { scroll: false, stable: true });
  const to = await measure();
  // The wait for the target can outlast a layout that moved the source, an animation that started on it, or an app that
  // disabled it: the source is waited on again, where it is.
  const from = await actionablePoint(step, true, { scroll: false, stable: true });
  // Measured again once the finger holds the source, as the mouse's drag does: an app may rearrange on the press (a list lifting the item).
  const retarget = (): Promise<ViewportPoint> =>
    measure().catch((cause: unknown) => {
      if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    });
  await touchDrag(step.budget, step.home.tab, step.home.context, false, { from, to }, { holdMs: DRAG_HOLD_MS, retarget });
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  if (step.context.touch) return await touchSwipeNode(step, action);
  const target = await actionableTarget(step, false);
  if (target.ownBox === null) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.home.tab, target.point, target.ownBox, action);
}

/**
 * A touch swipe on the node, as far as a wheel swipe on it scrolls, from the
 * part of its box its overflow-clipping ancestors, its frames and theirs, and
 * the viewport leave in view. The node is scrolled into view, and the box, the
 * path, and what is under the path's start are read again until the node and
 * its frames have stopped moving, the path is long enough for a pan, and a
 * touch at its start reaches the node through every frame on the way, mapped
 * through each as it renders (a transform that scales a frame included): an
 * overlay that passes is waited out, a node a sticky bar covers is scrolled to
 * the centre, and a layout that moves the node moves the path with it. Only
 * the start is checked, never the box's centre, which a node taller than its
 * frame can hold out of sight.
 */
async function touchSwipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const { tab, context } = step.home;
  let reason = 'it never became actionable';
  let route: SwipePath | undefined;
  let covered = false;
  const probe = async (): Promise<SwipePath | string> => {
    const state = await op(step, 'checkEnabled', false);
    if (!state.ok) return state.reason;
    // As in actionableTarget: no scroll goes out once the wait has ended, and a covered start scrolls the node to the centre.
    if (step.deadline.expired() || step.call.signal.aborted) return reason;
    if ((await whileWaiting(step, () => op(step, covered ? 'scrollIntoView' : 'scrollIntoViewIfNeeded'))) === ENDED || step.deadline.expired() || step.call.signal.aborted) return reason;
    // Each stability check waits up to two frames: one that would end past the wait's deadline leaves it to report what it waited for.
    const settled = await answerOr<{ readonly moving: boolean } | typeof ENDED>(op(step, 'stableBox'), step.deadline.remaining(), ENDED);
    if (settled === ENDED || step.call.signal.aborted) return reason;
    if (settled.moving) return 'it is still moving';
    const frames = await answerOr<Readiness | typeof ENDED>(framesStill(step), step.deadline.remaining(), ENDED);
    if (frames === ENDED || step.call.signal.aborted) return reason;
    if (!frames.ok) return frames.reason;
    const box = await op(step, 'box');
    const visible = await op(step, 'visibleBox');
    if (box === null || visible === null) return 'it has no box on screen to swipe';
    const metrics = await tab.call('metrics');
    const map = await tab.frameMap(context, undefined, true);
    if (map === undefined) throw stale('the frame the element is in went away');
    if (!map.exact) return TURNED_FRAME;
    if (map.scaleX === 0 || map.scaleY === 0) return 'the frame it is in is drawn with no width or height';
    // A wrapped inline element's box spans its lines, and its centre can fall between them: the swipe starts in its
    // first line when that is in view.
    const line = { left: Math.max(visible.x, box.x), top: Math.max(visible.y, box.y), right: Math.min(visible.x + visible.width, box.x + box.width), bottom: Math.min(visible.y + visible.height, box.y + box.height) };
    const part = line.right > line.left && line.bottom > line.top ? line : { left: visible.x, top: visible.y, right: visible.x + visible.width, bottom: visible.y + visible.height };
    // The part of the frame that the frames around it leave in view: a frame its parent clips shows only that much of the node.
    const left = Math.max(part.left, map.clip.left);
    const top = Math.max(part.top, map.clip.top);
    const right = Math.min(part.right, map.clip.right);
    const bottom = Math.min(part.bottom, map.clip.bottom);
    // A node its own document shows, but a frame around it or the viewport does not, is scrolled to the centre, which
    // scrolls the documents around it too.
    if (right <= left || bottom <= top) {
      covered = true;
      return 'the frames it is in leave none of it in view';
    }
    const corner = toTab(map, { x: left, y: top });
    const far = toTab(map, { x: right, y: bottom });
    const shown = clip({ x: Math.min(corner.x, far.x), y: Math.min(corner.y, far.y), width: Math.abs(far.x - corner.x), height: Math.abs(far.y - corner.y) }, metrics.width, metrics.height);
    if (shown === undefined) {
      covered = true;
      return 'it is outside the viewport';
    }
    // In a frame or a box a transform mirrors, the finger moves the way the content scrolls on screen.
    const vertical = action.direction === 'up' || action.direction === 'down';
    const drawn = await pageCall(tab.connection, context, 'drawn', step.home.pageId, vertical);
    const mirrored = (vertical ? map.scaleY * drawn.scaleY : map.scaleX * drawn.scaleX) < 0;
    const onScreen = mirrored ? { ...action, direction: OPPOSITE[action.direction] } : action;
    const found = touchSwipePath(shown, { width: box.width * Math.abs(map.scaleX), height: box.height * Math.abs(map.scaleY) }, onScreen, metrics);
    if (found === undefined) return `it has too little room on screen to swipe ${action.direction}`;
    // The finger goes down at the path's start, not the centre: something can cover the element there.
    const start = await reaches(step, found.from);
    covered = !start.ok;
    if (!start.ok) return `the swipe cannot start on it: ${start.reason}`;
    return found;
  };
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      route = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the swipe: ${reason}`),
  });
  if (route === undefined) throw notActionable(`the element cannot take the swipe: ${reason}`);
  await touchSwipe(step.budget, tab, context, false, route, action);
}

/** Scrolls the node's container to an edge, then waits for it to stay there, as content that loads on reaching the edge may move it. */
async function scrollTo(step: Step, action: ActionOf<'scrollTo'>): Promise<void> {
  await waitReady(step, 'checkConnected');
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => (await step.budget.send(() => op(step, 'scrollToEdge', action.edge))).atEdge,
    onTimeout: () => new EngineError('OPERATION_TIMEOUT', `the container did not stay at its ${action.edge} edge`, { retryable: false }),
  });
}

// --- pointer gestures at a point, which node and point actions share ---

/** Clicks at a point of the tab's viewport, which lands in the document of `context`, or with `frames` in a frame inside it. */
async function click(budget: Budget, tab: Tab, context: string, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[]; readonly frames?: boolean }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [], frames = false } = options;
  await closingOwnTab(budget, tab, { context, frames, type: 'pointerdown', skip: 0 }, () => budget.send(() => tab.mouse.click(at.x, at.y, button, clickCount, tab.keyboard.unheldValues(modifiers))));
}

/**
 * Runs a click or a key press, which reads nothing before it sends: one that
 * fails because its tab closed, as a click or a key that closes a popup does
 * before the rest of its input lands, succeeded once the browser confirms
 * it destroyed that tab, when the page reported the input's own press first.
 * One whose tab closed before that press reached the page, as on a
 * pointerenter, a modifier's keydown, or an earlier input in the queue,
 * fails as it did, and so does one whose tab the browser or its connection
 * going away closes unconfirmed: it may have committed. A tab that closed
 * before the input started fails the input: nothing of it reached the app.
 */
async function closingOwnTab(budget: Budget, tab: Tab, ownPress: Press, input: () => Promise<void>): Promise<void> {
  if (tab.closed) throw invalidState('the tab closed before the input was sent');
  const pressed = await watchPage(
    tab,
    ownPress.context,
    WATCH_PRESS,
    [
      { type: 'string', value: ownPress.type },
      { type: 'number', value: ownPress.skip },
      { type: 'number', value: budget.deadline.remaining() },
    ],
    ownPress.frames,
  );
  try {
    await input();
  } catch (cause) {
    if ((tab.closed || closedTab(cause)) && (await tabDestroyed(tab, budget)) && pressed.reported()) return;
    throw cause;
  } finally {
    pressed.stop();
  }
}

/**
 * Runs `watcher` in the document of `context` with a function that reports
 * through a channel of its own, then `args`. A report goes out as the page
 * makes it, so it arrives even from a tab the input it watches then closes,
 * before the browser says the tab closed. With `frames`, for an input at a
 * point, which lands in whatever document is drawn there, the watcher runs
 * in every frame inside that document too: each it starts in within
 * `FRAME_WATCH_MS`, since a frame still loading answers only once it loads.
 */
async function watchPage(tab: Tab, context: string, watcher: string, args: readonly Script.LocalValue[], frames = false): Promise<PageWatch> {
  watches += 1;
  const channel = `e2e-watch-${watches}`;
  let reported = false;
  const stop = tab.connection.on('script.message', (message) => {
    if (message.channel === channel) reported = true;
  });
  const start = (document: string): Promise<unknown> =>
    tab.connection.send('script.callFunction', {
      functionDeclaration: watcher,
      target: { context: document },
      arguments: [{ type: 'channel', value: { channel } }, ...args],
      awaitPromise: false,
      resultOwnership: 'none',
    });
  try {
    const within = (info: BrowsingContext.Info): string[] => (info.children ?? []).flatMap((child) => [child.context, ...within(child)]);
    const inside = frames ? (await tab.connection.send('browsingContext.getTree', { root: context })).contexts.flatMap(within) : [];
    // A frame that went away since the tree was read, or that cannot run the watcher yet, reports nothing: an input
    // that closes the tab from it fails as it did.
    const framesWatching = Promise.all(inside.map((frame) => start(frame).catch(() => undefined)));
    await Promise.all([start(context), answerOr(framesWatching, FRAME_WATCH_MS, undefined)]);
  } catch (cause) {
    stop();
    throw cause;
  }
  return {
    reported: () => reported,
    undo: () => {
      reported = false;
    },
    stop,
  };
}

/**
 * Whether the browser destroyed the tab, which it reports a moment after a
 * call to the closing tab fails: waited for up to `CLOSE_CONFIRM_MS`, never
 * past the operation's end. `context` is the document the call went to: a
 * frame's fails the same way when the app removed only that frame, so a tab
 * the browser still lists is not waited on. Nor is any once the connection
 * closed.
 */
async function tabDestroyed(tab: Tab, budget: Budget, context = tab.context): Promise<boolean> {
  if (tab.connection.closed) return false;
  if (context !== tab.context && !tab.closed) {
    const listed = await tab.connection.send('browsingContext.getTree', { root: tab.context, maxDepth: 0 }).then(
      () => true,
      () => false,
    );
    if (listed) return false;
  }
  const waitMs = Math.max(1, Math.min(CLOSE_CONFIRM_MS, budget.deadline.remaining()));
  return await withTimeout(
    tab.whenDestroyed.then(() => true),
    waitMs,
    () => new Error('the browser did not confirm that the tab closed'),
  ).catch(() => false);
}

async function hover(budget: Budget, tab: Tab, at: ViewportPoint): Promise<void> {
  await budget.send(() => tab.mouse.move(at.x, at.y));
}

/** Presses at a point and holds for `durationMs`, never past the operation's end, and releases whatever happens. */
async function longPress(budget: Budget, tab: Tab, at: ViewportPoint, durationMs = LONG_PRESS_MS): Promise<void> {
  await budget.send(() => tab.mouse.move(at.x, at.y));
  await budget.send(() => tab.mouse.down());
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.call.signal);
  } finally {
    await tab.mouse.up();
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the pointer
 * is down, through a move in between so drag handlers see motion before the
 * drop. With `htmlContext`, a drag that starts on a `draggable` element in
 * that browsing context is an HTML drag instead: the page fires its drag
 * events, since the protocol's pointer input starts no HTML drag in Chromium,
 * nor in Firefox for a paced swipe or inside an iframe. Those events are not
 * trusted, so an app that checks `isTrusted` on them ignores the drop.
 */
async function drag(
  budget: Budget,
  tab: Tab,
  from: ViewportPoint,
  target: () => Promise<ViewportPoint>,
  durationMs?: number,
  htmlContext?: string,
  htmlSourceId?: string,
  reacquireFrom?: () => Promise<ViewportPoint>,
): Promise<void> {
  const { mouse } = tab;
  let start = from;
  await budget.send(() => mouse.move(start.x, start.y));
  if (htmlContext !== undefined) {
    const fromMap = await tab.frameMap(htmlContext);
    if (fromMap === undefined) throw stale('the frame the element is in went away');
    const localFromX = (start.x - fromMap.x) / fromMap.scaleX;
    const localFromY = (start.y - fromMap.y) / fromMap.scaleY;
    // Capture the actual draggable source element before `target()` can scroll a located wrapper offscreen.
    const prepared = await budget.send(() =>
      htmlSourceId === undefined
        ? pageCall(tab.connection, htmlContext, 'prepareHtmlDrag', localFromX, localFromY)
        : pageCall(tab.connection, htmlContext, 'prepareHtmlDrag', localFromX, localFromY, htmlSourceId),
    );
    if (prepared !== 'none') {
      const to = await target();
      const toMap = await tab.frameMap(htmlContext);
      if (toMap === undefined) throw stale('the frame the element is in went away');
      const [localToX, localToY] = [(to.x - toMap.x) / toMap.scaleX, (to.y - toMap.y) / toMap.scaleY];
      const dragSource = typeof prepared === 'string' ? prepared : htmlSourceId;
      const dragged = await budget.send(() =>
        dragSource === undefined
          ? pageCall(tab.connection, htmlContext, 'htmlDrag', localFromX, localFromY, localToX, localToY)
          : pageCall(tab.connection, htmlContext, 'htmlDrag', localFromX, localFromY, localToX, localToY, dragSource),
      );
      if (dragged === 'dropped' || dragged === 'refused') {
        await budget.send(() => mouse.move(to.x, to.y));
        return;
      }
      // `target()` above may have scrolled an offscreen drop zone into view and moved the source away from `start`.
      // Reacquire the source point before pressing down for the pointer-drag fallback.
      if (reacquireFrom !== undefined) {
        start = await reacquireFrom();
        await budget.send(() => mouse.move(start.x, start.y));
      }
    }
    // An app that cancels `dragstart` follows the pointer itself (a sortable list), so the drag is the pointer's. The pointer's own
    // drag fires `dragstart` once more, which the app cancels again.
  }
  await budget.send(() => mouse.down());
  try {
    // Measured again: an app may rearrange on the press (a list lifting the item).
    const to = await target();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let index = 1; index <= steps; index += 1) {
      await budget.send(() => mouse.move(start.x + ((to.x - start.x) * index) / steps, start.y + ((to.y - start.y) * index) / steps));
      if (durationMs !== undefined) await sleep(durationMs / steps, budget.call.signal);
    }
    await budget.send(() => mouse.move(to.x, to.y));
  } finally {
    await mouse.up();
  }
}

// --- touch gestures at a point, for `bidi({ touchscreen: true })` ---

/**
 * Runs one touch gesture with `modifiers` held from before it reads where to
 * touch until its finger lifts, so a page that changes as a modifier goes
 * down is read as the touch finds it. The gesture puts its finger down with
 * `touch`, which counts the finger as down once the call that puts it down
 * goes out, since a call that failed may still have reached the page: any
 * failure from then on lifts it, the protocol having no cancel. A tab that
 * closes once the finger went down (a button that closes it on touchstart)
 * closed because of the gesture, which is done, once the browser confirms it
 * destroyed that tab and the document of `context`, or with `frames` a
 * frame inside it, reported the finger's pointerdown first. One that closed before that, as on a modifier the
 * gesture pressed, fails, and so does one the browser or its connection going
 * away cut off wherever it was, which may have committed. One that closed
 * before the gesture took no input.
 */
async function touchGesture(budget: Budget, tab: Tab, context: string, frames: boolean, modifiers: readonly string[], gesture: (touch: Touch) => Promise<void>): Promise<void> {
  const { touchscreen } = tab;
  if (tab.closed) throw invalidState('the tab closed before the finger went down');
  const pressed = await watchPage(
    tab,
    context,
    WATCH_PRESS,
    [
      { type: 'string', value: 'pointerdown' },
      { type: 'number', value: 0 },
      { type: 'number', value: budget.deadline.remaining() },
    ],
    frames,
  );
  // Input the tab takes: a modifier's keydown, which goes down before the finger, or the finger itself.
  let touched = false;
  const touch: Touch = async (at, held) => {
    if (tab.closed) {
      if (touched) throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the tab closed after the gesture had sent input, before its next touch', { retryable: false });
      throw invalidState('the tab closed before the finger went down');
    }
    try {
      if (held === undefined) {
        await budget.send(() => {
          touched = true;
          return touchscreen.tap(at.x, at.y);
        });
        return;
      }
      await budget.send(() => {
        touched = true;
        return touchscreen.down(at.x, at.y);
      });
      await held();
      await budget.send(() => touchscreen.up());
    } catch (cause) {
      // A lift that fails too, as on a dropped connection, must not hide why the gesture failed.
      await touchscreen.up().catch(() => undefined);
      throw cause;
    }
  };
  try {
    // Unless a modifier goes down, nothing is sent before the point is read, so a node that goes stale meanwhile is still one to retry.
    await withModifiers(budget, tab, modifiers, () => gesture(touch), () => {
      touched = true;
    });
  } catch (cause) {
    if ((tab.closed || closedTab(cause)) && (await tabDestroyed(tab, budget)) && pressed.reported()) return;
    throw cause;
  } finally {
    pressed.stop();
  }
}

/**
 * Waits `ms` with a finger down, never past `RELEASE_MARGIN_MS` before the
 * operation's end, so the lift lands before the step fails: a wait the
 * operation cuts short fails with `OPERATION_TIMEOUT`.
 */
async function holdFinger(budget: Budget, ms: number): Promise<void> {
  const held = Math.min(ms, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  await sleep(held, budget.call.signal);
  if (held < ms) throw new EngineError('OPERATION_TIMEOUT', `the touch was lifted after ${Math.round(held)}ms of ${ms}ms: the step's timeout ran out`, { retryable: false });
}

/** `count` taps of one finger at the point `point` answers once `modifiers` are held, one call each, each checked against the operation's end. */
async function touchTap(budget: Budget, tab: Tab, context: string, frames: boolean, point: () => Promise<ViewportPoint>, count: number, modifiers: readonly string[]): Promise<void> {
  await touchGesture(budget, tab, context, frames, modifiers, async (touch) => {
    const at = await point();
    for (let sent = 0; sent < count; sent += 1) await touch(at);
  });
}

/**
 * Holds a finger at the point `point` answers for `durationMs`, then lifts
 * it. A hold that does not fit in what is left of the operation fails before
 * the finger goes down, since a shorter touch reads as a tap; one the
 * operation cuts short anyway (a slow answer to the touch) is lifted then.
 */
async function touchLongPress(budget: Budget, tab: Tab, context: string, frames: boolean, point: () => Promise<ViewportPoint>, durationMs = LONG_PRESS_MS): Promise<void> {
  await touchGesture(budget, tab, context, frames, [], async (touch) => {
    const at = await point();
    const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
    if (durationMs > left) throw new EngineError('OPERATION_TIMEOUT', `the press of ${durationMs}ms does not fit in the ${Math.max(0, Math.round(left))}ms left of the step's timeout`, { retryable: false });
    await touch(at, () => holdFinger(budget, durationMs));
  });
}

/**
 * Puts a finger down at `route.from` in the document of `context`, holds it
 * there for `holdMs` when given, moves it to `route.to`, or to the point
 * `retarget` answers once the hold is over, and lifts it; paced over
 * `durationMs` when given. A hold that does not fit in what is left of the
 * operation fails before the finger goes down, as a long press does. With
 * `settle`, the finger rests before its last move, so it lifts slowly and the
 * browser adds no fling. Every wait is bound by the operation's end, and
 * every move passes the budget's check.
 */
async function touchDrag(
  budget: Budget,
  tab: Tab,
  context: string,
  frames: boolean,
  route: SwipePath,
  options: { readonly holdMs?: number; readonly durationMs?: number; readonly settle?: boolean; readonly retarget?: () => Promise<ViewportPoint> },
): Promise<void> {
  const { touchscreen } = tab;
  const { from } = route;
  const { holdMs, durationMs, settle = false, retarget } = options;
  const steps = durationMs === undefined ? TOUCH_STEPS : Math.max(2, Math.round(durationMs / FRAME_MS));
  const move = (point: ViewportPoint): Promise<void> => budget.send(() => touchscreen.move(point.x, point.y));
  await touchGesture(budget, tab, context, frames, [], async (touch) => {
    const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
    if (holdMs !== undefined && holdMs > left) throw new EngineError('OPERATION_TIMEOUT', `the hold of ${holdMs}ms before the drag does not fit in the ${Math.max(0, Math.round(left))}ms left of the step's timeout`, { retryable: false });
    await touch(from, async () => {
      if (holdMs !== undefined) await holdFinger(budget, holdMs);
      const to = retarget === undefined ? route.to : await retarget();
      const started = performance.now();
      for (let index = 1; index <= steps; index += 1) {
        if (durationMs !== undefined) {
          // A move the browser answers late, as one that scrolls does, leaves the waypoints due meanwhile behind: the finger goes on
          // from the newest one due, so the drag keeps to its duration.
          index = Math.max(index, Math.min(steps, Math.floor(((performance.now() - started) * steps) / durationMs)));
          // A paced drag makes its last move at its full duration.
          await holdFinger(budget, Math.max(0, started + (durationMs * index) / steps - performance.now()));
        }
        if (settle && index === steps) await holdFinger(budget, TOUCH_REST_MS);
        await move(whole({ x: from.x + ((to.x - from.x) * index) / steps, y: from.y + ((to.y - from.y) * index) / steps }));
      }
    });
  });
}

/**
 * The path of one finger that scrolls the content under it in `direction` as
 * far as a wheel swipe of `box` scrolls it: the finger moves the other way,
 * that far and the slop Chromium takes before it scrolls. From `at` when
 * given, else centred on `area`, a pixel inside it; it ends where it gets to
 * inside the viewport. Undefined when the path is too short for the browser
 * to read as a pan.
 */
function touchSwipePath(area: Box, box: { readonly width: number; readonly height: number }, action: SwipeAction, viewport: { readonly width: number; readonly height: number }, at?: ViewportPoint): SwipePath | undefined {
  const { direction, momentum = 'none' } = action;
  const vertical = direction === 'up' || direction === 'down';
  const travel = Math.max(1, Math.round((vertical ? box.height : box.width) * WHEEL_SHARE[momentum])) + TOUCH_SLOP_PX;
  // Content scrolls down as the finger moves up.
  const [dx, dy] = direction === 'down' ? [0, -1] : direction === 'up' ? [0, 1] : direction === 'right' ? [-1, 0] : [1, 0];
  const inside = (value: number, start: number, extent: number): number => Math.min(start + extent - 1, Math.max(start + 1, value));
  const from = at ?? whole({ x: inside(area.x + area.width / 2 - (dx * travel) / 2, area.x, area.width), y: inside(area.y + area.height / 2 - (dy * travel) / 2, area.y, area.height) });
  const to = whole({ x: Math.min(viewport.width - 1, Math.max(1, from.x + dx * travel)), y: Math.min(viewport.height - 1, Math.max(1, from.y + dy * travel)) });
  return tooShort({ from, to }) ? undefined : { from, to };
}

/** Whether a finger's path is too short for the browser to read as a pan rather than a tap. */
function tooShort({ from, to }: SwipePath): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX;
}

/** A touch swipe in the tab, as far as a wheel swipe of the viewport scrolls: from `at` when given, else centred on the viewport. A path too short for a pan fails before the finger goes down. */
async function touchSwipeTab(budget: Budget, tab: Tab, action: SwipeAction, at?: ViewportPoint): Promise<void> {
  const { width, height } = await tab.call('metrics');
  const route = touchSwipePath({ x: 0, y: 0, width, height }, { width, height }, action, { width, height }, at);
  if (route === undefined) throw notActionable(`there is not enough room on screen for a touch swipe ${action.direction} from there`);
  await touchSwipe(budget, tab, tab.context, true, route, action);
}

/**
 * Swipes one finger along `route`, then waits a frame for the app to render
 * the scroll. Unless the swipe is fast, the finger rests before it lifts, so
 * the content stops where it did; a fast one lifts while it moves, and the
 * content flings on. A swipe that navigates the tab, or closes it once the
 * browser confirms it destroyed that tab, needs no frame; one whose browser
 * or connection goes away after the finger lifted may have scrolled, and
 * fails as one that may have committed.
 */
async function touchSwipe(budget: Budget, tab: Tab, context: string, frames: boolean, route: SwipePath, action: SwipeAction): Promise<void> {
  await touchDrag(budget, tab, context, frames, route, { settle: action.momentum !== 'fast' });
  try {
    await tab.call('nextFrame');
  } catch (cause) {
    if (isGone(cause)) return;
    if ((tab.closed || closedTab(cause)) && (await tabDestroyed(tab, budget))) return;
    throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the swipe went out, and its tab did not render the frame after it', { retryable: false, cause });
  }
}

/** A wheel scroll with the pointer at a point, its distance a share of `box` by momentum, then a frame for the app to render it. */
async function swipe(budget: Budget, tab: Tab, at: ViewportPoint, box: { readonly width: number; readonly height: number }, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[action.momentum ?? 'none']));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await tab.syncWheelFrame(budget);
  await budget.send(() => tab.mouse.wheelAt(at.x, at.y, deltaX, deltaY));
  await tab.call('nextFrame').catch(() => undefined);
}

/**
 * Runs `input` with `modifiers` held; one the test already holds stays the
 * test's. Each press passes the budget's check, and so does the input, which
 * sends through the budget itself: a gesture that reads its point first
 * counts as sent only once it sends. Every modifier that went down comes up,
 * last first, whatever happens, and each release is attempted whatever the
 * others do: one that fails fails the action, unless the input failed first.
 * `pressed` is told as each modifier's keydown goes out.
 */
async function withModifiers(budget: Budget, tab: Tab, modifiers: readonly string[], input: () => Promise<void>, pressed?: () => void): Promise<void> {
  const { keyboard } = tab;
  const held: string[] = [];
  let failed: { readonly cause: unknown } | undefined;
  try {
    for (const modifier of modifiers) {
      if (keyboard.holds(modifier)) continue;
      await budget.send(() => {
        held.push(modifier);
        pressed?.();
        return keyboard.down(modifier);
      });
    }
    budget.check();
    await input();
  } catch (cause) {
    failed = { cause };
  }
  const releases: unknown[] = [];
  for (const modifier of held.toReversed()) {
    await keyboard.up(modifier).catch((cause: unknown) => {
      releases.push(cause);
    });
  }
  if (failed !== undefined) throw failed.cause;
  const [release] = releases;
  if (release !== undefined) throw release;
}

/** A key as the keyboard presses it: the key and the modifiers held with it. */
function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseChord(key);
  if (parsed === undefined) throw unsupported(`Unknown key: ${JSON.stringify(key)}`);
  return parsed;
}
