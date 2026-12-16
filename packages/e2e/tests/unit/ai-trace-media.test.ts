import { experimental_decide, generateObject, generateText, tool, type ModelMessage, type ToolResultPart } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiTraceOptions } from '../../src/run/ai-trace.ts';
import { AiTraceRecorder } from '@e2e-dev/otel';
import { jsonAttribute, spansOf } from '../helpers/otlp.ts';

type Content = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>['content'];

/** Records one model call over `messages` that answers with `content`, and the tool call in it if any. */
async function record(messages: ModelMessage[], content: Content = [{ type: 'text', text: 'ok' }], rawOutput: unknown = undefined) {
  const recorder = new AiTraceRecorder(aiTraceOptions);
  const model = new MockLanguageModelV4({
    provider: 'test',
    modelId: 'media',
    // A URL the model takes as it is stays a URL in the prompt.
    supportedUrls: { '*/*': [/^https:/] },
    doGenerate: async () => ({
      content,
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    }),
  });
  await generateText({
    model,
    messages,
    tools: { inspect: tool({ inputSchema: z.unknown(), execute: async () => rawOutput }) },
    telemetry: { integrations: [recorder.telemetry] },
  });
  const spans = spansOf(recorder.drain());
  const chat = spans.find((span) => span.name === 'chat media')!;
  return {
    chat,
    tool: spans.find((span) => span.name === 'execute_tool inspect'),
    input: jsonAttribute(chat, 'gen_ai.input.messages'),
    output: jsonAttribute(chat, 'gen_ai.output.messages'),
  };
}

describe('AI trace inline media', () => {
  it('distinguishes decision file bytes from text even with the same MIME type', async () => {
    const recorder = new AiTraceRecorder({ ...aiTraceOptions, redact: text => text.replaceAll('test-secret', '[secret]') });
    const bytes = new TextEncoder().encode('test-secret');
    const encoded = Buffer.from(bytes).toString('base64');
    await experimental_decide({
      model: {
        specificationVersion: 'v4', provider: 'test', modelId: 'judge', supportedQuestionTypes: ['boolean'],
        doDecide: async () => ({ answers: { ok: { type: 'boolean', probability: 1 } }, warnings: [] }),
      },
      state: [
        { type: 'file', mediaType: 'text/plain', data: bytes },
        { type: 'file', mediaType: 'text/plain', data: { type: 'data', data: encoded } },
        { type: 'file', mediaType: 'text/plain', data: { type: 'text', text: 'notes test-secret' } },
      ],
      questions: { ok: { type: 'boolean', instructions: 'Is it OK?' } },
      telemetry: { integrations: [recorder.telemetry] },
    });
    const spans = spansOf(recorder.drain());
    expect(spans).toHaveLength(2);
    expect(JSON.stringify(spans)).not.toContain(encoded);
    for (const span of spans) {
      expect(jsonAttribute(span, 'ai.decision.state')).toMatchObject([
        { data: '[binary 11 bytes omitted]' }, { data: '[binary 11 bytes omitted]' }, { type: 'text', text: 'notes [secret]' },
      ]);
    }
  });

  it('omits percent-encoded file bytes even when the SDK rejects the decision input', async () => {
    const recorder = new AiTraceRecorder(aiTraceOptions);
    await expect(experimental_decide({
      model: {
        specificationVersion: 'v4', provider: 'test', modelId: 'judge', supportedQuestionTypes: ['boolean'],
        doDecide: async () => ({ answers: { ok: { type: 'boolean', probability: 1 } }, warnings: [] }),
      },
      state: [{ type: 'file', mediaType: 'image/png', data: new URL('data:image/png,%89PNG') }],
      questions: { ok: { type: 'boolean', instructions: 'Is it OK?' } },
      telemetry: { integrations: [recorder.telemetry] },
    })).rejects.toThrow();
    const spans = spansOf(recorder.drain({ all: true }));
    expect(jsonAttribute(spans[0]!, 'ai.decision.state')).toMatchObject([{ data: '[binary 4 bytes omitted]' }]);
    expect(JSON.stringify(spans)).not.toContain('%89PNG');
  });

  it('omits a file the model generated', async () => {
    const encoded = Buffer.alloc(3_000, 165).toString('base64');
    const recorded = await record([{ role: 'user', content: 'draw' }], [{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: encoded } }]);
    expect(recorded.output).toEqual([
      { role: 'assistant', parts: [{ type: 'blob', mime_type: 'image/png', modality: 'image', content: '[binary 3000 bytes omitted]' }], finish_reason: 'stop' },
    ]);
  });

  it('omits a base64 data URL the prompt or the model gives as a file URL', async () => {
    const encoded = Buffer.alloc(3_000, 165).toString('base64');
    const data = { type: 'url' as const, url: new URL(`data:image/png;base64,${encoded}`) };
    const recorded = await record(
      [{ role: 'user', content: [{ type: 'file', mediaType: 'image/png', data }] }],
      [{ type: 'file', mediaType: 'image/png', data }],
    );
    const note = '[binary 3000 bytes omitted]';
    expect(recorded.input).toMatchObject([{ role: 'user', parts: [{ type: 'uri', mime_type: 'image/png', uri: note }] }]);
    expect(recorded.output).toMatchObject([{ role: 'assistant', parts: [{ type: 'blob', mime_type: 'image/png', content: note }] }]);
    expect(JSON.stringify(recorded.chat)).not.toContain(encoded);
  });

  it.each([0, 1, 102_400])('records the decoded byte count for %i bytes in SDK content parts', async (size) => {
    const encoded = Buffer.alloc(size, 165).toString('base64');
    const note = `[binary ${size} bytes omitted]`;
    const messages: ModelMessage[] = [
      { role: 'user', content: [
        { type: 'file', mediaType: 'image/png', filename: 'capture.png', data: { type: 'data', data: encoded } },
        { type: 'file', mediaType: 'application/pdf', data: encoded },
        { type: 'file', mediaType: 'image/png', data: Buffer.alloc(size, 165) },
      ] },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'capture', toolName: 'inspect', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'capture', toolName: 'inspect', output: { type: 'content', value: [
        { type: 'file-data', mediaType: 'image/png', data: encoded },
        { type: 'file-data', mediaType: 'application/pdf', data: encoded },
        { type: 'text', text: 'kept' },
      ] } }] },
    ];
    const before = JSON.stringify(messages);
    const recorded = await record(messages);
    const png = { type: 'blob', mime_type: 'image/png', modality: 'image', content: note };
    expect(recorded.input).toMatchObject([
      { role: 'user', parts: [png, { type: 'blob', mime_type: 'application/pdf', content: note }, png] },
      { role: 'assistant' },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'capture', response: { type: 'content', value: [
        { type: 'file-data', mediaType: 'image/png', data: note },
        { type: 'file-data', mediaType: 'application/pdf', data: note },
        { type: 'text', text: 'kept' },
      ] } }] },
    ]);
    expect(JSON.stringify(messages)).toBe(before);
    expect(Buffer.byteLength(JSON.stringify(recorded.chat))).toBeLessThan(4_000);
    if (size > 3) expect(JSON.stringify(recorded.chat)).not.toContain(encoded);
  });

  it('omits tool history bytes on both object generation spans', async () => {
    const recorder = new AiTraceRecorder(aiTraceOptions);
    const encoded = 'ZGF0YQ==';
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: '{}' }], finishReason: { unified: 'stop', raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      }),
    });
    await generateObject({
      model, schema: z.object({}), telemetry: { integrations: [recorder.telemetry] },
      prompt: [
        { role: 'user', content: 'look' },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't', toolName: 'inspect', input: {} }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'inspect', output: { type: 'content', value: [
          { type: 'file', mediaType: 'image/png', data: { type: 'data', data: encoded } },
        ] } }] },
      ],
    });
    const spans = spansOf(recorder.drain());
    expect(spans).toHaveLength(2);
    for (const span of spans) expect(JSON.stringify(jsonAttribute(span, 'gen_ai.input.messages'))).toContain('[binary 4 bytes omitted]');
    expect(JSON.stringify(spans)).not.toContain(encoded);
  });

  it('omits inline bytes from every media shape a tool result carries', async () => {
    const encoded = Buffer.alloc(3_000, 165).toString('base64');
    const note = '[binary 3000 bytes omitted]';
    const shapes = (data: string) => [
      { type: 'image-data', mediaType: 'image/png', data },
      { type: 'image-url', url: data === note ? note : `data:image/png;base64,${data}` },
      { type: 'image', image: data },
      { type: 'image', image: data === note ? note : new URL(`data:image/png;base64,${data}`) },
      { type: 'reasoning-file', mediaType: 'image/png', data: { type: 'data', data } },
    ];
    // The message part shapes are not in the tool output type, but tools return them.
    const output = { type: 'content', value: shapes(encoded) } as ToolResultPart['output'];
    const recorded = await record([
      { role: 'user', content: 'look' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't', toolName: 'inspect', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'inspect', output }] },
    ]);
    expect(recorded.input).toMatchObject([
      { role: 'user' },
      { role: 'assistant' },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 't', response: { type: 'content', value: shapes(note) } }] },
    ]);
    expect(JSON.stringify(recorded.chat)).not.toContain(encoded);
  });

  it('counts unpadded and whitespace-separated base64, binary views, and base64 data URLs', async () => {
    const dataUrl = 'data:image/png;base64,Zg==';
    const note = '[binary 1 bytes omitted]';
    const files = ['Zg', ' Z g==\n', Buffer.from([102]), new Uint8Array([102]), new ArrayBuffer(1)];
    const recorded = await record([
      { role: 'user', content: files.map((data) => ({ type: 'file' as const, mediaType: 'image/png', data: { type: 'data' as const, data } })) },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't', toolName: 'inspect', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'inspect', output: { type: 'content', value: [
        { type: 'file-url', url: dataUrl, mediaType: 'image/png' },
        { type: 'file-url', url: 'https://example.com/image.png', mediaType: 'image/png' },
      ] } }] },
    ]);
    expect(recorded.input).toMatchObject([
      { role: 'user', parts: files.map(() => ({ type: 'blob', mime_type: 'image/png', content: note })) },
      { role: 'assistant' },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 't', response: { type: 'content', value: [
        { type: 'file-url', url: note, mediaType: 'image/png' },
        { type: 'file-url', url: 'https://example.com/image.png', mediaType: 'image/png' },
      ] } }] },
    ]);
  });

  it('preserves text, URLs, raw tool JSON, and lookalike objects in tool arguments and results', async () => {
    const encoded = 'ZmlsZSBjb250ZW50';
    const lookalike = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: encoded } };
    const rawOutput = { png: encoded, nested: lookalike, parts: [{ type: 'blob', content: encoded }], messages: [{ role: 'user', content: [lookalike] }] };
    const url = new URL('https://example.com/image.png');
    const recorded = await record(
      [
        { role: 'user', content: [
          { type: 'text', text: encoded },
          { type: 'file', mediaType: 'text/plain', data: { type: 'text', text: encoded } },
          { type: 'file', mediaType: 'image/png', data: { type: 'reference', reference: { test: 'file-id' } } },
          { type: 'file', mediaType: 'image/png', data: url },
          { type: 'file', mediaType: 'image/png', data: { type: 'url', url } },
        ] },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'inspect', input: rawOutput }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c0', toolName: 'inspect', output: { type: 'json', value: [lookalike, rawOutput] } }] },
      ],
      [{ type: 'tool-call', toolCallId: 'c1', toolName: 'inspect', input: JSON.stringify(rawOutput) }],
      rawOutput,
    );
    const uri = { type: 'uri', mime_type: 'image/png', modality: 'image', uri: url.href };
    expect(recorded.input).toEqual([
      { role: 'user', parts: [
        { type: 'text', content: encoded }, { type: 'text', content: encoded },
        { type: 'text', content: 'test: file-id' }, uri, uri,
      ] },
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c0', name: 'inspect', arguments: rawOutput }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c0', response: [lookalike, rawOutput] }] },
    ]);
    expect(recorded.output).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'inspect', arguments: rawOutput }], finish_reason: 'stop' },
    ]);
    expect(jsonAttribute(recorded.tool!, 'gen_ai.tool.call.arguments')).toEqual(rawOutput);
    expect(jsonAttribute(recorded.tool!, 'gen_ai.tool.call.result')).toEqual(rawOutput);
  });
});
