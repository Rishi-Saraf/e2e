import { expect, it } from 'vitest';
import { isRuntimeSkip } from '../../src/internal/skip.ts';

it('recognizes a runtime skip by its registered brand, as another copy of e2e of the same version throws it', () => {
  const thrown: unknown = { [Symbol.for('e2e.runtimeSkip.v1')]: true, reason: 'not here', cause: 'fixme' };
  expect(isRuntimeSkip(thrown)).toBe(true);
  expect(isRuntimeSkip({ reason: 'not here', cause: 'fixme' })).toBe(false);
});

it('rejects a branded skip whose cause is not one a skip reports', () => {
  const brand = Symbol.for('e2e.runtimeSkip.v1');
  expect(isRuntimeSkip({ [brand]: true, reason: 'not here', cause: 'explicit' })).toBe(true);
  expect(isRuntimeSkip({ [brand]: true, reason: 'not here' })).toBe(false);
  expect(isRuntimeSkip({ [brand]: true, reason: 'not here', cause: 'skipped' })).toBe(false);
  expect(isRuntimeSkip({ [brand]: true, reason: 'not here', cause: new Error('no') })).toBe(false);
});
