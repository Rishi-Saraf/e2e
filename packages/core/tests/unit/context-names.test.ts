import { describe, expect, it } from 'vitest';
import { ContextNames } from '../../src/run/made-contexts.ts';

describe('ContextNames', () => {
  it('gives a failed opening\'s count back, so the next context of the name takes its key', () => {
    const names = new ContextNames();
    names.take('buyer').release();
    names.take('buyer').giveBack();
    expect(names.take('buyer').key).toBe('buyer~2');
  });

  it('keeps a retry\'s key its own when the failed opening it replaced gives its count back after it', () => {
    const names = new ContextNames();
    names.take('buyer').release();
    const failed = names.take('buyer');
    // A failed opening frees the name before it gives the count back: a retry takes it in between.
    failed.release();
    const retry = names.take('buyer');
    failed.giveBack();
    retry.release();
    expect(retry.key).toBe('buyer~3');
    expect(names.take('buyer').key).toBe('buyer~4');
  });

  it('refuses a name an open context holds, whatever its case, and keys it apart once that one closed', () => {
    const names = new ContextNames();
    const open = names.take('buyer');
    expect(() => names.take('Buyer')).toThrow(/still open/);
    open.release();
    expect(names.take('Buyer').key).toBe('Buyer~2');
  });
});
