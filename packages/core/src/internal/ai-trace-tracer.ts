/**
 * The OpenTelemetry tracer an AI trace records through. The AI SDK's
 * OpenTelemetry integration (`@ai-sdk/otel`) names and attributes every span
 * of a generation by the GenAI semantic conventions and writes them to the
 * tracer it is given; this one keeps them in memory instead of exporting
 * them, so a run needs no OpenTelemetry SDK and touches no global provider.
 */

import { randomBytes } from 'node:crypto';
import type {
  Attributes,
  AttributeValue,
  Context,
  Exception,
  Span,
  SpanContext,
  SpanOptions,
  SpanStatus,
  TimeInput,
  Tracer,
} from '@opentelemetry/api';
import type { SpanFailure } from './ai-trace-otlp.ts';

/** The part of `@opentelemetry/api` the tracer reads span parentage with. */
export type TraceApi = Pick<typeof import('@opentelemetry/api'), 'trace' | 'context'>;

const STATUS_ERROR = 2;
const TRACE_FLAG_SAMPLED = 1;

/** Where a span with no explicit parent attaches, and whose work it belongs to. */
export interface SpanOrigin<Owner> {
  readonly traceId: string;
  readonly spanId: string;
  readonly owner: Owner | undefined;
}

export interface EndedSpanEvent {
  readonly name: string;
  readonly timeMs: number;
  readonly attributes: Attributes;
}

/** A span as the integration left it, before redaction and encoding. */
export interface EndedSpan<Owner> {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  /** The OpenTelemetry API's `SpanKind`. */
  readonly kind: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: ReadonlyMap<string, AttributeValue>;
  readonly events: readonly EndedSpanEvent[];
  readonly failure: SpanFailure | undefined;
  readonly owner: Owner | undefined;
}

export function hexId(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** Epoch milliseconds of any time the OpenTelemetry API accepts. */
function epochMs(time: TimeInput | undefined): number {
  if (time === undefined) return Date.now();
  if (time instanceof Date) return time.getTime();
  if (Array.isArray(time)) return time[0] * 1000 + time[1] / 1e6;
  // The API reads a number below the process time origin as a `performance.now()` value.
  return time < performance.timeOrigin ? performance.timeOrigin + time : time;
}

function isTimeInput(value: Attributes | TimeInput | undefined): value is TimeInput {
  return typeof value === 'number' || value instanceof Date || Array.isArray(value);
}

export class RecordedSpan<Owner> implements Span, SpanOrigin<Owner> {
  private readonly attributes = new Map<string, AttributeValue>();
  private readonly events: EndedSpanEvent[] = [];
  private status: SpanStatus = { code: 0 };
  private exception: { readonly type: string | undefined; readonly message: string | undefined } | undefined;
  private failure: SpanFailure | undefined;
  private ended = false;

  constructor(
    readonly traceId: string,
    readonly spanId: string,
    private readonly parentSpanId: string | undefined,
    private name: string,
    private readonly kind: number,
    private readonly startMs: number,
    readonly owner: Owner | undefined,
    private readonly finished: (span: EndedSpan<Owner>) => void,
  ) {}

  spanContext(): SpanContext {
    return { traceId: this.traceId, spanId: this.spanId, traceFlags: TRACE_FLAG_SAMPLED };
  }

  setAttribute(key: string, value: AttributeValue | undefined): this {
    if (!this.ended && value !== undefined && value !== null) this.attributes.set(key, value);
    return this;
  }

  setAttributes(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes)) this.setAttribute(key, value);
    return this;
  }

  addEvent(name: string, attributesOrTime?: Attributes | TimeInput, time?: TimeInput): this {
    if (this.ended) return this;
    const at = isTimeInput(attributesOrTime) ? attributesOrTime : time;
    this.events.push({ name, timeMs: epochMs(at), attributes: isTimeInput(attributesOrTime) ? {} : attributesOrTime ?? {} });
    return this;
  }

  addLink(): this {
    return this;
  }

  addLinks(): this {
    return this;
  }

  setStatus(status: SpanStatus): this {
    if (!this.ended) this.status = status;
    return this;
  }

  updateName(name: string): this {
    if (!this.ended) this.name = name;
    return this;
  }

  isRecording(): boolean {
    return !this.ended;
  }

  recordException(exception: Exception, time?: TimeInput): void {
    const { name, message, stack } = typeof exception === 'string'
      ? { name: undefined, message: exception, stack: undefined }
      : exception;
    this.exception = { type: name, message };
    this.addEvent('exception', { 'exception.type': name, 'exception.message': message, 'exception.stacktrace': stack }, time);
  }

  /** Ends the span as failed for a reason the integration never reported. */
  fail(failure: SpanFailure): void {
    this.failure = failure;
    this.end();
  }

  end(endTime?: TimeInput): void {
    if (this.ended) return;
    this.ended = true;
    this.finished({
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      kind: this.kind,
      startMs: this.startMs,
      endMs: epochMs(endTime),
      attributes: this.attributes,
      events: this.events,
      failure: this.failure ?? this.reportedFailure(),
      owner: this.owner,
    });
  }

  /** `error.type` is a low-cardinality class: the HTTP status of a provider error, else the error's name. */
  private reportedFailure(): SpanFailure | undefined {
    if (this.status.code !== STATUS_ERROR) return undefined;
    const status = this.attributes.get('http.response.status_code');
    const type = typeof status === 'number' ? String(status) : this.exception?.type;
    return {
      type: type === undefined || type === '' ? '_OTHER' : type,
      message: this.status.message ?? this.exception?.message ?? '',
    };
  }
}

export interface RecordingTracerOptions<Owner> {
  readonly api: TraceApi;
  /** The parent of a span started outside any span of this tracer. */
  readonly ambient: () => SpanOrigin<Owner> | undefined;
  readonly finished: (span: EndedSpan<Owner>) => void;
}

export class RecordingTracer<Owner> implements Tracer {
  private readonly open = new Set<RecordedSpan<Owner>>();
  /** The span the latest `startSpan` returned. */
  latest: RecordedSpan<Owner> | undefined;
  private interruption: SpanFailure | undefined;

  constructor(private readonly options: RecordingTracerOptions<Owner>) {}

  startSpan(name: string, options: SpanOptions = {}, context?: Context): RecordedSpan<Owner> {
    // A span of someone else's tracer is no parent here: its trace is not in this file.
    const explicit = context === undefined ? undefined : this.options.api.trace.getSpan(context);
    const parent = explicit instanceof RecordedSpan ? (explicit as RecordedSpan<Owner>) : this.options.ambient();
    const span: RecordedSpan<Owner> = new RecordedSpan(
      parent?.traceId ?? hexId(16),
      hexId(8),
      parent?.spanId,
      name,
      options.kind ?? 0,
      epochMs(options.startTime),
      parent?.owner,
      (ended) => {
        this.open.delete(span);
        this.options.finished(ended.failure === undefined && this.interruption !== undefined ? { ...ended, failure: this.interruption } : ended);
      },
    );
    if (options.attributes !== undefined) span.setAttributes(options.attributes);
    this.open.add(span);
    this.latest = span;
    return span;
  }

  startActiveSpan<F extends (span: Span) => unknown>(name: string, fn: F): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, context: Context, fn: F): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    ...rest: [F] | [SpanOptions, F] | [SpanOptions, Context, F]
  ): ReturnType<F> {
    const fn = rest.at(-1) as F;
    const options = rest.length > 1 ? (rest[0] as SpanOptions) : {};
    const { trace, context } = this.options.api;
    const parent = rest.length === 3 ? rest[1] : context.active();
    const span = this.startSpan(name, options, parent);
    return context.with(trace.setSpan(parent, span), () => fn(span) as ReturnType<F>);
  }

  /** Runs `end`, failing with `failure` each span it ends without a status of its own. */
  interrupted(failure: SpanFailure, end: () => void): void {
    this.interruption = failure;
    try {
      end();
    } finally {
      this.interruption = undefined;
    }
  }

  /** Ends every span still open with `failure`. */
  abandon(failure: SpanFailure): void {
    for (const span of this.open) span.fail(failure);
  }
}
