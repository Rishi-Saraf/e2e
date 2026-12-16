/** How a launched context settles its agent's replay recordings. */
import { MODEL_UNREACHABLE_CODES } from '../agent/error.ts';
import type { AttemptSettlement, SurvivedFailure } from '../cache/context.ts';
import type { StepProgressFact, StepRecord, StepRecorder } from '../run/steps.ts';

/**
 * Watches a session's steps for the agent steps that failed. A test ends at
 * its failure; a program may catch one and go on. So each failure settles
 * only the recordings it found unconfirmed, as a run's failure does: dropped,
 * unless only a missing model explains it. Recordings made after it are
 * confirmed by the checks that pass after them.
 */
export class FailureWatch {
  private steps: StepRecorder | undefined;
  private readonly failures: SurvivedFailure[] = [];

  /** The `onProgress` hook the session's attempt reports its steps to. */
  readonly onProgress = (progress: StepProgressFact, record: StepRecord): void => {
    // Only an agent step's failure implicates recordings: a program catches a locator's timeout on purpose, to branch.
    if (progress.phase !== 'end' || progress.kind !== 'agent' || progress.status === 'passed' || this.steps === undefined) return;
    const code = progress.error?.code;
    this.failures.push({
      lastVerifiedStepIndex: this.steps.lastVerifiedStepIndex,
      completedAgents: this.steps.completedAgentSteps,
      failedStepIndex: record.index,
      implicates: code === undefined || !MODEL_UNREACHABLE_CODES.has(code),
    });
  };

  watch(steps: StepRecorder): void {
    this.steps = steps;
  }

  /**
   * How the session's recordings settle when it closes. A close is not a
   * verdict: a program may end, or be interrupted, between a replay and the
   * check after it, so what no check confirmed is left as it was, neither
   * written nor evicted.
   */
  settlement(steps: StepRecorder): AttemptSettlement {
    // A copy: a call the close cancels fails after this is read, and that failure is the close's, not the program's.
    return { lastVerifiedStepIndex: steps.lastVerifiedStepIndex, implicatesUnconfirmed: false, survived: [...this.failures] };
  }
}
