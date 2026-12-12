import type { Frame, JSHandle } from 'playwright-core';
import type { readDocumentSemanticsFunction } from '@e2e-dev/dom';

type Reader = typeof readDocumentSemanticsFunction;
type DocumentRead = JSHandle<ReturnType<Reader>>;
type EvaluateHost = Pick<Frame, 'evaluateHandle'>;
type EvaluateHandle = (this: EvaluateHost, ...args: Parameters<EvaluateHost['evaluateHandle']>) => Promise<JSHandle>;

/** Intercepts the captures made by each compiled reader on the host. */
export function interceptDocumentReads(
  host: EvaluateHost,
  intercept: (read: () => Promise<DocumentRead>) => Promise<DocumentRead>,
): () => void {
  const evaluate = host.evaluateHandle as EvaluateHandle;
  const wrapped: EvaluateHandle = async function (...args) {
    const handle = await evaluate.apply(this, args);
    if (!await handle.evaluate((value) => typeof value === 'function')) return handle;
    const reader = handle as JSHandle<Reader>;
    const read = reader.evaluateHandle.bind(reader);
    reader.evaluateHandle = ((...readArgs: Parameters<typeof read>) => intercept(() => read(...readArgs) as Promise<DocumentRead>)) as typeof read;
    return reader;
  };
  host.evaluateHandle = wrapped as EvaluateHost['evaluateHandle'];
  return () => { host.evaluateHandle = evaluate as EvaluateHost['evaluateHandle']; };
}
