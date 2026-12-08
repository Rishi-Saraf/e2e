/**
 * AI trace recording for `e2e run --ai-trace`: every model round trip the
 * run makes, as OpenTelemetry spans in OTLP JSON, named and attributed by
 * the OpenTelemetry GenAI semantic conventions so any OpenTelemetry tool
 * reads them.
 *
 * One trace per test attempt: the attempt is the root span and each step
 * that calls a model a span under it. Below a step the spans are the AI
 * SDK's: its OpenTelemetry integration (`@ai-sdk/otel`) writes an
 * `invoke_agent` span per generation, a `step` span per round, a `chat` span
 * per model call, and an `execute_tool` span per tool the SDK ran. The
 * spans are the OpenTelemetry SDK's and its serializer writes the OTLP JSON.
 * The recorder keeps them in memory and adds what neither can know: which
 * test, attempt, and step a generation belongs to, the secret ledger, and the
 * omission of inline media.
 *
 * This is a debugging aid, not a report: the report stays the canonical
 * record and the trace is written next to it only on request. The
 * integration is registered with the SDK process-wide, so the trace also has
 * the calls a custom executor makes through its own `ai` import. What the
 * model saw is size-bounded by the observation pipeline. Serialization
 * applies the live secret ledger too, since SDK telemetry can precede model
 * middleware.
 *
 * Attribution comes from an async-local scope the run layer enters per
 * attempt and per step, so no model call site needs to know it is traced.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { Attributes, AttributeValue, Span } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { Telemetry } from 'ai';
import { jsonData, redactedContent } from './ai-trace-content.ts';
import {
  failSpan,
  RecordingTracer,
  STATUS_ERROR,
  type SpanFailure,
  type SpanOrigin,
  type TraceSdk,
} from './ai-trace-tracer.ts';
import { ConfigurationError, providerFailureMessage } from './errors.ts';
import { packageVersion } from './package-version.ts';

/** Longest step label quoted in a span name before truncation. */
const MAX_LABEL_CHARS = 80;

/**
 * An OTLP `TracesData`, which is also the body of an OTLP/HTTP trace export.
 * The OpenTelemetry serializer writes what is inside; nothing here reads it.
 */
export interface AiTraceDocument {
  readonly resourceSpans: readonly unknown[];
}

/** Spans finished in one worker since its previous drain. */
export type AiTraceSnapshot = AiTraceDocument;

/** What the run layer knows about the code that is calling the model. */
export interface AiTraceScope {
  readonly test: string;
  readonly testId: string;
  readonly target: string;
  /** The configured agent the attempt runs as. */
  readonly agent: string;
  /** Zero-based attempt index. */
  readonly attempt: number;
  readonly api?: string;
  readonly label?: string;
}

/** A scope while its work runs: the span it becomes once a model call is made inside it. */
interface ActiveScope {
  readonly scope: AiTraceScope;
  /** The attempt a step belongs to. */
  readonly parent: ActiveScope | undefined;
  readonly startMs: number;
  endMs: number | undefined;
  /** What the scope's work threw. */
  failure: SpanFailure | undefined;
  /** Started by the first model call made in the scope, and kept so work that outlives the scope adds no second one. */
  span: Span | undefined;
}

const scopeStorage = new AsyncLocalStorage<ActiveScope>();

async function inScope<T>(
  active: ActiveScope,
  work: () => Promise<T>,
  failed?: (result: T) => SpanFailure | undefined,
): Promise<T> {
  try {
    const result = await scopeStorage.run(active, work);
    active.failure = failed?.(result);
    return result;
  } catch (error) {
    // Reading an unusual thrown value can throw; the caller still gets what the work threw.
    try {
      active.failure = failureOf(error);
    } catch {
      active.failure = { type: '_OTHER', message: 'unknown error' };
    }
    throw error;
  } finally {
    active.endMs = Date.now();
  }
}

/**
 * Runs `work` with `scope` as the attribution for every model call inside.
 * Work that reports failure in its result instead of throwing says so through
 * `failed`.
 */
export function withAiTraceScope<T>(
  scope: AiTraceScope,
  work: () => Promise<T>,
  failed?: (result: T) => SpanFailure | undefined,
): Promise<T> {
  return inScope(newScope(scope, undefined), work, failed);
}

/**
 * Narrows the current attempt scope to one public API step. Outside an
 * attempt scope there is nothing to narrow, and the work runs as is.
 */
export function withAiTraceStep<T>(api: string, label: string, work: () => Promise<T>): Promise<T> {
  const parent = scopeStorage.getStore();
  if (parent === undefined) return work();
  return inScope(newScope({ ...parent.scope, api, label }, parent.parent ?? parent), work);
}

function newScope(scope: AiTraceScope, parent: ActiveScope | undefined): ActiveScope {
  return { scope, parent, startMs: Date.now(), endMs: undefined, failure: undefined, span: undefined };
}

/** What `--ai-trace` loads to record: the AI SDK's OpenTelemetry integration and the OpenTelemetry SDK it writes to. */
export interface AiTraceSdk {
  readonly registerTelemetry: (...integrations: Telemetry[]) => void;
  readonly OpenTelemetry: typeof import('@ai-sdk/otel').OpenTelemetry;
  readonly trace: TraceSdk;
}

/**
 * Collects one process's model calls. `telemetry()` is the integration to
 * register with the AI SDK; `drain()` hands the finished spans to the run
 * layer, which ships them to the runner over the worker channel.
 */
export class AiTraceRecorder {
  /** Uses the process ledger at serialization time, including secrets resolved during a tool call. */
  constructor(private readonly redact: (text: string) => string = text => text) {}

  /** Scopes whose span has started and not ended. A scope with no model call leaves no span. */
  private readonly scopes = new Set<ActiveScope>();
  /**
   * Ended spans, redacted at the drain and not as they end: a secret a tool
   * resolves is in the ledger only after the model call that named it ended.
   */
  private ended: Array<{ readonly span: ReadableSpan; readonly owner: ActiveScope | undefined }> = [];
  /**
   * The tool a generation is being made from, carried by async context so
   * tools that execute in parallel each see only their own ancestry. The
   * integration activates the tool's span in the OpenTelemetry context too,
   * which does nothing unless the process registered a context manager.
   */
  private readonly toolAncestry = new AsyncLocalStorage<SpanOrigin<ActiveScope>>();
  private recording: { readonly sdk: TraceSdk; readonly tracer: RecordingTracer<ActiveScope> } | undefined;
  private registered: Telemetry | undefined;
  private disposed = false;

  /**
   * The integration to hand to `registerTelemetry`: the SDK's own
   * OpenTelemetry integration, which names and attributes the spans of every
   * generation, writing to this recorder instead of an exporter.
   */
  telemetry(sdk: Pick<AiTraceSdk, 'OpenTelemetry' | 'trace'>): Telemetry {
    if (this.registered !== undefined) return this.registered;
    const tracer: RecordingTracer<ActiveScope> = new RecordingTracer({
      sdk: sdk.trace,
      name: '@e2e-dev/core',
      version: packageVersion(import.meta.url, '../../package.json', '0.0.0'),
      ambient: () => this.ambient(tracer),
      finished: (span, owner) => {
        if (!this.disposed) this.ended.push({ span, owner });
      },
    });
    const toolAncestry = this.toolAncestry;
    /** Tool spans by generation and tool call, while the tool runs. */
    const tools = new Map<string, SpanOrigin<ActiveScope>>();
    const toolKey = (callId: string, toolCallId: string): string => JSON.stringify([callId, toolCallId]);
    type Integration = InstanceType<AiTraceSdk['OpenTelemetry']>;
    class Recording extends sdk.OpenTelemetry {
      override onToolExecutionStart(event: Parameters<Integration['onToolExecutionStart']>[0]): void {
        tracer.latest = undefined;
        super.onToolExecutionStart(event);
        if (tracer.latest !== undefined) tools.set(toolKey(event.callId, event.toolCall.toolCallId), tracer.latest);
      }

      override onToolExecutionEnd(event: Parameters<Integration['onToolExecutionEnd']>[0]): void {
        tools.delete(toolKey(event.callId, event.toolCall.toolCallId));
        const output = event.toolOutput;
        super.onToolExecutionEnd(
          output.type === 'tool-result' ? { ...event, toolOutput: { ...output, output: jsonData(output.output) } } : event,
        );
      }

      /** The integration ends an aborted generation's open spans with no status. */
      override onAbort(event: Parameters<Integration['onAbort']>[0]): void {
        tracer.interrupted({ type: 'aborted', message: 'the generation was aborted' }, () => super.onAbort(event));
      }

      override executeTool<T>(options: { callId: string; toolCallId: string; execute: () => PromiseLike<T> }): PromiseLike<T> {
        const tool = tools.get(toolKey(options.callId, options.toolCallId));
        return tool === undefined ? super.executeTool(options) : toolAncestry.run(tool, () => super.executeTool(options));
      }
    }
    this.recording = { sdk: sdk.trace, tracer };
    this.registered = new Recording({
      tracer,
      agentSpanName: 'functionId',
      providerMetadata: true,
      toolChoice: true,
      experimental_decision: true,
    });
    return this.registered;
  }

  /**
   * Stops recording. The SDK offers no unregister, so a disposed recorder
   * simply drops every later span; the entry it leaves in the global
   * integration list is removed when that list is where the SDK keeps it.
   */
  dispose(): void {
    this.disposed = true;
    const registry = (globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown })
      .AI_SDK_TELEMETRY_INTEGRATIONS;
    if (Array.isArray(registry) && this.registered !== undefined) {
      const index = registry.indexOf(this.registered);
      if (index >= 0) registry.splice(index, 1);
    }
  }

  /**
   * Returns every span finished since the previous drain. A span is written
   * once, when it has its end: an open model call or a step still running
   * stays for a later drain; `drain({ all: true })` at shutdown ends them as
   * they are.
   */
  drain(options: { all?: boolean } = {}): AiTraceSnapshot {
    if (this.recording === undefined) return { resourceSpans: [] };
    const { sdk, tracer } = this.recording;
    if (options.all === true) tracer.abandon({ type: 'aborted', message: 'run ended before this did' });
    for (const active of this.scopes) {
      if (active.endMs === undefined) {
        if (options.all !== true) continue;
        active.failure = { type: 'aborted', message: 'run ended before this did' };
      }
      this.scopes.delete(active);
      this.endScope(active);
    }
    const spans = this.ended.map(({ span, owner }) => this.redacted(span, owner));
    this.ended = [];
    return documentOf(sdk.JsonTraceSerializer.serializeRequest(spans));
  }

  /**
   * Where a generation attaches: the tool it was made from, else the step or
   * attempt it runs in. A scope gets its span from the first model call made
   * in it.
   */
  private ambient(tracer: RecordingTracer<ActiveScope>): SpanOrigin<ActiveScope> | undefined {
    const tool = this.toolAncestry.getStore();
    if (tool !== undefined) return tool;
    const scope = scopeStorage.getStore();
    return scope === undefined ? undefined : { span: this.scopeSpan(tracer, scope), owner: scope };
  }

  /** The span of an attempt or of a step, started back at the time its work began. */
  private scopeSpan(tracer: RecordingTracer<ActiveScope>, active: ActiveScope): Span {
    if (active.span !== undefined) return active.span;
    const parent = active.parent === undefined ? undefined : this.scopeSpan(tracer, active.parent);
    // Named when it ends: the ledger may learn a secret in the name while the work runs.
    active.span = tracer.start('', { startTime: active.startMs }, parent, active);
    this.scopes.add(active);
    return active.span;
  }

  /** Ends a scope's span as its work ended. */
  private endScope(active: ActiveScope): void {
    const span = active.span;
    if (span === undefined) return;
    const scope = redactScope(active.scope, this.redact);
    span.updateName(scope.api === undefined ? attemptName(scope) : stepName(scope.api, scope.label));
    if (active.failure !== undefined) {
      // Redacted whole, so a secret that spans lines is not cut before it matches. A failed
      // assertion's message carries a multi-line diff; the report has it.
      failSpan(span, { type: active.failure.type, message: this.redact(active.failure.message).split('\n', 1)[0] ?? '' });
    }
    span.end(Math.max(active.startMs, active.endMs ?? Date.now()));
  }

  /**
   * A finished span as it is written: content redacted, media omitted, and
   * what the run layer knows about the code that made the call added.
   */
  private redacted(span: ReadableSpan, owner: ActiveScope | undefined): ReadableSpan {
    const attributes = this.attributes(span.attributes);
    const scope = owner?.scope;
    const attribution: Attributes = scope === undefined
      ? {}
      : {
          'gen_ai.agent.name': scope.agent,
          'e2e.test.title': scope.test,
          'e2e.test.id': scope.testId,
          'e2e.test.attempt': scope.attempt,
          'e2e.target': scope.target,
          'e2e.step.api': scope.api,
          'e2e.step.label': scope.label,
        };
    // The integration names the agent itself when a generation has a function id.
    for (const [key, value] of Object.entries(this.attributes(attribution))) attributes[key] ??= value;
    const failed = span.status.code === STATUS_ERROR;
    if (failed) attributes['error.type'] ??= errorType(span);
    const message = span.status.message ?? (failed ? exceptionOf(span)?.['exception.message'] : undefined);
    return {
      name: this.redact(span.name),
      kind: span.kind,
      spanContext: () => span.spanContext(),
      ...(span.parentSpanContext === undefined ? {} : { parentSpanContext: span.parentSpanContext }),
      startTime: span.startTime,
      endTime: span.endTime,
      duration: span.duration,
      ended: span.ended,
      status: { code: span.status.code, ...(typeof message === 'string' && message !== '' ? { message: this.redact(message) } : {}) },
      attributes,
      links: span.links,
      events: span.events.map((event) => ({
        ...event,
        ...(event.attributes === undefined ? {} : { attributes: this.attributes(event.attributes) }),
      })),
      resource: span.resource,
      instrumentationScope: span.instrumentationScope,
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
    };
  }

  private attributes(attributes: Attributes): Attributes {
    const redacted: Attributes = {};
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) redacted[CURRENT_NAMES.get(key) ?? key] = this.value(key, value);
    }
    return redacted;
  }

  private value(key: string, value: AttributeValue): AttributeValue {
    if (typeof value === 'string') return redactedContent(key, value, this.redact) ?? this.redact(value);
    if (!Array.isArray(value)) return value;
    return value.map((entry) => (typeof entry === 'string' ? this.redact(entry) : entry)) as AttributeValue;
  }
}

/**
 * The integration and the OpenTelemetry SDK it writes to: the tracer, and
 * the serializer of the OTLP JSON encoding.
 */
export async function loadAiTraceSdk(): Promise<Pick<AiTraceSdk, 'OpenTelemetry' | 'trace'>> {
  try {
    const [integration, api, sdk, transformer] = await Promise.all([
      import('@ai-sdk/otel'),
      import('@opentelemetry/api'),
      import('@opentelemetry/sdk-trace'),
      import('@opentelemetry/otlp-transformer'),
    ]);
    // The SDK's own dependency, resolved from where the SDK is: a project has no reason to install it by name.
    const resources = createRequire(import.meta.resolve('@opentelemetry/sdk-trace'))('@opentelemetry/resources') as typeof import('@opentelemetry/resources');
    return {
      OpenTelemetry: integration.OpenTelemetry,
      trace: {
        api,
        TracerProvider: sdk.TracerProvider,
        AlwaysOnSampler: sdk.AlwaysOnSampler,
        resourceFromAttributes: resources.resourceFromAttributes,
        JsonTraceSerializer: transformer.JsonTraceSerializer,
      },
    };
  } catch (cause) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      '--ai-trace records through OpenTelemetry, and a package it needs is not installed; install ' +
        '"@opentelemetry/api", "@opentelemetry/sdk-trace", "@opentelemetry/otlp-transformer", ' +
        'and the "@ai-sdk/otel" release that matches your "ai" version',
      { cause },
    );
  }
}

/**
 * Registers a recorder with the AI SDK. The SDK is an optional peer: when it
 * is absent no model call can go through it, so there is nothing to record
 * and the absence is not an error here. With the SDK installed, a missing
 * integration is one: the run was asked for a trace it cannot write.
 */
export async function registerAiTraceRecorder(
  recorder: AiTraceRecorder,
  load: () => Promise<Pick<AiTraceSdk, 'registerTelemetry'>>,
  loadIntegration: () => Promise<Pick<AiTraceSdk, 'OpenTelemetry' | 'trace'>> = loadAiTraceSdk,
): Promise<void> {
  let sdk: Pick<AiTraceSdk, 'registerTelemetry'>;
  try {
    sdk = await load();
  } catch {
    return;
  }
  sdk.registerTelemetry(recorder.telemetry(await loadIntegration()));
}

/** Merges drained snapshots into one document; call order is arrival order. */
export class AiTraceCollector {
  private readonly resourceSpans: unknown[] = [];

  merge(snapshot: AiTraceSnapshot): void {
    this.resourceSpans.push(...snapshot.resourceSpans);
  }

  document(): AiTraceDocument {
    return { resourceSpans: this.resourceSpans };
  }
}

/** Attributes the integration still writes under a name the GenAI conventions have since replaced. */
const CURRENT_NAMES: ReadonlyMap<string, string> = new Map([
  ['gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens'],
]);

/** Redacts attribution before a span name truncates its label. */
function redactScope(scope: AiTraceScope, redact: (text: string) => string): AiTraceScope {
  return {
    ...scope,
    test: redact(scope.test),
    testId: redact(scope.testId),
    target: redact(scope.target),
    agent: redact(scope.agent),
    ...(scope.api === undefined ? {} : { api: redact(scope.api) }),
    ...(scope.label === undefined ? {} : { label: redact(scope.label) }),
  };
}

function attemptName(scope: AiTraceScope): string {
  const parts = [scope.test];
  // A test run as several agents is several traces; the name tells them apart.
  if (scope.agent !== 'default') parts.push(`as ${scope.agent}`);
  if (scope.attempt > 0) parts.push(`attempt ${scope.attempt + 1}`);
  return parts.join(' · ');
}

function stepName(api: string, label: string | undefined): string {
  return label === undefined || label === '' ? api : `${api} ${JSON.stringify(truncate(label))}`;
}

function truncate(text: string): string {
  return text.length <= MAX_LABEL_CHARS ? text : `${text.slice(0, MAX_LABEL_CHARS)}…`;
}

/** The serializer's export request, which is the document: `{ resourceSpans }`. */
function documentOf(request: Uint8Array | undefined): AiTraceDocument {
  const parsed: unknown = request === undefined ? undefined : JSON.parse(new TextDecoder().decode(request));
  const resourceSpans: unknown = typeof parsed === 'object' && parsed !== null && 'resourceSpans' in parsed ? parsed.resourceSpans : undefined;
  return { resourceSpans: Array.isArray(resourceSpans) ? resourceSpans : [] };
}

/** The attributes of the exception a span recorded last. */
function exceptionOf(span: ReadableSpan): Attributes | undefined {
  return span.events.findLast((event) => event.name === 'exception')?.attributes;
}

/** `error.type` is a low-cardinality class: the HTTP status of a provider error, else the error's name. */
function errorType(span: ReadableSpan): string {
  const status = span.attributes['http.response.status_code'];
  const type = typeof status === 'number' ? String(status) : exceptionOf(span)?.['exception.type'];
  return typeof type === 'string' && type !== '' ? type : '_OTHER';
}

function failureOf(cause: unknown): SpanFailure {
  if (cause === undefined || cause === null) return { type: '_OTHER', message: 'unknown error' };
  const { statusCode, name } = cause as { statusCode?: unknown; name?: unknown };
  const type = typeof statusCode === 'number' ? String(statusCode) : typeof name === 'string' && name !== '' ? name : '_OTHER';
  return { type, message: providerFailureMessage(cause) };
}
