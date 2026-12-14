/**
 * One call's budget, as core's `CallBudget` keeps it, with this engine's
 * failure translation and the input window a page library call reads.
 */

import { CallBudget, withTimeout, type EngineCall } from '@e2e-dev/core/engine';
import { translate } from './errors.ts';
import { withInputWindow, type InputWindow } from './input-window.ts';

export class Budget extends CallBudget {
  constructor(call: EngineCall, label: string) {
    super(call, label, translate);
  }

  /**
   * Sends one input as `CallBudget.send` does. A page call inside may wait
   * for the page library's install first: the window lets it see the
   * operation end meanwhile, and holds the input as not sent until the call
   * goes out.
   */
  override send<T>(input: () => Promise<T>): Promise<T> {
    const earlier = this.sent;
    let starting = true;
    const window: InputWindow = {
      check: () => this.check(),
      hold: () => (!starting || earlier ? () => undefined : this.withdraw()),
    };
    try {
      return super.send(() => withInputWindow(window, input));
    } finally {
      starting = false;
    }
  }
}

/** Runs `work` on a budget of the call's own. */
export function withBudget<T>(call: EngineCall, label: string, work: (budget: Budget) => Promise<T>): Promise<T> {
  const budget = new Budget(call, label);
  return budget.run(() => work(budget));
}

/** A promise's answer, or `late` when it takes longer than `ms`. Its failure is the caller's to read. */
export function answerOr<T>(pending: Promise<T>, ms: number, late: T): Promise<T> {
  const unanswered = new Error('no answer in time');
  return withTimeout(pending, Math.max(1, ms), () => unanswered).catch((cause: unknown) => (cause === unanswered ? late : Promise.reject(cause)));
}

/** A promise's answer, or undefined when it fails or takes longer than `ms`: for a question the caller can do without. */
export function answerWithin<T>(pending: Promise<T>, ms: number): Promise<T | undefined> {
  return withTimeout(pending, Math.max(1, ms), () => new Error('no answer in time')).catch(() => undefined);
}
