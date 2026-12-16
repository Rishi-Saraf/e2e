import { APICallError } from '@ai-sdk/provider';
import { generateText, stepCountIs, streamText, tool, type ToolResultPart } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { withAiTraceScope, withAiTraceStep } from '@e2e-dev/core/lib/internal/ai-trace';
import { AiTraceRecorder } from '@e2e-dev/otel';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { context, createNoopMeter, diag, metrics, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { StackContextManager } from '@opentelemetry/sdk-trace';
import { AiTraceCollector, aiTraceLoadError, aiTraceOptions } from '../../src/run/ai-trace.ts';
import { gate } from '../helpers/gate.ts';
import { attributesOf, jsonAttribute, spansOf, type OtlpSpan } from '../helpers/otlp.ts';

const SCOPE = { test: 'todos › adds one', testId: 't1', target: 'web', agent: 'default', attempt: 0 };
const MODEL = 'google/gemini-3-flash';

type Turn = { text: string; finish?: 'error' } | { call: string; input: unknown } | { calls: Array<{ call: string; input: unknown }> } | Error | Promise<void>;

/** A model that answers one scripted turn per call: text, tool calls, a thrown error, or a wait. */
function scripted(turns: Turn[], modelId = MODEL): MockLanguageModelV4 {
  let index = 0;
  return new MockLanguageModelV4({
    provider: 'gateway',
    modelId,
    doGenerate: async () => {
      const turn = turns[index] ?? { text: 'done' };
      index += 1;
      if (turn instanceof Error) throw turn;
      if (turn instanceof Promise) await turn;
      const calls = turn instanceof Promise || 'text' in turn ? [] : 'calls' in turn ? turn.calls : [turn];
      return {
        content: calls.length > 0
          ? calls.map((call, at) => ({ type: 'tool-call' as const, toolCallId: `c${index}-${at}`, toolName: call.call, input: JSON.stringify(call.input) }))
          : [{ type: 'text' as const, text: turn instanceof Promise || !('text' in turn) ? 'done' : turn.text }],
        finishReason: { unified: calls.length > 0 ? ('tool-calls' as const) : !(turn instanceof Promise) && 'finish' in turn && turn.finish !== undefined ? turn.finish : ('stop' as const), raw: undefined },
        usage: {
          inputTokens: { total: 100, noCache: 55, cacheRead: 40, cacheWrite: 5 },
          outputTokens: { total: 20, text: 9, reasoning: 11 },
        },
        warnings: [],
        response: { id: `r${index}`, modelId, timestamp: new Date(0) },
        providerMetadata: { gateway: { cost: '0.0001' } },
      };
    },
  });
}

type GenerateOptions = Pick<Parameters<typeof generateText>[0], 'tools' | 'telemetry' | 'messages' | 'seed'> & { turns?: Turn[] };

/** A recorder and what makes a generation report to it. */
function recording(redact?: (text: string) => string) {
  const recorder = new AiTraceRecorder({ ...aiTraceOptions, redact: redact ?? aiTraceOptions.redact });
  const telemetry = { integrations: [recorder.telemetry] };
  const generate = ({ turns, messages, ...rest }: GenerateOptions = {}) => {
    const shared = {
      model: scripted(turns ?? [{ text: 'done' }]),
      system: 'You are a testing agent.',
      maxRetries: 0,
      stopWhen: stepCountIs(4),
      telemetry,
      ...rest,
    };
    return messages === undefined
      ? generateText({ ...shared, prompt: 'Execute this test step: add a todo' })
      : generateText({ ...shared, messages });
  };
  return { recorder, generate, telemetry };
}

/** Model work inside an attempt that passes unless it throws. */
function attemptScope(scope: typeof SCOPE, work: () => Promise<unknown>) {
  return withAiTraceScope(scope, async () => {
    await work();
    return { status: 'passed' } as const;
  });
}

const tap = tool({ description: 'Tap or click one node.', inputSchema: z.object({ target: z.string() }), execute: async ({ target }) => `Tapped #${target}.` });

const chats = (spans: OtlpSpan[]) => spans.filter((span) => span.name.startsWith('chat '));
const named = (spans: OtlpSpan[], name: string) => spans.find((span) => span.name === name)!;
const parentOf = (spans: OtlpSpan[], span: OtlpSpan) => spans.find((candidate) => candidate.spanId === span.parentSpanId)!;

describe('AiTraceRecorder', () => {
  it('records one trace per attempt: the attempt, the step under it, and the SDK\'s spans of the generation under that', async () => {
    const { recorder, generate } = recording();
    await attemptScope(SCOPE, () => withAiTraceStep({ api: 'agent.act', label: 'add a todo', status: 'passed' }, () => generate()));
    const spans = spansOf(recorder.drain());
    expect(spans.map((span) => span.name).toSorted()).toEqual([
      'agent.act "add a todo"',
      `chat ${MODEL}`,
      `invoke_agent ${MODEL}`,
      'step 1',
      'todos › adds one',
    ]);
    const attempt = named(spans, 'todos › adds one');
    const step = named(spans, 'agent.act "add a todo"');
    const chat = named(spans, `chat ${MODEL}`);
    expect(attempt.parentSpanId).toBeUndefined();
    expect(step.parentSpanId).toBe(attempt.spanId);
    expect(named(spans, `invoke_agent ${MODEL}`).parentSpanId).toBe(step.spanId);
    expect(parentOf(spans, chat).name).toBe('step 1');
    expect(parentOf(spans, parentOf(spans, chat)).name).toBe(`invoke_agent ${MODEL}`);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    expect(attempt.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(chat.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(attributesOf(step)).toEqual({
      'gen_ai.agent.name': 'default',
      'e2e.test.title': 'todos › adds one',
      'e2e.test.id': 't1',
      'e2e.test.attempt': 0,
      'e2e.target': 'web',
      'e2e.step.api': 'agent.act',
      'e2e.step.label': 'add a todo',
    });
    expect(attributesOf(chat)).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'gateway',
      'gen_ai.request.model': MODEL,
      'e2e.test.id': 't1',
      'e2e.step.api': 'agent.act',
    });
    // OTLP's CLIENT, one above the API's.
    expect(chat.kind).toBe(3);
    expect(attempt.kind).toBe(1);
    expect(chat.status).toEqual({});
  });

  it('gives each recorder its own complete tree for a shared attempt and step', async () => {
    const { recorder, generate } = recording();
    const other = new AiTraceRecorder(aiTraceOptions);
    const telemetry = { integrations: [recorder.telemetry, other.telemetry] };
    await attemptScope(SCOPE, () => withAiTraceStep({ api: 'agent.act', label: 'tap', status: 'passed' }, () => generate({ telemetry })));
    const traces = [recorder, other].map(current => spansOf(current.drain()));
    for (const spans of traces) {
      const step = parentOf(spans, named(spans, `invoke_agent ${MODEL}`));
      expect(step.name).toBe('agent.act "tap"');
      expect(parentOf(spans, step).name).toBe(SCOPE.test);
    }
    expect(traces[0]![0]!.traceId).not.toBe(traces[1]![0]!.traceId);
  });

  it('writes the prompt as sent and the response: instructions, messages, tool schemas, usage, provider metadata', async () => {
    const { recorder, generate } = recording();
    await generate({ turns: [{ call: 'tap', input: { target: 'n1' } }], tools: { tap } });
    const spans = spansOf(recorder.drain());
    const [first, second] = chats(spans).toSorted((a, b) => (attributesOf(a)['gen_ai.response.id'] === 'r1' ? -1 : 1) - (attributesOf(b)['gen_ai.response.id'] === 'r1' ? -1 : 1));
    expect(jsonAttribute(first!, 'gen_ai.system_instructions')).toEqual([{ type: 'text', content: 'You are a testing agent.' }]);
    expect(jsonAttribute(first!, 'gen_ai.input.messages')).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Execute this test step: add a todo' }] },
    ]);
    expect(jsonAttribute(first!, 'gen_ai.tool.definitions')).toMatchObject([
      { type: 'function', name: 'tap', description: 'Tap or click one node.', inputSchema: { type: 'object', required: ['target'] } },
    ]);
    expect(attributesOf(first!)).toMatchObject({
      'gen_ai.response.model': MODEL,
      'gen_ai.response.id': 'r1',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.cache_read.input_tokens': 40,
      'gen_ai.usage.cache_write.input_tokens': 5,
      'ai.usage.inputTokenDetails.noCacheTokens': 55,
      'ai.usage.outputTokenDetails.textTokens': 9,
      'ai.usage.outputTokenDetails.reasoningTokens': 11,
    });
    expect(jsonAttribute(first!, 'gen_ai.output.messages')).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1-0', name: 'tap', arguments: { target: 'n1' } }], finish_reason: 'tool_call' },
    ]);
    expect(jsonAttribute(first!, 'ai.response.providerMetadata')).toEqual({ gateway: { cost: '0.0001' } });
    expect(jsonAttribute(second!, 'gen_ai.input.messages')).toMatchObject([
      { role: 'user' },
      { role: 'assistant', parts: [{ type: 'tool_call', name: 'tap' }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1-0', response: 'Tapped #n1.' }] },
    ]);
  });

  it.each([2 ** 63, -(2 ** 63), Infinity, -Infinity, NaN])('omits unencodable OTLP usage %s and keeps valid numbers', async total => {
    const { recorder, telemetry } = recording();
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: undefined }, warnings: [],
        usage: {
          inputTokens: { total, noCache: 1, cacheRead: 0, cacheWrite: 2 ** 63 - 1024 },
          outputTokens: { total: 12, text: 12, reasoning: 0 },
        },
      }),
    });
    await generateText({ model, prompt: 'hi', telemetry });
    const spans = spansOf(recorder.drain());
    expect(attributesOf(chats(spans)[0]!)).toMatchObject({
      'gen_ai.usage.output_tokens': 12, 'gen_ai.usage.cache_write.input_tokens': 2 ** 63 - 1024,
    });
    for (const span of spans) expect(attributesOf(span)).not.toHaveProperty(['gen_ai.usage.input_tokens']);
  });

  it('records a tool the SDK ran as an execute_tool span with its arguments and result, and a failed one with its error', async () => {
    const { recorder, generate } = recording();
    const fill = tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw new TypeError('no such node'); } });
    await generate({ turns: [{ calls: [{ call: 'tap', input: { target: 'n1' } }, { call: 'fill', input: {} }] }], tools: { tap, fill } });
    const spans = spansOf(recorder.drain());
    const ran = named(spans, 'execute_tool tap');
    expect(parentOf(spans, ran).name).toBe('step 1');
    expect(ran.kind).toBe(1);
    expect(attributesOf(ran)).toMatchObject({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'tap',
      'gen_ai.tool.call.id': 'c1-0',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.arguments': '{"target":"n1"}',
      'gen_ai.tool.call.result': '"Tapped #n1."',
    });
    const failed = named(spans, 'execute_tool fill');
    expect(failed.status).toEqual({ code: 2, message: 'no such node' });
    expect(attributesOf(failed)['error.type']).toBe('TypeError');
    expect(failed.events?.map((event) => event.name)).toEqual(['exception']);
  });

  it('fails the model call, its step, and the generation with what the provider threw', async () => {
    const { recorder, generate } = recording();
    const fail = new APICallError({ message: 'Unsupported service_tier', url: 'https://provider.test', requestBodyValues: {}, statusCode: 400, responseBody: '{}', data: {} });
    await expect(generate({ turns: [fail] })).rejects.toThrow('Unsupported service_tier');
    const spans = spansOf(recorder.drain());
    for (const name of [`chat ${MODEL}`, 'step 1', `invoke_agent ${MODEL}`]) {
      expect(named(spans, name).status).toEqual({ code: 2, message: 'Unsupported service_tier' });
    }
    expect(attributesOf(named(spans, `chat ${MODEL}`))['error.type']).toBe('400');
    expect(attributesOf(named(spans, `chat ${MODEL}`))).not.toHaveProperty('gen_ai.output.messages');
  });

  it('fails the model call and the generation when the model finishes with an error, keeping the output and usage', async () => {
    const { recorder, generate } = recording();
    await generate({ turns: [{ text: 'cut off', finish: 'error' }] });
    const spans = spansOf(recorder.drain());
    const chat = named(spans, `chat ${MODEL}`);
    for (const span of [chat, named(spans, 'step 1'), named(spans, `invoke_agent ${MODEL}`)]) {
      expect(span.status).toEqual({ code: 2 });
      expect(attributesOf(span)['error.type']).toBe('_OTHER');
    }
    expect(attributesOf(chat)['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(attributesOf(chat)['gen_ai.usage.output_tokens']).toBe(20);
    expect(jsonAttribute(chat, 'gen_ai.output.messages')).toEqual([
      { role: 'assistant', parts: [{ type: 'text', content: 'cut off' }], finish_reason: 'error' },
    ]);
  });

  it.each(['', 'Bad Request'])('keeps the redacted explanation for an unparsed provider response with message "%s"', async message => {
    const { recorder, generate } = recording(text => text.replaceAll('bad-key', '[secret]'));
    const error = new APICallError({
      message, url: 'https://provider.test', requestBodyValues: {}, statusCode: 400, responseBody: 'Unsupported tier for bad-key',
    });
    await expect(generate({ turns: [error] })).rejects.toBe(error);
    expect(error.message).toBe(message);
    const spans = spansOf(recorder.drain());
    for (const name of [`chat ${MODEL}`, 'step 1', `invoke_agent ${MODEL}`]) {
      const span = named(spans, name);
      expect(span.status.message).toBe(`HTTP 400${message ? ' ' + message : ''}: Unsupported tier for [secret]`);
      expect(attributesOf(span)['error.type']).toBe('400');
    }
    expect(JSON.stringify(spans)).not.toContain('bad-key');
  });

  it('keeps a provider rejection that is a string on every failed span', async () => {
    const { recorder, telemetry } = recording();
    const model = new MockLanguageModelV4({ modelId: MODEL, doGenerate: async () => Promise.reject('provider timeout') });
    await expect(generateText({ model, prompt: 'hi', telemetry, maxRetries: 0 })).rejects.toBe('provider timeout');
    const spans = spansOf(recorder.drain());
    for (const name of [`chat ${MODEL}`, 'step 1', `invoke_agent ${MODEL}`]) {
      expect(named(spans, name).status).toEqual({ code: 2, message: 'provider timeout' });
    }
  });

  it('does not put a transient error on a successful non-streaming retry', async () => {
    const { recorder, telemetry } = recording();
    const error = new APICallError({
      message: 'rate limited', url: 'https://provider.test', requestBodyValues: {},
      statusCode: 429, responseHeaders: { 'retry-after-ms': '1' },
    });
    await generateText({ model: scripted([error, { text: 'ok' }]), prompt: 'go', telemetry, maxRetries: 1 });
    const spans = chats(spansOf(recorder.drain()));
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status).toEqual({});
    expect(attributesOf(spans[0]!)).not.toHaveProperty(['http.response.status_code']);
    expect(attributesOf(spans[0]!)['gen_ai.response.id']).toBe('r2');
  });

  it('keeps a failed call within its step when wall time has advanced during sleep', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    try {
      const { recorder, generate } = recording();
      await expect(generate({ turns: [new Error('unavailable')] })).rejects.toThrow('unavailable');
      const spans = spansOf(recorder.drain());
      const chat = named(spans, `chat ${MODEL}`);
      expect(BigInt(chat.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(chat.startTimeUnixNano));
      expect(BigInt(chat.endTimeUnixNano)).toBeLessThanOrEqual(BigInt(named(spans, 'step 1').endTimeUnixNano));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{}, { recordInputs: false }, { recordOutputs: false }].flatMap(options => [
    { failure: 'throw', options }, { failure: 'error part', options },
  ]))('ends a failed stream attempt before backoff for %j', async ({ failure, options }) => {
    const { recorder, telemetry } = recording(text => text.replaceAll('bad-key', '[secret]'));
    let calls = 0;
    const model = new MockLanguageModelV4({
      modelId: MODEL,
      doStream: async () => {
        const error = ++calls === 1 ? new APICallError({
          message: 'private response bad-key', url: 'https://provider.test', requestBodyValues: {},
          statusCode: 429, responseHeaders: { 'retry-after-ms': '100' },
        }) : undefined;
        if (error && failure === 'throw') throw error;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue(error ? { type: 'error', error } : {
                type: 'finish', finishReason: { unified: 'stop', raw: undefined },
                usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              });
              controller.close();
            },
          }),
        };
      },
    });
    await streamText({ model, prompt: 'go', maxRetries: 1, telemetry: { ...telemetry, ...options } }).consumeStream();
    const spans = spansOf(recorder.drain());
    const [failed, succeeded] = chats(spans);
    if ('recordInputs' in options || 'recordOutputs' in options) {
      expect(failed!.status).toEqual({ code: 2 });
      expect(JSON.stringify(spans)).not.toContain('private response');
    } else {
      expect(failed!.status).toEqual({ code: 2, message: 'private response [secret]' });
    }
    expect(attributesOf(failed!)).toMatchObject({ 'http.response.status_code': 429, 'error.type': '429' });
    expect(succeeded!.status).toEqual({});
    expect(attributesOf(succeeded!)).not.toHaveProperty(['http.response.status_code']);
    expect(BigInt(succeeded!.startTimeUnixNano) - BigInt(failed!.endTimeUnixNano)).toBeGreaterThan(50_000_000n);
    expect(named(spans, 'step 1').status).toEqual({});
    expect(JSON.stringify(spans)).not.toContain('bad-key');
  });

  it('names a step after its API and label; outside a scope a generation is its own trace under the SDK function id', async () => {
    const { recorder, generate, telemetry } = recording();
    await generate({ telemetry: { ...telemetry, functionId: 'my-agent' } });
    await attemptScope({ ...SCOPE, agent: 'admin', attempt: 1 }, () =>
      withAiTraceStep({ api: 'agent.assert', label: 'a'.repeat(200), status: 'passed' }, () => generate()),
    );
    const spans = spansOf(recorder.drain());
    const loose = named(spans, 'invoke_agent my-agent');
    expect(loose.parentSpanId).toBeUndefined();
    expect(attributesOf(loose)).toMatchObject({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'my-agent' });
    expect(attributesOf(loose)).not.toHaveProperty('e2e.test.id');
    expect(spans.some((span) => /^agent\.assert "a{80}…"$/.test(span.name))).toBe(true);
    const attempt = named(spans, 'todos › adds one · as admin · attempt 2');
    expect(attempt.traceId).not.toBe(loose.traceId);
    expect(attributesOf(attempt)['gen_ai.agent.name']).toBe('admin');
  });

  it('puts every generation of a step under the step span, and one made outside a step under the attempt', async () => {
    const { recorder, generate } = recording();
    await attemptScope(SCOPE, async () => {
      // A polling judgment: two generations in one step, and two more at once.
      await withAiTraceStep({ api: 'agent.waitFor', label: 'users appear', status: 'passed' }, async () => {
        await generate();
        await Promise.all([generate(), generate()]);
      });
      await withAiTraceStep({ api: 'agent.assert', label: 'saved', status: 'passed' }, () => generate());
      await generate();
    });
    const spans = spansOf(recorder.drain());
    const under = (name: string) => spans.filter((span) => span.name.startsWith('invoke_agent ') && span.parentSpanId === named(spans, name).spanId);
    expect(under('agent.waitFor "users appear"')).toHaveLength(3);
    expect(under('agent.assert "saved"')).toHaveLength(1);
    expect(under('todos › adds one')).toHaveLength(1);
    expect(chats(spans)).toHaveLength(5);
    expect(new Set(chats(spans).map((span) => span.parentSpanId)).size).toBe(5);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
  });

  it('fails the spans a stream still has open when it is aborted', async () => {
    const { recorder, telemetry } = recording();
    const abort = new AbortController();
    const model = new MockLanguageModelV4({
      provider: 'gateway',
      modelId: MODEL,
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 't' });
            controller.enqueue({ type: 'text-delta', id: 't', delta: 'partial' });
          },
        }),
      }),
    });
    const stream = streamText({ model, prompt: 'go', abortSignal: abort.signal, telemetry });
    for await (const part of stream.fullStream) {
      if (part.type === 'text-delta') abort.abort();
    }
    const spans = spansOf(recorder.drain());
    expect(spans.map((span) => span.name)).toContain(`chat ${MODEL}`);
    for (const span of spans.filter((candidate) => candidate.name !== `invoke_agent ${MODEL}`)) {
      expect(span.status).toEqual({ code: 2, message: 'the generation was aborted' });
      expect(attributesOf(span)['error.type']).toBe('aborted');
    }
  });

  it('marks what a final drain cuts short as aborted, from the model call up to the attempt', async () => {
    const { recorder, generate } = recording(text => text.replaceAll(MODEL, '[secret]'));
    const release = gate();
    const running = attemptScope(SCOPE, () => withAiTraceStep({ api: 'agent.act', label: 'cut', status: 'passed' }, () => generate({ turns: [release.promise] })));
    await new Promise((resolve) => setImmediate(resolve));
    expect(spansOf(recorder.drain())).toEqual([]);
    const spans = spansOf(recorder.drain({ all: true }));
    expect(spans.map((span) => [span.name, attributesOf(span)['error.type']]).toSorted()).toEqual([
      ['agent.act "cut"', 'aborted'],
      ['chat [secret]', 'aborted'],
      ['invoke_agent [secret]', 'aborted'],
      ['step 1', 'aborted'],
      ['todos › adds one', 'aborted'],
    ]);
    expect(named(spans, 'chat [secret]').status.message).toMatch(/run ended/);
    const logs: unknown[] = [];
    const log = (...args: unknown[]) => logs.push(...args);
    diag.setLogger({ error: log, warn: log, info: log, debug: log, verbose: log });
    try {
      recorder.dispose();
      release.open();
      await running;
      expect(JSON.stringify(logs)).not.toContain(MODEL);
    } finally {
      diag.disable();
    }
    expect(spansOf(recorder.drain({ all: true }))).toEqual([]);
  });

  it('writes a step span once the step is over, however many drains it spans', async () => {
    const { recorder, generate } = recording();
    const release = gate();
    const running = attemptScope(SCOPE, () =>
      withAiTraceStep({ api: 'agent.act', label: 'slow', status: 'passed' }, async () => {
        await generate();
        await release.promise;
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(spansOf(recorder.drain()).map((span) => span.name).toSorted()).toEqual([`chat ${MODEL}`, `invoke_agent ${MODEL}`, 'step 1']);
    release.open();
    await running;
    expect(spansOf(recorder.drain()).map((span) => span.name).toSorted()).toEqual(['agent.act "slow"', 'todos › adds one']);
    expect(spansOf(recorder.drain())).toEqual([]);
  });

  it('writes a scope span once, though work that outlives the scope makes a model call later', async () => {
    const { recorder, generate } = recording();
    const release = gate();
    let late: Promise<unknown> | undefined;
    await attemptScope(SCOPE, () =>
      withAiTraceStep({ api: 'agent.act', label: 'abandoned', status: 'passed' }, async () => {
        await generate();
        late = release.promise.then(() => generate());
      }),
    );
    const first = spansOf(recorder.drain());
    release.open();
    await late;
    const second = spansOf(recorder.drain());
    expect(second.map((span) => span.name).toSorted()).toEqual([`chat ${MODEL}`, `invoke_agent ${MODEL}`, 'step 1']);
    expect(named(second, `invoke_agent ${MODEL}`).parentSpanId).toBe(named(first, 'agent.act "abandoned"').spanId);
  });

  it('records CANCELLED when the runner cuts a step while its body is still running', async () => {
    const { recorder, generate } = recording();
    const cut = new AbortController();
    const steps = new StepRecorder('attempt', { signal: cut.signal });
    const release = gate();
    try {
      await attemptScope(SCOPE, async () => {
        await expect(steps.run('agent', 'agent.act', 'submit', async () => {
          await generate();
          cut.abort();
          await release.promise;
        })).rejects.toMatchObject({ code: 'CANCELLED' });
      });
      const step = named(spansOf(recorder.drain()), 'agent.act "submit"');
      expect(step.status).toEqual({ code: 2, message: 'agent.act cancelled' });
      expect(attributesOf(step)['error.type']).toBe('CANCELLED');
    } finally {
      release.open();
    }
  });

  it('uses the settled attempt and step verdicts, redacting before keeping one line', async () => {
    const { recorder, generate } = recording(text => text.replaceAll('line one\nline two', '[secret]'));
    const error = { category: 'test', code: 'ASSERTION_FAILED', message: 'bad key line one\nline two\n+ diff', retryable: false } as const;
    const step = { api: 'agent.act', label: 'fails', status: 'failed', error } as const;
    await withAiTraceScope(SCOPE, async () => {
      await withAiTraceStep(step, generate);
      return { status: 'failed', error } as const;
    });
    await attemptScope(SCOPE, generate);
    const spans = spansOf(recorder.drain());
    const roots = spans.filter(span => !span.parentSpanId);
    expect(roots.map(span => span.status)).toEqual([{ code: 2, message: 'bad key [secret]' }, {}]);
    for (const span of [roots[0]!, named(spans, 'agent.act "fails"')]) {
      expect(span.status).toEqual({ code: 2, message: 'bad key [secret]' });
      expect(attributesOf(span)['error.type']).toBe('ASSERTION_FAILED');
    }
  });

  it('attributes a nested generation to the tool that made it, even when tools overlap', async () => {
    const { recorder, generate, telemetry } = recording();
    const innerBDone = gate();
    const nested = (id: string) => generate({ telemetry: { ...telemetry, functionId: id } });
    // Tool A starts first but its nested generation lands after tool B's.
    const toolA = tool({ inputSchema: z.object({}), execute: async () => { await innerBDone.promise; await nested('innerA'); return 1; } });
    const toolB = tool({ inputSchema: z.object({}), execute: async () => { await nested('innerB'); innerBDone.open(); return 1; } });
    await attemptScope(SCOPE, () =>
      withAiTraceStep({ api: 'agent.act', label: 'delegate', status: 'passed' }, () =>
        generate({ turns: [{ calls: [{ call: 'toolA', input: {} }, { call: 'toolB', input: {} }] }], tools: { toolA, toolB } }),
      ),
    );
    const spans = spansOf(recorder.drain());
    for (const id of ['A', 'B']) {
      const inner = named(spans, `invoke_agent inner${id}`);
      expect(parentOf(spans, inner).name).toBe(`execute_tool tool${id}`);
      expect(attributesOf(inner)['e2e.step.label']).toBe('delegate');
    }
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
  });

  it('keeps the span of a tool whose result has no JSON', async () => {
    const { recorder, generate } = recording();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const loop = tool({ inputSchema: z.object({}), execute: async () => circular, toModelOutput: () => ({ type: 'text', value: 'ok' }) });
    await generate({ turns: [{ call: 'loop', input: {} }], tools: { loop } });
    const spans = spansOf(recorder.drain());
    expect(attributesOf(named(spans, 'execute_tool loop'))['gen_ai.tool.call.result']).toBe('"[not serializable]"');
    expect(named(spans, `invoke_agent ${MODEL}`).status).toEqual({});
    expect(spansOf(recorder.drain({ all: true }))).toEqual([]);
  });

  it('records nothing once disposed', async () => {
    const { recorder, generate } = recording();
    recorder.dispose();
    await generate();
    expect(recorder.drain({ all: true })).toEqual({ resourceSpans: [] });
  });

  it('keeps the full private span tree when the host suppresses tracing', async () => {
    const manager = new StackContextManager().enable();
    manager.active = () => suppressTracing(ROOT_CONTEXT);
    context.setGlobalContextManager(manager);
    try {
      const { recorder, generate } = recording();
      await attemptScope(SCOPE, () => generate({ turns: [{ call: 'tap', input: { target: 'n1' } }], tools: { tap } }));
      const spans = spansOf(recorder.drain());
      const step = named(spans, 'step 1');
      expect(parentOf(spans, step).name).toBe(`invoke_agent ${MODEL}`);
      expect(parentOf(spans, named(spans, 'execute_tool tap'))).toBe(step);
      expect(parentOf(spans, chats(spans)[0]!)).toBe(step);
      expect(new Set(spans.map(span => span.traceId))).toEqual(new Set([named(spans, SCOPE.test).traceId]));
    } finally {
      context.disable();
    }
  });

  it('keeps private spans and unredacted metric labels out of host instrumentation', async () => {
    const recorded: unknown[] = [];
    const active: unknown[] = [];
    const meter = createNoopMeter();
    const manager = new StackContextManager().enable();
    context.setGlobalContextManager(manager);
    metrics.setGlobalMeterProvider({ getMeter: () => ({
      ...meter, createHistogram: () => ({ record: (_value, labels) => recorded.push(labels) }),
    }) });
    try {
      const { recorder, telemetry } = recording(text => text.replaceAll('synthetic-model-key', '[secret]'));
      const model = scripted([{ call: 'inspect', input: {} }], 'synthetic-model-key');
      const run = model.doGenerate.bind(model);
      model.doGenerate = options => {
        active.push(trace.getActiveSpan());
        return run(options);
      };
      const inspect = tool({ inputSchema: z.object({}), execute: async () => { active.push(trace.getActiveSpan()); return 'ok'; } });
      await generateText({ prompt: 'go', model, tools: { inspect }, telemetry });
      expect(active).toEqual([undefined, undefined]);
      expect(JSON.stringify(recorder.drain())).not.toContain('synthetic-model-key');
      expect(recorded).toEqual([]);
    } finally {
      metrics.disable();
      context.disable();
    }
  });
});

describe('AiTraceCollector', () => {
  it('isolates concurrent runs from each other and from calls in the host process', async () => {
    const before = [...(globalThis.AI_SDK_TELEMETRY_INTEGRATIONS ?? [])];
    const first = new AiTraceCollector();
    const second = new AiTraceCollector();
    const ready = gate();
    const release = gate();
    const generate = (id: string) => generateText({ model: scripted([], id), prompt: id });
    const pending = first.run(async () => {
      ready.open();
      await release.promise;
      await generate('first');
    });
    await ready.promise;
    await generate('host');
    await second.run(async () => {
      release.open();
      await Promise.all([generate('second'), pending]);
      await generate('still-running');
    });
    expect(globalThis.AI_SDK_TELEMETRY_INTEGRATIONS).toEqual(before);
    expect(chats(spansOf(first.document())).map(span => span.name)).toEqual(['chat first']);
    expect(chats(spansOf(second.document())).map(span => span.name)).toEqual(['chat second', 'chat still-running']);
  });

  it('flushes on failure and excludes background work from the next run', async () => {
    const first = new AiTraceCollector();
    const second = new AiTraceCollector();
    const release = gate();
    let background: Promise<unknown> | undefined;
    await expect(first.run(async () => {
      background = release.promise.then(() => generateText({ model: scripted([], 'late'), prompt: 'late' }));
      await generateText({ model: scripted([], 'first'), prompt: 'first' });
      throw new Error('run failed');
    })).rejects.toThrow('run failed');

    await second.run(async () => {
      release.open();
      await background;
      await generateText({ model: scripted([], 'second'), prompt: 'second' });
    });
    expect(chats(spansOf(first.document())).map(span => span.name)).toEqual(['chat first']);
    expect(chats(spansOf(second.document())).map(span => span.name)).toEqual(['chat second']);
  });

  it('withholds a partial trace if any worker failed to serialize', () => {
    const collector = new AiTraceCollector();
    collector.merge({ resourceSpans: [], failed: true });
    collector.merge({ resourceSpans: [{ scopeSpans: 'ok' }] });
    expect(() => collector.document()).toThrow('could not serialize the AI trace');
  });

  it('merges snapshots into one OTLP document, in arrival order', () => {
    const collector = new AiTraceCollector();
    expect(collector.document()).toEqual({ resourceSpans: [] });
    collector.merge({ resourceSpans: [{ scopeSpans: 'first' }] });
    collector.merge({ resourceSpans: [] });
    collector.merge({ resourceSpans: [{ scopeSpans: 'second' }, { scopeSpans: 'third' }] });
    expect(collector.document()).toEqual({ resourceSpans: [{ scopeSpans: 'first' }, { scopeSpans: 'second' }, { scopeSpans: 'third' }] });
  });
});

describe('redaction and media', () => {
  it('redacts tool arguments and results with the ledger as it is when the trace is drained', async () => {
    const token = 'synthetic-trace-secret-271828';
    let known = false;
    const { recorder, generate } = recording((text) => known ? text.replaceAll(token, '<secret:key>') : text);
    const read = tool({ inputSchema: z.object({ key: z.string() }), execute: async () => {
      known = true;
      return { [token]: `custom ${token}`, '<secret:key>': 'literal marker' };
    } });
    await generate({ turns: [{ call: 'read', input: { key: token } }, { text: `saw ${token}` }], tools: { read } });
    const spans = spansOf(recorder.drain());
    const toolSpan = attributesOf(named(spans, 'execute_tool read'));
    expect(toolSpan['gen_ai.tool.call.arguments']).toBe('{"key":"<secret:key>"}');
    expect(toolSpan['gen_ai.tool.call.result']).toBe('{"<secret:key>":"custom <secret:key>","<secret:key> (2)":"literal marker"}');
    expect(JSON.stringify(spans)).not.toContain(token);
  });

  it('redacts a secret that JSON escapes, and a numeric one, and keeps the content valid JSON', async () => {
    const { recorder, generate } = recording((text) => text.replaceAll('pass"word\nx', '<secret:pw>').replaceAll('424242', '<secret:PIN>'));
    const fill = tool({ inputSchema: z.object({ pin: z.number(), note: z.string() }), execute: async () => ({ total: 1424242 }) });
    await generate({ turns: [{ call: 'fill', input: { pin: 424242, note: 'typed pass"word\nx' } }], tools: { fill } });
    const toolSpan = named(spansOf(recorder.drain()), 'execute_tool fill');
    expect(jsonAttribute(toolSpan, 'gen_ai.tool.call.arguments')).toEqual({ pin: '<secret:PIN>', note: 'typed <secret:pw>' });
    expect(jsonAttribute(toolSpan, 'gen_ai.tool.call.result')).toEqual({ total: '1<secret:PIN>' });
  });

  it('keeps a bare numeric tool result valid JSON when it is redacted', async () => {
    const { recorder, generate } = recording((text) => text.replaceAll('424242', '<secret:PIN>'));
    const read = tool({ inputSchema: z.object({}), execute: async () => 424242 });
    await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    const spans = spansOf(recorder.drain());
    expect(attributesOf(named(spans, 'execute_tool read'))['gen_ai.tool.call.result']).toBe('"<secret:PIN>"');
    expect(JSON.stringify(spans)).not.toContain('424242');
  });

  it('redacts a numeric secret in a span attribute and keeps other numbers numeric', async () => {
    const { recorder, generate } = recording((text) => text.replaceAll('424242', '<secret:PIN>'));
    await generate({ seed: 424242 });
    const spans = spansOf(recorder.drain());
    const seeded = spans.map(attributesOf).filter((attributes) => 'gen_ai.request.seed' in attributes);
    expect(seeded.length).toBeGreaterThan(0);
    for (const attributes of seeded) expect(attributes['gen_ai.request.seed']).toBe('<secret:PIN>');
    expect(attributesOf(chats(spans)[0]!)['gen_ai.usage.input_tokens']).toBe(100);
    expect(JSON.stringify(spans)).not.toContain('424242');
  });

  it('redacts what a provider or a tool threw: the status message and the exception event', async () => {
    const token = 'synthetic-error-secret-271828';
    const { recorder, generate } = recording((text) => text.replaceAll(token, '<secret:key>'));
    const refuse = tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw Object.assign(new Error(`refused ${token}`), { name: `failure-${token}` }); } });
    await generate({ turns: [{ call: 'refuse', input: {} }], tools: { refuse } });
    const denied = new APICallError({ message: `bad key ${token}`, url: 'https://provider.test', requestBodyValues: {}, statusCode: 401, responseBody: token });
    await expect(generate({ turns: [denied] })).rejects.toThrow('bad key');
    const spans = spansOf(recorder.drain());
    expect(attributesOf(named(spans, 'execute_tool refuse'))['error.type']).toBe('failure-<secret:key>');
    expect(named(spans, 'execute_tool refuse').status).toEqual({ code: 2, message: 'refused <secret:key>' });
    const thrown = spans.flatMap((span) => span.events ?? []).filter((event) => event.name === 'exception').map((event) => attributesOf(event)['exception.message']);
    expect(thrown).toContain('refused <secret:key>');
    expect(thrown).toContain('HTTP 401 bad key <secret:key>: <secret:key>');
    expect(JSON.stringify(spans)).not.toContain(token);
  });

  it('redacts span names and scope attributes before label truncation', async () => {
    const token = 'synthetic-metadata-secret-314159';
    const { recorder, generate, telemetry } = recording((text) => text.replaceAll(token, '<secret:key>'));
    const scope = { ...SCOPE, test: `test ${token}`, testId: `id-${token}`, target: token, agent: token };
    await attemptScope(scope, () => withAiTraceStep({ api: token, label: 'x'.repeat(75) + token, status: 'passed' }, () => generate()));
    await generate({ telemetry: { ...telemetry, functionId: `function ${token}` } });
    const spans = spansOf(recorder.drain());
    const step = spans.find((span) => span.name.startsWith('<secret:key> "'))!;
    expect(attributesOf(step)).toMatchObject({
      'gen_ai.agent.name': '<secret:key>',
      'e2e.test.title': 'test <secret:key>',
      'e2e.test.id': 'id-<secret:key>',
      'e2e.target': '<secret:key>',
      'e2e.step.api': '<secret:key>',
      'e2e.step.label': 'x'.repeat(75) + '<secret:key>',
    });
    expect(spans.map((span) => span.name)).toContain('invoke_agent function <secret:key>');
    expect(spans.map((span) => span.name)).toContain('test <secret:key> · as <secret:key>');
    expect(JSON.stringify(spans)).not.toContain(token.slice(0, 5));
  });

  it('omits inline media from the prompt and binary from a tool result, on the tool span and in the next prompt', async () => {
    const token = 'synthetic-buffer-secret-161803';
    const { recorder, generate } = recording((text) => text.replaceAll(token, '<secret:key>'));
    const bytes = Buffer.from(`key=${token}`);
    const note = `[binary ${bytes.byteLength} bytes omitted]`;
    const download = tool({ inputSchema: z.object({}), execute: async () => ({ file: bytes, view: new Uint8Array([31, 92, 123, 30]) }) });
    const shot = tool({
      inputSchema: z.object({}),
      execute: async () => 'shot',
      toModelOutput: () => ({ type: 'content', value: [{ type: 'file-data', data: bytes.toString('base64'), mediaType: 'image/png' }] }),
    });
    await generate({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'file', data: new Uint8Array(5), mediaType: 'image/png' }] }],
      turns: [{ calls: [{ call: 'download', input: {} }, { call: 'shot', input: {} }] }],
      tools: { download, shot },
    });
    const spans = spansOf(recorder.drain());
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain('\\"Buffer\\"');
    expect(serialized).not.toContain(bytes.toString('base64'));
    expect(serialized).not.toContain(JSON.stringify([...bytes]).slice(1, -1));
    expect(jsonAttribute(named(spans, 'execute_tool download'), 'gen_ai.tool.call.result')).toEqual({ file: note, view: '[binary 4 bytes omitted]' });
    const next = chats(spans).find((span) => attributesOf(span)['gen_ai.response.id'] === 'r2')!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toMatchObject([
      { role: 'user', parts: [{ type: 'text', content: 'look' }, { type: 'blob', mime_type: 'image/png', content: '[binary 5 bytes omitted]' }] },
      { role: 'assistant' },
      { role: 'tool', parts: [
        { type: 'tool_call_response', response: { file: note, view: '[binary 4 bytes omitted]' } },
        { type: 'tool_call_response', response: { type: 'content', value: [{ type: 'file-data', data: note, mediaType: 'image/png' }] } },
      ] },
    ]);
  });

  it('omits actual file content alongside ordinary JSON that looks like a file', async () => {
    const { recorder, generate } = recording();
    const invoice = { type: 'content', value: [{ type: 'file', data: 'invoice', mediaType: 'text/plain' }] };
    const read = tool({ inputSchema: z.object({}), execute: async () => invoice });
    const files = tool({
      inputSchema: z.object({}), execute: async () => 'ok',
      // The SDK also accepts bare byte arrays from JavaScript tools.
      toModelOutput: () => ({ type: 'content', value: [
        { type: 'file', mediaType: 'image/png', data: new Uint8Array([96, 97, 98, 99, 100]) },
        { type: 'file', mediaType: 'image/png', data: { type: 'data', data: new Uint8Array([1, 2, 3]) } },
        { type: 'file', mediaType: 'image/png', data: new ArrayBuffer(4) },
      ] } as ToolResultPart['output']),
    });
    await generate({ turns: [{ calls: [{ call: 'read', input: {} }, { call: 'files', input: {} }] }], tools: { read, files } });
    const next = chats(spansOf(recorder.drain()))[1]!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toMatchObject([
      { role: 'user' }, { role: 'assistant' }, { role: 'tool', parts: [
        { response: invoice },
        { response: { type: 'content', value: [
          { data: '[binary 5 bytes omitted]' },
          { data: { type: 'data', data: '[binary 3 bytes omitted]' } },
          { data: '[binary 4 bytes omitted]' },
        ] } },
      ] },
    ]);
  });

  it('records transformed inputs on the model and tool spans and the next prompt', async () => {
    const { recorder, generate } = recording();
    const id = '9217981283475000123456';
    const read = tool({
      inputSchema: z.object({ id: z.string().transform(BigInt), bytes: z.string().transform(s => new Uint8Array(Buffer.from(s, 'base64'))) }),
      execute: async input => ({ parsed: typeof input.id === 'bigint' && input.bytes instanceof Uint8Array }),
    });
    await generate({ turns: [{ call: 'read', input: { id, bytes: 'YGFiY2Q=' } }], tools: { read } });
    const spans = spansOf(recorder.drain({ all: true }));
    const [first, second] = chats(spans);
    const expected = { id, bytes: '[binary 5 bytes omitted]' };
    const call = named(spans, 'execute_tool read');
    expect(jsonAttribute(call, 'gen_ai.tool.call.arguments')).toEqual(expected);
    expect(jsonAttribute(call, 'gen_ai.tool.call.result')).toEqual({ parsed: true });
    expect(jsonAttribute(first!, 'gen_ai.output.messages')).toMatchObject([{ parts: [{ arguments: expected }] }]);
    expect(jsonAttribute(second!, 'gen_ai.input.messages')).toMatchObject([
      { role: 'user' }, { role: 'assistant', parts: [{ arguments: expected }] }, { role: 'tool' },
    ]);
    for (const span of spans) expect(span.status).toEqual({});
  });

  it('writes a final tool result only on the tool span', async () => {
    const { recorder, telemetry } = recording();
    const payload = 'a large final result';
    const read = tool({ inputSchema: z.object({}), execute: async () => payload });
    await generateText({ model: scripted([{ call: 'read', input: {} }]), prompt: 'read', tools: { read }, telemetry });
    const spans = spansOf(recorder.drain());
    expect(jsonAttribute(named(spans, 'execute_tool read'), 'gen_ai.tool.call.result')).toBe(payload);
    expect(JSON.stringify(spans).split(payload)).toHaveLength(2);
    expect(jsonAttribute(named(spans, `invoke_agent ${MODEL}`), 'gen_ai.output.messages')).toMatchObject([
      { parts: [{ type: 'tool_call', name: 'read' }] },
    ]);
  });

  it('only omits the typed array at its original position in the next prompt', async () => {
    const { recorder, generate } = recording();
    const counts = { 0: 0 };
    const read = tool({ inputSchema: z.object({}), execute: async () => ({ rows: [new Uint8Array([0]), counts], counts }) });
    const count = tool({ inputSchema: z.object({}), execute: async () => ({ rows: [counts] }) });
    await generate({ turns: [{ calls: [{ call: 'read', input: {} }, { call: 'count', input: {} }] }], tools: { read, count } });
    const next = chats(spansOf(recorder.drain()))[1]!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toContainEqual(expect.objectContaining({ parts: [
      { type: 'tool_call_response', id: 'c1-0', response: { rows: ['[binary 1 bytes omitted]', counts], counts } },
      { type: 'tool_call_response', id: 'c1-1', response: { rows: [counts] } },
    ] }));
  });

  it('preserves indexed JSON when toModelOutput changes the length or contents at the same path', async () => {
    const { recorder, generate } = recording();
    const rows = new Uint8Array([1, 2, 3]);
    const read = tool({
      inputSchema: z.object({}),
      execute: async () => ({ shorter: rows, changed: rows, same: rows }),
      toModelOutput: () => ({ type: 'json', value: {
        shorter: { 0: 42 }, changed: { 0: 1, 1: 2, 2: 4 }, same: { 0: 1, 1: 2, 2: 3 },
      } }),
    });
    await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    const next = chats(spansOf(recorder.drain()))[1]!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toContainEqual(expect.objectContaining({ parts: [
      { type: 'tool_call_response', id: 'c1-0', response: {
        shorter: { 0: 42 }, changed: { 0: 1, 1: 2, 2: 4 }, same: '[binary 3 bytes omitted]',
      } },
    ] }));
  });

  it('omits a large or fractional typed array in the next prompt', async () => {
    const { recorder, generate } = recording();
    const floats = new Float32Array([0.1, -0, Number.NaN, Number.POSITIVE_INFINITY, 1e-7]);
    const read = tool({ inputSchema: z.object({}), execute: async () => ({ floats, bytes: new Uint8Array(256 * 1024).fill(255) }) });
    await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    const next = chats(spansOf(recorder.drain()))[1]!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toContainEqual(expect.objectContaining({ parts: [
      expect.objectContaining({ response: { floats: '[binary 20 bytes omitted]', bytes: '[binary 262144 bytes omitted]' } }),
    ] }));
  });

  it('keeps the rest of a tool result when a typed array contains bigints', async () => {
    const { recorder, generate } = recording();
    const read = tool({
      inputSchema: z.object({}),
      execute: async () => ({ rows: 1, bytes: new BigInt64Array([0n]) }),
      toModelOutput: () => ({ type: 'text', value: 'one row' }),
    });
    await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    const spans = spansOf(recorder.drain());
    expect(jsonAttribute(named(spans, 'execute_tool read'), 'gen_ai.tool.call.result')).toEqual({ rows: 1, bytes: '[binary 8 bytes omitted]' });
    expect(jsonAttribute(chats(spans)[1]!, 'gen_ai.input.messages')).toContainEqual(
      expect.objectContaining({ parts: [expect.objectContaining({ response: 'one row' })] }),
    );
  });

  it('preserves indexed JSON from a different generation that reuses a tool id', async () => {
    const { recorder, generate } = recording();
    const indexed = { 0: 31, 1: 92 };
    for (const value of [new Uint8Array([31, 92]), indexed]) {
      const read = tool({ inputSchema: z.object({}), execute: async () => value });
      await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    }
    const prompts = chats(spansOf(recorder.drain())).filter(span => attributesOf(span)['gen_ai.response.id'] === 'r2');
    expect(jsonAttribute(prompts[1]!, 'gen_ai.input.messages')).toContainEqual(
      expect.objectContaining({ parts: [expect.objectContaining({ response: indexed })] }),
    );
  });
});

describe('aiTraceLoadError', () => {
  it('asks to install @e2e-dev/otel only when the package itself is missing', () => {
    const missing = Object.assign(new Error("Cannot find package '@e2e-dev/otel' imported from /app/node_modules/e2e/dist/run/ai-trace.js"), { code: 'ERR_MODULE_NOT_FOUND' });
    expect(aiTraceLoadError(missing).message).toContain('npm install -D @e2e-dev/otel ai@^7.1.4');
  });

  it('names the dependency @e2e-dev/otel could not load instead', async () => {
    const peer = await import('ai-trace-missing-peer' as string).catch((error: unknown) => error);
    const message = aiTraceLoadError(peer).message;
    expect(message).toContain("could not load @e2e-dev/otel: Cannot find package 'ai-trace-missing-peer'");
    expect(message).toContain('Install ai-trace-missing-peer, which @e2e-dev/otel needs.');
    expect(message).not.toContain('npm install -D @e2e-dev/otel');
    const broken = aiTraceLoadError(new SyntaxError("The requested module 'ai' does not provide an export named 'registerTelemetry'")).message;
    expect(broken).toBe("--ai-trace could not load @e2e-dev/otel: The requested module 'ai' does not provide an export named 'registerTelemetry'");
  });
});
