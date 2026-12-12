/** Writes a worker's slots to the `TEST_WORKER_INDEX` and `TEST_PARALLEL_INDEX` env vars its test code reads. */

import type { WorkerSlots } from './protocol.ts';

type Indexes = Pick<WorkerSlots, 'workerIndex' | 'parallelIndex'>;

/** The two variables as they are, unset ones included, so they can be put back. */
export type WorkerEnv = Readonly<Record<'TEST_WORKER_INDEX' | 'TEST_PARALLEL_INDEX', string | undefined>>;

export function writeWorkerEnv(slots: Indexes): void {
  process.env['TEST_WORKER_INDEX'] = String(slots.workerIndex);
  process.env['TEST_PARALLEL_INDEX'] = String(slots.parallelIndex);
}

export function readWorkerEnv(): WorkerEnv {
  return { TEST_WORKER_INDEX: process.env['TEST_WORKER_INDEX'], TEST_PARALLEL_INDEX: process.env['TEST_PARALLEL_INDEX'] };
}

export function restoreWorkerEnv(env: WorkerEnv): void {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** Writes `slots` and returns what puts back the values from before. */
export function swapWorkerEnv(slots: Indexes): () => void {
  const before = readWorkerEnv();
  writeWorkerEnv(slots);
  return () => restoreWorkerEnv(before);
}
