/**
 * The OpenTelemetry tracer an AI trace records through: the OpenTelemetry
 * SDK's own, with a span processor that keeps finished spans in memory for
 * the recorder to redact and write. The provider is never registered
 * globally, so a run does not touch tracing the user's process set up.
 */

import type { Context, Span, SpanOptions, Tracer } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

/** The OpenTelemetry packages an AI trace is recorded and serialized with. */
export interface TraceSdk {
  readonly api: Pick<typeof import('@opentelemetry/api'), 'trace' | 'ROOT_CONTEXT'>;
  readonly TracerProvider: typeof import('@opentelemetry/sdk-trace').TracerProvider;
  readonly AlwaysOnSampler: typeof import('@opentelemetry/sdk-trace').AlwaysOnSampler;
  readonly resourceFromAttributes: typeof import('@opentelemetry/resources').resourceFromAttributes;
  readonly JsonTraceSerializer: typeof import('@opentelemetry/otlp-transformer').JsonTraceSerializer;
}

export const STATUS_UNSET = 0;
export const STATUS_ERROR = 2;

export interface SpanFailure {
  /** A low-cardinality error class, the convention's `error.type`. */
  readonly type: string;
  readonly message: string;
}

/** A span another span attaches under, and whose work it belongs to. */
export interface SpanOrigin<Owner> {
  readonly span: Span;
  readonly owner: Owner | undefined;
}

export interface RecordingTracerOptions<Owner> {
  readonly sdk: TraceSdk;
  readonly name: string;
  readonly version: string;
  /** The parent of a span started outside any span of this tracer. */
  readonly ambient: () => SpanOrigin<Owner> | undefined;
  readonly finished: (span: ReadableSpan, owner: Owner | undefined) => void;
}

export function failSpan(span: Span, failure: SpanFailure): void {
  span.setAttribute('error.type', failure.type);
  span.setStatus({ code: STATUS_ERROR, ...(failure.message === '' ? {} : { message: failure.message }) });
}

export class RecordingTracer<Owner> implements Tracer {
  private readonly tracer: Tracer;
  /** Every span of this tracer, by the object the SDK hands out for it, started and finished alike. */
  private readonly owners = new WeakMap<object, { readonly owner: Owner | undefined }>();
  /** Spans of the integration that have not ended, by the object the SDK reports their end with. */
  private readonly open = new Map<object, Span>();
  private interruption: SpanFailure | undefined;
  /** The span the integration started last. */
  latest: SpanOrigin<Owner> | undefined;

  constructor(private readonly options: RecordingTracerOptions<Owner>) {
    const { sdk } = options;
    const provider = new sdk.TracerProvider({
      // Explicit, so the sampler the user's environment configures for their own tracing does not empty the file.
      sampler: new sdk.AlwaysOnSampler(),
      resource: sdk.resourceFromAttributes({ 'service.name': 'e2e' }),
      spanProcessors: [
        {
          onStart: () => {},
          onEnding: (span) => {
            if (this.interruption !== undefined && span.status.code === STATUS_UNSET) failSpan(span, this.interruption);
          },
          onEnd: (span) => {
            this.open.delete(span);
            options.finished(span, this.owners.get(span)?.owner);
          },
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
    });
    this.tracer = provider.getTracer(options.name, options.version);
  }

  /** Starts a span of the run layer itself, which `abandon` leaves to its owner to end. */
  start(name: string, options: SpanOptions, parent: Span | undefined, owner: Owner): Span {
    const { trace, ROOT_CONTEXT } = this.options.sdk.api;
    const span = this.tracer.startSpan(name, options, parent === undefined ? ROOT_CONTEXT : trace.setSpan(ROOT_CONTEXT, parent));
    this.owners.set(span, { owner });
    return span;
  }

  startSpan(name: string, options: SpanOptions = {}, context?: Context): Span {
    const [parent, owner] = this.parentage(context);
    return this.started(this.tracer.startSpan(name, options, parent), owner);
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
    const [parent, owner] = this.parentage(rest.length === 3 ? rest[1] : undefined);
    return this.tracer.startActiveSpan(name, options, parent, (span: Span) => fn(this.started(span, owner))) as ReturnType<F>;
  }

  private started(span: Span, owner: Owner | undefined): Span {
    this.owners.set(span, { owner });
    this.open.set(span, span);
    this.latest = { span, owner };
    return span;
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

  /** Ends every span the integration still has open with `failure`. */
  abandon(failure: SpanFailure): void {
    for (const span of this.open.values()) {
      failSpan(span, failure);
      span.end();
    }
  }

  /**
   * The context a span starts in and whose work it belongs to. A span of
   * someone else's tracer is no parent here: its trace is not in this file.
   */
  private parentage(context: Context | undefined): [Context, Owner | undefined] {
    const { trace, ROOT_CONTEXT } = this.options.sdk.api;
    const given = context === undefined ? undefined : trace.getSpan(context);
    const known = given === undefined ? undefined : this.owners.get(given);
    if (context !== undefined && known !== undefined) return [context, known.owner];
    const ambient = this.options.ambient();
    return ambient === undefined ? [ROOT_CONTEXT, undefined] : [trace.setSpan(ROOT_CONTEXT, ambient.span), ambient.owner];
  }
}
