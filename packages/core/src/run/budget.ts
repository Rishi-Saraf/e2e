/** The cancellation signal and deadline an attempt's fixtures run under, per phase. */

import { Deadline } from '../internal/time.ts';
import { leftRunning, operationSignal } from './operation-scope.ts';

interface Phase {
  readonly signal: AbortSignal;
  readonly deadline: Deadline;
}

const ENDED: Phase = { signal: AbortSignal.abort(), deadline: new Deadline(0) };

/**
 * What times a phase out, as the steps running in it see it. An engine call
 * gets what is left of the phase as its budget, since that is how an engine
 * that cannot be cancelled stops at the deadline, so a call still running
 * then ends on a timer of its own, a moment before or after the phase's.
 */
export interface PhaseTimeout {
  /**
   * Times the phase out now when its deadline has arrived, and says whether
   * it did. A step that just failed calls it: one that failed at the deadline
   * lost to it, whichever timer fired first.
   */
  timeOutIfDue(): boolean;
}

/** Operations read the current deadline and signal at call time, including across phase changes. */
export class AttemptBudget {
  private current: Phase;
  private combined: { readonly reading: AbortSignal; readonly phase: AbortSignal; readonly signal: AbortSignal } | undefined;

  constructor(signal: AbortSignal, deadline: Deadline, private readonly parent?: AttemptBudget) {
    this.current = { signal, deadline };
  }

  /** The phase's own signal, independent of a nested read or screen trigger ending. */
  get phaseSignal(): AbortSignal {
    return this.phase.signal;
  }

  /** The signal the running phase's operations abort with. */
  get signal(): AbortSignal {
    // A named client follows each new test phase as well as its own cancellation.
    const reading = this.parent?.signal ?? operationSignal();
    const phase = this.phaseSignal;
    if (reading === undefined) return phase;
    if (this.combined?.reading !== reading || this.combined.phase !== phase) {
      this.combined = { reading, phase, signal: AbortSignal.any([reading, phase]) };
    }
    return this.combined.signal;
  }

  /** The deadline the running phase's operations are capped by. */
  get deadline(): Deadline {
    return this.parent?.deadline ?? this.phase.deadline;
  }

  /** The owner reads the original deadline even from a callback that outlived its phase. */
  get clock(): Deadline {
    return this.current.deadline;
  }

  set clock(deadline: Deadline) {
    this.current = { signal: this.current.signal, deadline };
  }

  private get phase(): Phase {
    return leftRunning() ? ENDED : this.current;
  }

  /**
   * Switches to a fresh budget of `timeoutMs` that also follows `parent`.
   * Aborting the returned controller cancels only this budget's operations.
   */
  enter(parent: AbortSignal, timeoutMs: number): AbortController {
    const controller = new AbortController();
    this.current = {
      signal: AbortSignal.any([parent, controller.signal]),
      deadline: new Deadline(timeoutMs),
    };
    return controller;
  }

  /**
   * Ends the running phase: every operation that reads the budget is
   * cancelled until a later phase enters. Covers what `leftRunning` cannot
   * see, a callback that lost its async context.
   */
  end(): void {
    this.current = ENDED;
  }

  /** Cap a single operation without resetting a phase that started while it was running. */
  async capped<T>(timeoutMs: number, body: () => Promise<T>, cancel?: AbortSignal): Promise<T> {
    const phase = this.current;
    const capped = {
      signal: cancel === undefined ? phase.signal : AbortSignal.any([phase.signal, cancel]),
      deadline: Deadline.min(phase.deadline, new Deadline(timeoutMs)),
    };
    this.current = capped;
    try {
      return await body();
    } finally {
      // A phase entered meanwhile is that phase's to end.
      if (this.current === capped) this.current = phase;
    }
  }
}
