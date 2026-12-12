/** Which annotations a report shows for a test, and how a line names one. */

import { memberRan, type AnnotationRecord, type SerialAttemptRecord, type SerialMemberRecord } from '@e2e-dev/core/lib/run/records';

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
 * The serial member record of `testId` that holds the verdict: the last run
 * of it in a group attempt that reached its members. A retry cut before them,
 * or one that skipped it after an earlier member failed, does not hide what
 * an earlier attempt's run of it pushed; a member that skipped itself ran.
 */
export function serialVerdictMember(attempts: readonly SerialAttemptRecord[], testId: string): SerialMemberRecord | undefined {
  return attempts
    .filter((attempt) => !attempt.cutRetry)
    .flatMap((attempt) => attempt.members.filter((member) => member.testId === testId && memberRan(member)))
    .at(-1);
}

/** A record's optional `annotations` field: absent when there are none, else a copy. */
export function annotationsField(annotations: readonly AnnotationRecord[]): { readonly annotations?: AnnotationRecord[] } {
  return annotations.length === 0 ? {} : { annotations: [...annotations] };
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
