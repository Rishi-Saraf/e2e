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
 * recorder gives that integration a tracer that keeps the spans, and adds
 * what the integration cannot know: which test, attempt, and step a
 * generation belongs to, the secret ledger, and the omission of inline media.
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
import type { Telemetry } from 'ai';
import { jsonData, redactedContent } from './ai-trace-content.ts';
import {
  encodeSpan,
  SPAN_KIND_INTERNAL,
  traceDocument,
  type AiTraceDocument,
  type OtlpSpan,
  type SpanAttribute,
  type SpanFailure,
  type SpanInput,
} from './ai-trace-otlp.ts';
import { hexId, RecordingTracer, type EndedSpan, type SpanOrigin, type TraceApi } from './ai-trace-tracer.ts';
import { ConfigurationError, providerFailureMessage } from './errors.ts';

/** Longest step label quoted in a span name before truncation. */
const MAX_LABEL_CHARS = 80;

/** Spans finished in one worker since its previous drain. */
export interface AiTraceSnapshot {
  readonly spans: OtlpSpan[];
}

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
  readonly traceId: string;
  readonly spanId: string;
  readonly startMs: number;
  endMs: number | undefined;
  /** What the scope's work threw. */
  failure: SpanFailure | undefined;
  /** A span is written once: work that outlives its scope adds no second one. */
  written: boolean;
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
  return inScope(newScope(scope, undefined, hexId(16)), work, failed);
}

/**
 * Narrows the current attempt scope to one public API step. Outside an
 * attempt scope there is nothing to narrow, and the work runs as is.
 */
export function withAiTraceStep<T>(api: string, label: string, work: () => Promise<T>): Promise<T> {
  const parent = scopeStorage.getStore();
  if (parent === undefined) return work();
  return inScope(newScope({ ...parent.scope, api, label }, parent.parent ?? parent, parent.traceId), work);
}

function newScope(scope: AiTraceScope, parent: ActiveScope | undefined, traceId: string): ActiveScope {
  return {
    scope,
    parent,
    traceId,
    spanId: hexId(8),
    startMs: Date.now(),
    endMs: undefined,
    failure: undefined,
    written: false,
  };
}

/** What `--ai-trace` loads to record: the AI SDK's OpenTelemetry integration and the API module it traces through. */
export interface AiTraceSdk {
  readonly registerTelemetry: (...integrations: Telemetry[]) => void;
  readonly OpenTelemetry: typeof import('@ai-sdk/otel').OpenTelemetry;
  readonly api: TraceApi;
}

/**
 * Collects one process's model calls. `telemetry()` is the integration to
 * register with the AI SDK; `drain()` hands the finished spans to the run
 * layer, which ships them to the runner over the worker channel.
 */
export class AiTraceRecorder {
  /** Uses the process ledger at serialization time, including secrets resolved during a tool call. */
  constructor(private readonly redact: (text: string) => string = text => text) {}

  /** Scopes a model call was made in, until their span is written. A scope with no model call leaves no span. */
  private readonly scopes = new Set<ActiveScope>();
  /**
   * Ended spans, encoded at the drain and not as they end: a secret a tool
   * resolves is in the ledger only after the model call that named it ended.
   */
  private ended: EndedSpan<ActiveScope>[] = [];
  /**
   * The tool a generation is being made from, carried by async context so
   * tools that execute in parallel each see only their own ancestry. The
   * integration activates the tool's span in the OpenTelemetry context too,
   * which does nothing unless the process registered a context manager.
   */
  private readonly toolAncestry = new AsyncLocalStorage<SpanOrigin<ActiveScope>>();
  private tracer: RecordingTracer<ActiveScope> | undefined;
  private registered: Telemetry | undefined;
  private disposed = false;

  /**
   * The integration to hand to `registerTelemetry`: the SDK's own
   * OpenTelemetry integration, which names and attributes the spans of every
   * generation, writing to this recorder instead of an exporter.
   */
  telemetry(sdk: Pick<AiTraceSdk, 'OpenTelemetry' | 'api'>): Telemetry {
    if (this.registered !== undefined) return this.registered;
    const tracer = new RecordingTracer<ActiveScope>({
      api: sdk.api,
      ambient: () => this.ambient(),
      finished: (span) => {
        if (!this.disposed) this.ended.push(span);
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
    this.tracer = tracer;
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
    if (options.all === true) {
      this.tracer?.abandon({ type: 'aborted', message: 'run ended before this did' });
    }
    const spans = this.ended.map((span) => this.modelSpan(span));
    this.ended = [];
    for (const active of this.scopes) {
      if (active.endMs === undefined) {
        if (options.all !== true) continue;
        active.failure = { type: 'aborted', message: 'run ended before this did' };
      }
      this.scopes.delete(active);
      active.written = true;
      spans.push(this.scopeSpan(active));
    }
    return { spans };
  }

  /**
   * Where a generation attaches: the tool it was made from, else the step or
   * attempt it runs in. A scope gets its span from the first model call made
   * in it.
   */
  private ambient(): SpanOrigin<ActiveScope> | undefined {
    const tool = this.toolAncestry.getStore();
    const scope = tool?.owner ?? scopeStorage.getStore();
    for (const active of [scope, scope?.parent]) {
      if (active !== undefined && !active.written) this.scopes.add(active);
    }
    if (tool !== undefined) return tool;
    return scope === undefined ? undefined : { traceId: scope.traceId, spanId: scope.spanId, owner: scope };
  }

  /** Encodes a span of the integration: content redacted, media omitted. */
  private modelSpan(span: EndedSpan<ActiveScope>): OtlpSpan {
    return this.span(span.owner, {
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: span.name,
      // OTLP numbers span kinds one above the API, which has no "unspecified".
      kind: span.kind + 1,
      startMs: span.startMs,
      endMs: span.endMs,
      attributes: this.attributes(span.attributes),
      events: span.events.map((event) => ({
        name: event.name,
        timeMs: event.timeMs,
        attributes: this.attributes(Object.entries(event.attributes)),
      })),
      failure: span.failure,
    });
  }

  private attributes(entries: Iterable<readonly [string, SpanAttribute[1] | null]>): SpanAttribute[] {
    return Array.from(entries, ([key, value]): SpanAttribute => [
      CURRENT_NAMES.get(key) ?? key,
      typeof value === 'string' ? redactedContent(key, value, this.redact) ?? value : value ?? undefined,
    ]);
  }

  /** The span of an attempt or of a step, which ends when its work does. */
  private scopeSpan(active: ActiveScope): OtlpSpan {
    const scope = redactScope(active.scope, this.redact);
    return this.span(active, {
      traceId: active.traceId,
      spanId: active.spanId,
      parentSpanId: active.parent?.spanId,
      name: scope.api === undefined ? attemptName(scope) : stepName(scope.api, scope.label),
      kind: SPAN_KIND_INTERNAL,
      startMs: active.startMs,
      endMs: active.endMs ?? Date.now(),
      attributes: [],
      // Redacted whole, so a secret that spans lines is not cut before it matches. A failed
      // assertion's message carries a multi-line diff; the report has it.
      failure: active.failure === undefined
        ? undefined
        : { type: active.failure.type, message: this.redact(active.failure.message).split('\n', 1)[0] ?? '' },
    });
  }

  /** Encodes a span, adding what the run layer knows about the code that made the call. */
  private span(active: ActiveScope | undefined, input: SpanInput): OtlpSpan {
    const scope = active?.scope;
    const attribution: readonly SpanAttribute[] = scope === undefined
      ? []
      : [
          ['gen_ai.agent.name', scope.agent],
          ['e2e.test.title', scope.test],
          ['e2e.test.id', scope.testId],
          ['e2e.test.attempt', scope.attempt],
          ['e2e.target', scope.target],
          ['e2e.step.api', scope.api],
          ['e2e.step.label', scope.label],
        ];
    // The integration names the agent itself when a generation has a function id.
    const own = new Set(input.attributes.map(([key]) => key));
    return encodeSpan(
      { ...input, attributes: [...input.attributes, ...attribution.filter(([key]) => !own.has(key))] },
      this.redact,
    );
  }
}

/**
 * The integration and the OpenTelemetry API module it traces through. The API
 * is resolved from the integration's own location: it is the integration's
 * dependency, not one of this package.
 */
export async function loadAiTraceSdk(): Promise<Pick<AiTraceSdk, 'OpenTelemetry' | 'api'>> {
  let integration: typeof import('@ai-sdk/otel');
  let api: TraceApi;
  try {
    integration = await import('@ai-sdk/otel');
    api = createRequire(import.meta.resolve('@ai-sdk/otel'))('@opentelemetry/api') as TraceApi;
  } catch (cause) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      '--ai-trace records through the AI SDK\'s OpenTelemetry integration, which is not installed; ' +
        'install the "@ai-sdk/otel" release that matches your "ai" version',
      { cause },
    );
  }
  return { OpenTelemetry: integration.OpenTelemetry, api };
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
  loadIntegration: () => Promise<Pick<AiTraceSdk, 'OpenTelemetry' | 'api'>> = loadAiTraceSdk,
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
  private readonly spans: OtlpSpan[] = [];

  merge(snapshot: AiTraceSnapshot): void {
    this.spans.push(...snapshot.spans);
  }

  document(): AiTraceDocument {
    return traceDocument(this.spans);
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

/** `error.type` is a low-cardinality class: the HTTP status of a provider error, else the error's name. */
function failureOf(cause: unknown): SpanFailure {
  if (cause === undefined || cause === null) return { type: '_OTHER', message: 'unknown error' };
  const { statusCode, name } = cause as { statusCode?: unknown; name?: unknown };
  const type = typeof statusCode === 'number' ? String(statusCode) : typeof name === 'string' && name !== '' ? name : '_OTHER';
  return { type, message: providerFailureMessage(cause) };
}
