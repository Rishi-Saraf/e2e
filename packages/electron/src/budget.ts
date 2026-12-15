/** One operation's budget, as core's `CallBudget` keeps it, with this engine's failure translation. */

import { CallBudget, raceAbort, withTimeout, type EngineCall } from '@e2e-dev/core/engine';
import { translate } from './errors.ts';

export class Budget extends CallBudget {
  constructor(operation: EngineCall, label: string) {
    super(operation, label, translate);
  }

  /**
   * Sends one input as `send` does, but when `refused` says its answer is a
   * refusal that reached nothing, leaves the budget as it was before, so a
   * later timeout in a retry is not reported as one that may have committed.
   */
  async sendUnlessRefused<T>(input: () => Promise<T>, refused: (answer: T) => boolean): Promise<T> {
    const before = this.sent;
    const answer = await this.send(input);
    if (refused(answer) && !before) this.withdraw();
    return answer;
  }
}

/** Runs `work` on a budget of the operation's own. */
export function withBudget<T>(operation: EngineCall, label: string, work: (budget: Budget) => Promise<T>): Promise<T> {
  const budget = new Budget(operation, label);
  return budget.run(() => work(budget));
}

/** A promise's answer, or undefined when it fails, takes longer than `ms`, or `signal` aborts first: for a question the caller can do without. */
export function answerWithin<T>(pending: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  const raced = signal === undefined ? pending : raceAbort(pending, signal, 'waiting for an answer');
  return withTimeout(raced, Math.max(1, ms), () => new Error('no answer in time')).catch(() => undefined);
}
