import { expect, it, vi } from 'vitest';
import { OperationQueue } from '../../src/internal/operation-queue.ts';

it('cancels a waiter immediately without releasing a mutation already in progress', async () => {
  const queue = new OperationQueue();
  let resolveHeld!: (value: void) => void;
  const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
  let resolveStarted!: (value: void) => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  const controller = new AbortController();
  const running = queue.run(() => { resolveStarted(); return held; }, controller.signal);
  await started;
  const skipped = vi.fn(async () => undefined);
  const waiting = queue.run(skipped, controller.signal);
  controller.abort();
  await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
  const next = vi.fn(async () => undefined);
  const last = queue.run(next);
  await Promise.resolve();
  expect(next).not.toHaveBeenCalled();
  resolveHeld();
  await last;
  expect(next).toHaveBeenCalledOnce();
  expect(skipped).not.toHaveBeenCalled();
  await expect(queue.run(skipped, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(skipped).not.toHaveBeenCalled();
});

it('preserves a timeout from a different copy of the engine contract', async () => {
  const reason = Object.assign(new Error('operation timed out'), { name: 'EngineError', code: 'OPERATION_TIMEOUT', retryable: false });
  const queue = new OperationQueue();
  const work = vi.fn(async () => undefined);
  await expect(queue.run(work, AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(work).not.toHaveBeenCalled();
});

it('rejects a reentrant operation without deadlocking its queue', async () => {
  const queue = new OperationQueue();
  await expect(queue.run(() => queue.run(async () => undefined))).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  await expect(queue.run(async () => 42)).resolves.toBe(42);
});

it('allows a nested queue but rejects re-entry into an active ancestor', async () => {
  const outer = new OperationQueue();
  const inner = new OperationQueue();
  await expect(outer.run(() => inner.run(async () => {
    await expect(outer.run(async () => undefined)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    return 42;
  }))).resolves.toBe(42);
});
