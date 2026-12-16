import { scopeStorage } from '@e2e-dev/core/lib/internal/ai-trace';
import { ConfigurationError, providerFailureMessage } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { AiTraceDocument, AiTraceSnapshot, RecorderOptions } from '@e2e-dev/otel';

export type { AiTraceRecorder } from '@e2e-dev/otel';

export const aiTraceOptions: RecorderOptions = { scopeStorage, redact: processSecrets.redact, providerFailureMessage };

/** Check once in the runner before starting workers. */
export async function loadAiTraceSdk() {
  try {
    return await import('@e2e-dev/otel');
  } catch (cause) {
    throw aiTraceLoadError(cause);
  }
}

/** Asks for an install only when @e2e-dev/otel itself is missing, not when it is installed and fails to load (its `ai` peer). */
export function aiTraceLoadError(cause: unknown): ConfigurationError {
  const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === 'string' ? message : String(cause);
  // The package a bare specifier names; a path (a package whose entry file is gone) names none.
  const missing = code === 'ERR_MODULE_NOT_FOUND' ? /Cannot find package '((?:@[^/'\\:]+\/)?[^./'\\:][^/'\\:]*)['/]/.exec(text)?.[1] : undefined;
  const advice = missing === '@e2e-dev/otel'
    ? '--ai-trace requires @e2e-dev/otel. Run "npm install -D @e2e-dev/otel ai@^7.1.4".'
    : `--ai-trace could not load @e2e-dev/otel: ${text}${missing === undefined ? '' : `. Install ${missing}, which @e2e-dev/otel needs.`}`;
  return new ConfigurationError('INVALID_CONFIG', advice, { cause });
}

/** Concatenate complete OTLP resources in worker arrival order. */
export class AiTraceCollector {
  private readonly resourceSpans: unknown[] = [];
  private failed = false;

  /** An in-process worker shares its AI SDK with the application hosting the runner. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const { withAiTrace } = await loadAiTraceSdk();
    return withAiTrace({ ...aiTraceOptions, onSpans: snapshot => this.merge(snapshot) }, work);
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
