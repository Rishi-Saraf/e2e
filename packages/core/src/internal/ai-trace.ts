/** Async-local attribution and worker transport. Only --ai-trace loads the OpenTelemetry packages. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Span } from '@opentelemetry/api';
import { loadAiSdkIfInstalled } from '../agent/ai-sdk.ts';
import type { AttemptRecord } from '../run/records.ts';
import type { StepRecord } from '../run/steps.ts';
import { ConfigurationError } from './errors.ts';

export type { AiTraceRecorder } from './ai-trace-otel.ts';

/** The OTLP serializer owns the contents of each resource. */
export interface AiTraceDocument {
  readonly resourceSpans: readonly unknown[];
}

/** A failed batch invalidates the whole file, even when other workers succeeded. */
export type AiTraceSnapshot = AiTraceDocument & { readonly failed?: true };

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

/** A scope only gets a span once it calls a model. Late work keeps the same parent. */
export interface ActiveScope {
  readonly scope: Attribution;
  readonly parent?: ActiveScope;
  readonly startMs: number;
  endMs?: number;
  verdict?: Verdict;
  span?: Span;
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

/** Check once in the runner before starting workers. */
export async function loadAiTraceSdk() {
  try {
    return await import('./ai-trace-otel.ts');
  } catch (cause) {
    throw new ConfigurationError('INVALID_CONFIG',
      '--ai-trace needs compatible OpenTelemetry packages. Install "@opentelemetry/api", "@opentelemetry/resources", ' +
      '"@opentelemetry/sdk-trace", "@opentelemetry/otlp-transformer", and the "@ai-sdk/otel" release matching "ai".',
      { cause });
  }
}

/** Without the optional AI SDK there are no calls to record. */
export async function registerAiTraceRecorder(redact: (text: string) => string) {
  const ai = await loadAiSdkIfInstalled();
  if (!ai) return undefined;
  const { AiTraceRecorder } = await loadAiTraceSdk();
  const recorder = new AiTraceRecorder(scopeStorage, redact);
  ai.registerTelemetry(recorder.telemetry);
  return recorder;
}

/** Concatenate complete OTLP resources in worker arrival order. */
export class AiTraceCollector {
  private readonly resourceSpans: unknown[] = [];
  private failed = false;

  merge(snapshot: AiTraceSnapshot): void {
    if (snapshot.failed) this.failed = true;
    else this.resourceSpans.push(...snapshot.resourceSpans);
  }

  document(): AiTraceDocument {
    if (this.failed) throw new Error('could not serialize the AI trace');
    return { resourceSpans: this.resourceSpans };
  }
}
