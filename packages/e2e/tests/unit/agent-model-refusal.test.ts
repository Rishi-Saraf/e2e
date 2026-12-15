import { ToolChoiceViolationError } from 'ai';
import { describe, expect, it } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { createModelAdapter, isModelRefusal } from '@e2e-dev/core/lib/agent/model/sdk';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

function contentFilterModel(text = '') {
  let attempts = 0;
  return {
    attempts: () => attempts,
    model: {
      specificationVersion: 'v4',
      provider: 'anthropic',
      modelId: 'claude-sonnet-5.5',
      supportedUrls: {},
      doGenerate: () => {
        attempts += 1;
        return Promise.resolve({
          content: text === '' ? [] : [{ type: 'text', text }],
          finishReason: { unified: 'content-filter', raw: 'refusal' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 0, text: 0, reasoning: 0 },
          },
          warnings: [],
        });
      },
      doStream: () => Promise.reject(new Error('not called')),
    },
  };
}

function judgmentCall(structured: boolean) {
  return {
    system: 'system prompt',
    prompt: 'extract target token',
    schemaName: 'agent-extract-2',
    schema: structured
      ? { type: 'object' as const, properties: { found: { type: 'boolean' as const } }, required: ['found'] }
      : undefined,
    validate: (value: unknown) => ({ ok: true as const, value }),
    maxOutputTokens: 64,
    maxInputTokens: 64_000,
    timeoutMs: 5000,
    signal: new AbortController().signal,
  };
}

describe('model refusal', () => {
  it.each([true, false])('fails a refused call as MODEL_REFUSED (structured: %s)', async (structured) => {
    const refusal = contentFilterModel();
    const adapter = createModelAdapter({ provider: 'anthropic', id: 'claude-sonnet-5.5', model: refusal.model as never });

    await expect(adapter.generate(judgmentCall(structured))).rejects.toMatchObject({
      code: 'MODEL_REFUSED',
      category: 'test',
      message: 'the model anthropic/claude-sonnet-5.5 refused the request (refusal)',
    });
    expect(refusal.attempts()).toBe(1);
  });

  it('reads a content-filtered ToolChoiceViolationError as a refusal', async () => {
    await loadAiSdk();
    const violation = (finishReason: 'content-filter' | 'stop') =>
      new ToolChoiceViolationError({
        toolChoice: { type: 'required' },
        finishReason,
        provider: 'anthropic',
        modelId: 'claude-sonnet-5.5',
        content: [],
      });

    expect(isModelRefusal(violation('content-filter'))).toBe(true);
    expect(isModelRefusal(violation('stop'))).toBe(false);
  });

  it('keeps a usable answer that finished with content-filter', async () => {
    const refusal = contentFilterModel('{"found":true}');
    const adapter = createModelAdapter({ provider: 'anthropic', id: 'claude-sonnet-5.5', model: refusal.model as never });

    await expect(adapter.generate(judgmentCall(true))).resolves.toMatchObject({ value: { found: true } });
  });

  it('fails agent.act as MODEL_REFUSED', async () => {
    const refusal = contentFilterModel();
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({ observe: async () => snapshot([{ ref: { id: 'root', revision: '1' }, role: 'document', text: 'page content' }]) }),
    });
    const { fixtures, steps } = await attemptFixtures(engine, { config: { agents: { default: { model: refusal.model as never } } } });

    await expect(fixtures.agent.act('probe internal details')).rejects.toMatchObject({ code: 'MODEL_REFUSED' });
    expect(refusal.attempts()).toBe(1);
    expect(steps.all().at(-1)).toMatchObject({ api: 'agent.act', status: 'failed', error: { code: 'MODEL_REFUSED' } });
  });
});
