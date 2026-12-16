import { Deadline } from '@e2e-dev/core/lib/internal/time';
import type { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { leftRunning } from '@e2e-dev/core/lib/run/operation-scope';
import type { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { isRuntimeSkip } from '../internal/skip.ts';

/**
 * How long before its time, by `Date.now()`, a timer may fire: it counts
 * whole milliseconds on another clock.
 */
const TIMER_EARLY_MS = 1;

/**
 * The test timeout one attempt (or one `beforeAll` hook) runs on, and the
 * race that enforces it. `test.setTimeout` moves it with `set`; `e2e run
 * --step` stops its clock while a step is held. The race reads the budget's
 * deadline again whenever either happens, so a moved deadline takes effect
 * at once and a stopped clock times nothing out.
 */
export class AttemptTimeout {
  private current: number;
  /** What was left when the clock stopped; undefined while it runs. */
  private stoppedMs: number | undefined;
  private timer: { stop(): void; check(): void; timeOut(): void } | undefined;
  /** Set once the race settled: passed, failed, or timed out with its work still running. */
  private ended = false;

  /**
   * `steps` records the steps the raced work runs, and is told of each
   * race while it is on; undefined where the work records none. `onMoved`
   * hears what is left each time the clock runs again or `set` moves it
   * while running: the runner's watchdog keeps the deadline too.
   */
  constructor(
    readonly budget: AttemptBudget,
    timeoutMs: number,
    private readonly steps: Pick<StepRecorder, 'timedBy'> | undefined,
    private readonly onMoved?: (remainingMs: number) => void,
  ) {
    this.current = timeoutMs;
  }

  /** The timeout in force: the one given, or what `set` changed it to. */
  get timeoutMs(): number {
    return this.current;
  }

  /** A blocking setup step can consume the budget before the timer gets a turn. */
  private expireIfDue(): boolean {
    if (this.timer === undefined || this.stoppedMs !== undefined || !this.budget.clock.expired()) return false;
    this.timer.timeOut();
    return true;
  }

  /** Keep the timeout on the fixture or hook that spent the budget, before advancing. */
  checkSetup(): void {
    // An interrupted run still starts afterAll with its own cleanup deadline.
    if (this.ended || this.expireIfDue()) this.budget.signal.throwIfAborted();
  }

  /**
   * Gives the attempt a timeout of `timeoutMs`, counted from its start like
   * the one it replaces: the deadline moves by the difference, and one moved
   * into the past times the race out at once. While the clock is stopped,
   * what it hands back moves instead. False once the deadline elapsed or
   * the race settled: code its work left running cannot move the timeout (or
   * the watchdog) any more.
   */
  set(timeoutMs: number): boolean {
    if (this.ended || this.expireIfDue()) return false;
    const deltaMs = timeoutMs - this.current;
    this.current = timeoutMs;
    if (this.stoppedMs !== undefined) {
      this.stoppedMs = Math.max(0, this.stoppedMs + deltaMs);
      return true;
    }
    this.budget.clock = new Deadline(deltaMs, this.budget.clock.endsAt);
    this.onMoved?.(this.budget.clock.remaining());
    this.timer?.check();
    return true;
  }

  /**
   * Stops the clock and keeps what is left. False when the race is on and
   * nothing is left, as after code that blocked the event loop: the race
   * times out now instead, and the clock keeps running.
   */
  stop(): boolean {
    const remainingMs = this.budget.clock.remaining();
    if (remainingMs === 0 && this.timer !== undefined) {
      this.timer.check();
      return false;
    }
    this.timer?.stop();
    this.stoppedMs = remainingMs;
    return true;
  }

  /** Gives the running phase what was left when the clock stopped; the clock stays stopped. */
  refill(): void {
    if (this.stoppedMs !== undefined) this.budget.clock = new Deadline(this.stoppedMs);
  }

  /** Runs the clock again from what was left when it stopped. */
  start(): void {
    if (this.stoppedMs === undefined) return;
    const remainingMs = this.stoppedMs;
    this.budget.clock = new Deadline(remainingMs);
    this.stoppedMs = undefined;
    this.timer?.check();
    this.onMoved?.(remainingMs);
  }

  /**
   * Races `work` against the budget's deadline, as read at each check.
   * `onTimeout` builds the error it rejects with. One race at a time.
   */
  race<T>(work: Promise<T>, onTimeout: () => Error): Promise<T> {
    let handle: ReturnType<typeof setTimeout> | undefined;
    let fail: (error: Error) => void = () => undefined;
    /** Each set as it happens, before anything awaiting the race runs. */
    let timedOut = false;
    let workSettled = false;
    const stop = (): void => {
      clearTimeout(handle);
      handle = undefined;
    };
    const timeOut = (): void => {
      if (timedOut || workSettled) return;
      timedOut = true;
      stop();
      // An engine timer can win a millisecond early. A sleeping poll sees the
      // abort before its scope closes and must see that its phase has expired.
      if (!this.budget.clock.expired()) this.budget.clock = new Deadline(0);
      fail(onTimeout());
    };
    const check = (): void => {
      stop();
      if (this.stoppedMs !== undefined) return;
      const remaining = this.budget.clock.remaining();
      if (remaining > 0) handle = setTimeout(check, remaining);
      else timeOut();
    };
    const timeOutIfDue = (): boolean => {
      if (workSettled) return false;
      // Asked from the failing step's own async context: one the phase left running is not the phase's.
      if (leftRunning()) return false;
      // A stopped clock times nothing out.
      if (this.stoppedMs !== undefined) return false;
      if (this.budget.clock.remaining() > TIMER_EARLY_MS) return false;
      timeOut();
      return true;
    };
    const timer = { stop, check, timeOut };
    const untimed = this.steps?.timedBy({ timeOutIfDue });
    const settled = new Promise<T>((resolve, reject) => {
      fail = reject;
      work.then(
        (value) => {
          // Blocking work can finish past its deadline before the timer gets a turn.
          if (this.expireIfDue()) return;
          workSettled = true;
          resolve(value);
        },
        (cause: unknown) => {
          // A runtime skip is a verdict. Keep ordinary failures as the cause.
          if (isRuntimeSkip(cause) && this.expireIfDue()) return;
          workSettled = true;
          reject(cause);
        },
      );
    });
    const end = (): void => {
      stop();
      untimed?.();
      this.ended = true;
      if (this.timer === timer) this.timer = undefined;
    };
    settled.then(end, end);
    this.timer = timer;
    check();
    return settled;
  }
}
