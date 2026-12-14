/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the operation's budget, as
 * `@e2e-dev/electron`'s actions do (`packages/electron/src/actions.ts`). A
 * node action finds the point to act at and makes the gesture a point action
 * makes there. Page-side checks run in the node's own document; points are
 * moved into the tab's viewport through the frames between.
 */

import { statSync, type Stats } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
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
import { answerOr, type Budget } from './budget.ts';
import { closingWindow, WaitEnded, withInputWindow } from './input-window.ts';
import { localValue } from './evaluation.ts';
import { isGone, lostFocus, notActionable, stale, unsupported } from './errors.ts';
import { parseChord, type MouseButton } from './input.ts';
import type { NodeOps, Readiness } from './in-page/node-ops.ts';
import type { NodeHome, Tab } from './tab.ts';

/** How long a long press holds by default. */
const LONG_PRESS_MS = 800;
/** How long before its operation ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** How long a paced drag (`swipeTo`) takes by default. */
const SWIPE_TO_MS = 300;
/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** The share of a box one wheel scroll covers, by momentum, as the web engine scrolls. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };

/** What every action reads beside its tab. */
export interface ActionContext {
  readonly projectRoot: string;
  /** True when driving a remote/hosted browser whose disk is separate from the runner's. */
  readonly remote?: boolean;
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
      return click(budget, tab, at, {});
    case 'doubleTap':
      return click(budget, tab, at, { clickCount: 2 });
    case 'secondaryTap':
      return click(budget, tab, at, { button: 'right' });
    case 'hover':
      return hover(budget, tab, at);
    case 'longPress':
      return longPress(budget, tab, at, action.durationMs);
    case 'dragTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), undefined, true);
    case 'swipeTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? SWIPE_TO_MS, true);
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
    const offset = await target.home.tab.offsetOf(target.home.context, checked.point);
    if (offset === undefined) throw stale('the frame the element is in went away');
    if (!offset.hit) {
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    }
    return { point: whole({ x: checked.point.x + offset.x, y: checked.point.y + offset.y }), ownBox: checked.ownBox };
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
  await click(step.budget, step.home.tab, point, {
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
  await click(step.budget, step.home.tab, await actionablePoint(step, true), {});
  let read = false;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      let state: boolean | null;
      try {
        state = await op(step, 'readChecked');
      } catch (cause) {
        // The control left the page before its state was read: a todo list removes a row once its box is checked, but an
        // app can also cancel the click and render an unchecked copy. A native box is read as it left the page; a custom
        // control, whose state no detached node keeps, is taken to have done its work, as the Electron engine does.
        if (read || !isGone(cause)) throw cause;
        if ((await leftChecked(step)) !== !want) return true;
        throw notActionable(`clicking the element did not ${kind} it: it left the page ${want ? 'unchecked' : 'checked'}`);
      }
      read = true;
      return state === want;
    },
    onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
  });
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
  await step.budget.send(() => step.home.tab.keyboard.pressChord(chord.key, chord.modifiers));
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
/** Reads local file paths (or a single directory recursively) into encoded payloads for remote browser upload transfer. */
async function readLocalFilesAsPayloads(
  files: readonly string[],
  mode: 'files' | 'directory',
): Promise<{ readonly name: string; readonly mimeType: string; readonly base64: string }[]> {
  const out: { readonly name: string; readonly mimeType: string; readonly base64: string }[] = [];
  if (mode === 'directory' && files.length === 1) {
    const rootDir = files[0]!;
    const rootName = path.basename(rootDir);
    const walk = async (dir: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else if (entry.isFile()) {
          const bytes = await readFile(full);
          out.push({ name: rel, mimeType: 'application/octet-stream', base64: bytes.toString('base64') });
        }
      }
    };
    await walk(rootDir, rootName);
    return out;
  }
  for (const file of files) {
    const bytes = await readFile(file);
    out.push({ name: path.basename(file), mimeType: 'application/octet-stream', base64: bytes.toString('base64') });
  }
  return out;
}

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
  if (step.context.remote === true) {
    const encoded = files.length === 0 ? [] : await readLocalFilesAsPayloads(files, 'files');
    if (state === 'chooser') return await chooseRemoteFilePayloads(step, encoded);
    if (encoded.length === 0) {
      await step.budget.send(() => op(step, 'clearFiles'));
      return;
    }
    const element = await sharedReference(step);
    await step.budget.send(() =>
      step.home.tab.connection.send('script.callFunction', {
        functionDeclaration: ASSIGN_REMOTE_PAYLOADS_DECLARATION,
        target: { context: step.home.context },
        arguments: [element, localValue(encoded)],
        awaitPromise: false,
        resultOwnership: 'none',
        userActivation: false,
      }),
    );
    return;
  }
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

const ASSIGN_REMOTE_PAYLOADS_DECLARATION = `(input, files) => {
  if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
  const dt = new DataTransfer();
  for (const file of files) {
    const binary = atob(file.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    dt.items.add(new File([bytes], file.name, { type: file.mimeType }));
  }
  input.files = dt.files;
  const EventCtor = typeof Event === 'function' ? Event : input.ownerDocument.createEvent('Event').constructor;
  if (typeof EventCtor === 'function') {
    try {
      input.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new EventCtor('change', { bubbles: true }));
      return;
    } catch {}
  }
  const inputEvent = input.ownerDocument.createEvent('Event');
  inputEvent.initEvent('input', true, false);
  input.dispatchEvent(inputEvent);
  const changeEvent = input.ownerDocument.createEvent('Event');
  changeEvent.initEvent('change', true, false);
  input.dispatchEvent(changeEvent);
}`;

async function chooseRemoteFilePayloads(
  step: Step,
  encoded: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[],
): Promise<void> {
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
    await click(step.budget, tab, point, {});
    const waitMs = Math.max(1, step.deadline.remaining());
    const info = await withTimeout(chooser, waitMs, () => new TestError('ACTION_FAILED', `the control opened no file chooser within ${waitMs}ms of the tap`));
    if (info.element === undefined) throw unsupported('the file chooser the control opened names no file input to take the files');
    await step.budget.send(() =>
      tab.connection.send('script.callFunction', {
        functionDeclaration: ASSIGN_REMOTE_PAYLOADS_DECLARATION,
        target: { context: info.context },
        arguments: [{ sharedId: info.element!.sharedId }, localValue(encoded)],
        awaitPromise: false,
        resultOwnership: 'none',
        userActivation: false,
      }),
    );
  } finally {
    stop();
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
    await click(step.budget, tab, point, {});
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
    true,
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

async function click(budget: Budget, tab: Tab, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await budget.send(() => tab.mouse.click(at.x, at.y, button, clickCount, tab.keyboard.unheldValues(modifiers)));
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
 * drop. With `html`, a drag that starts on a `draggable` element is an HTML
 * drag instead: the page fires its drag events, since the protocol's pointer
 * input starts no HTML drag in Chromium, nor in Firefox for a paced swipe.
 * Those events are not trusted, so an app that checks `isTrusted` on them
 * ignores the drop.
 */
async function drag(budget: Budget, tab: Tab, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number, html = false): Promise<void> {
  const { mouse } = tab;
  await budget.send(() => mouse.move(from.x, from.y));
  if (html) {
    const to = await target();
    const dragged = await budget.send(() => tab.call('htmlDrag', from.x, from.y, to.x, to.y));
    if (dragged === 'dropped' || dragged === 'refused') {
      await budget.send(() => mouse.move(to.x, to.y));
      return;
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
      await budget.send(() => mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps));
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
