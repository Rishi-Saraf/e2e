/** Writes a worker's slots to the `TEST_WORKER_INDEX` and `TEST_PARALLEL_INDEX` env vars its test code reads. */

import type { WorkerSlots } from './protocol.ts';

export function writeWorkerEnv(slots: WorkerSlots): void {
  process.env['TEST_WORKER_INDEX'] = String(slots.workerIndex);
  process.env['TEST_PARALLEL_INDEX'] = String(slots.parallelIndex);
}
