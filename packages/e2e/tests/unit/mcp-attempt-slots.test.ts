/** `claimAttemptSlots`: each live `e2e mcp` attempt gets a parallel slot no other live one holds, and a worker index never reused. */

import { describe, expect, it } from 'vitest';
import { claimAttemptSlots } from '../../src/mcp/attempt.ts';

describe('claimAttemptSlots', () => {
  it('gives live attempts distinct parallel slots, reuses the lowest freed one, and never reuses a worker index', () => {
    const first = claimAttemptSlots();
    const second = claimAttemptSlots();
    expect([first.slots.parallelIndex, second.slots.parallelIndex]).toEqual([0, 1]);
    expect(second.slots.workerIndex).toBe(first.slots.workerIndex + 1);
    expect([first.slots.workerSlot, second.slots.workerSlot]).toEqual([0, 0]);

    first.release();
    const third = claimAttemptSlots();
    expect(third.slots.parallelIndex).toBe(0);
    expect(third.slots.workerIndex).toBe(second.slots.workerIndex + 1);
    // Released a second time after `third` claimed slot 0: must not free `third`'s slot.
    first.release();
    const fourth = claimAttemptSlots();
    expect(fourth.slots.parallelIndex).toBe(2);

    for (const claim of [second, third, fourth]) claim.release();
    const fifth = claimAttemptSlots();
    expect(fifth.slots.parallelIndex).toBe(0);
    fifth.release();
  });
});
