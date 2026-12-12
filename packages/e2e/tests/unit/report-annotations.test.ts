/** Unit tests for which serial member record a report reads a test's annotations from. */

import { describe, expect, it } from 'vitest';
import type { AnnotationRecord, SerialAttemptRecord, SerialMemberRecord, SkipInfo } from '@e2e-dev/core/lib/run/records';
import { serialVerdictMember, shownAnnotations } from '../../src/report/annotations.ts';

const DECLARED: AnnotationRecord[] = [{ type: 'flow', description: 'wizard' }];

function member(index: number, status: SerialMemberRecord['status'], annotations: AnnotationRecord[], skip?: SkipInfo): SerialMemberRecord {
  return {
    id: `attempt-${index}:member:1`,
    index: 1,
    testId: 'second',
    status,
    startedAt: '2026-11-24T12:00:00.000Z',
    durationMs: 0,
    steps: [],
    annotations,
    ...(skip === undefined ? {} : { skip }),
    secondaryErrors: [],
  };
}

function groupAttempt(index: number, members: SerialMemberRecord[], cutRetry = false): SerialAttemptRecord {
  return {
    id: `attempt-${index}`,
    cutRetry,
    index,
    status: 'failed',
    startedAt: '2026-11-24T12:00:00.000Z',
    durationMs: 10,
    members,
    artifacts: [],
    secondaryErrors: [],
    cleanup: 'complete',
  };
}

describe('serialVerdictMember', () => {
  it('reads the last run of the member, past a later attempt that skipped it after an earlier member failed', () => {
    const ran = member(0, 'failed', [...DECLARED, { type: 'pushed', description: 'first-try' }]);
    const placeholder = member(1, 'skipped', DECLARED, { cause: 'serial-predecessor-failed', reason: 'member 0 failed in this group attempt' });
    const attempts = [groupAttempt(0, [ran]), groupAttempt(1, [placeholder])];

    expect(serialVerdictMember(attempts, 'second')).toBe(ran);
    expect(shownAnnotations(serialVerdictMember(attempts, 'second'), DECLARED)).toEqual([...DECLARED, { type: 'pushed', description: 'first-try' }]);
  });

  it('reads a member that skipped itself, which ran its body', () => {
    const ran = member(0, 'failed', [...DECLARED, { type: 'pushed', description: 'first-try' }]);
    const selfSkipped = member(1, 'skipped', [...DECLARED, { type: 'pushed', description: 'second-try' }], { cause: 'explicit', reason: 'not today' });

    expect(serialVerdictMember([groupAttempt(0, [ran]), groupAttempt(1, [selfSkipped])], 'second')).toBe(selfSkipped);
  });

  it('falls back to the declared annotations when no attempt ran the member', () => {
    const placeholder = member(0, 'skipped', DECLARED, { cause: 'serial-predecessor-failed', reason: 'member 0 failed in this group attempt' });

    expect(serialVerdictMember([groupAttempt(0, [placeholder])], 'second')).toBeUndefined();
    expect(shownAnnotations(undefined, DECLARED)).toEqual(DECLARED);
  });

  it('skips a retry cut before its members', () => {
    const ran = member(0, 'failed', [...DECLARED, { type: 'pushed', description: 'first-try' }]);
    const cut = member(1, 'failed', DECLARED);

    expect(serialVerdictMember([groupAttempt(0, [ran]), groupAttempt(1, [cut], true)], 'second')).toBe(ran);
  });
});
