/**
 * The steps of a context a test makes beside its own with
 * `launch()`, kept in the test's own record: the context's session
 * tells the attempt of each step it takes, the way the test's own steps are
 * told. So the report, the live output, and the model usage of the test
 * cover every context it drove, each step under its context's name.
 */

import path from 'node:path';
import { redactSerializedError } from '../internal/errors.ts';
import { projectRelativePath, type SourceLocation } from '../internal/source.ts';
import type { StepProgress, StepProgressFact, StepRecord, StepRecorder } from './steps.ts';

/**
 * What becomes of each field of a session's step record in the test's record
 * of the step. Exhaustive, so a field added to `StepRecord` is decided here.
 * - `own`: the test's: its place in the test's record, and when it started.
 * - `start`: told when the step starts.
 * - `told`: gathered as the step runs.
 * - `taken`: copied when the step ends.
 * - `dropped`: counts in the session's own step indexes or artifact ids.
 */
const FIELDS = {
  id: 'own', index: 'own', actor: 'own', parent: 'own', startedAt: 'own', phase: 'own',
  kind: 'start', api: 'start', label: 'start', source: 'start',
  events: 'told',
  status: 'taken', durationMs: 'taken', observationRevision: 'taken', observationTruncated: 'taken', explanation: 'taken',
  visionInput: 'taken', visionDegraded: 'taken', visionOnly: 'taken', viewport: 'taken', metrics: 'taken', cache: 'taken',
  turns: 'taken', model: 'taken', agent: 'taken', error: 'taken',
  screen: 'dropped', artifacts: 'dropped',
} as const satisfies Record<keyof StepRecord, 'own' | 'start' | 'told' | 'taken' | 'dropped'>;

type TakenField = { [Key in keyof typeof FIELDS]: (typeof FIELDS)[Key] extends 'taken' ? Key : never }[keyof typeof FIELDS];

const TAKEN = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((key): key is TakenField => FIELDS[key] === 'taken');

/** How a session's step went, as the test's record of it takes it. */
export type GuestResult = Pick<StepRecord, TakenField>;

/** A step of the session as the test's recorder lets it be told, once filed there (`StepRecorder.guest`). */
export interface GuestRecord {
  /** The id the test's recorder gave this mirrored step. */
  readonly id: string;
  /** The step's index in the test's record. */
  readonly index: number;
  /** Counts the step as a check that passed: it confirms the steps that began before it, of every session of the test. */
  verified(): void;
  /** Attaches an artifact id from the test's artifact sink to this mirrored step. */
  attachArtifact(artifactId: string): void;
  /** Tells of the step's progress; an event is kept on the step's record. */
  tell(progress: Exclude<StepProgressFact, { readonly phase: 'start' | 'end' }>): void;
  /** Ends the step with how it went. */
  end(result: GuestResult): void;
}

/** The mirror of one session's steps in a test's record. */
export interface GuestMirror {
  progress(progress: StepProgress, record: StepRecord): void;
  /** Confirm earlier steps across clients when this client verifies an action. */
  verified(index: number): void;
  /** The index in the parent test of this step on the client. */
  placed(index: number): number | undefined;
  /** The mirrored step for the session's own step id, if any: one that ended too, so a late artifact (a download) still attaches to it. */
  step(sessionStepId: string | undefined): GuestRecord | undefined;
  /** Ends the mirror: a step still running is told as cancelled, and what the session reports next is dropped. */
  cut(): void;
}

/**
 * Mirrors the steps of a session whose sources are relative to `root` into
 * `steps`, under `actor`. The prose the session reports (a label, an event,
 * an explanation, a model turn, a replay's detail, an error) is redacted
 * again by the test's recorder on the way in: the session redacts with its
 * own ledger, which need not hold every value the test's does.
 */
export function mirrorGuestSteps(steps: StepRecorder, actor: string, root = steps.projectRoot): GuestMirror {
  /** The session's running steps, by the id its own recorder gave them, each with when it started here. */
  const running = new Map<string, { readonly filed: GuestRecord; readonly startedMs: number }>();
  /** The session's steps told here, by their index in its own record. */
  const filedAt = new Map<number, GuestRecord>();
  /** Every mirrored step by its session step id, kept past end so late async artifacts (downloads) still attach. */
  const filedById = new Map<string, GuestRecord>();
  const redact = (text: string): string => steps.redactText(text);
  /** A line of the session's, read against the test's project root; nothing when it lies outside it. */
  const relocated = (source: SourceLocation | undefined): SourceLocation | undefined => {
    if (source === undefined || steps.projectRoot === undefined || root === undefined) return undefined;
    const file = projectRelativePath(steps.projectRoot, path.resolve(root, source.file));
    return file === undefined ? undefined : { ...source, file };
  };
  const resultOf = (theirs: StepRecord): GuestResult => {
    const result: GuestResult = { status: theirs.status, durationMs: theirs.durationMs };
    const take = <Key extends TakenField>(key: Key): void => {
      const value = theirs[key];
      if (value !== undefined) result[key] = structuredClone(value);
    };
    for (const key of TAKEN) take(key);
    if (result.explanation !== undefined) result.explanation = redact(result.explanation);
    if (result.turns !== undefined) result.turns = result.turns.map((turn) => ({ ...turn, calls: turn.calls.map(redact), outcome: redact(turn.outcome) }));
    if (result.cache?.detail !== undefined) result.cache = { ...result.cache, detail: redact(result.cache.detail) };
    if (result.error !== undefined) {
      const { source: theirSource, ...error } = redactSerializedError(result.error, redact);
      const source = relocated(theirSource);
      result.error = source === undefined ? error : { ...error, source };
    }
    return result;
  };
  let cut = false;
  return {
    progress: (progress, record) => {
      if (progress.phase === 'start') {
        if (cut) return;
        const filed = steps.guest({ kind: progress.kind, api: progress.api, label: progress.label, actor, source: relocated(record.source) });
        running.set(record.id, { filed, startedMs: Date.now() });
        filedAt.set(record.index, filed);
        filedById.set(record.id, filed);
        return;
      }
      const step = running.get(record.id);
      if (step === undefined) return;
      if (progress.phase === 'event') {
        // The recorder redacts an event's detail as it keeps it; its reasoning is the other prose it carries.
        const { reasoning } = progress.event;
        step.filed.tell({ phase: 'event', api: progress.api, event: reasoning === undefined ? progress.event : { ...progress.event, reasoning: redact(reasoning) } });
        return;
      }
      if (progress.phase !== 'end') {
        const { identity: _theirs, ...told } = progress;
        step.filed.tell(told);
        return;
      }
      running.delete(record.id);
      step.filed.end(resultOf(record));
    },
    verified: (index) => {
      if (!cut) filedAt.get(index)?.verified();
    },
    placed: (index) => filedAt.get(index)?.index,
    step: (sessionStepId) => (sessionStepId === undefined ? undefined : filedById.get(sessionStepId)),
    cut: () => {
      cut = true;
      for (const { filed, startedMs } of running.values()) filed.end({ status: 'cancelled', durationMs: Date.now() - startedMs });
      running.clear();
    },
  };
}
