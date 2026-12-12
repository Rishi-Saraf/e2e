/** Which annotations a report shows for a test, and how a line names one. */

import type { SerialAttemptRecord, SerialMemberRecord } from '@e2e-dev/core/lib/run/records';
import type { AnnotationRecord } from '@e2e-dev/core/lib/run/records';

export interface Annotated {
  readonly annotations?: readonly AnnotationRecord[] | undefined;
}

/**
 * An attempt that ran shows its own annotations, the declared ones and those
 * pushed at runtime; a test that never ran shows what it `declared`.
 */
export function shownAnnotations(ran: Annotated | undefined, declared: readonly AnnotationRecord[] | undefined): readonly AnnotationRecord[] {
  return ran === undefined ? (declared ?? []) : (ran.annotations ?? []);
}

/**
 * The serial member record of `testId` that holds the verdict: from the last
 * group attempt that reached its members, so a retry cut before them does not
 * hide what an earlier attempt's member pushed.
 */
export function serialVerdictMember(attempts: readonly SerialAttemptRecord[], testId: string): SerialMemberRecord | undefined {
  return attempts
    .filter((attempt) => !attempt.cutRetry)
    .flatMap((attempt) => attempt.members.filter((member) => member.testId === testId))
    .at(-1);
}

const asIs = (text: string): string => text;

/** `type`, or `type: description`, each part passed through its formatter. */
export function annotationLabel(
  annotation: AnnotationRecord,
  type: (text: string) => string = asIs,
  description: (text: string) => string = type,
): string {
  return annotation.description === undefined ? type(annotation.type) : `${type(annotation.type)}: ${description(annotation.description)}`;
}
