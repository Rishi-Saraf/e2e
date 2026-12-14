/**
 * How the screen is read after each kind of action.
 *
 * One table, keyed by the action grammar, answers both questions the runtime
 * asks once an action has committed: how long after it the screen has to
 * leave the shape the action was resolved against (the dispatcher arms it,
 * and the next settled look waits out what remains), and how far the
 * replay's look before the next action settles. A new action kind does not
 * compile until it declares both. During cached replay, `changeWaitAfter`
 * drops the change wait for caret-only keys, since relocation and end-state
 * polling already wait for any delayed control.
 */

import type { RecordedAction } from '../cache/trace.ts';
import { parseKey, type KeyName } from '../engine/contract.ts';
import type { RecordableAction } from './actions.ts';

/**
 * How far one look settles.
 *
 * - `raw`: the screen as it is, for the looks between retries and a start
 *   capture that serves the path alone.
 * - `after-change`: waits for the screen to leave the previous action's
 *   shape, then reads the first capture after it. Enough after a fill, whose
 *   effect is confined to the field it acted on: the relocation reads a
 *   capture taken after the value landed and spends no beat proving that a
 *   typed value stays typed.
 * - `held-still`: after the change wait, captures a beat apart until two
 *   agree in shape. Needed after an action that can submit, open, move, or
 *   replace the screen; without it a replayed action lands on a form
 *   mid-clear or a list mid-update and commits something the recorded run
 *   never did.
 */
export type SettleMode = 'raw' | 'after-change' | 'held-still';

/**
 * How long a held-still look proves the new shape holds: captures a poll
 * apart until two agree, bounded so a screen that keeps moving costs one
 * wait, not the step.
 */
export const HELD_STILL_MS = 1_000;

/**
 * How long after an action a settled look waits for the screen to move away
 * from the shape the action was resolved against before accepting that the
 * action changed nothing visible. A tap on a link starts a navigation that
 * commits hundreds of milliseconds later; a client-side route change swaps
 * the document body after a fetch; a submit renders its result after a round
 * trip. Read too early, the observation is the old page, stable and wrong,
 * and a model "repairs" what already worked. Bounded so a dead control costs
 * one wait, not the step.
 */
const FULL_CHANGE_WAIT_MS = 2_000;

/**
 * The change wait after a scroll or a mutating project tool. A scroll moves
 * nothing the tree records and a tool usually changes state the screen shows
 * only after a reload, so most of these change no shape at all and a long
 * wait is pure cost; a windowed list rendering its next rows, or a tool the
 * page reacts to, does so within a few hundred milliseconds.
 */
const BRIEF_CHANGE_WAIT_MS = 500;

/** What happens to the screen after one kind of action, as far as the runtime waits for it. */
interface SettleAfter {
  /**
   * How long after the action the screen has to leave the shape it was
   * resolved against; capture time and delays before the next settled look
   * count toward it. Absent for an action whose effect the tree cannot
   * show: a secret fill is masked out of every capture, so a change wait
   * after it could never be satisfied and would only cost time.
   */
  readonly changeWaitMs?: number;
  /** How far the replay's look before the next action settles. */
  readonly look: SettleMode;
}

/**
 * The settle policy per action kind. A `tool` entry is a gap: replay stops
 * at it, so its `look` is never taken, while the live loop arms its change
 * wait after every mutating project tool.
 */
export const SETTLE_AFTER: Record<RecordedAction['name'], SettleAfter> = {
  tap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  doubleTap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  longPress: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  secondaryTap: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  hover: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  type: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'after-change' },
  typeSecret: { look: 'held-still' },
  press: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  select: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  check: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  drag: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  upload: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  scroll: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  // Scrolling a node into view moves nothing the tree records, like a scroll.
  scrollTo: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  // A list paged to a row settles between its pages; the last page is a scroll.
  scrollUntil: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  navigate: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  back: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  // A layout may reflow at the new size or stay as it was, like a scroll.
  resize: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  // Another tab is another document, shown whole the moment it is switched to.
  switchTab: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  // Closing the tab on screen shows another document, as a switch does.
  closeTab: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  tapAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  hoverAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  dragAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  swipeAt: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  typeText: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'after-change' },
  pressKey: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  dismissKeyboard: { changeWaitMs: FULL_CHANGE_WAIT_MS, look: 'held-still' },
  tool: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
  callTool: { changeWaitMs: BRIEF_CHANGE_WAIT_MS, look: 'held-still' },
};

/**
 * The change wait one committed action arms: its kind's (`SETTLE_AFTER`),
 * or none during cached replay for a key that only moves the caret
 * (`movesCaretOnly`). Live steps keep the full wait so a debounced reaction
 * (such as a selection toolbar) renders before the model looks again; replay's
 * relocation and end-state polling already wait for any delayed control.
 */
export function changeWaitAfter(
  action: RecordableAction | { readonly name: 'tool' },
  options: { readonly replaying?: boolean } = {},
): number | undefined {
  return options.replaying === true && movesCaretOnly(action) ? undefined : SETTLE_AFTER[action.name].changeWaitMs;
}

/**
 * Whether an action is a key that only moves the caret or the selection
 * inside the text field that already holds focus (`CARET_KEYS`, select
 * all). It cannot submit, navigate, or open anything by itself, and the key
 * event applies its effect as it is handled, so the first capture after it
 * already shows the new selection, or the field as it was when the key had
 * nowhere to go (`Shift+End` at the end of the text). A change wait after it
 * could only run out. A field that reports an expand state, or is
 * read-only, is left out: a key there may move through a list or a picker.
 * A tap is left out too: on a device, a tap on a focused field can bring up
 * the system's edit menu a beat later.
 */
function movesCaretOnly(action: RecordableAction | { readonly name: 'tool' }): boolean {
  if (action.name !== 'press') return false;
  const { role, states } = action.node;
  return (role === 'textbox' || role === 'searchbox') &&
    states?.focused === true &&
    states.expanded === undefined &&
    states.readonly !== true &&
    isCaretKey(action.key);
}

/**
 * Keys that move the caret along a line, with or without selecting. Up and
 * down are left out: a field with suggestions moves through them on those.
 */
const CARET_KEYS: ReadonlySet<KeyName> = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

/** A caret key under any modifiers but Alt (a browser's back and forward), or select all (`Control+a`, `Meta+a`). */
function isCaretKey(key: string): boolean {
  const parsed = parseKey(key);
  if (parsed === undefined || parsed.modifiers.includes('Alt')) return false;
  if (parsed.key.kind === 'named') return CARET_KEYS.has(parsed.key.name);
  return parsed.key.char === 'a' && parsed.modifiers.length === 1 && parsed.modifiers[0] !== 'Shift';
}
