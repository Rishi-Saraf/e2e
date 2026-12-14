import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sourceRoots } from './error-codes.ts';

describe('sourceRoots', () => {
  it('includes the integration packages whose codes the reference must document', () => {
    const roots = sourceRoots();
    // Regression: these were missing while the list was hand-kept.
    assert.ok(roots.includes('packages/eas/src'), `expected packages/eas/src in ${roots.join(', ')}`);
    assert.ok(roots.includes('packages/smol/src'), `expected packages/smol/src in ${roots.join(', ')}`);
  });
});
