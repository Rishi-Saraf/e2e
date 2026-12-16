import { Deadline, EngineError, isTimeoutReason, type EngineCall } from '@e2e-dev/core/engine';
import { DriverFailure } from './driver.ts';
import { LAUNCH_POLL_MS, sleep } from './launch-ownership.ts';
import { describeLastRead, handOffClause, type WindowsRead } from './launch-report.ts';
import type { ProjectedScreen } from './nodes.ts';
import { lockedScreen } from './windows.ts';

/** How long a launch waits for its process, and then for the app's window to become readable, before it reports why it did not. */
export const LAUNCH_READY_MS = 10_000;

/** The cause of a read of an app that quit since it launched. */
export const QUIT = new Error('the app quit');
/** The cause of a read that found no window and whose status items the app did not answer for. */
export const STATUS_ITEMS_UNREAD = new Error('the status items could not be read');

/** What the launch wait asks of the surface that launched the app. */
export interface LaunchedApp {
  readonly app: string;
  /** Whether the app was launched in the foreground. */
  readonly foreground: boolean;
  /** Whether the app is a copy the user already ran, which a session with `desktop({ attach: true })` attached to instead of launching one. */
  readonly attached: boolean;
  /** The copies of the app that ran before the launch. */
  readonly runningBefore: readonly number[];
  /** Whether the target declared `app.launchArguments`. */
  readonly launchArguments?: boolean;
  /** Whether the target declared `app.openFiles`. */
  readonly openFiles?: boolean;
  /** Whether the platform supports `desktop({ attach: true })` (macOS only). */
  readonly attachable?: boolean;
  /** One read of the app's windows, with `timeoutMs` shared by its calls. */
  read(timeoutMs: number): Promise<WindowsRead>;
  /** The screen of a read; throws the retryable `NODE_STALE` of one that found windows and could read none, and `lockedScreen` on a locked screen. */
  readable(read: WindowsRead): ProjectedScreen | undefined;
  /** Whether the app shows in the Dock. One that does not, such as a menu bar app, may never open a window, so its status items alone are a screen to open on. */
  inDock(): boolean;
  /** Whether the launched process is gone, which the surface has then forgotten. */
  exited(): Promise<boolean>;
  screenLocked(): boolean | null;
}

/**
 * Waits until the launched app's window can be read: a window exists soon
 * after the launch, but its accessibility element can arrive a moment
 * later, and an observation then would show the agent an empty screen. A
 * window that stays unreadable for `LAUNCH_READY_MS` fails the open: every
 * later step would only time out on an empty screen. The last read gets as
 * long as the slowest finished read, within the operation's budget, as in
 * core's waits, so a read that runs out of time was slow, not one the wait
 * ended mid-read.
 * Any other failure of a read is reported as it is. An app in the
 * background is never brought forward: one that opens no window there (a
 * document-based app opens its first one only when it comes forward)
 * fails the open, and needs `--headed` or `physicalInput`. An app with no
 * Dock icon is open once its status items can be read: it may never open a
 * window. One with a Dock icon still waits for its window, which can come a
 * moment after its status item.
 * A copy the session attached to has no window to wait for: with none
 * open it opens on an empty screen, as after a test closes its last one,
 * and one it has must be readable as a launched app's must.
 */
export async function windowReadable(operation: EngineCall, launched: LaunchedApp): Promise<void> {
  const { app } = launched;
  const opened = launched.attached ? 'runs' : 'launched';
  const operationMs = operation.timeoutMs;
  const budgetBound = operationMs < LAUNCH_READY_MS;
  const startedAt = Date.now();
  const deadline = new Deadline(Math.min(operationMs, LAUNCH_READY_MS), startedAt);
  // No read runs past the operation's own deadline: the extra time a last read gets comes from the operation's budget, never beyond it.
  const reads = new ReadWindow(deadline, new Deadline(operationMs, startedAt));
  let sawWindow = false;
  // Whether a read found the app's status items and no window.
  let sawStatusItems = false;
  // Whether a read finished and listed no window of the app: only that shows it opened none. A read that ran out of time saw nothing.
  let listedNone = false;
  let itemsUnread = false;
  let timedOut = false;
  // Whether the read that ran out of time gave no answer, so `last` is a read before it.
  let cutOff = false;
  // What the newest read that finished came to, for the error of a window that never became readable.
  let last: WindowsRead | DriverFailure | undefined;
  while (!deadline.expired()) {
    if (operation.signal.aborted && !isTimeoutReason(operation.signal.reason)) throw new EngineError('CANCELLED', `opening ${app} was cancelled`, { retryable: false });
    // The open's budget ran out: reported below, as the deadline's end is.
    if (operation.signal.aborted) break;
    let screen: ProjectedScreen | undefined;
    let current: WindowsRead | undefined;
    // Whether this read finished and the app showed no window to read: its status items alone are none.
    let noWindow = false;
    try {
      // Each read may run until the wait's deadline plus the slowest finished read, capped by the operation's deadline, so a slow last read still finishes.
      current = await reads.read((timeoutMs) => launched.read(timeoutMs));
      last = current;
      screen = launched.readable(current);
      noWindow = screen?.windowId === undefined;
    } catch (cause) {
      const answered = cause instanceof EngineError && cause.cause instanceof DriverFailure ? cause.cause : undefined;
      if (current === undefined && answered !== undefined) last = answered;
      // The last read ran out of budget: the window never became readable in time.
      if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
        // A read that started with less than one poll tick, or the slowest finished read, of the wait left and that gave no answer timed out because the wait did, not because the app stopped answering: the read before it stays the last one reported. A read that started with more and still timed out was slower than every finished read.
        const waitEnded = current === undefined && answered === undefined && last !== undefined && reads.cutOff();
        timedOut = !waitEnded;
        // A read the deadline cut off answered nothing, so the newest read that finished stays the one reported.
        cutOff = current === undefined && answered === undefined && !waitEnded;
        break;
      }
      // A window not readable yet, or one replaced while it was read, is what this wait looks at below; so is an app that quit.
      const stale = cause instanceof EngineError && cause.code === 'NODE_STALE' && cause.retryable;
      if (!(cause instanceof EngineError && (stale || cause.cause === QUIT))) throw cause;
      // Status items the app did not answer for, with no window listed, are no window that cannot be read.
      if (cause.cause === STATUS_ITEMS_UNREAD) itemsUnread = true;
      else if (stale) sawWindow = true;
    }
    // A read that finished says anew whether the status items went unread.
    if (current !== undefined) itemsUnread = false;
    // A screen with no window is the app's status items alone: all there is to wait for in an app with no Dock icon.
    if (screen !== undefined && screen.windowId === undefined) {
      // A read of them cut short may have left out every one: no screen to open on yet.
      if (!launched.inDock() && screen.cutShort) itemsUnread = true;
      else if (!launched.inDock()) return;
      else sawStatusItems = listedNone = true;
    } else if (screen !== undefined) {
      // A window whose root the app did not answer for is there but not readable yet, which is what this wait is for.
      if (!screen.rootUnread) return;
      sawWindow = true;
    } else if (current !== undefined) listedNone = true;
    // An app that quit (or crashed) on its own never shows a window.
    if (await launched.exited()) {
      const quit = launched.attached
        ? `${app} quit while the session attached to it`
        : `${app} quit right after it launched, before it showed a window${handOffClause(': ', launched.runningBefore, launched.launchArguments, launched.openFiles, launched.attachable)}`;
      throw new EngineError('ENGINE_FAILURE', quit, { retryable: false });
    }
    // Only once the copy still runs: one that quit during the read lists no window too, and is no empty screen.
    if (launched.attached && noWindow) return;
    await sleep(Math.min(LAUNCH_POLL_MS, deadline.remaining()), operation.signal);
  }
  // The open's own budget ran out first: that is a timeout, not a window that cannot be read.
  if (budgetBound || operation.signal.aborted) throw new EngineError('OPERATION_TIMEOUT', `${app} ${opened}, but the open ran out of time before its window could be read`, { retryable: false });
  // The surface's read refuses a locked screen, but a read that ran out of time never got that far, so the OS is asked.
  if (launched.screenLocked() === true) throw lockedScreen(app);
  if (!sawWindow && itemsUnread && !sawStatusItems) {
    throw new EngineError('ENGINE_FAILURE', `${app} ${opened} and listed no window, and did not answer for its status items in the menu bar within ${LAUNCH_READY_MS / 1000} s`, { retryable: false });
  }
  if (!sawWindow && listedNone) throw new EngineError('ENGINE_FAILURE', openedNoWindow(app, { statusItems: sawStatusItems, inDock: launched.inDock(), foreground: launched.foreground }), { retryable: false });
  throw new EngineError('ENGINE_FAILURE', `${app} ${opened}, but its window cannot be read through accessibility${timedOut ? ' (a read ran out of time)' : ''}: ${describeLastRead(last, cutOff)}. The window may be off screen`, {
    retryable: false,
  });
}

/** Why an app that launched and listed no window is not open, from what the wait saw of it. */
function openedNoWindow(app: string, saw: { readonly statusItems: boolean; readonly inDock: boolean; readonly foreground: boolean }): string {
  const within = `within ${LAUNCH_READY_MS / 1000} s`;
  if (!saw.inDock) return `${app} launched, but showed no window and no status item in the menu bar ${within}`;
  // An app in the background is never brought forward, and some open their first window only there.
  const forward = 'Some apps, such as document-based ones, show a window only once they come forward; run with --headed for them, or set desktop({ physicalInput: true })';
  if (saw.statusItems) {
    return `${app} launched and shows a status item in the menu bar, but opened no window ${within}. An app with a Dock icon is open once its window can be read; one with none (LSUIElement, or the accessory activation policy) is open on its status item alone${saw.foreground ? '' : `. ${forward}`}`;
  }
  if (!saw.foreground) return `${app} launched in the background and opened no window. ${forward}`;
  // In the foreground there is no background to blame: the app listed no window at all.
  return `${app} launched, but listed no window ${within}: it may open none or take longer to show its first window`;
}

/**
 * The reads of one launch wait. Each read runs until the wait's deadline plus
 * the longest read the wait has finished, capped by `cap` (the open's own
 * deadline), so a slow last read still finishes. Reads past the deadline
 * share that extra time instead of each getting it again.
 */
class ReadWindow {
  private readonly deadline: Deadline;
  private readonly cap: Deadline;
  private slowestMs = 0;
  private lastStartedWithMs = Number.POSITIVE_INFINITY;

  constructor(deadline: Deadline, cap: Deadline) {
    this.deadline = deadline;
    this.cap = cap;
  }

  /** Runs one read on the budget left, never under 1 ms, timing it when it answers. */
  async read<T>(call: (timeoutMs: number) => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    this.lastStartedWithMs = this.deadline.remaining(startedAt);
    const timeoutMs = Math.max(1, Math.min(this.cap.remaining(startedAt), this.deadline.endsAt + this.slowestMs - startedAt));
    const value = await call(timeoutMs);
    this.slowestMs = Math.max(this.slowestMs, Date.now() - startedAt);
    return value;
  }

  /**
   * Whether the latest read's timeout is the deadline cutting it off: it
   * started with less than one poll tick, or the longest read this wait
   * finished, of the deadline left. A read that started with more and still
   * timed out hung.
   */
  cutOff(): boolean {
    return this.lastStartedWithMs < Math.max(LAUNCH_POLL_MS, this.slowestMs);
  }
}
