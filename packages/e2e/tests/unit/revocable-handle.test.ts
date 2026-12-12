/**
 * `revocableHandle`: a disposed handle never reaches its value again, and its
 * `close` runs once however many disposes race it, even one that throws
 * before it returns a promise.
 */

import { describe, expect, it } from 'vitest';
import { revocableHandle, type EngineDisposeOptions, type RevocableHandle } from '@e2e-dev/core/lib/engine/index';

const DISPOSE: EngineDisposeOptions = { signal: new AbortController().signal, timeoutMs: 1_000 };

describe('revocableHandle', () => {
  it('hands out the value until the first dispose, then refuses it', async () => {
    const surface = { name: 'tab' };
    const handle = revocableHandle(surface, async () => undefined, 'tab');
    expect(handle.value).toBe(surface);
    expect(handle.current).toBe(surface);
    await handle.dispose(DISPOSE);
    expect(() => handle.value).toThrowError(expect.objectContaining({ code: 'INVALID_STATE', message: 'this tab was disposed', retryable: false }));
    expect(handle.current).toBeUndefined();
  });

  it('revokes at once and shares the first disposal with every dispose that races it', async () => {
    let closes = 0;
    let release!: () => void;
    const handle = revocableHandle({}, () => {
      closes += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const first = handle.dispose(DISPOSE);
    expect(() => handle.value).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));
    const second = handle.dispose(DISPOSE);
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(closes).toBe(1);
  });

  it('counts a close that throws before returning its promise as the one disposal', async () => {
    let closes = 0;
    const failure = new Error('close exploded');
    const handle = revocableHandle({}, () => {
      closes += 1;
      throw failure;
    });
    await expect(handle.dispose(DISPOSE)).rejects.toBe(failure);
    expect(() => handle.value).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(handle.current).toBeUndefined();
    await expect(handle.dispose(DISPOSE)).rejects.toBe(failure);
    expect(closes).toBe(1);
  });

  it('hands a synchronous reentrant dispose inside close the same pending disposal promise', async () => {
    const failure = new Error('reentrant close failed');
    let reentrant: Promise<void> | undefined;
    let rejectClose!: (cause: unknown) => void;
    const handle = revocableHandle({}, () => {
      reentrant = handle.dispose(DISPOSE);
      return new Promise<void>((_resolve, reject) => {
        rejectClose = reject;
      });
    });
    const first = handle.dispose(DISPOSE);
    expect(reentrant).toBe(first);
    rejectClose(failure);
    await expect(first).rejects.toBe(failure);
    await expect(reentrant).rejects.toBe(failure);
  });

  it('rejects with TypeError instead of deadlocking when close returns handle.dispose()', async () => {
    const handle: RevocableHandle<object> = revocableHandle({}, (): Promise<void> => handle.dispose(DISPOSE));
    await expect(handle.dispose(DISPOSE)).rejects.toThrow(TypeError);
  });
});
