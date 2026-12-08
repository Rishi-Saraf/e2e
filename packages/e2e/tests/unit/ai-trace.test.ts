import { APICallError } from '@ai-sdk/provider';
import { generateText, stepCountIs, streamText, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AiTraceCollector,
  AiTraceRecorder,
  loadAiTraceSdk,
  registerAiTraceRecorder,
  withAiTraceScope,
  withAiTraceStep,
} from '@e2e-dev/core/lib/internal/ai-trace';
import { redactedContent, stringify } from '@e2e-dev/core/lib/internal/ai-trace-content';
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
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
        warnings: [],
        response: { id: `r${index}`, modelId, timestamp: new Date(0) },
        providerMetadata: { gateway: { cost: '0.0001' } },
      };
    },
  });
}

type GenerateOptions = Pick<Parameters<typeof generateText>[0], 'tools' | 'telemetry' | 'messages'> & { turns?: Turn[] };

/** A recorder and what makes a generation report to it. */
async function recording(redact?: (text: string) => string) {
  const recorder = new AiTraceRecorder(redact);
  const telemetry = { integrations: [recorder.telemetry(await loadAiTraceSdk())] };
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

const tap = tool({ description: 'Tap or click one node.', inputSchema: z.object({ target: z.string() }), execute: async ({ target }) => `Tapped #${target}.` });

const chats = (spans: OtlpSpan[]) => spans.filter((span) => span.name.startsWith('chat '));
const named = (spans: OtlpSpan[], name: string) => spans.find((span) => span.name === name)!;
const parentOf = (spans: OtlpSpan[], span: OtlpSpan) => spans.find((candidate) => candidate.spanId === span.parentSpanId)!;

describe('AiTraceRecorder', () => {
  it('records one trace per attempt: the attempt, the step under it, and the SDK\'s spans of the generation under that', async () => {
    const { recorder, generate } = await recording();
    await withAiTraceScope(SCOPE, () => withAiTraceStep('agent.act', 'add a todo', () => generate()));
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

  it('writes the prompt as sent and the response: instructions, messages, tool schemas, usage, provider metadata', async () => {
    const { recorder, generate } = await recording();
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

  it('records a tool the SDK ran as an execute_tool span with its arguments and result, and a failed one with its error', async () => {
    const { recorder, generate } = await recording();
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
    const { recorder, generate } = await recording();
    const fail = new APICallError({ message: 'Unsupported service_tier', url: 'https://provider.test', requestBodyValues: {}, statusCode: 400, responseBody: '{}' });
    await expect(generate({ turns: [fail] })).rejects.toThrow('Unsupported service_tier');
    const spans = spansOf(recorder.drain());
    for (const name of [`chat ${MODEL}`, 'step 1', `invoke_agent ${MODEL}`]) {
      expect(named(spans, name).status).toEqual({ code: 2, message: 'Unsupported service_tier' });
    }
    expect(attributesOf(named(spans, `chat ${MODEL}`))['error.type']).toBe('400');
    expect(attributesOf(named(spans, `chat ${MODEL}`))).not.toHaveProperty('gen_ai.output.messages');
  });

  it('fails the model call and the generation when the model finishes with an error, keeping the output and usage', async () => {
    const { recorder, generate } = await recording();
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

  it('names a step after its API and label; outside a scope a generation is its own trace under the SDK function id', async () => {
    const { recorder, generate, telemetry } = await recording();
    await generate({ telemetry: { ...telemetry, functionId: 'my-agent' } });
    await withAiTraceScope({ ...SCOPE, agent: 'admin', attempt: 1 }, () =>
      withAiTraceStep('agent.assert', 'a'.repeat(200), () => generate()),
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
    const { recorder, generate } = await recording();
    await withAiTraceScope(SCOPE, async () => {
      // A polling judgment: two generations in one step, and two more at once.
      await withAiTraceStep('agent.waitFor', 'users appear', async () => {
        await generate();
        await Promise.all([generate(), generate()]);
      });
      await withAiTraceStep('agent.assert', 'saved', () => generate());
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
    const { recorder, telemetry } = await recording();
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
    const { recorder, generate } = await recording();
    const release = gate();
    const running = withAiTraceScope(SCOPE, () => withAiTraceStep('agent.act', 'cut', () => generate({ turns: [release.promise] })));
    await new Promise((resolve) => setImmediate(resolve));
    expect(spansOf(recorder.drain())).toEqual([]);
    const spans = spansOf(recorder.drain({ all: true }));
    expect(spans.map((span) => [span.name, attributesOf(span)['error.type']]).toSorted()).toEqual([
      ['agent.act "cut"', 'aborted'],
      [`chat ${MODEL}`, 'aborted'],
      [`invoke_agent ${MODEL}`, 'aborted'],
      ['step 1', 'aborted'],
      ['todos › adds one', 'aborted'],
    ]);
    expect(named(spans, `chat ${MODEL}`).status.message).toMatch(/run ended/);
    release.open();
    await running;
    expect(spansOf(recorder.drain({ all: true }))).toEqual([]);
  });

  it('writes a step span once the step is over, however many drains it spans', async () => {
    const { recorder, generate } = await recording();
    const release = gate();
    const running = withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'slow', async () => {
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
    const { recorder, generate } = await recording();
    const release = gate();
    let late: Promise<unknown> | undefined;
    await withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'abandoned', async () => {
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

  it('marks an attempt failed when its work resolves with a failed verdict', async () => {
    const { recorder, generate } = await recording();
    const verdict = (failed: boolean) => failed ? { type: 'ASSERTION_FAILED', message: 'expected 1\n+ diff' } : undefined;
    await withAiTraceScope(SCOPE, async () => { await generate(); return true; }, verdict);
    await withAiTraceScope(SCOPE, async () => { await generate(); return false; }, verdict);
    const roots = spansOf(recorder.drain()).filter((span) => span.parentSpanId === undefined);
    expect(roots.map((span) => span.status)).toEqual([{ code: 2, message: 'expected 1' }, {}]);
    expect(roots[0]!.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'ASSERTION_FAILED' } });
  });

  it('redacts a secret that spans lines before it keeps the first line of a failure', async () => {
    const { recorder, generate } = await recording((text) => text.replaceAll('line one\nline two', '[secret]'));
    await expect(withAiTraceScope(SCOPE, async () => {
      await generate();
      throw new Error('bad key line one\nline two');
    })).rejects.toThrow('bad key');
    expect(spansOf(recorder.drain()).find((span) => span.parentSpanId === undefined)!.status.message).toBe('bad key [secret]');
  });

  it('marks the step and the attempt failed with the first line of what they threw', async () => {
    const { recorder, generate } = await recording();
    await expect(withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'fails', async () => {
        await generate();
        throw new RangeError('no such node\n- expected\n+ received');
      }),
    )).rejects.toThrow('no such node');
    const spans = spansOf(recorder.drain());
    for (const name of ['agent.act "fails"', 'todos › adds one']) {
      expect(named(spans, name).status).toEqual({ code: 2, message: 'no such node' });
      expect(attributesOf(named(spans, name))['error.type']).toBe('RangeError');
    }
  });

  it('attributes a nested generation to the tool that made it, even when tools overlap', async () => {
    const { recorder, generate, telemetry } = await recording();
    const innerBDone = gate();
    const nested = (id: string) => generate({ telemetry: { ...telemetry, functionId: id } });
    // Tool A starts first but its nested generation lands after tool B's.
    const toolA = tool({ inputSchema: z.object({}), execute: async () => { await innerBDone.promise; await nested('innerA'); return 1; } });
    const toolB = tool({ inputSchema: z.object({}), execute: async () => { await nested('innerB'); innerBDone.open(); return 1; } });
    await withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'delegate', () =>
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
    const { recorder, generate } = await recording();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const loop = tool({ inputSchema: z.object({}), execute: async () => circular, toModelOutput: () => ({ type: 'text', value: 'ok' }) });
    await generate({ turns: [{ call: 'loop', input: {} }], tools: { loop } });
    expect(attributesOf(named(spansOf(recorder.drain()), 'execute_tool loop'))['gen_ai.tool.call.result']).toBe('"[not serializable]"');
  });

  it('records nothing once disposed', async () => {
    const { recorder, generate } = await recording();
    recorder.dispose();
    await generate();
    expect(recorder.drain({ all: true })).toEqual({ resourceSpans: [] });
  });

  it('registers through the SDK loader, tolerates a missing SDK, and refuses a missing integration', async () => {
    const recorder = new AiTraceRecorder();
    const registered: unknown[] = [];
    const sdk = async () => ({ registerTelemetry: (...integrations: unknown[]) => { registered.push(...integrations); } });
    await registerAiTraceRecorder(recorder, sdk);
    expect(registered).toEqual([recorder.telemetry(await loadAiTraceSdk())]);
    const missing = () => Promise.reject(new Error('no integration'));
    await expect(registerAiTraceRecorder(new AiTraceRecorder(), () => Promise.reject(new Error('no ai')), missing)).resolves.toBeUndefined();
    await expect(registerAiTraceRecorder(new AiTraceRecorder(), sdk, missing)).rejects.toThrow('no integration');
  });
});

describe('AiTraceCollector', () => {
  it('merges snapshots into one OTLP document, in arrival order', () => {
    const collector = new AiTraceCollector();
    expect(collector.document()).toEqual({ resourceSpans: [] });
    collector.merge({ resourceSpans: [{ scopeSpans: 'first' }] });
    collector.merge({ resourceSpans: [] });
    collector.merge({ resourceSpans: [{ scopeSpans: 'second' }, { scopeSpans: 'third' }] });
    expect(collector.document()).toEqual({ resourceSpans: [{ scopeSpans: 'first' }, { scopeSpans: 'second' }, { scopeSpans: 'third' }] });
  });
});

describe('stringify', () => {
  it('replaces binary payloads with a size note', () => {
    const text = stringify({ data: new Uint8Array(3), nested: [new ArrayBuffer(8)], n: 1n });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 8 bytes omitted]'],
      n: '1',
    });
  });

  it('replaces a Node Buffer with the same note, though its toJSON runs before the replacer', () => {
    const text = stringify({ data: Buffer.from('abc'), nested: [Buffer.alloc(5)], view: new DataView(new ArrayBuffer(4)) });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 5 bytes omitted]'],
      view: '[binary 4 bytes omitted]',
    });
    expect(stringify(Buffer.from('abc'))).toBe('"[binary 3 bytes omitted]"');
  });

  it('replaces binary that another object\'s toJSON returns', () => {
    const text = stringify({
      view: { toJSON: () => new Uint8Array([65, 66]) },
      buffer: { toJSON: () => Buffer.from('sk-1') },
    });
    expect(JSON.parse(text)).toEqual({ view: '[binary 2 bytes omitted]', buffer: '[binary 4 bytes omitted]' });
  });
});

describe('redaction and media', () => {
  it('redacts tool arguments and results with the ledger as it is when the trace is drained', async () => {
    const token = 'synthetic-trace-secret-271828';
    let known = false;
    const { recorder, generate } = await recording((text) => known ? text.replaceAll(token, '<secret:key>') : text);
    const read = tool({ inputSchema: z.object({ key: z.string() }), execute: async () => { known = true; return { [token]: `custom ${token}` }; } });
    await generate({ turns: [{ call: 'read', input: { key: token } }, { text: `saw ${token}` }], tools: { read } });
    const spans = spansOf(recorder.drain());
    const toolSpan = attributesOf(named(spans, 'execute_tool read'));
    expect(toolSpan['gen_ai.tool.call.arguments']).toBe('{"key":"<secret:key>"}');
    expect(toolSpan['gen_ai.tool.call.result']).toBe('{"<secret:key>":"custom <secret:key>"}');
    expect(JSON.stringify(spans)).not.toContain(token);
  });

  it('redacts a secret that JSON escapes, and a numeric one, and keeps the content valid JSON', async () => {
    const { recorder, generate } = await recording((text) => text.replaceAll('pass"word\nx', '<secret:pw>').replaceAll('424242', '<secret:PIN>'));
    const fill = tool({ inputSchema: z.object({ pin: z.number(), note: z.string() }), execute: async () => ({ total: 1424242 }) });
    await generate({ turns: [{ call: 'fill', input: { pin: 424242, note: 'typed pass"word\nx' } }], tools: { fill } });
    const toolSpan = named(spansOf(recorder.drain()), 'execute_tool fill');
    expect(jsonAttribute(toolSpan, 'gen_ai.tool.call.arguments')).toEqual({ pin: '<secret:PIN>', note: 'typed <secret:pw>' });
    expect(jsonAttribute(toolSpan, 'gen_ai.tool.call.result')).toEqual({ total: '1<secret:PIN>' });
  });

  it('keeps a bare numeric tool result valid JSON when it is redacted', async () => {
    const { recorder, generate } = await recording((text) => text.replaceAll('424242', '<secret:PIN>'));
    const read = tool({ inputSchema: z.object({}), execute: async () => 424242 });
    await generate({ turns: [{ call: 'read', input: {} }], tools: { read } });
    const spans = spansOf(recorder.drain());
    expect(attributesOf(named(spans, 'execute_tool read'))['gen_ai.tool.call.result']).toBe('"<secret:PIN>"');
    expect(JSON.stringify(spans)).not.toContain('424242');
  });

  it('redacts what a provider or a tool threw: the status message and the exception event', async () => {
    const token = 'synthetic-error-secret-271828';
    const { recorder, generate } = await recording((text) => text.replaceAll(token, '<secret:key>'));
    const refuse = tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw new Error(`refused ${token}`); } });
    await generate({ turns: [{ call: 'refuse', input: {} }], tools: { refuse } });
    const denied = new APICallError({ message: `bad key ${token}`, url: 'https://provider.test', requestBodyValues: {}, statusCode: 401, responseBody: token });
    await expect(generate({ turns: [denied] })).rejects.toThrow('bad key');
    const spans = spansOf(recorder.drain());
    expect(named(spans, 'execute_tool refuse').status).toEqual({ code: 2, message: 'refused <secret:key>' });
    const thrown = spans.flatMap((span) => span.events ?? []).filter((event) => event.name === 'exception').map((event) => attributesOf(event)['exception.message']);
    expect(thrown).toContain('refused <secret:key>');
    expect(thrown).toContain('bad key <secret:key>');
    expect(JSON.stringify(spans)).not.toContain(token);
  });

  it('redacts span names and scope attributes before label truncation', async () => {
    const token = 'synthetic-metadata-secret-314159';
    const { recorder, generate, telemetry } = await recording((text) => text.replaceAll(token, '<secret:key>'));
    const scope = { ...SCOPE, test: `test ${token}`, testId: `id-${token}`, target: token, agent: token };
    await withAiTraceScope(scope, () => withAiTraceStep(token, 'x'.repeat(75) + token, () => generate()));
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
    const { recorder, generate } = await recording((text) => text.replaceAll(token, '<secret:key>'));
    const bytes = Buffer.from(`key=${token}`);
    const note = `[binary ${bytes.byteLength} bytes omitted]`;
    const download = tool({ inputSchema: z.object({}), execute: async () => ({ file: bytes, view: new Uint8Array(4) }) });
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
    const trace = JSON.stringify(spans);
    expect(trace).not.toContain('\\"Buffer\\"');
    expect(trace).not.toContain(bytes.toString('base64'));
    expect(trace).not.toContain(JSON.stringify([...bytes]).slice(1, -1));
    expect(jsonAttribute(named(spans, 'execute_tool download'), 'gen_ai.tool.call.result')).toEqual({ file: note, view: '[binary 4 bytes omitted]' });
    const next = chats(spans).find((span) => attributesOf(span)['gen_ai.response.id'] === 'r2')!;
    expect(jsonAttribute(next, 'gen_ai.input.messages')).toMatchObject([
      { role: 'user', parts: [{ type: 'text', content: 'look' }, { type: 'blob', mime_type: 'image/png', content: '[binary 5 bytes omitted]' }] },
      { role: 'assistant' },
      { role: 'tool', parts: [
        { type: 'tool_call_response', response: { file: note } },
        { type: 'tool_call_response', response: { type: 'content', value: [{ type: 'file-data', data: note, mediaType: 'image/png' }] } },
      ] },
    ]);
  });

  it('leaves plain text and JSON of other attributes as they are, but for redaction', () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '<secret>');
    expect(redactedContent('gen_ai.request.model', 'gpt hunter2', redact)).toBeUndefined();
    expect(redactedContent('gen_ai.tool.call.result', '{"type":"blob","content":"aGVsbG8=","pw":"hunter2"}', redact))
      .toBe('{"type":"blob","content":"aGVsbG8=","pw":"<secret>"}');
    expect(redactedContent('toString', '{broken', redact)).toBeUndefined();
    expect(redactedContent('ai.decision.state', JSON.stringify([
      { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
      { type: 'file', data: 'notes hunter2', mediaType: 'text/plain' },
    ]), redact)).toBe(JSON.stringify([
      { type: 'file', data: '[binary 5 bytes omitted]', mediaType: 'image/png' },
      { type: 'file', data: 'notes <secret>', mediaType: 'text/plain' },
    ]));
  });
});

it('keeps an object that only looks like a serialized Buffer', () => {
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: ['a'] } }))).toEqual({ v: { type: 'Buffer', data: ['a'] } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: [1], extra: true } }))).toEqual({ v: { type: 'Buffer', data: [1], extra: true } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: Object.assign([65], { length: 3 }) } }))).toEqual({ v: { type: 'Buffer', data: [65, null, null] } });
  class Upload {
    constructor(readonly filename: string, readonly data: number[]) {}
    get type(): string { return 'Buffer'; }
  }
  expect(JSON.parse(stringify({ v: new Upload('report.csv', [97, 98, 99]) }))).toEqual({ v: { filename: 'report.csv', data: [97, 98, 99] } });
  class Shaped {
    readonly type = 'Buffer';
    readonly data = [1, 2];
  }
  expect(JSON.parse(stringify({ v: new Shaped() }))).toEqual({ v: { type: 'Buffer', data: [1, 2] } });
  const hidden = Object.defineProperty({ note: 'keep me', data: [1, 2] }, 'type', { value: 'Buffer', enumerable: false });
  expect(JSON.parse(stringify({ v: hidden }))).toEqual({ v: { note: 'keep me', data: [1, 2] } });
});

it('reads each value once, as JSON.stringify does without a replacer', () => {
  let reads = 0;
  const list: number[] = [];
  Object.defineProperty(list, 0, { enumerable: true, get: () => { reads += 1; if (reads > 1) throw new Error('read twice'); return 1; } });
  list.length = 1;
  expect(stringify(list)).toBe('[1]');
  let dataReads = 0;
  const record = { type: 'text', get data() { dataReads += 1; if (dataReads > 1) throw new Error('read twice'); return 'x'; } };
  expect(JSON.parse(stringify({ record }))).toEqual({ record: { type: 'text', data: 'x' } });
  let byteReads = 0;
  const bytes: number[] = [];
  Object.defineProperty(bytes, 0, { enumerable: true, get: () => { byteReads += 1; if (byteReads > 1) throw new Error('read twice'); return 65; } });
  expect(JSON.parse(stringify({ type: 'Buffer', data: bytes }))).toEqual({ type: 'Buffer', data: [65] });
});
