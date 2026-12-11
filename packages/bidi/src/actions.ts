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
import { toTab, type NodeHome, type Tab } from './tab.ts';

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

/** A pointer action at a viewport point of the tab. */
export async function performAtPoint(tab: Tab, point: ViewportPoint, action: PointerAction, budget: Budget): Promise<void> {
  const at = whole(point);
  switch (action.kind) {
    case 'tap':
      return click(budget, tab, tab.context, at, { frames: true });
    case 'doubleTap':
      return click(budget, tab, tab.context, at, { clickCount: 2, frames: true });
    case 'secondaryTap':
      return click(budget, tab, tab.context, at, { button: 'right', frames: true });
    case 'hover':
      return hover(budget, tab, at);
    case 'longPress':
      return longPress(budget, tab, at, action.durationMs);
    case 'dragTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), undefined, tab.context);
    case 'swipeTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? SWIPE_TO_MS, tab.context);
    case 'swipe': {
      const metrics = await tab.call('metrics');
      return swipe(budget, tab, at, metrics, action);
    }
  }
}

/**
 * A swipe on the tab itself: a wheel where the pointer is, as the web engine
 * sends it, so a scrollable pane under the viewport's centre does not take a
 * gesture meant for the page. A pointer outside the viewport wheels from its
 * centre.
 */
export async function swipeTab(tab: Tab, action: ActionOf<'swipe'>, budget: Budget): Promise<void> {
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
 * `enabled` asks, scrolled into view, laid out with a box that holds still
 * for a frame, still enabled then, and the topmost thing at its centre (or a
 * label for it).
 */
async function actionableTarget(target: WaitTarget, enabled: boolean): Promise<{ readonly point: ViewportPoint; readonly ownBox: Box | null }> {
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
      whileWaiting<ActionableProbe>(target, () => op(target, 'probeActionable', enabled, recenter)),
      target.deadline.remaining(),
      ENDED,
    );
    if (checked === ENDED || target.call.signal.aborted) return reason;
    if (!checked.ok) {
      covered = checked.covered === true;
      return checked.reason;
    }
    if (topLevel) return { point: checked.point, ownBox: checked.ownBox };
    const map = await target.home.tab.frameMap(target.home.context, checked.point);
    if (map === undefined) throw stale('the frame the element is in went away');
    // A transform can settle: the frame is read again until the deadline, as an element that moves is.
    if (!map.exact) return 'a transform rotates, skews, or tilts the frame it is in, so no point of the frame maps to one point of the screen';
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

async function actionablePoint(target: WaitTarget, enabled: boolean): Promise<ViewportPoint> {
  return (await actionableTarget(target, enabled)).point;
}

/** Rounds a point to whole CSS pixels. */
function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const point = await actionablePoint(step, true);
  await click(step.budget, step.home.tab, step.home.context, point, {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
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
  const point = await actionablePoint(step, true);
  const { tab, context, pageId } = step.home;
  const changed = await watchPage(tab, context, WATCH_CHECKED, [
    { type: 'string', value: pageId },
    { type: 'string', value: REGISTRY_KEY },
    { type: 'boolean', value: want },
    { type: 'number', value: step.budget.deadline.remaining() },
  ]);
  let read = false;
  try {
    await click(step.budget, tab, context, point, {});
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
    const point = await actionablePoint(step, true);
    await click(step.budget, tab, step.home.context, point, {});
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

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const target = await actionableTarget(step, false);
  if (target.ownBox === null) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.home.tab, target.point, target.ownBox, action);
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

/** A key as the keyboard presses it: the key and the modifiers held with it. */
function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseChord(key);
  if (parsed === undefined) throw unsupported(`Unknown key: ${JSON.stringify(key)}`);
  return parsed;
}
