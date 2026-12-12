/** Whether the running code belongs to a test module's collection: its top level, a describe body, or work either started. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';

/**
 * On `globalThis`, as the active collector is: a test module may import a
 * copy of e2e other than the runner's. An async context rather than the
 * collector slot, since a test attempt can run while another file collects,
 * in another session or another run in the process.
 */
const scopeSlot = realmSlot<AsyncLocalStorage<true>>('e2e.collecting.v1');

function scope(): AsyncLocalStorage<true> {
  let storage = scopeSlot.get(globalThis);
  if (storage === undefined) {
    storage = new AsyncLocalStorage<true>();
    scopeSlot.set(globalThis, storage);
  }
  return storage;
}

/** Runs `load`, and everything it starts, as collection. */
export function runCollecting<T>(load: () => T): T {
  return scope().run(true, load);
}

/** Whether the caller runs as part of a collection `runCollecting` started. */
export function insideCollection(): boolean {
  return scopeSlot.get(globalThis)?.getStore() === true;
}
