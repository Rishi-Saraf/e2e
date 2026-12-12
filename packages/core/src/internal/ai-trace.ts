/** Async-local test and step attribution, shared by the runner and the AI trace recorder. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AttemptRecord } from '../run/records.ts';
import type { StepRecord } from '../run/steps.ts';

interface Attribution {
  readonly test: string;
  readonly testId: string;
  readonly target: string;
  readonly agent: string;
  readonly attempt: number;
  readonly api?: string;
  readonly label?: string;
}

type Verdict = Pick<AttemptRecord | StepRecord, 'status' | 'error'>;

/** Shared timing and verdict for an attempt or step. Each recorder owns its spans. */
export interface ActiveScope {
  readonly scope: Attribution;
  readonly parent?: ActiveScope;
  readonly startMs: number;
  endMs?: number;
  verdict?: Verdict;
}

export const scopeStorage = new AsyncLocalStorage<ActiveScope>();

/** Keep the runner's settled verdict, including setup contract and expected failures. */
export async function withAiTraceScope<T extends Verdict>(
  scope: Attribution,
  work: () => Promise<T>,
): Promise<T> {
  const active: ActiveScope = { scope, startMs: Date.now() };
  try {
    const result = await scopeStorage.run(active, work);
    active.verdict = result;
    return result;
  } catch (error) {
    active.verdict = { status: 'failed' };
    throw error;
  } finally {
    active.endMs = Date.now();
  }
}

/** The step recorder fills in status and error after the body settles, including cancellation. */
export async function withAiTraceStep<T>(
  record: Pick<StepRecord, 'api' | 'label' | 'status' | 'error'>,
  work: () => Promise<T>,
): Promise<T> {
  const parent = scopeStorage.getStore();
  if (!parent) return work();
  const active: ActiveScope = {
    parent: parent.parent ?? parent,
    scope: { ...parent.scope, api: record.api, label: record.label },
    startMs: Date.now(),
    verdict: record,
  };
  try {
    return await scopeStorage.run(active, work);
  } finally {
    active.endMs = Date.now();
  }
}
