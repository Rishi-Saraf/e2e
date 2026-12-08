import type { AiTraceDocument } from '@e2e-dev/core/lib/internal/ai-trace';

/** The OTLP JSON encoding as the tests read it back from a trace. */
type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly intValue: string | number }
  | { readonly doubleValue: number }
  | { readonly boolValue: boolean }
  | { readonly arrayValue: { readonly values: OtlpAnyValue[] } };

interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAnyValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: OtlpKeyValue[];
  readonly events?: Array<{ readonly name: string; readonly attributes: OtlpKeyValue[] }>;
  readonly status: { readonly code?: number; readonly message?: string };
}

export interface OtlpResourceSpans {
  readonly resource: { readonly attributes: OtlpKeyValue[] };
  readonly scopeSpans: Array<{ readonly scope: { readonly name: string; readonly version?: string }; readonly spans: OtlpSpan[] }>;
}

function plain(value: OtlpAnyValue): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('boolValue' in value) return value.boolValue;
  return value.arrayValue.values.map(plain);
}

/** Every span of a trace document or of a drained snapshot. */
export function spansOf(document: AiTraceDocument): OtlpSpan[] {
  return (document.resourceSpans as OtlpResourceSpans[]).flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}

/** A span's OTLP attributes as a plain object. */
export function attributesOf(span: { readonly attributes: OtlpKeyValue[] }): Record<string, unknown> {
  return Object.fromEntries(span.attributes.map(({ key, value }) => [key, plain(value)]));
}

/** A content attribute, which a span carries as a JSON string, parsed. */
export function jsonAttribute(span: OtlpSpan, key: string): unknown {
  const value = attributesOf(span)[key];
  if (typeof value !== 'string') throw new Error(`span ${span.name} has no ${key}`);
  return JSON.parse(value) as unknown;
}
