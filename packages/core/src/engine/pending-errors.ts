/**
 * The failures a handle reported as `error` events, on their way to the step
 * they fail. One reported while an engine step that verifies runs (an
 * assertion, `waitForURL`) aborts that step's call, so its wait ends at once
 * and it fails with the reported error, even when its read matched. Any
 * other waits for the next step that enters the handle, or for the settle:
 * an action that opened a dialog (`evaluate('confirm()')`) still answers
 * what the dialog's dismissal gave it.
 */

import { asEngineError } from '../internal/errors.ts';
import { EngineError, type EngineCall } from './contract.ts';

/** Failures held for a step or the settle, at most; past it the rest are dropped, so a handler that throws on every event cannot grow the queue without bound. One handed to a running step is always held. */
export const MAX_UNSETTLED = 16;

/** One failure no step threw yet. */
interface Entry {
  readonly error: unknown;
  /** The running step that verifies it was handed to, which alone may throw it while it still runs and was not given up on. */
  holder?: RunningStep | undefined;
}

/** One step that runs now: its own call's signal, what aborts the call it hands the engine when a failure is reported, and the failure it was handed. */
interface RunningStep {
  readonly given: AbortSignal;
  readonly reported: AbortController;
  handed?: Entry;
}

const deliveredPendingErrors = new WeakSet<object>();

/** Whether `cause` was delivered by `PendingErrors` so fallback/retry wrappers never swallow it. */
export function isPendingError(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && deliveredPendingErrors.has(cause);
}

/**
 * `error` as a step throws it: a retryable engine error goes out with its
 * code and message but never retryable, so a retry loop (a locator's, or a
 * screen listing's) cannot catch it, retry, and lose a background failure.
 */
function delivered(error: unknown): unknown {
  const engineError = asEngineError(error);
  const out =
    engineError?.retryable !== true
      ? error
      : new EngineError(engineError.code, engineError.message, { retryable: false, cause: error });
  if (typeof out === 'object' && out !== null) deliveredPendingErrors.add(out);
  return out;
}

function mayHaveCommitted(cause: unknown): boolean {
  return asEngineError(cause)?.code === 'ACTION_MAY_HAVE_COMMITTED';
}

export class PendingErrors {
  /**
   * Failures no step threw yet, oldest first. One handed to a running step
   * stays here until that step throws it, so the settle still finds it
   * when the step never ends.
   */
  private readonly queue: Entry[] = [];
  /** The engine steps that verify, running now and handed nothing yet, oldest first. */
  private readonly running = new Set<RunningStep>();

  /**
   * Takes one failure the handle reported. The oldest running step that
   * verifies, and was not given up on, is handed it and its call aborted;
   * with no such step it waits for the next step or the settle.
   */
  report(error: unknown): void {
    const entry: Entry = { error };
    for (const step of this.running) {
      if (step.given.aborted) continue;
      this.running.delete(step);
      entry.holder = step;
      step.handed = entry;
      this.queue.push(entry);
      step.reported.abort(error);
      return;
    }
    if (this.queue.length < MAX_UNSETTLED) this.queue.push(entry);
  }

  /** Throws the oldest failure no step threw yet, if any, save one a running step holds. */
  throwFirst(): void {
    const index = this.queue.findIndex((entry) => entry.holder === undefined || entry.holder.given.aborted);
    if (index === -1) return;
    const [entry] = this.queue.splice(index, 1);
    throw delivered(entry?.error);
  }

  /**
   * Throws a pending failure in place of the `cause` a step's call failed
   * with: one reported while the call ran is its cause, as a route handler
   * that failed aborts the request the call waited on. Not when the step was
   * given up on (`signal` aborted), where nothing would read it, nor over
   * `ACTION_MAY_HAVE_COMMITTED`, which must stay what tells the caller input
   * may have reached the app. Either way it stays queued.
   */
  throwOver(cause: unknown, signal: AbortSignal): void {
    if (signal.aborted || mayHaveCommitted(cause)) return;
    this.throwFirst();
  }

  /** Whether a failure waits that no step threw yet, held ones included. */
  get waiting(): boolean {
    return this.queue.length > 0;
  }

  /** Empties the queue for the settle, held failures included; the first, if any, is what went wrong and the rest its cascade. */
  drain(): { readonly error: unknown } | undefined {
    const [entry] = this.queue.splice(0);
    return entry === undefined ? undefined : { error: entry.error };
  }

  /**
   * Runs one engine step. A pending failure is thrown before `run` starts,
   * and in place of `run`'s own failure (`throwOver`). In a step that
   * `verifies`, one reported while it runs aborts the call `run` was handed
   * and is thrown in place of whatever `run` ends with, success included, so
   * a wait ends at once and a read that matched while the app failed does
   * not pass. Over `ACTION_MAY_HAVE_COMMITTED` it stays queued instead.
   */
  async step<R>(call: EngineCall, run: (call: EngineCall) => Promise<R>, verifies: boolean): Promise<R> {
    this.throwFirst();
    if (!verifies) {
      try {
        return await run(call);
      } catch (cause) {
        this.throwOver(cause, call.signal);
        throw cause;
      }
    }
    const step: RunningStep = { given: call.signal, reported: new AbortController() };
    this.running.add(step);
    const abandon = (): void => {
      this.running.delete(step);
      if (step.handed !== undefined) step.handed.holder = undefined;
    };
    call.signal.addEventListener('abort', abandon, { once: true });
    let result: R;
    try {
      result = await run({ ...call, signal: AbortSignal.any([call.signal, step.reported.signal]) });
    } catch (cause) {
      if (!mayHaveCommitted(cause)) this.handOn(step);
      this.throwOver(cause, call.signal);
      throw cause;
    } finally {
      call.signal.removeEventListener('abort', abandon);
      abandon();
    }
    this.handOn(step);
    if (!call.signal.aborted) this.throwFirst();
    return result;
  }

  /** Throws the failure a step was handed, unless it was given up on or the settle took the failure meanwhile; one given up on leaves it queued, for the next step or the settle. */
  private handOn(step: RunningStep): void {
    const entry = step.handed;
    if (entry === undefined || step.given.aborted) return;
    const index = this.queue.indexOf(entry);
    if (index === -1) return;
    this.queue.splice(index, 1);
    throw delivered(entry.error);
  }
}
