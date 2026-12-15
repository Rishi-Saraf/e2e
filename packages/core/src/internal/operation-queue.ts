import { AsyncLocalStorage } from 'node:async_hooks';
import { EngineError } from '../engine/contract.ts';
import { asEngineError } from './errors.ts';
import { withAbort } from './time.ts';

interface QueueFrame {
  readonly queue: OperationQueue;
  active: boolean;
  readonly parent: QueueFrame | undefined;
}

// Node 22 propagates every enabled store on each async hop, even after its queue is gone.
const owner = new AsyncLocalStorage<QueueFrame>();

/** Runs mutations in order, even when the caller stops waiting for one. */
export class OperationQueue {
  private chain: Promise<void> = Promise.resolve();

  /** A cancelled waiter skips its turn. An operation already running keeps its turn until it settles. */
  run<T>(body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const parent = owner.getStore();
    for (let frame = parent; frame !== undefined; frame = frame.parent) {
      if (frame.queue !== this || !frame.active) continue;
      return Promise.reject(new EngineError('ENGINE_FAILURE', 'an operation cannot wait on its own queue', { retryable: false }));
    }
    /** The engine that supplied the reason can load a separate copy of the contract. */
    const cancelled = (): Error => {
      const reason: unknown = signal?.reason;
      return reason instanceof Error && asEngineError(reason) !== undefined ? reason : new EngineError('CANCELLED', 'operation cancelled', { retryable: false });
    };
    const run = this.chain.then(async () => {
      if (signal?.aborted) throw cancelled();
      const turn = { queue: this, active: true, parent };
      try {
        return await owner.run(turn, body);
      } finally {
        turn.active = false;
      }
    });
    this.chain = run.then(() => undefined, () => undefined);
    return signal === undefined ? run : withAbort(run, signal, cancelled);
  }
}
