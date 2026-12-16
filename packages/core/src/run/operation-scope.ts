import { AsyncLocalStorage } from 'node:async_hooks';
import { pollScopesBrand } from '../internal/brands.ts';
import { realmSlot } from '../internal/realm-slot.ts';

/** Core observes cancellation. The caller owns the async scope and decides when it ends. */
export interface OperationScope {
  readonly scope: { readonly over: boolean; readonly endSignal?: AbortSignal } | undefined;
  readonly triggerTimeout?: AbortSignal;
  readonly readSignal?: AbortSignal;
  readonly outlives?: true;
}

/** Share the caller's async context across package copies. */
export function operationSlot<T extends OperationScope>() {
  return realmSlot<AsyncLocalStorage<T>>(pollScopesBrand);
}

const slot = operationSlot<OperationScope>();

/** The wait that owns this work can time out without cancelling the trigger's actions. */
export function screenTriggerTimeout(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.triggerTimeout;
}

/** A trigger keeps its own deadlines until the phase ends. Nested triggers belong to both waits. */
export function inScreenTrigger<T>(timeout: AbortSignal, run: () => T): T {
  let storage = slot.get(globalThis);
  if (storage === undefined) {
    storage = new AsyncLocalStorage<OperationScope>();
    slot.set(globalThis, storage);
  }
  const owner = storage.getStore();
  const triggerTimeout = owner?.triggerTimeout === undefined ? timeout : AbortSignal.any([owner.triggerTimeout, timeout]);
  const end = owner?.scope?.endSignal;
  const triggerSignal = owner?.readSignal && end ? AbortSignal.any([owner.readSignal, end]) : end ?? owner?.readSignal;
  return storage.run({ ...owner, scope: owner?.scope, triggerTimeout, ...(triggerSignal === undefined ? {} : { readSignal: triggerSignal }) }, run);
}

/** A nested read can end before the session that opened it. */
export function readSignal(): AbortSignal | undefined {
  return slot.get(globalThis)?.getStore()?.readSignal;
}

/** A late callback cannot use the budget of a new phase. */
export function leftRunning(): boolean {
  const owner = slot.get(globalThis)?.getStore();
  return owner?.scope?.over === true && !owner.outlives;
}
