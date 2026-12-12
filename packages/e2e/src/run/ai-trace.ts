import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import { scopeStorage } from '@e2e-dev/core/lib/internal/ai-trace';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { AiTraceDocument, AiTraceSnapshot } from '@e2e-dev/otel';

export type { AiTraceRecorder } from '@e2e-dev/otel';

/** Check once in the runner before starting workers. */
export async function loadAiTraceSdk() {
  try {
    return await import('@e2e-dev/otel');
  } catch (cause) {
    throw new ConfigurationError('INVALID_CONFIG',
      '--ai-trace requires @e2e-dev/otel. Install it alongside ai with "npm install -D @e2e-dev/otel".',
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
