import { scopeStorage } from '@e2e-dev/core/lib/internal/ai-trace';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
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

/** Concatenate complete OTLP resources in worker arrival order. */
export class AiTraceCollector {
  private readonly resourceSpans: unknown[] = [];
  private failed = false;

  /** An in-process worker shares its AI SDK with the application hosting the runner. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const { withAiTrace } = await loadAiTraceSdk();
    return withAiTrace({ scopeStorage, redact: processSecrets.redact, onSpans: snapshot => this.merge(snapshot) }, work);
  }

  merge(snapshot: AiTraceSnapshot): void {
    if (snapshot.failed) this.failed = true;
    else this.resourceSpans.push(...snapshot.resourceSpans);
  }

  document(): AiTraceDocument {
    if (this.failed) throw new Error('could not serialize the AI trace');
    return { resourceSpans: this.resourceSpans };
  }
}
