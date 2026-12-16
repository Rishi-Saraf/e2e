/** Cancellation with the engine error taxonomy and shared lifecycle mechanics. */
import { asEngineError, errorMessage, isE2EError } from '../internal/errors.ts';
import { abortError, Deadline, MAX_TIMER_MS, withAbort, withTimeout } from '../internal/time.ts';
import { EngineError, isTimeoutReason, type EngineCall } from './contract.ts';

/**
 * What a call whose signal aborted fails with: `OPERATION_TIMEOUT` when its
 * budget ran out (an `OPERATION_TIMEOUT` reason from any copy of the
 * contract, or `AbortSignal.timeout`), so an engine can still report
 * `ACTION_MAY_HAVE_COMMITTED`, and `CANCELLED` otherwise.
 */
export function callAborted(signal: AbortSignal, label: string): EngineError {
  const { reason } = signal;
  if (reason instanceof EngineError && reason.code === 'OPERATION_TIMEOUT') return reason;
  if (isTimeoutReason(reason) || isNativeTimeout(reason)) return new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false, cause: reason });
  return new EngineError('CANCELLED', `${label} cancelled`, { retryable: false });
}

function isNativeTimeout(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { readonly name?: unknown }).name === 'TimeoutError';
}

/**
 * Checks cancellation before dispatching a thunk, then abandons the wait on
 * abort, which `callAborted` names. Work that rejects with a cancellation of
 * its own once the signal aborted (a `sleep` on the same signal, whose
 * listener ran first) fails the same way, so a timeout stays one.
 */
export async function raceAbort<T>(work: Promise<T> | (() => Promise<T>), signal: AbortSignal, label: string): Promise<T> {
  try {
    return await withAbort(work, signal, () => callAborted(signal, label));
  } catch (cause) {
    throw abortedCause(cause, signal, () => callAborted(signal, label));
  }
}

/** How long a call whose signal aborted still waits for its engine to settle on its own. */
const SETTLE_GRACE_MS = 500;

/** How `settleCall` waits once the call's signal aborts. */
export interface SettleOptions {
  /** Never dispatches work whose signal already aborted, and stops waiting the moment it aborts, with no grace. */
  readonly strict?: boolean;
  /** Maps the abort that ended the wait, for work dispatched before it, such as a mutation that may have reached the app. */
  readonly hung?: (aborted: Error) => Error;
}

/**
 * Dispatches `work` and waits for it to settle. Once `signal` aborts, the
 * work gets `SETTLE_GRACE_MS` to settle with its own outcome, such as
 * `ACTION_MAY_HAVE_COMMITTED` or a partial result, before the wait ends with
 * `hung` applied to what `callAborted` names. A strict call gets no grace and
 * is never dispatched once aborted. A cancellation the work throws after the
 * abort stands for the abort, as in `raceAbort`.
 */
export async function settleCall<T>(work: () => Promise<T>, signal: AbortSignal, label: string, { strict = false, hung = (aborted) => aborted }: SettleOptions = {}): Promise<T> {
  // A strict call fails as `raceAbort` does: a runner error the signal carries stands for itself.
  const aborted = strict ? () => abortError(signal, () => callAborted(signal, label)) : () => callAborted(signal, label);
  if (strict && signal.aborted) throw aborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: (() => void) | undefined;
  try {
    const started = work();
    const abandoned = new Promise<never>((_, reject) => {
      const giveUp = () => reject(hung(aborted()));
      // Not unref'd: a standalone program awaiting a hung engine may have no other active handles.
      const expire = strict ? giveUp : () => (timer = setTimeout(giveUp, SETTLE_GRACE_MS));
      if (signal.aborted) expire();
      else {
        listener = expire;
        signal.addEventListener('abort', listener, { once: true });
      }
    });
    return await Promise.race([started, abandoned]);
  } catch (cause) {
    throw abortedCause(cause, signal, aborted);
  } finally {
    clearTimeout(timer);
    if (listener !== undefined) signal.removeEventListener('abort', listener);
  }
}

/** Whether `cause` is a cancellation: a `CANCELLED` runner error, or engine error from any copy of the contract. */
function isCancellation(cause: unknown): boolean {
  return (isE2EError(cause) && cause.code === 'CANCELLED') || asEngineError(cause)?.code === 'CANCELLED';
}

/** What a cancellation thrown inside work stands for once `signal` aborted: the abort itself, as `withAbort` reports it. Anything else stays `cause`. */
function abortedCause(cause: unknown, signal: AbortSignal, aborted: () => Error): unknown {
  return signal.aborted && isCancellation(cause) ? abortError(signal, aborted) : cause;
}

/** The `signal.reason` of an `EngineCall` whose budget ran out. */
function callTimeoutReason(timeoutMs: number): EngineError {
  return new EngineError('OPERATION_TIMEOUT', `the operation exceeded its ${String(Math.max(0, Math.round(timeoutMs)))}ms budget`, { retryable: false });
}

/**
 * The call an engine receives for `operation`: its signal also aborts when
 * the budget runs out, with the timeout reason `isTimeoutReason` reads.
 * `done` clears the timer once the call settles.
 */
export function engineCall(operation: EngineCall): { readonly call: EngineCall; readonly done: () => void } {
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (operation.timeoutMs <= 0) timeout.abort(callTimeoutReason(operation.timeoutMs));
  else if (operation.timeoutMs <= MAX_TIMER_MS) {
    // A standalone program awaiting a hung engine may have no other active handles.
    timer = setTimeout(() => timeout.abort(callTimeoutReason(operation.timeoutMs)), operation.timeoutMs);
  }
  const call: EngineCall = {
    signal: AbortSignal.any([operation.signal, timeout.signal]),
    timeoutMs: operation.timeoutMs,
    origin: operation.origin,
    ...(operation.screenId === undefined ? {} : { screenId: operation.screenId }),
  };
  return { call, done: () => clearTimeout(timer) };
}

/** How long before a call's end a wait inside it gives up, at most. */
const WAIT_MARGIN_MS = 250;

/** The deadline a wait inside a call of `timeoutMs` gives up at: a little before the call's own, so it reports what it waited for rather than a bare timeout. */
export function waitDeadline(timeoutMs: number): Deadline {
  return new Deadline(Math.max(0, timeoutMs - Math.min(WAIT_MARGIN_MS, timeoutMs / 10)));
}

/** Maps what a call failed with onto the engine taxonomy; `committed` says input may already have reached the app. */
export type CallFailureTranslation = (cause: unknown, label: string, committed: boolean) => Error;

/**
 * The default `CallFailureTranslation`: a classified error (an engine error
 * from any copy of the contract included) stays as it is, except that a
 * timeout, a cancellation, or a retryable failure after input went out is
 * `ACTION_MAY_HAVE_COMMITTED`, which the harness never retries. Anything
 * else is `ENGINE_FAILURE`, or `ACTION_MAY_HAVE_COMMITTED` once input went out.
 */
export function translateCallFailure(cause: unknown, label: string, committed: boolean): Error {
  const mayHaveCommitted = (classified: Error): EngineError =>
    new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: ${classified.message}; its input may have reached the app`, { retryable: false, cause: classified });
  if (isE2EError(cause)) return committed && cause.code === 'CANCELLED' ? mayHaveCommitted(cause) : cause;
  const engineError = asEngineError(cause);
  if (engineError !== undefined) {
    // asEngineError answers only for an Error.
    const classified = cause as Error;
    if (committed && (engineError.code === 'OPERATION_TIMEOUT' || engineError.code === 'CANCELLED' || engineError.retryable)) return mayHaveCommitted(classified);
    return classified;
  }
  const message = errorMessage(cause);
  return new EngineError(committed ? 'ACTION_MAY_HAVE_COMMITTED' : 'ENGINE_FAILURE', `${label} failed: ${message.split('\n')[0]}`, { retryable: false, cause });
}

/**
 * One engine call's budget: its deadline, the check every input passes, and
 * whether any input went out, which decides how a failure is reported.
 */
export class CallBudget {
  /** The operation's end. */
  readonly deadline: Deadline;
  /** The deadline a wait inside the call gives up at (`waitDeadline`). */
  readonly waits: Deadline;
  private committed = false;
  /** Set when the budget ran out. The timer and the deadline read different clocks, so the timer can fire a millisecond before the deadline says it expired. */
  private ended = false;

  constructor(
    readonly call: EngineCall,
    readonly label: string,
    private readonly translate: CallFailureTranslation = translateCallFailure,
  ) {
    this.deadline = new Deadline(call.timeoutMs);
    this.waits = waitDeadline(call.timeoutMs);
  }

  /** Whether input went out. */
  get sent(): boolean {
    return this.committed;
  }

  /** Whether the call still runs: not cancelled, and neither its timer nor its deadline says it ended. */
  live(): boolean {
    return !this.call.signal.aborted && !this.ended && !this.deadline.expired();
  }

  /** Throws once the call ended: its caller stopped waiting, and nothing more may reach the app. */
  check(): void {
    if (this.call.signal.aborted) throw this.aborted();
    if (this.ended || this.deadline.expired()) throw this.timedOut();
  }

  /**
   * Sends one input, through the check. From here on a timeout or a vanished
   * node is `ACTION_MAY_HAVE_COMMITTED`, which the harness never retries.
   */
  send<T>(input: () => Promise<T>): Promise<T> {
    this.check();
    this.committed = true;
    return input();
  }

  /**
   * Takes back what `send` marked, for an input that reached nothing after
   * all (a refusal, or a call still held before it goes out), and returns
   * what marks it sent again. It clears the mark whatever was sent before,
   * so only the caller knows the input is the call's first: it must not
   * withdraw a later one, or an earlier input that went out reads as unsent.
   */
  withdraw(): () => void {
    this.committed = false;
    return () => {
      this.committed = true;
    };
  }

  /**
   * Runs `work` within the budget and the call's signal, its failures
   * translated into engine errors. A call that already ended never runs it.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const { signal } = this.call;
    let listener: (() => void) | undefined;
    try {
      this.check();
      const aborted = new Promise<never>((_, reject) => {
        listener = () => reject(abortError(signal, () => this.aborted()));
        signal.addEventListener('abort', listener, { once: true });
      });
      // Observed up front so a synchronous throw after aborting inside `work()` never leaves an unhandled rejection.
      aborted.catch(() => undefined);
      const started = work();
      if (signal.aborted) {
        started.catch(() => undefined);
        throw abortError(signal, () => this.aborted());
      }
      // One race and one cleanup: whichever of the work, the abort, and the timer ends the call, the timer and the listener both go, so work that never settles holds neither.
      return await withTimeout(Promise.race([started, aborted]), Math.max(1, this.deadline.remaining()), () => this.end());
    } catch (cause) {
      throw this.translate(abortedCause(cause, signal, () => this.aborted()), this.label, this.committed);
    } finally {
      if (listener !== undefined) signal.removeEventListener('abort', listener);
    }
  }

  /** What the call's abort means: its budget ran out, or its caller cancelled it. */
  private aborted(): EngineError {
    const error = callAborted(this.call.signal, this.label);
    return error.code === 'OPERATION_TIMEOUT' ? this.end() : error;
  }

  private end(): EngineError {
    this.ended = true;
    return this.timedOut();
  }

  private timedOut(): EngineError {
    return new EngineError('OPERATION_TIMEOUT', `${this.label} timed out after ${this.call.timeoutMs}ms`, { retryable: false });
  }
}
