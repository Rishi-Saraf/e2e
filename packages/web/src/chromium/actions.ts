/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the call's budget. A node
 * action finds the point to act at in the page's viewport and makes the
 * gesture a point action makes there; page-side checks and writes run in
 * the node's own document. Under `web({ touchscreen: true })` the taps and
 * gestures are a finger's, while a tap the test asked to click (`pointer:
 * 'mouse'`), a hover, and a secondary tap stay the mouse's.
 */

import { statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { CLOSED_SHADOW_ROOTS_KEY } from '../closed-shadow.ts';
import { scrollTimeout } from '../scroll-to.ts';
import { scrollDelta, scrollExtent } from '../support.ts';
import { mimeTypeForPath } from './mime.ts';
import {
  CallBudget,
  EngineError,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  pollCondition,
  sleep,
  TestError,
  type CallFailureTranslation,
  type Deadline,
  type EngineActions,
  type EngineCall,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineTypeOptions,
  type KeyModifier,
  type LocatorAction,
  type NodeRef,
  type PointerAction,
  type ScrollDirection,
  type SwipeAction,
  type ViewportPoint,
  withTimeout,
} from '@e2e-dev/core/engine';
import { actionableTarget, beforeDeadline, confirmUnderPointer, ENDED, op, requireEditableFocus, RETRY_ALIGNS, toPage, waitFrames, waitReady, whole, type ActionableTarget, type Box, type NodeTarget } from './actionability.ts';
import type { Session } from './cdp/connection.ts';
import type { MouseButton } from './cdp/input.ts';
import { classifyCdpActionError, classifyCdpInputError, isDisconnectedError, isPreMutationDetached, isStaleProtocolError, lostFocus, notActionable, stale } from './errors.ts';
import { nextFrame, reportChecked, type NodeOps } from './in-page/node-ops.ts';
import { locate } from './locate.ts';
import { newObjectGroup, WORLD_NAME, type CdpPage } from './page.ts';
import { ROOT_NODE_ID, type CdpRefRegistry, type RefHome } from './read.ts';

/** The locator actions this engine performs: the base kinds and the later ones it lists, with held modifiers on a tap. */
export const WEB_ACTIONS: EngineActions = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'], modifiers: true };

/** The pointer actions this engine performs at a point. */
export const WEB_POINTER_ACTIONS: EnginePointerActions = { kinds: POINTER_ACTION_KINDS };

/** How long a long press holds the button when the action names no duration. */
const DEFAULT_LONG_PRESS_MS = 500;
/** How long before its call ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** Below this much budget no `scrollTo` jump starts: a jump is a round trip and a rendered frame. */
const MIN_JUMP_MS = 50;
/** The most bytes one upload carries to a browser on another machine: they cross the protocol in one message. */
const MAX_REMOTE_UPLOAD_BYTES = 50 * 1024 * 1024;
/** How long a paced touch drag (`swipeTo`) takes by default, matching Electron. */
const SWIPE_TO_MS = 300;
/** How far a finger moves before Chromium starts to scroll the content under it, in window pixels; the content never makes it up. */
const TOUCH_SLOP_PX = 15;
/** How long a touch drag holds its finger on the source before it moves, as the mobile engine's iOS drag does (agent-device's `coordinateDragHoldDuration`). */
const DRAG_HOLD_MS = 50;
/** How many moves an unpaced touch drag makes: enough for Chromium to read a pan rather than a jump. */
const TOUCH_STEPS = 8;
/** The shortest swipe Chromium reads as a pan rather than a tap, in window pixels. */
const MIN_TOUCH_SWIPE_PX = 16;
/** How long a finger rests for Chromium to take it to have stopped: past the 40ms after which it does. */
const TOUCH_REST_MS = 60;
/** The most of its box one drag of a touch swipe scrolls, as the mobile engine's drags do: a longer swipe is several equal drags. */
const MAX_DRAG_SHARE = 0.65;

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/** Where a finger goes down and where it lifts. */
type SwipePath = { readonly from: ViewportPoint; readonly to: ViewportPoint };

/** Puts one finger down at a point, runs `held` while it is down with what moves that finger, and lifts it. */
type Touch = (at: ViewportPoint, held?: (move: (to: ViewportPoint) => Promise<void>) => Promise<void>) => Promise<void>;

/** One action on one node: the node, and the budget its input goes through. */
interface Step extends NodeTarget {
  readonly registry: CdpRefRegistry;
  /** Where the ref binds, with the locator that named it alone when one did. */
  readonly home: RefHome;
  readonly budget: CallBudget;
  /** The browser runs on another machine: it reads no path of this one. */
  readonly remote: boolean;
  /** Taps and gestures are a finger's: `web({ touchscreen: true })`. */
  readonly touchscreen: boolean;
}

/** What a multi-command gesture checks before each new input: the call's signal, and its budget, which can end with the signal not aborted. */
function gesture(budget: CallBudget): { readonly signal: AbortSignal; readonly check: () => void } {
  return { signal: budget.call.signal, check: () => budget.check() };
}

/**
 * A budget for input to one tab. The tab can close while the call awaits a
 * read: the pipe hands over a reply and the tab's detach in one chunk, so the
 * call resumes on a closed tab and its first input is refused before it goes
 * out. Marked sent, that refusal would read as an input that closed its own
 * tab, which a caller counts as done. The first input on a closed tab fails
 * as a closed tab instead. A later one still counts as sent, since an
 * earlier input can have closed the tab.
 */
class TabBudget extends CallBudget {
  constructor(
    private readonly page: CdpPage,
    call: EngineCall,
    label: string,
    translate: CallFailureTranslation,
  ) {
    super(call, label, translate);
  }

  override send<T>(input: () => Promise<T>): Promise<T> {
    if (!this.sent && this.page.isClosed()) {
      this.check();
      throw new EngineError('INVALID_STATE', `${this.label}: the tab closed before the input went out`, { retryable: false });
    }

    return super.send(input);
  }
}

/**
 * The element a ref names now: for a single-match located ref, the one
 * element its locator matches, which a re-render can have replaced; for any
 * other ref, the element it was given for. Stale when the locator matches
 * none or several.
 */
async function currentMatch(page: CdpPage, registry: CdpRefRegistry, home: RefHome, deadline: Deadline, signal: AbortSignal): Promise<Pick<RefHome, 'frameId' | 'registryId'>> {
  const { unique } = home;
  if (unique === undefined) return home;
  const { homes = [] } = await locate(page, unique.expression, {
    registry,
    settings: unique.settings,
    deadline: Date.now() + Math.max(1, deadline.remaining()),
    signal,
    store: false,
  });
  const [match] = homes;
  if (homes.length !== 1 || match === undefined) {
    throw stale(homes.length > 1 ? 'the locator now matches more than one element' : 'the located element changed before the action ran');
  }
  return match;
}

/** Confirms a single-match located ref still uniquely names the same element before acting on it. */
async function verifyUnique(page: CdpPage, registry: CdpRefRegistry, home: RefHome, deadline: Deadline, signal: AbortSignal): Promise<void> {
  const match = await currentMatch(page, registry, home, deadline, signal);
  if (match.frameId !== home.frameId || match.registryId !== home.registryId) throw stale('the located element changed before the action ran');
}

/**
 * Performs one locator action on the node a ref names. A `swipe` on the
 * observation root is the viewport swipe and a `scrollTo` on it scrolls the
 * page; any other action on the root acts on the document element. Stale
 * when the ref no longer binds; `ACTION_MAY_HAVE_COMMITTED` once input may
 * have reached the app. With `options.remote` the browser runs on another
 * machine, so `setInputFiles` carries the files' bytes instead of their
 * paths. With `options.touchscreen` taps and gestures are a finger's.
 */
export function performOnNode(page: CdpPage, registry: CdpRefRegistry, ref: NodeRef, action: LocatorAction, call: EngineCall, options?: { readonly remote?: boolean; readonly touchscreen?: boolean }): Promise<void> {
  const budget = new TabBudget(page, call, action.kind, (cause, _label, committed) => classifyCdpActionError(cause, action, committed));
  const touchscreen = options?.touchscreen === true;
  return budget.run(async () => {
    if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) return touchscreen ? touchSwipePage(page, budget, action) : swipeViewport(page, budget, action);
    const home = registry.lookup(ref);
    const step: Step = { page, frameId: home.frameId, registryId: home.registryId, call: budget.call, deadline: budget.waits, registry, home, budget, remote: options?.remote === true, touchscreen };
    if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) return scrollTo(step, action, true);
    await verifyUnique(page, registry, home, budget.waits, budget.call.signal);
    return act(step, action);
  });
}

/** Only DOM commands need a remote object handle. Release it in the session that owns it. */
async function withHandle(step: Step, run: (objectId: string) => Promise<void>, chooser?: { frameId: string; backendNodeId: number }): Promise<void> {
  const objectGroup = newObjectGroup();
  const frameId = chooser?.frameId ?? step.frameId;
  try {
    const objectId = chooser === undefined
      ? await step.page.resolveRegistryId(frameId, step.registryId, objectGroup)
      : await step.page.resolveBackendNode(frameId, chooser.backendNodeId, objectGroup);
    await run(objectId);
  } finally {
    step.page.releaseGroup(frameId, objectGroup);
  }
}

/**
 * Runs a mutating `NodeOps` call through `budget`: frame and world setup runs
 * before marking input sent, and a pre-mutation detachment withdraws the mark
 * (when nothing earlier in the call sent input) so the harness retries as
 * `NODE_STALE` instead of reporting `ACTION_MAY_HAVE_COMMITTED`.
 */
async function sendOp<K extends keyof NodeOps>(
  budget: CallBudget,
  target: Pick<NodeTarget, 'page' | 'frameId' | 'registryId'> | { readonly page: CdpPage; readonly frameId: string; readonly objectId: string },
  name: K,
  ...args: Parameters<NodeOps[K]>
): Promise<Awaited<ReturnType<NodeOps[K]>>> {
  const alreadySent = budget.sent;
  try {
    const dispatch = <T>(input: () => Promise<T>): Promise<T> => budget.send(input);
    return 'objectId' in target
      ? await target.page.callNodeOp(target.frameId, target.objectId, name, args, dispatch)
      : await target.page.callRegistryOp(target.frameId, target.registryId, name, args, dispatch);
  } catch (cause) {
    if (!alreadySent && isPreMutationDetached(cause)) budget.withdraw();
    throw cause;
  }
}

/** Retargets a field action from a `<label>` (or text inside one) to its associated control. */
async function followLabel(step: Step): Promise<Step> {
  const controlId = await step.page.followLabel(step.frameId, step.registryId);
  return controlId === null ? step : { ...step, registryId: controlId };
}

function act(step: Step, action: LocatorAction): Promise<void> {
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return hover(step);
    case 'longPress':
      return step.touchscreen ? touchLongPressNode(step, action.durationMs) : longPressNode(step, action.durationMs);
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => sendOp(step.budget, step, 'blur'));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return followLabel(step).then((target) => fill(target, action.kind === 'fill' ? action.value : ''));
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action.key);
    case 'selectOption':
      return followLabel(step).then((target) => selectOption(target, action));
    case 'setInputFiles':
      return step.remote ? readForRemote(resolvePaths(action.paths)).then((upload) => setInputFiles(step, upload)) : setInputFiles(step, resolvePaths(action.paths));
    case 'setInputFilePayloads':
      return setInputFiles(step, { kind: 'payloads', files: action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') })) });
    case 'dragTo':
      return step.touchscreen ? touchDragTo(step, action) : dragTo(step, action);
    case 'swipe':
      return step.touchscreen ? touchSwipeNode(step, action) : swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action, false);
  }
}

/**
 * One pointer action at a point in the page's viewport, with nothing
 * resolved behind it: the page decides what the gesture lands on, as it does
 * for a person. With `touchscreen` the taps and gestures are a finger's,
 * unless a tap asks to click (`pointer: 'mouse'`).
 */
export function performAtPoint(page: CdpPage, point: ViewportPoint, action: PointerAction, call: EngineCall, touchscreen = false): Promise<void> {
  const label = `${action.kind} at point`;
  const budget = new TabBudget(page, call, label, classifyCdpInputError);
  return budget.run(async () => {
    const at = whole(point);
    switch (action.kind) {
      case 'tap':
        return touchscreen && action.pointer !== 'mouse' ? touchTap(page, budget, at, 1) : click(page, budget, at, {});
      case 'doubleTap':
        return touchscreen ? touchTap(page, budget, at, 2) : click(page, budget, at, { clickCount: 2 });
      case 'secondaryTap':
        return click(page, budget, at, { button: 'right' });
      case 'hover':
        return budget.send(() => page.mouse.move(at.x, at.y));
      case 'longPress':
        return touchscreen ? touchLongPress(page, budget, () => Promise.resolve(at), action.durationMs) : longPress(page, budget, at, action.durationMs);
      case 'dragTo':
        if (touchscreen) return touchDrag(page, budget, { from: at, to: whole(action.target) }, { holdMs: DRAG_HOLD_MS });
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)));
      case 'swipeTo': {
        const to = whole(action.target);
        if (!touchscreen) return pointerDrag(page, budget, at, () => Promise.resolve(to), action.durationMs ?? 0);
        if (Math.hypot(to.x - at.x, to.y - at.y) < MIN_TOUCH_SWIPE_PX / (await zoomOf(page))) throw notActionable('the requested touch swipe path is too short for Chromium to read as a pan');
        return touchDrag(page, budget, { from: at, to }, { durationMs: action.durationMs ?? SWIPE_TO_MS });
      }
      case 'swipe':
        if (touchscreen) return touchSwipePage(page, budget, action, at);
        return swipeAt(page, budget, at, action);
    }
  });
}

/**
 * Types into whatever holds focus, refusing when nothing that takes
 * keystrokes does. `replace` selects the focused field's whole content in
 * the page and deletes it first.
 */
export function dispatchTypeText(page: CdpPage, { text, replace }: EngineTypeOptions, call: EngineCall): Promise<void> {
  const budget = new TabBudget(page, call, 'keyboard.type', classifyCdpInputError);
  return budget.run(async () => {
    const objectGroup = newObjectGroup();
    const focused = await requireEditableFocus(page, objectGroup);
    try {
      if (replace === true) {
        // Selected in the page rather than with a shortcut, whose binding differs by platform. Focus that left meanwhile would take the Delete.
        if (!(await sendOp(budget, { page, frameId: focused.frameId, objectId: focused.objectId }, 'selectAll'))) throw lostFocus();
        await budget.send(() => page.keyboard.press('Delete', gesture(budget)));
      }
      await budget.send(() => page.keyboard.type(text, gesture(budget)));
    } finally {
      page.releaseGroup(focused.frameId, objectGroup);
    }
  });
}

/** Sends one key, its modifiers held, to whatever holds focus. */
export function pressKey(page: CdpPage, { key, modifiers = [] }: EnginePressOptions, call: EngineCall): Promise<void> {
  const budget = new TabBudget(page, call, 'keyboard.press', classifyCdpInputError);
  return budget.run(() => budget.send(() => page.keyboard.press(chord(key, modifiers), gesture(budget))));
}

/** A key with its modifiers, in the chord form the keyboard presses. */
function chord(key: string, modifiers: readonly KeyModifier[]): string {
  return [...modifiers, key].join('+');
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const taps = action.kind === 'multiTap' ? action.count : 1;
  const clickCount = action.kind === 'doubleTap' ? 2 : taps;
  const modifiers = action.modifiers ?? [];
  if (step.touchscreen && action.kind !== 'secondaryTap' && action.pointer !== 'mouse') return touchTapNode(step, clickCount, modifiers);
  await clickNode(step, await actionableTarget(step, true), { clickCount, button: action.kind === 'secondaryTap' ? 'right' : 'left', modifiers });
}

/**
 * The tap a check or a file chooser makes on the step's node: a finger's on a
 * touchscreen, else a left click. `skip`, read once the node is actionable,
 * just before the tap, answers true to make no tap.
 */
async function primaryTap(step: Step, skip?: () => Promise<boolean>): Promise<void> {
  if (step.touchscreen) return touchTapNode(step, 1, [], skip);
  const target = await actionableTarget(step, true);
  if (skip !== undefined && (await skip())) return;
  await clickNode(step, target, {});
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await sendOp(step.budget, step, 'focus')) === 'moved') throw lostFocus();
}

/**
 * Scrolls the element into view once it lays out a box, as Playwright does:
 * one of no size counts, and it is scrolled once, so a lazy loader that fills
 * the element as it comes into view does not scroll it again.
 */
async function scrollIntoView(step: Step): Promise<void> {
  const noBox = 'it lays out no box (display: none, or not in the page)';
  let reason = noBox;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const { box, moving } = await op(step, 'stableBox');
      // A box of no size (an empty element) still has a place to scroll to.
      if (box === null) {
        reason = noBox;
        // The read above can answer after the call ended: nothing more scrolls then.
        step.budget.check();
        return op(step, 'scrollIntoViewIfNeeded');
      }
      if (moving) {
        reason = 'it is still moving';
        return false;
      }
      // The browser's own scroll, as Playwright's: an element with display: contents scrolls by what lays out its content.
      const frame = step.page.frame(step.frameId);
      if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the element is in went away', { retryable: true });
      return withHandle(step, (objectId) => step.budget.send(() => frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId }))).then(() => true, (cause: unknown) => {
        if (!(cause instanceof Error) || !/layout object/i.test(cause.message)) throw cause;
        step.budget.check();
        return op(step, 'scrollIntoViewIfNeeded');
      });
    },
    onTimeout: () => notActionable(`the element cannot be scrolled into view: ${reason}`),
  });
}

/**
 * Date, time, color, and range inputs take their value directly; a text
 * field is focused and selected in the page (draining async focus redirects
 * and re-checking ancestor iframes before input), then filled through CDP
 * `Input.insertText` (or `Delete` when clearing), which dispatches a trusted,
 * cancellable `beforeinput` event without sending keystrokes to page key
 * listeners.
 */
async function fill(step: Step, value: string): Promise<void> {
  const { budget, page } = step;
  await waitReady(step, 'checkEditable');
  const inSubframe = step.frameId !== page.mainFrame;
  const outcome = await sendOp(budget, step, 'fillValue', value);
  if (outcome.kind === 'set') {
    if (!outcome.result.ok) throw notActionable(outcome.result.reason);
    return;
  }
  if (outcome.kind === 'lostFocus') throw lostFocus();
  if (outcome.kind === 'inserted') return;
  if (inSubframe) {
    const ancestor = await page.checkFrameAncestors(step.frameId);
    if (!ancestor.ok) throw notActionable(`the element cannot take the action: ${ancestor.reason}`);
  }
  if (outcome.kind === 'applySet') {
    const committed = await sendOp(budget, step, 'commitSetValue', outcome.value);
    if (!committed.ok) throw notActionable(committed.reason);
    return;
  }
  if (value === '') await budget.send(() => page.keyboard.press('Delete', gesture(budget)));
  else await budget.send(() => page.keyboard.insertText(value));
}

/** The binding every check reports through, with the id of its own watch: a binding stays in its world once added. */
const CHECKED_BINDING = '__e2e_checked';

/** Sessions that already registered `CHECKED_BINDING` for `WORLD_NAME`: one registration covers reloads and future isolated worlds on that session. */
const checkedBindings = new WeakMap<Session, Promise<void>>();

/** Registers `CHECKED_BINDING` once per CDP session, deduplicating concurrent callers and clearing failed attempts. */
function ensureCheckedBinding(session: Session): Promise<void> {
  let pending = checkedBindings.get(session);
  if (pending === undefined) {
    pending = session.send('Runtime.addBinding', { name: CHECKED_BINDING, executionContextName: WORLD_NAME }).catch((cause: unknown) => {
      if (checkedBindings.get(session) === pending) checkedBindings.delete(session);
      throw cause;
    });
    checkedBindings.set(session, pending);
  }
  return pending;
}

/** How many checks this process watched: each reports with an id of its own. */
let watches = 0;

/**
 * Watches the native box `control` for its first change until `stop`: the
 * page reports the box's checked state through a binding only the engine's
 * isolated world has. A report sent before the change closes the tab arrives
 * before the browser detaches the tab's session. `reported` is undefined
 * until a report arrives. Calling `stop` unsubscribes on Node and removes the
 * page-side listener and timer immediately when the page is still open.
 */
async function watchChecked(control: Step): Promise<{ readonly reported: () => boolean | undefined; readonly stop: () => void }> {
  const { page, frameId } = control;
  const frame = page.frame(frameId);
  if (frame === undefined) throw stale('the frame the element is in went away');
  const { session } = frame;
  const id = String(++watches);
  let reported: boolean | undefined;
  let cleanupId: string | undefined;
  let stopped = false;
  const unsubscribe = session.on('Runtime.bindingCalled', (event) => {
    if (event.name !== CHECKED_BINDING) return;
    if (event.payload === `${id}:1`) reported = true;
    else if (event.payload === `${id}:0`) reported = false;
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    if (cleanupId === undefined) return;
    const handle = cleanupId;
    cleanupId = undefined;
    if (page.isClosed()) return;
    if (reported !== undefined) {
      page.releaseObject(session, handle);
      return;
    }
    void session.send('Runtime.callFunctionOn', {
      objectId: handle,
      functionDeclaration: 'function() { this(); }',
      returnByValue: true,
    }).catch(() => undefined).finally(() => page.releaseObject(session, handle));
  };
  const objectGroup = newObjectGroup();
  try {
    await ensureCheckedBinding(session);
    const executionContextId = await page.ensureIsolatedWorld(frameId);
    const backendNodeId = await page.backendNodeOf(frameId, await page.resolveRegistryId(frameId, control.registryId, objectGroup));
    const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
    if (object.objectId === undefined) throw stale(`node ${control.registryId} is no longer in the page`);
    const cleanup = await page.callFunction(
      frameId,
      reportChecked.toString(),
      [{ objectId: object.objectId }, { value: CHECKED_BINDING }, { value: id }, { value: Math.max(1, control.budget.deadline.remaining()) }],
      { world: 'isolated', returnByValue: false },
    );
    cleanupId = cleanup.objectId;
  } catch (cause) {
    stop();
    throw cause;
  } finally {
    page.releaseGroup(frameId, objectGroup);
  }
  return { reported: () => reported, stop };
}

/**
 * Sets a checkbox, switch, or radio with one click, then polls its state
 * until the deadline, so a control that commits after an await passes and
 * one that never changes fails. A control gone by the first read took the
 * click (an app that swaps a picked radio for its selected view); one that
 * goes later, still in its old state, fails. A tab that closes once the
 * click went out, as a popup whose Done checkbox closes it does, cannot be
 * read: the click counts as done only when the page reported the native box
 * in the wanted state on its change (`reportChecked`). A box that cancelled
 * the click, one whose change handler set it back or stopped the change, a
 * control that is no native box, and a tab that closes after a read found
 * the control unchanged, fail the action.
 */
async function setChecked(step: Step, want: boolean): Promise<void> {
  const { page, budget } = step;
  const verb = want ? 'check' : 'uncheck';
  const control = await followLabel(step);
  const initial = await op(control, 'checkState', want);
  if (initial.kind === 'none') throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${verb}`);
  if (initial.kind === 'already') return;
  if (initial.kind === 'radio') throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  if (control !== step) await waitReady(control, 'checkControlEnabled');
  const unchanged = (detail = ''): EngineError => notActionable(`${verb} clicked the control but its checked state did not change${detail}`);
  const watch = initial.native ? await watchChecked(control) : undefined;
  // A browser that went away closed every tab with it, and says nothing of the box.
  const tabClosed = (): boolean => page.isClosed() && !page.connection.isClosed();
  // The failure of a click whose tab closed with no report of the wanted state: a click that went out can have
  // changed nothing, as one a handler cancels.
  const closedFailure = (): EngineError => watch?.reported() === undefined
    ? notActionable(`${verb} clicked the control, but its tab closed before its checked state could be read`)
    : unchanged(' before its tab closed');
  try {
    try {
      // The app can set the state while the control waits to become actionable, as a settings page that enables a box
      // once it loaded the saved value does: a click then would reverse it. The poll below reads it as done.
      await primaryTap(step, async () => (await op(control, 'checkState', want)).kind === 'already');
    } catch (cause) {
      // A tab that closed before the click went out, as while its box was still disabled, says nothing of a change:
      // the click's own failure says why it never went out.
      if (!tabClosed() || !budget.sent) throw cause;
      if (watch?.reported() === want) return;
      throw closedFailure();
    }
    let first = true;
    await pollCondition({
      deadline: step.deadline,
      signal: step.call.signal,
      negated: false,
      evaluate: async () => {
        const firstRead = first;
        first = false;
        try {
          return (await op(control, 'readChecked')) === want;
        } catch (cause) {
          // An iframe's session can detach just before its tab's own: one round trip on the tab's session lets a
          // detach already on its way arrive, so a closing tab is not taken for an iframe that went away.
          if (control.frameId !== page.mainFrame && !page.isClosed() && (isStaleProtocolError(cause) || isDisconnectedError(cause))) {
            await page.session.send('Runtime.evaluate', { expression: '0', returnByValue: true }).catch(() => undefined);
          }
          if (tabClosed()) {
            // A read that found the box unchanged came first: the tab closing later does not change it back.
            if (!firstRead) throw unchanged(' before its tab closed');
            if (watch?.reported() === want) return true;
            throw closedFailure();
          }
          if (!isStaleProtocolError(cause) && !isDetached(cause)) throw cause;
          if (firstRead) return true;
          throw unchanged(' before the control was replaced');
        }
      },
      onTimeout: () => unchanged(),
    });
  } finally {
    watch?.stop();
  }
}

/** Whether a node op refused a node that left its document. */
function isDetached(cause: unknown): boolean {
  return cause instanceof Error && /detached|not in the document|no longer in the/i.test(cause.message);
}

async function press(step: Step, key: string): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await sendOp(step.budget, step, 'focus', true)) === 'moved') throw lostFocus();
  await step.budget.send(() => step.page.afterAction(
    () => step.page.keyboard.press(key, gesture(step.budget)),
    Math.max(1, step.deadline.remaining()),
    step.call.signal,
  ));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
  const outcome = await sendOp(step.budget, step, 'selectOption', option);
  if (!outcome.ok) throw notActionable(outcome.reason);
}

/** One file as the page is given it. */
interface FilePayload {
  readonly name: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly lastModified?: number;
  readonly relativePath?: string;
}

/** Files for an upload: paths on this machine, or in-memory payloads. `carried` is set for a browser on another machine: the files' bytes, none for a directory. */
type Upload =
  | { readonly kind: 'paths'; readonly paths: readonly string[]; readonly directory: boolean; readonly carried?: readonly FilePayload[] }
  | { readonly kind: 'payloads'; readonly files: readonly FilePayload[] };

/**
 * Absolute paths for `setInputFiles`, each one that exists: files, or one
 * directory alone (for a `webkitdirectory` input). A missing path, or a mix
 * the browser cannot upload, fails before anything is clicked.
 */
function resolvePaths(paths: readonly string[]): Upload & { readonly kind: 'paths' } {
  let directories = 0;
  const resolved = paths.map((file) => {
    const absolute = path.resolve(file);
    try {
      if (statSync(absolute).isDirectory()) directories += 1;
    } catch (cause) {
      throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    return absolute;
  });
  if (directories > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: Multiple directories are not supported');
  if (directories === 1 && resolved.length > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File paths must be all files or a single directory');
  return { kind: 'paths', paths: resolved, directory: directories === 1 };
}

/** Collects every file under `rootDir` with its POSIX `webkitRelativePath` (`<rootName>/...`), sorted deterministically. */
async function collectDirectoryFiles(rootDir: string): Promise<{ readonly file: string; readonly relativePath: string }[]> {
  const rootName = path.basename(rootDir);
  const out: { readonly file: string; readonly relativePath: string }[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile() || (entry.isSymbolicLink() && (await stat(full)).isFile())) out.push({ file: full, relativePath: rel });
    }
  };
  await walk(rootDir, rootName);
  return out;
}

/**
 * Reads an upload's files here, for a browser attached over WebSocket or on
 * another machine, which does not receive raw runner paths. A file that cannot
 * be read, or more bytes than one message carries, fails before anything is
 * clicked; each file is sized before it is read, so one past the limit is never loaded.
 */
async function readForRemote(upload: Upload & { readonly kind: 'paths' }): Promise<Upload> {
  const entries: { readonly file: string; readonly relativePath?: string }[] = upload.directory
    ? await collectDirectoryFiles(upload.paths[0]!)
    : upload.paths.map((file) => ({ file }));
  let bytes = 0;
  const carried: FilePayload[] = [];
  const tooLarge = (): TestError => new TestError('INVALID_ARGUMENT', `setInputFiles: the files are larger than the ${MAX_REMOTE_UPLOAD_BYTES / (1024 * 1024)} MB one upload carries to a browser on another machine`);
  for (const { file, relativePath } of entries) {
    let info: Awaited<ReturnType<typeof stat>>;
    let content: Buffer;
    try {
      info = await stat(file);
      if (bytes + info.size > MAX_REMOTE_UPLOAD_BYTES) throw tooLarge();
      content = await readFile(file);
    } catch (cause) {
      if (cause instanceof TestError) throw cause;
      throw new TestError('INVALID_ARGUMENT', `setInputFiles could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    // The file can have grown since it was sized.
    bytes += content.byteLength;
    if (bytes > MAX_REMOTE_UPLOAD_BYTES) throw tooLarge();
    carried.push({
      name: path.basename(file),
      mimeType: mimeTypeForPath(file) ?? '',
      base64: content.toString('base64'),
      lastModified: Math.trunc(info.mtimeMs),
      ...(relativePath === undefined ? {} : { relativePath }),
    });
  }
  return { ...upload, carried };
}

/**
 * Attaches files to a file input, or to a control that opens a file chooser
 * when clicked (a button over a hidden input): that one is tapped with the
 * chooser awaited, and fails `NOT_ACTIONABLE` when none opens. An empty list
 * clears the input.
 */
async function setInputFiles(step: Step, upload: Upload): Promise<void> {
  const count = upload.kind === 'paths' ? upload.paths.length : upload.files.length;
  // Retarget a `<label>` (or descendant) to its associated `<input type="file">` without clicking, matching Playwright.
  const labelled = await followLabel(step);
  let target = step;
  if (labelled !== step) {
    const labelledState = await op(labelled, 'fileInputState', count);
    if (labelledState.kind !== 'chooser') target = labelled;
  }
  let reason = '';
  let state: 'chooser' | 'ready' | undefined;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const checked = await op(target, 'fileInputState', count);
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
  if (state === 'chooser') {
    // One chooser-opened upload of a page at a time, through its files: a chooser names no click, so two waiting at once could take each other's.
    return step.page.withFileChooser(
      () => primaryTap(step),
      ({ frameId, backendNodeId, mode }) => {
        if (count > 1 && mode === 'selectSingle') throw new TestError('INVALID_ARGUMENT', 'setInputFiles: Non-multiple file input can only accept single file');
        return withHandle(step, (objectId) => attach(step.budget, { page: step.page, frameId, objectId }, upload, false), { frameId, backendNodeId: backendNodeId ?? -1 });
      },
      Math.max(1, step.deadline.remaining()),
      step.call.signal,
    );
  }
  await withHandle(target, (objectId) => attach(step.budget, { page: target.page, frameId: target.frameId, objectId }, upload, true));
}

/**
 * Sets an upload's files on a file input: paths through the browser,
 * payloads and the bytes carried to a remote browser written in the page.
 * `inDocument` is false for a chooser's input, which the app need not have
 * placed in the document.
 */
async function attach(budget: CallBudget, input: { page: CdpPage; frameId: string; objectId: string }, upload: Upload, inDocument: boolean): Promise<void> {
  if (upload.kind === 'payloads') {
    if (upload.files.length === 0) {
      await sendOp(budget, input, 'clearFiles', inDocument);
      return;
    }
    budget.check();
    const takesDirectory = await op(input, 'takesDirectory');
    if (takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: [webkitdirectory] input requires passing a path to a directory');
    await sendOp(budget, input, 'setFiles', upload.files, inDocument);
    return;
  }
  if (upload.paths.length === 0) {
    await sendOp(budget, input, 'clearFiles', inDocument);
    return;
  }
  budget.check();
  const takesDirectory = await op(input, 'takesDirectory');
  if (upload.directory && !takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File input does not support directories, pass individual files instead');
  if (!upload.directory && takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: [webkitdirectory] input requires passing a path to a directory');
  const { carried } = upload;
  if (carried !== undefined) {
    await sendOp(budget, input, 'setFiles', carried, inDocument);
    return;
  }
  const frame = input.page.frame(input.frameId);
  if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the file input is in went away', { retryable: true });
  if (upload.directory) {
    // Chromium enumerates `webkitdirectory` files asynchronously after `DOM.setFileInputFiles` resolves; wait for its `change` event.
    const armed = frame.session.send('Runtime.callFunctionOn', {
      objectId: input.objectId,
      functionDeclaration: `function () {
        this.__e2eDirDone = new Promise((resolve) => {
          const onDone = () => { cleanup(); resolve(true); };
          const cleanup = () => {
            this.removeEventListener('change', onDone);
            this.removeEventListener('cancel', onDone);
          };
          this.addEventListener('change', onDone, { once: true });
          this.addEventListener('cancel', onDone, { once: true });
          this.__e2eDirCleanup = cleanup;
        });
      }`,
      returnByValue: true,
    });
    await armed;
    try {
      await budget.send(() => frame.session.send('DOM.setFileInputFiles', { files: [...upload.paths], objectId: input.objectId }));
      await budget.send(() => frame.session.send('Runtime.callFunctionOn', {
        objectId: input.objectId,
        functionDeclaration: 'function () { return this.__e2eDirDone; }',
        awaitPromise: true,
        returnByValue: true,
      }));
    } finally {
      await frame.session.send('Runtime.callFunctionOn', {
        objectId: input.objectId,
        functionDeclaration: 'function () { this.__e2eDirCleanup?.(); delete this.__e2eDirCleanup; delete this.__e2eDirDone; }',
        returnByValue: true,
      }).catch(() => undefined);
    }
    return;
  }
  await budget.send(() => frame.session.send('DOM.setFileInputFiles', { files: [...upload.paths], objectId: input.objectId }));
}

/** A drag's drop target as last found: the element, and where the drop goes. */
interface DropTarget {
  readonly node: NodeTarget;
  readonly found: ActionableTarget;
}

/**
 * Waits for a drag's drop target to be actionable, scrolled into view unless
 * `scroll` is false: the one element its locator matches now, since an app
 * can re-render the drop zone as the source is pressed or its drag starts
 * (`currentMatch`). A target that cannot take the action fails as not
 * actionable, naming the drop target. Once the source was pressed, a target
 * that cannot take it, went away, or turned ambiguous fails as input that
 * may have reached the app.
 */
async function dropTarget(step: Step, home: RefHome, scroll = true): Promise<DropTarget> {
  try {
    const { frameId, registryId } = await currentMatch(step.page, step.registry, home, step.deadline, step.call.signal);
    const node: NodeTarget = { page: step.page, frameId, registryId, call: step.call, deadline: step.deadline };
    return { node, found: await actionableTarget(node, false, { scroll }) };
  } catch (cause) {
    if (!(cause instanceof EngineError)) throw cause;
    const reason = `the drop target ${cause.message.replace(/^the element /, '')}`;
    if (step.budget.sent && (cause.code === 'NOT_ACTIONABLE' || cause.code === 'NODE_STALE')) {
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${reason}, and the source was already pressed`, { retryable: false, cause });
    }
    if (cause.code === 'NOT_ACTIONABLE') throw new EngineError('NOT_ACTIONABLE', reason, { retryable: false, cause });
    throw cause;
  }
}

/**
 * Drags the node onto another using trusted pointer input. Chromium's drag
 * interception (`Input.setInterceptDrags`) delivers trusted `pointerdown`,
 * `dragstart`, `dragenter`, `dragover`, `drop`, and `dragend` events for
 * draggable elements, and regular pointer events otherwise. The target is
 * waited for with the pointer over the source before the source is
 * pressed, measured again once it is, and re-checked after the first move
 * in case `dragstart` shifted, hid, or replaced the drop zone.
 */
async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const { page, budget, registry } = step;
  const otherHome = registry.lookup(action.target);
  let source = await actionableTarget(step, true);
  await moveOverNode(step, source);
  // A drag given up with the source pressed is released where it was pressed, which clicks the source: wait for the
  // target first, with the pointer over the source, since a drop zone can show only while the source is hovered.
  await dropTarget(step, otherHome);
  // Scrolling the target into view can take the source from under the pointer.
  source = await actionableTarget(step, true);
  await moveOverNode(step, source);
  let before: DropTarget | undefined;
  const target = async (): Promise<ViewportPoint> => {
    before = await dropTarget(step, otherHome);
    return before.found.point;
  };
  await pointerDrag(
    page,
    budget,
    source.point,
    async () => {
      // If the drop target is clipped by a scroll container or offscreen, resolving it will scroll
      // the source away before any pointer move runs, preventing Chromium from starting an HTML5 drag.
      // Check that the destination is still live before nudging so a missing target fails without firing dragstart.
      let preview: Awaited<ReturnType<NodeOps['dragTargetPreview']>>;
      let other: NodeTarget;
      try {
        const { frameId, registryId } = await currentMatch(page, registry, otherHome, step.deadline, step.call.signal);
        other = { page, frameId, registryId, call: step.call, deadline: step.deadline };
        preview = await op(other, 'dragTargetPreview');
      } catch (cause) {
        if (budget.sent && cause instanceof EngineError && (cause.code === 'NOT_ACTIONABLE' || cause.code === 'NODE_STALE')) {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
        }
        throw cause;
      }
      const view = preview.view;
      const destBox = preview.box;
      const localCenter = destBox === null ? undefined : { x: destBox.x + destBox.width / 2, y: destBox.y + destBox.height / 2 };
      const inMainFrame = other.frameId === page.mainFrame;
      let offset: { readonly x: number; readonly y: number; readonly hit: boolean } | undefined;
      if (localCenter !== undefined) offset = inMainFrame ? { x: 0, y: 0, hit: true } : await page.frameOffset(other.frameId, localCenter);
      if (!inMainFrame && localCenter !== undefined && offset === undefined) {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the frame the drop target is in went away, and the source was already pressed', { retryable: false });
      }
      const visibleWithoutScroll = view.ratio >= 1 && (inMainFrame || offset?.hit === true);
      if (!visibleWithoutScroll) {
        const viewport = await page.viewportSize();
        const stepToward = (origin: number, delta: number, limit: number): number => {
          const away = origin >= 10 ? -1 : 1;
          const dir = delta === 0 ? away : Math.sign(delta);
          const candidate = origin + dir * 10;
          return candidate >= 0 && candidate < limit ? candidate : origin - dir * 10;
        };
        let start: ViewportPoint;
        if (localCenter !== undefined && offset !== undefined) {
          const dx = localCenter.x + offset.x - source.point.x;
          const dy = localCenter.y + offset.y - source.point.y;
          start = Math.abs(dx) >= Math.abs(dy)
            ? whole({ x: stepToward(source.point.x, dx, viewport.width), y: source.point.y })
            : whole({ x: source.point.x, y: stepToward(source.point.y, dy, viewport.height) });
        } else {
          start = whole({ x: stepToward(source.point.x, 1, viewport.width), y: source.point.y });
        }
        await budget.send(() => page.mouse.move(start.x, start.y, gesture(budget)));
      }
      return target();
    },
    undefined,
    async () => {
      if (before === undefined) return target();
      // `dragstart` can move, hide, or replace the drop zone: find it again when it no longer sits at the earlier point.
      const { node, found } = before;
      const still = await op(node, 'hitTest', found.local.x, found.local.y).catch(() => undefined);
      return still?.ok === true ? found.point : target();
    },
  );
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const found = await actionableTarget(step, 'swipe');
  const box: Box | null = found.ownBox;
  if (box === null) throw notActionable('the element has no box on screen to swipe');
  await wheel(step.page, step.budget, action.direction === 'up' || action.direction === 'down' ? box.height : box.width, action, found.point);
}

/**
 * Scrolls the node's container (or with `page`, the page, else what is under
 * the viewport's centre) to an edge, one jump and one rendered frame at a
 * time, until a jump finds it there and moves nothing: content that loads at
 * the edge after a jump's frame gets another jump.
 */
async function scrollTo(step: Step, action: ActionOf<'scrollTo'>, page: boolean): Promise<void> {
  const { edge } = action;
  if (!page) await waitReady(step, 'checkVisible');
  let jumps = 0;
  let firstExtent: number | undefined;
  let grew = false;
  const outOfBudget = (): EngineError => scrollTimeout(edge, jumps, grew);
  let group: string | undefined;
  let containerId: string | undefined;
  const release = (): void => {
    if (group !== undefined) step.page.releaseGroup(step.frameId, group);
    group = undefined;
    containerId = undefined;
  };
  try {
    for (;;) {
      if (containerId === undefined) {
        step.call.signal.throwIfAborted();
        if (step.budget.deadline.remaining() < MIN_JUMP_MS) throw outOfBudget();
        group = newObjectGroup();
        const startId = await step.page.resolveRegistryId(step.frameId, step.registryId, group);
        const found = await step.page.callNodeOpForObject(step.frameId, startId, 'findScrollContainer', group, [edge, page]);
        if (found === null) return;
        containerId = found;
      }
      if (step.budget.deadline.remaining() < MIN_JUMP_MS) throw outOfBudget();
      step.call.signal.throwIfAborted();
      const result = await op({ page: step.page, frameId: step.frameId, objectId: containerId }, 'scrollToEdge', edge);
      if (result.state === 'settled') return;
      if (result.state === 'detached') {
        release();
        continue;
      }
      jumps += 1;
      firstExtent ??= result.from;
      if (result.extent > firstExtent) grew = true;
    }
  } finally {
    release();
  }
}

// --- gestures at a point, which node and point actions share ---

/** What a click takes beside its point. */
interface ClickOptions {
  readonly clickCount?: number;
  readonly button?: MouseButton;
  readonly modifiers?: readonly KeyModifier[];
}

/** Clicks at a point with the requested modifiers, button, and consecutive click count. */
async function click(page: CdpPage, budget: CallBudget, at: ViewportPoint, options: ClickOptions): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await budget.send(() => page.afterAction(
    () => page.mouse.click(at.x, at.y, { clickCount, button, modifiers, ...gesture(budget) }),
    Math.max(1, budget.waits.remaining()),
    budget.call.signal,
  ));
}

/**
 * Clicks a node at the point its actionability check found. A pointer that
 * rests there already is pressed where it is. Any other is moved there
 * first, ahead of the call's first input, and the node checked again under
 * it: an app that remounts, moves, covers, or disables its target as the
 * pointer enters has another element at the point by then, or one a press
 * does nothing to, and a press sent with the move would land on that.
 * Stale then, with nothing pressed, so the harness locates the node again.
 */
async function clickNode(step: Step, target: ActionableTarget, options: ClickOptions): Promise<void> {
  const { page, budget } = step;
  const { point } = target;
  const modifiers = options.modifiers ?? [];
  const run = async (): Promise<void> => {
    let moved = false;
    if (!page.mouse.isAt(point.x, point.y)) {
      budget.check();
      await page.mouse.move(point.x, point.y, gesture(budget));
      moved = true;
    }
    if (moved || modifiers.length > 0) await confirmUnderPointer(step, target);
    await click(page, budget, point, { ...options, modifiers: [] });
  };
  if (modifiers.length === 0) return run();
  await page.keyboard.withModifiers(modifiers, gesture(budget), run, true);
}

/**
 * Presses the left button with `down`, runs `held` with it down, and
 * releases it once, at whichever comes first: the end of `held`, the call's
 * cancellation, or its deadline. A press whose reply never comes, or a read
 * that stalls with the button down, would otherwise outlive its call with
 * the button held. Every release is the one promise, `held`'s own included
 * (it is handed `release` for a gesture that ends on one): a release that
 * went out is never sent again, however late its reply, so the app hears
 * one `mouseup` and a late reply cannot release the press of a later gesture.
 */
async function holding<T>(page: CdpPage, budget: CallBudget, down: () => Promise<void>, held: (release: (cancel?: boolean) => Promise<void>) => Promise<T>): Promise<T> {
  const { mouse } = page;
  const { signal } = budget.call;
  let pressed = false;
  let releasing: Promise<void> | undefined;
  const release = (cancel = false): Promise<void> => {
    // Kept only once a release goes out: an end that found nothing held yet leaves the next one free to release.
    if (releasing === undefined && pressed && mouse.holds('left')) releasing = mouse.up({ cancel });
    return releasing ?? Promise.resolve();
  };
  const end = (): void => void release(true).catch(() => undefined);
  signal.addEventListener('abort', end, { once: true });
  const timer = setTimeout(end, Math.max(0, budget.deadline.remaining()));
  try {
    await budget.send(() => {
      pressed = true;
      return down();
    });
    const result = await held(release);
    await release();
    return result;
  } catch (cause) {
    // The gesture's own failure is the one to report.
    await release(true).catch(() => undefined);
    throw cause;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
  }
}

/**
 * Hovers the node: the move is the action, sent once the node is the topmost
 * element at its point. An app can answer the move by covering the node, as
 * a tooltip over its button does, and the node took the hover all the same:
 * a node whose box, and frame in the page, held still is done. A node that
 * changed its box or whose frame moved as the pointer arrived must still be
 * under it; one that moved away or remounted is stale, so the harness
 * locates it again and moves to where it is now.
 */
async function hover(step: Step): Promise<void> {
  const target = await actionableTarget(step, false);
  step.budget.check();
  await step.page.mouse.move(target.point.x, target.point.y, gesture(step.budget));
  const before = target.ownBox;
  const after = before === null ? null : await op(step, 'box');
  if (before !== null && after !== null && sameBox(before, after) && !(await frameMoved(step, target))) return;
  await confirmUnderPointer(step, target, false);
}

/** Whether the frame the node is in moved in the page since `target` was measured: the node's own box in its frame does not show it. */
async function frameMoved(step: Step, target: ActionableTarget): Promise<boolean> {
  if (step.frameId === step.page.mainFrame) return false;
  const now = whole((await toPage(step.page, step.frameId, target.local)).point);
  return now.x !== target.point.x || now.y !== target.point.y;
}

/** Whether two boxes have the same place and size. */
function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Moves the pointer to the locator and checks whether hover invalidated the hit target. */
async function moveOverNode(step: Step, target: ActionableTarget): Promise<void> {
  const { point } = target;
  if (step.page.mouse.isAt(point.x, point.y)) return;
  step.budget.check();
  await step.page.mouse.move(point.x, point.y, gesture(step.budget));
  await confirmUnderPointer(step, target);
}

/** Presses a locator and waits for any navigation it initiates. */
async function longPressNode(step: Step, durationMs: number | undefined): Promise<void> {
  const target = await actionableTarget(step, true);
  await moveOverNode(step, target);
  const { page, budget } = step;
  await page.afterAction(
    () => longPress(page, budget, target.point, durationMs),
    Math.max(1, budget.waits.remaining()),
    budget.call.signal,
  );
}

/** Presses at a point and holds for `durationMs`, never past the call's end, and releases whatever happens. */
async function longPress(page: CdpPage, budget: CallBudget, at: ViewportPoint, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
  const { mouse } = page;
  const down = () => (mouse.isAt(at.x, at.y) ? mouse.down() : mouse.downAt(at.x, at.y));
  const held = await holding(page, budget, down, async () => {
    const time = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
    await sleep(time, budget.call.signal);
    return time;
  });
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the button
 * is down (an app may rearrange on the press), through the midpoint so drag
 * handlers see motion before the drop; with `durationMs`, paced one move a
 * frame across it.
 */
async function pointerDrag(
  page: CdpPage,
  budget: CallBudget,
  from: ViewportPoint,
  target: () => Promise<ViewportPoint>,
  durationMs?: number,
  confirmTarget?: () => Promise<ViewportPoint>,
): Promise<void> {
  const { mouse } = page;
  const down = () => (mouse.isAt(from.x, from.y) ? mouse.down() : mouse.downAt(from.x, from.y));
  await holding(page, budget, down, async (release) => {
    const initial = whole(await target());
    if (durationMs === undefined) {
      const middle = whole({ x: (from.x + initial.x) / 2, y: (from.y + initial.y) / 2 });
      // Chromium coalesces consecutive moves. The app must see motion before release, and the first move can start an HTML drag.
      await budget.send(() => mouse.move(middle.x, middle.y, gesture(budget)));
      const to = confirmTarget === undefined ? initial : whole(await confirmTarget());
      // Complete the final move (and its `dragover` handler during an HTML drag) before releasing so `drop` sees the updated drop effect.
      await budget.send(() => mouse.move(to.x, to.y, gesture(budget)));
      await budget.send(() => release());
      return;
    }
    const to = initial;
    const steps = Math.max(2, Math.round(durationMs / FRAME_MS));
    const startedAt = performance.now();
    for (let index = 1; index <= steps; index += 1) {
      const due = startedAt + (durationMs * index) / steps;
      await sleep(Math.max(0, due - performance.now()), budget.call.signal);
      await budget.send(() => mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps, gesture(budget)));
    }
  });
}

/** A swipe on the page itself: a wheel at the viewport's centre, sized by the scroll container under it. */
async function swipeViewport(page: CdpPage, budget: CallBudget, action: ActionOf<'swipe'>): Promise<void> {
  const viewport = await page.viewportSize();
  await swipeAt(page, budget, whole({ x: viewport.width / 2, y: viewport.height / 2 }), action);
}

/**
 * Sends a wheel event at `point` for `action.distance` of the scroll container
 * under it. Moves the pointer before measuring because a `:hover` rule can
 * reveal or swap the element at `point` and change which container scrolls.
 * Follow-up steps of `screen.scrollUntilVisible` (`continuation: true`) skip
 * that move when the pointer already rests at `point` with no button held.
 */
async function swipeAt(page: CdpPage, budget: CallBudget, point: ViewportPoint, action: { readonly direction: ScrollDirection; readonly distance: number; readonly continuation?: boolean }): Promise<void> {
  if (!(action.continuation === true && page.mouse.isAt(point.x, point.y) && page.mouse.pressed().length === 0)) {
    await budget.send(() => page.mouse.move(point.x, point.y));
  }
  const { extent } = await page.evaluateMainWorld<ReturnType<typeof scrollExtent>>(page.mainFrame, scrollExtent, [{ direction: action.direction, at: point, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY }]);
  budget.check();
  await wheel(page, budget, extent, action, point);
}

/** Sends a wheel event at `point` for `action.distance` of `extent` along the swipe axis. */
async function wheel(page: CdpPage, budget: CallBudget, extent: number, action: { readonly direction: ScrollDirection; readonly distance: number }, point: ViewportPoint): Promise<void> {
  const { direction } = action;
  const distance = Math.max(1, Math.round(extent * action.distance));
  const [deltaX, deltaY] = scrollDelta(direction, distance);
  await budget.send(() => page.mouse.wheelAt(point.x, point.y, deltaX, deltaY));
  // Chromium acknowledges the wheel before the compositor updates the document.
  await page.evaluateMainWorld<void>(page.mainFrame, nextFrame).catch(() => undefined);
}

// --- touch gestures, for `web({ touchscreen: true })` ---

/**
 * Waits for `frameId` (and the main frame when different) to paint a frame
 * after a touch lift, bounded by `RELEASE_MARGIN_MS` before the call's end so
 * a dialog or stalled renderer ends the wait without failing the step. A
 * dialog the touch opened, or a tab it closed, draws no frame, so the wait
 * ends at once then.
 */
async function waitTouchFrame(page: CdpPage, budget: CallBudget, frameId: string): Promise<void> {
  if (page.hasOpenDialog() || page.isClosed()) return;
  const left = Math.max(1, budget.deadline.remaining() - RELEASE_MARGIN_MS);
  const frames = frameId === page.mainFrame ? [page.mainFrame] : [frameId, page.mainFrame];
  await withTimeout(waitFrames(page, frames), left, () => new Error('no frame in time')).catch(() => undefined);
}

/**
 * Runs one touch gesture with `modifiers` held from before it finds where
 * to touch until its finger lifts, so a page that moves its controls, or
 * points a label at another control, as a modifier goes down is touched as
 * it is then. The gesture puts its finger down with `touch`, which counts
 * the finger as down once its touchStart is sent, since a send that failed
 * may still have reached the page: any failure from then on, the call's
 * cancellation, and `RELEASE_MARGIN_MS` before its deadline, or a quarter
 * of the time left when the touch starts if that is less, cancel the touch,
 * so the app never reads the failed gesture as a tap. Nothing the finger
 * does after the cancel goes out. The finger lifts once, as the mouse's
 * button does in `holding`, and the cancel goes out before the call fails.
 * Then, unless `waitFrame` is false, it waits for the touched frame's next
 * frame until `RELEASE_MARGIN_MS` before the call's end.
 */
async function touchGesture(
  page: CdpPage,
  budget: CallBudget,
  modifiers: readonly KeyModifier[],
  run: (touch: Touch) => Promise<void>,
  { frameId = page.mainFrame, waitFrame = true }: { readonly frameId?: string; readonly waitFrame?: boolean } = {},
): Promise<void> {
  const { signal } = budget.call;
  const cut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
  const touch: Touch = async (at, held) => {
    const id = Symbol('touch');
    let down = false;
    let stopped = false;
    let lifting: Promise<void> | undefined;
    const lift = (cancel: boolean): Promise<void> => {
      if (lifting === undefined && down) {
        // A lift the browser refused can leave the touch active, and the next gesture would start inside it.
        lifting = cancel
          ? page.touchscreen.cancel(id)
          : page.touchscreen.end(id).catch(async (cause: unknown) => {
              await page.touchscreen.cancel(id).catch(() => undefined);
              throw cause;
            });
      }

      return lifting ?? Promise.resolve();
    };
    const stop = (): void => {
      stopped = true;
      void lift(true).catch(() => undefined);
    };
    // Fails what the finger does next once the call ended or the touch was cancelled: the call's own failure first, so a
    // caller's cancel is not read as a timeout.
    const going = (): void => {
      budget.check();
      if (stopped) throw cut();
    };
    const move = (to: ViewportPoint): Promise<void> => {
      going();
      return budget.send(() => page.touchscreen.move(to.x, to.y, id));
    };
    signal.addEventListener('abort', stop, { once: true });
    // A call with little time left keeps a share of it for the touch, so a tap that takes a moment is not cancelled at once.
    const left = budget.deadline.remaining();
    const timer = setTimeout(stop, Math.max(0, left - Math.min(RELEASE_MARGIN_MS, left / 4)));
    try {
      await budget.send(() => {
        down = true;
        return page.touchscreen.start(at.x, at.y, id);
      });
      going();
      await held?.(move);
      going();
      await lift(false);
    } catch (cause) {
      await lift(true).catch(() => undefined);
      throw cause;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
  await page.keyboard.withModifiers(modifiers, gesture(budget), () => run(touch), modifiers.length > 0);

  // FIXME: Chromium on Linux can answer the lift of a touch no listener can cancel before the page runs its touchend
  // handlers, so a step that returned then would let the next read see the page as it was before the lift. The page
  // handles the input it was sent before its next frame runs. The gesture is done either way, so a tab that closed, left
  // its document, or drew no frame in time, such as one a dialog its handler opened holds, ends the wait and not the step.
  // The wait ends before the call does, since the call fails at its end.
  if (waitFrame) await waitTouchFrame(page, budget, frameId);
}

/**
 * Waits `ms` with a finger down, never past `RELEASE_MARGIN_MS` before the
 * call's end, so the cancel reaches the page before the step fails: a wait
 * that would run past that, or starts past it, fails with
 * `OPERATION_TIMEOUT`. A paced gesture that fell behind its schedule waits
 * no time and still stops there.
 */
async function holdFinger(budget: CallBudget, ms: number): Promise<void> {
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  await sleep(Math.max(0, Math.min(ms, left)), budget.call.signal);
  if (left <= 0 || ms > left) throw new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
}

/** `count` taps of one finger at a point, and the navigation they start. */
async function touchTap(page: CdpPage, budget: CallBudget, at: ViewportPoint, count: number): Promise<void> {
  await touchGesture(page, budget, [], (touch) => page.afterAction(async () => {
    for (let sent = 0; sent < count; sent += 1) await touch(at);
  }, Math.max(1, budget.waits.remaining()), budget.call.signal));
}

/** `count` taps of one finger on the node, at the point its actionability check finds once `modifiers` are held, and the navigation they start; none when `skip`, read once the node is actionable, answers true. */
async function touchTapNode(step: Step, count: number, modifiers: readonly KeyModifier[], skip?: () => Promise<boolean>): Promise<void> {
  const { page, budget } = step;
  await touchGesture(page, budget, modifiers, async (touch) => {
    const { point } = await actionableTarget(step, true);
    if (skip !== undefined && (await skip())) return;
    await page.afterAction(async () => {
      for (let sent = 0; sent < count; sent += 1) await touch(point);
    }, Math.max(1, budget.waits.remaining()), budget.call.signal);
  }, { frameId: step.frameId });
}

/** Holds a finger at the point `point` answers for `durationMs`, never past the call's end, and waits for the navigation it starts. */
async function touchLongPress(page: CdpPage, budget: CallBudget, point: () => Promise<ViewportPoint>, durationMs = DEFAULT_LONG_PRESS_MS, frameId = page.mainFrame): Promise<void> {
  await touchGesture(page, budget, [], async (touch) => {
    const at = await point();
    await page.afterAction(() => touch(at, () => holdFinger(budget, durationMs)), Math.max(1, budget.waits.remaining()), budget.call.signal);
  }, { frameId });
}

/** Holds a finger on the node where its actionability check finds it. */
async function touchLongPressNode(step: Step, durationMs: number | undefined): Promise<void> {
  await touchLongPress(step.page, step.budget, async () => (await actionableTarget(step, true)).point, durationMs, step.frameId);
}

/**
 * Puts a finger down at `route.from`, holds it there for `holdMs` when
 * given, moves it to `route.to`, or to where `target` answers after the
 * hold when given, and lifts it. Moves paced over `durationMs` go out one
 * by one at their times, and the finger lifts once the last one is
 * answered. Unpaced moves go out together, then the finger rests
 * `TOUCH_REST_MS` and makes its last two moves. Every wait ends before the
 * call does, and a gesture it cuts short fails with `OPERATION_TIMEOUT`,
 * its finger cancelled. `frameId` and `waitFrame` go to `touchGesture`.
 */
async function touchDrag(
  page: CdpPage,
  budget: CallBudget,
  route: SwipePath,
  options: { readonly holdMs?: number; readonly durationMs?: number; readonly frameId?: string; readonly waitFrame?: boolean; readonly target?: () => Promise<ViewportPoint> },
): Promise<void> {
  const { from } = route;
  const { holdMs, durationMs, frameId, waitFrame, target } = options;
  const steps = durationMs === undefined ? TOUCH_STEPS : Math.max(2, Math.round(durationMs / FRAME_MS));
  await touchGesture(page, budget, [], (touch) => touch(from, async (move) => {
    if (holdMs !== undefined) await holdFinger(budget, holdMs);
    const to = target === undefined ? route.to : await target();
    const at = (index: number): ViewportPoint => whole({ x: from.x + ((to.x - from.x) * index) / steps, y: from.y + ((to.y - from.y) * index) / steps });
    if (durationMs === undefined) {
      // FIXME: a move that scrolls is answered with the page's next frame. When moves land in a frame each, as paced ones do,
      // Chromium's scroll prediction (its ResamplingScrollEvents feature) scrolls a page with no touch listener that blocks
      // scrolling half a move further than the finger went, and never takes it back. Sent together, the moves are read as
      // one jump, and a fling from a jump can run backwards, so the finger rests before its last move.
      const moves = Array.from({ length: steps - 1 }, (_, index) => at(index + 1));
      const last = moves.pop();
      await Promise.all(moves.map(move));
      await holdFinger(budget, TOUCH_REST_MS);
      if (last !== undefined) await move(last);
      // FIXME: Chromium drops a move to where the finger already is, so the last move after the rest goes somewhere.
      await move(to);
      return;
    }
    // FIXME: as a move is answered with the page's next frame, moves that each waited for their answer would stretch the
    // drag past `durationMs` whenever the page draws slower than one frame a move. So each move goes out at its time
    // without waiting, and every answer is awaited before the finger lifts. A move that failed stops the ones after it.
    const replies: Promise<void>[] = [];
    let failed: { readonly cause: unknown } | undefined;
    const startedAt = performance.now();
    for (let index = 1; index <= steps; index += 1) {
      await holdFinger(budget, Math.max(0, startedAt + (durationMs * index) / steps - performance.now()));
      if (failed !== undefined) throw failed.cause;
      const reply = move(at(index));
      reply.catch((cause: unknown) => {
        failed ??= { cause };
      });
      replies.push(reply);
    }
    await Promise.all(replies);
  }), { ...(frameId === undefined ? {} : { frameId }), ...(waitFrame === undefined ? {} : { waitFrame }) });
}

/**
 * Drags the node onto another with a finger, as XCUITest's
 * `press(forDuration:thenDragTo:)` does: the source is scrolled into view
 * and waited on, then the target is waited on where it is, since a finger
 * that holds the source cannot scroll to it. Both must be on screen and the
 * topmost element at their points before the finger goes down; it then
 * holds `DRAG_HOLD_MS`, finds the target again where the hold left it,
 * moves there, and lifts. A source that moved while the target was waited
 * on is stale, so the drag is tried again from where it rests. A target the
 * hold left unable to take the drag fails as input that may have reached
 * the app, as `dropTarget` reports it.
 */
async function touchDragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const { page, registry } = step;
  const otherHome = registry.lookup(action.target);
  const from = await actionableTarget(step, true);
  const { found: to } = await dropTarget(step, otherHome, false);
  // The target's wait can outlast a layout that moved or covered the source: the finger must land where the source was checked.
  const again = await actionableTarget(step, true, { scroll: false });
  if (again.point.x !== from.point.x || again.point.y !== from.point.y) throw stale('the dragTo source moved while its target was waited on');
  await touchDrag(page, step.budget, { from: from.point, to: to.point }, {
    holdMs: DRAG_HOLD_MS,
    frameId: step.frameId,
    // A page can rearrange itself as the finger goes down, so the target is found again once the hold ends.
    target: () => dropTarget(step, otherHome, false).then(({ found }) => found.point, (cause: unknown) => {
      // A tab the touch closed has no target to find: the move that follows reports the tab closing as the drag's doing.
      if (page.isClosed()) return to.point;
      throw cause;
    }),
  });
}

/**
 * The page's zoom: how many window pixels one CSS pixel spans. Chromium's
 * touch thresholds are in window pixels, so a page zoomed out to 75% takes a
 * third more CSS pixels to pass them.
 */
async function zoomOf(page: CdpPage): Promise<number> {
  const { cssVisualViewport } = await page.session.send('Page.getLayoutMetrics');
  const zoom = cssVisualViewport.zoom;
  return zoom !== undefined && zoom > 0 ? zoom : 1;
}

/**
 * The path of one finger that drags the content under it `scroll` pixels in
 * `direction`: the finger moves the other way, that far and the slop
 * Chromium takes before it scrolls, at the page's `zoom`. From `start` when
 * it is a point, else centred on the box `start` and a pixel inside it; it
 * ends where it gets to inside the viewport. Undefined when that path is too
 * short for Chromium to read as a pan.
 */
function touchSwipePath(start: Box | ViewportPoint, scroll: number, direction: ScrollDirection, viewport: { readonly width: number; readonly height: number }, zoom: number): SwipePath | undefined {
  const travel = Math.max(1, Math.round(scroll)) + TOUCH_SLOP_PX / zoom;
  // Content scrolls down as the finger moves up.
  const [dx, dy] = scrollDelta(direction, -1);
  const inside = (value: number, edge: number, size: number): number => Math.min(edge + size - 1, Math.max(edge + 1, value));
  const from = 'width' in start
    ? whole({ x: inside(start.x + start.width / 2 - (dx * travel) / 2, start.x, start.width), y: inside(start.y + start.height / 2 - (dy * travel) / 2, start.y, start.height) })
    : start;
  const to = whole({ x: Math.min(viewport.width - 1, Math.max(1, from.x + dx * travel)), y: Math.min(viewport.height - 1, Math.max(1, from.y + dy * travel)) });
  return Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX / zoom ? undefined : { from, to };
}

/**
 * The drags of a touch swipe that scrolls `total` pixels, `drags` of them at
 * least, from `planned`, the path `start` gave. When the viewport's edge cut
 * `planned` short of its share, there are as many more as cover `total`, on
 * an equal shorter path each from `start`, which centres it again when it is
 * a box. Undefined when the edge leaves less than a pan's room.
 */
function touchSwipeDrags(
  planned: SwipePath,
  start: Box | ViewportPoint,
  total: number,
  drags: number,
  direction: ScrollDirection,
  viewport: { readonly width: number; readonly height: number },
  zoom: number,
): { readonly route: SwipePath; readonly drags: number } | undefined {
  const reach = Math.hypot(planned.to.x - planned.from.x, planned.to.y - planned.from.y) - TOUCH_SLOP_PX / zoom;
  // A path in whole pixels can fall a pixel short of its share with no edge in the way.
  if (reach >= Math.round(total / drags) - 1) return { route: planned, drags };
  // Less room would take dozens of drags, more than the step's time holds.
  if (reach < MIN_TOUCH_SWIPE_PX / zoom) return undefined;
  const more = Math.max(drags, Math.ceil(total / reach));
  const route = touchSwipePath(start, total / more, direction, viewport, zoom);
  return route === undefined ? undefined : { route, drags: more };
}

/**
 * A touch swipe on the page for `distance` of the scroll container under
 * `at`, or under the viewport's centre, as a wheel swipe there measures it:
 * from `at` when given, else centred on the part of that container the
 * viewport shows (or on the viewport when no container scrolls there), or
 * nearer the centre where that lands on another scroll container, an
 * element that does not let a finger pan that way, or another frame. A path
 * too short for a pan fails before the finger goes down. A swipe of several
 * drags ends as done once no container scrolls under the point it measured
 * at. One that scrolls the viewport from a start it picked picks the start
 * of each later drag again, as an earlier drag can bring a nested scroll
 * container or a frame under it, and ends as done once no start is left.
 */
async function touchSwipePage(page: CdpPage, budget: CallBudget, action: SwipeAction, at?: ViewportPoint): Promise<void> {
  const [viewport, zoom] = await Promise.all([page.viewportSize(), zoomOf(page)]);
  const centre = at ?? whole({ x: viewport.width / 2, y: viewport.height / 2 });
  const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
  const slop = TOUCH_SLOP_PX / zoom;
  const measure = { direction: action.direction, at: centre, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY };
  const touch = at === undefined ? { touch: { share: action.distance / drags, slop } } : {};
  const { extent, box, start, inFrame } = await page.evaluateMainWorld<ReturnType<typeof scrollExtent>>(page.mainFrame, scrollExtent, [{ ...measure, ...touch }]);
  budget.check();
  const total = extent * action.distance;
  // The measure picks a start when asked to, which it is unless `at` is given.
  const from = start ?? centre;
  const planned = touchSwipePath(from, total / drags, action.direction, viewport, zoom);
  const split = planned === undefined ? undefined : touchSwipeDrags(planned, from, total, drags, action.direction, viewport, zoom);
  if (split === undefined) throw notActionable(at === undefined ? 'there is not enough visible room in the viewport for a touch swipe' : 'there is not enough room from the starting point to pan in that direction');
  const next = async (): Promise<SwipePath | undefined> => {
    if (box === undefined && at !== undefined) return split.route;
    const again = box === undefined
      ? { ...(inFrame === true ? {} : { page: true }), touch: { share: action.distance / split.drags, slop } }
      : {};
    const now = await page.evaluateMainWorld<ReturnType<typeof scrollExtent>>(page.mainFrame, scrollExtent, [{ ...measure, ...again }]).catch((cause: unknown) => {
      if (isStaleProtocolError(cause)) return undefined;
      throw cause;
    });
    if (box !== undefined) return now?.box === undefined ? undefined : split.route;
    if (inFrame === true && now?.inFrame !== true) return undefined;
    return now?.start === undefined ? undefined : touchSwipePath(now.start, total / split.drags, action.direction, viewport, zoom);
  };
  await touchSwipe(page, budget, page.mainFrame, split.route, split.drags, action.durationMs, next);
}

/**
 * A touch swipe on the node for `distance` of its box, from
 * the part of its box its overflow-clipping ancestors and the viewport leave
 * in view. The node is scrolled into view as the browser does it, only when
 * it needs to be. The box and the start are read again until the node is
 * there to take it, holds still, has room for a pan, and nothing covers the start:
 * after a read where something did, the node is scrolled to the end, the
 * centre, then the start of the view in turn, as a tap's wait does, and
 * after one where something in a frame above covered its frame, the frame
 * is scrolled in turn instead, and the node is no longer scrolled into view,
 * which would scroll the frame back. A frame on the way must hold still for
 * a frame. A swipe of several drags ends as done once the node is gone, or
 * something else is at the start.
 */
async function touchSwipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const { page } = step;
  const vertical = action.direction === 'up' || action.direction === 'down';
  const zoom = await zoomOf(page);
  let reason: string | undefined;
  let split: { readonly route: SwipePath; readonly drags: number; readonly local: ViewportPoint } | undefined;
  let covered = false;
  let retries = 0;
  let frameRetries = 0;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      split = undefined;
      const align = covered ? RETRY_ALIGNS[retries++ % RETRY_ALIGNS.length] : undefined;
      covered = false;
      // Checked before any scroll, as a tap's wait does: a hidden or inert node, or one with no area, is not worth moving
      // the page for.
      const ready = await op(step, 'checkEnabled', false);
      if (!ready.ok) {
        if (ready.final === true) throw notActionable(`the element cannot take the swipe: ${ready.reason}`);
        reason = ready.reason;
        return false;
      }
      if ((await op(step, 'box')) === null) {
        reason = 'it has no box on screen to swipe';
        return false;
      }
      step.budget.check();
      if (align === undefined && frameRetries === 0) {
        // The browser's own scroll, as Playwright's: it leaves alone an element that shows, or one that fills the view.
        const frame = page.frame(step.frameId);
        if (frame === undefined) throw stale('the frame the element is in went away');
        await withHandle(step, async (objectId) => {
          await frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId });
        }).catch(async (cause: unknown) => {
          if (!(cause instanceof Error) || !/layout object/i.test(cause.message)) throw cause;
          await op(step, 'scrollIntoViewIfNeeded');
        });
      }
      // The frames on the way are measured over the protocol: one that does not answer must not outlast the wait.
      const area = await beforeDeadline(step, align === undefined ? op(step, 'swipeArea') : op(step, 'swipeArea', align));
      if (area === ENDED) return false;
      if (!area.ok) {
        if (area.final === true) throw notActionable(`the element cannot take the swipe: ${area.reason}`);
        reason = area.reason;
        return false;
      }
      const { shown, box } = area;
      // Two corners of the part in view, in the page's viewport: the frames on the way move and scale them, and a
      // mirrored frame swaps them.
      const corner = async (x: number, y: number): Promise<ViewportPoint> => (await toPage(page, step.frameId, { x, y })).point;
      const corners = await beforeDeadline(step, Promise.all([corner(shown.x, shown.y), corner(shown.x + shown.width, shown.y + shown.height)]));
      if (corners === ENDED) return false;
      const [topLeft, bottomRight] = corners;
      const scale = { x: (bottomRight.x - topLeft.x) / shown.width, y: (bottomRight.y - topLeft.y) / shown.height };
      // A frame turned edge-on draws the element with no width or height.
      if (Math.abs(scale.x) < 1e-6 || Math.abs(scale.y) < 1e-6) {
        reason = 'there is not enough visible room in the element for a touch swipe';
        return false;
      }
      const inPage = {
        x: Math.min(topLeft.x, bottomRight.x),
        y: Math.min(topLeft.y, bottomRight.y),
        width: Math.abs(bottomRight.x - topLeft.x),
        height: Math.abs(bottomRight.y - topLeft.y),
      };
      const viewport = await page.viewportSize();
      const drags = Math.ceil(action.distance / MAX_DRAG_SHARE);
      const total = (vertical ? box.height * Math.abs(scale.y) : box.width * Math.abs(scale.x)) * action.distance;
      const planned = touchSwipePath(inPage, total / drags, action.direction, viewport, zoom);
      const found = planned === undefined ? undefined : touchSwipeDrags(planned, inPage, total, drags, action.direction, viewport, zoom);
      if (found === undefined) {
        reason = 'there is not enough visible room in the element for a touch swipe';
        return false;
      }
      const { from } = found.route;
      const local = { x: shown.x + (from.x - topLeft.x) / scale.x, y: shown.y + (from.y - topLeft.y) / scale.y };
      const hit = await op(step, 'hitTest', local.x, local.y);
      if (!hit.ok) {
        covered = true;
        reason = `the swipe cannot start on it: ${hit.reason}`;
        return false;
      }
      const framed = await beforeDeadline(step, toPage(page, step.frameId, local));
      if (framed === ENDED) return false;
      if (framed.hit && step.frameId === page.mainFrame) {
        split = { ...found, local };
        return true;
      }
      if (framed.hit) {
        // A frame on the way can slide while the node holds still in it: the start must hold still where it is drawn.
        const frames = [...framed.ancestorFrameIds, step.frameId];
        const rested = await beforeDeadline(step, waitFrames(page, frames).then(() => toPage(page, step.frameId, local)));
        if (rested === ENDED) return false;
        // A transition can show its starting position twice while it waits for its first frame, as a tap's wait reads it.
        const settled = framed.animated || rested.animated ? await beforeDeadline(step, waitFrames(page, frames).then(() => toPage(page, step.frameId, local))) : rested;
        if (settled === ENDED) return false;
        if ([rested, settled].some(({ point }) => Math.abs(point.x - from.x) > 0.5 || Math.abs(point.y - from.y) > 0.5)) {
          reason = 'the frame it is in is still moving';
          return false;
        }
        if (settled.hit) {
          split = { ...found, local };
          return true;
        }
      }
      // Something in a frame above, such as the page's sticky chrome, covers the frame where the swipe would start: the
      // frame is scrolled within the frames above it, as a tap's wait does.
      const frameAlign = frameRetries === 0 ? 'center' : RETRY_ALIGNS[(frameRetries - 1) % RETRY_ALIGNS.length];
      frameRetries += 1;
      await beforeDeadline(step, toPage(page, step.frameId, local, frameAlign));
      reason = 'the frame it is in is hidden, or something covers the frame where the swipe would start';
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`),
  });
  if (split === undefined) throw notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`);
  const { route, local } = split;
  // A drag can close the drawer the node is in, move or cover its frame, or open an overlay over it: the next drag would land on what is there now.
  const next = async (): Promise<SwipePath | undefined> => {
    try {
      if ((await op(step, 'box')) === null) return undefined;
      if (!(await op(step, 'hitTest', local.x, local.y)).ok) return undefined;
      if (step.frameId === page.mainFrame) return route;
      const framed = await toPage(page, step.frameId, local);
      if (!framed.hit) return undefined;
      if (Math.abs(framed.point.x - route.from.x) > 0.5 || Math.abs(framed.point.y - route.from.y) > 0.5) return undefined;
      return route;
    } catch (cause) {
      if (isStaleProtocolError(cause)) return undefined;
      throw cause;
    }
  };
  await touchSwipe(page, step.budget, step.frameId, route, split.drags, action.durationMs, next);
}

/**
 * Swipes one finger `drags` times, as the mobile engine does, along `route`
 * and then along the path `next` answers before each later drag: each drag
 * takes `durationMs` and lifts while the finger moves, so the content coasts
 * on, further after a shorter drag. Then it waits a frame for the page to
 * render the scroll. Drags that cannot fit in the time left fail with
 * `OPERATION_TIMEOUT` before the finger goes down, with an
 * `OPERATION_TIMEOUT` cause, as `SwipeAction.durationMs` asks. A later drag
 * that no longer fits is not started, and one cut short once a drag went
 * out fails too, both as input that may have reached the page. A frame,
 * `frameId`, that is gone before the first drag is stale. A drag that took
 * that frame to another document, or removed it, ends the swipe as done,
 * with no further drag and no frame. One after which `next` answers no path
 * ends it as done too, after the frame.
 */
async function touchSwipe(page: CdpPage, budget: CallBudget, frameId: string, route: SwipePath, drags: number, durationMs: number, next: () => Promise<SwipePath | undefined>): Promise<void> {
  const needed = drags * durationMs;
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  if (needed >= left) {
    const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(left))} ms of its timeout remain`, { retryable: false });
    throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
  }

  const loaderId = page.frame(frameId)?.loaderId;
  if (loaderId === undefined) throw stale('the frame the swipe is in went away');
  const sameDocument = (): boolean => page.frame(frameId)?.loaderId === loaderId;
  for (let drag = 0; drag < drags; drag += 1) {
    if (!sameDocument()) return;
    // `next` reads the page, which the last drag can still take to another document while it runs.
    const dragPath = drag === 0 ? route : await next();
    if (!sameDocument()) return;
    if (dragPath === undefined) break;

    const remaining = budget.deadline.remaining() - RELEASE_MARGIN_MS;
    if (drag > 0 && durationMs >= remaining) {
      const short = `the next takes ${durationMs} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`;
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the swipe sent ${drag} of its ${drags} drags, and ${short}. Raise the timeout.`, {
        retryable: false,
        cause: new EngineError('OPERATION_TIMEOUT', `the swipe's ${short}`, { retryable: false }),
      });
    }

    // The swipe waits for a frame after its last drag instead.
    await touchDrag(page, budget, dragPath, { durationMs, waitFrame: false });
  }

  // Chromium answers the last move before the compositor updates the document; a swipe that left the document has no frame to wait for.
  if (sameDocument()) await waitTouchFrame(page, budget, frameId);
}
