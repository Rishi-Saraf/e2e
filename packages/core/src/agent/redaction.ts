/** Live attempt redaction for executor helpers without exposing secret values. */
import { realmSlot } from '../internal/realm-slot.ts';
import { isPlainObject } from '../internal/options.ts';
import type { StepExecutorContext } from './executor.ts';

export const executorRedactors = realmSlot<(text: string) => string>('e2e.executor-redactor.v1');

/**
 * Redacts every text field and key before a tool result enters model
 * history, and every number unless `numbers` is false: a project tool's
 * `toModelOutput` reads the result as the tool returned it, and the model
 * request redacts its numbers after the conversion.
 */
export function redactToolResult<T>(context: StepExecutorContext, value: T, { numbers = true }: { readonly numbers?: boolean } = {}): T {
  const redact = executorRedactors.get(context);
  if (redact === undefined) return value;
  const visit = (entry: unknown): unknown => {
    if (typeof entry === 'string') return redact(entry);
    if (typeof entry === 'number' && numbers) {
      const text = String(entry);
      const redacted = redact(text);
      return redacted === text ? entry : redacted;
    }
    if (Array.isArray(entry)) return entry.map(visit);
    // A null-prototype object holds data as a plain one does, and JSON writes it the same.
    if (isPlainObject(entry)) {
      return Object.fromEntries(Object.entries(entry).map(([key, item]) => [redact(key), visit(item)]));
    }
    return entry;
  };
  return visit(value) as T;
}
