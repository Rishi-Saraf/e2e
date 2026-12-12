/**
 * `e2e run --ai-trace`: every model round trip of a run lands in
 * `.e2e/ai-trace.json` as OpenTelemetry spans in OTLP JSON, attributed to
 * the test and step that made it, on both transports — in-process and
 * child-process workers.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { installFakeLoopModel, nodeIdFor } from '../helpers/fake-loop-model.ts';
import {
  createProject,
  resultByTitle,
  runExisting,
  runProject,
  runProjectWithConfigFile,
  type FixtureProject,
  type RunOutcome,
} from '../helpers/run-project.ts';
import type { AiTraceDocument } from '@e2e-dev/core/lib/internal/ai-trace';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { attributesOf, jsonAttribute, spansOf, type OtlpResourceSpans, type OtlpSpan } from '../helpers/otlp.ts';

const SUITE = `import { test, expect } from 'e2e';

test('default agent increments the counter', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter once and verify it shows 1');
  await expect(screen.getByRole('status')).toHaveText('1');
});
`;

/** Taps Increment on the first turn and concludes on the second. */
const RESPONDER_SOURCE = `(call) => {
  if (call.turn === 1) {
    const line = call.prompt.split('\\n').find((candidate) => /button "Increment"/.test(candidate)) ?? '';
    const match = /#(\\S+)/.exec(line);
    return [{ toolName: 'tap', input: { target: match ? match[1] : 'n1' } }];
  }
  return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'tapped once; the counter shows 1' } }];
}`;

const STEP = 'agent.act "increment the counter once and verify it shows 1"';

/** The spans of the trace file, which is one OTLP `TracesData` on one line. */
function readSpans(project: FixtureProject): OtlpSpan[] {
  const file = path.join(project.dir, '.e2e', 'ai-trace.json');
  expect(existsSync(file)).toBe(true);
  const text = readFileSync(file, 'utf8');
  expect(text.trimEnd().split('\n')).toHaveLength(1);
  const document = JSON.parse(text) as AiTraceDocument;
  for (const { resource, scopeSpans } of document.resourceSpans as OtlpResourceSpans[]) {
    expect(attributesOf(resource)['service.name']).toBe('e2e');
    expect(scopeSpans.map(({ scope }) => scope.name)).toEqual(['@e2e-dev/core']);
  }
  const spans = spansOf(document);
  for (const span of spans) {
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true);
  }
  return spans;
}

const childrenOf = (spans: OtlpSpan[], parent: OtlpSpan, prefix: string): OtlpSpan[] =>
  spans.filter((span) => span.parentSpanId === parent.spanId && span.name.startsWith(prefix));

/** Every span below `ancestor` whose name starts with `prefix`, in start order. */
const within = (spans: OtlpSpan[], ancestor: OtlpSpan, prefix: string): OtlpSpan[] =>
  childrenOf(spans, ancestor, '').flatMap((child) => [...(child.name.startsWith(prefix) ? [child] : []), ...within(spans, child, prefix)]);

describe('--ai-trace on the in-process transport', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) {
        return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } }];
      }
      return [
        {
          toolName: 'complete_step',
          input: { status: 'passed', summary: 'tapped once; the counter shows 1' },
        },
      ];
    });
    const result = await runProject(
      { 'tests/loop.e2e.ts': SUITE },
      {
        appUrl: app.url,
        config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model } } },
        runOptions: { aiTrace: true },
      },
    );
    outcome = result.outcome;
    project = result.project;
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('passes and reports where the trace was written', () => {
    expect(resultByTitle(outcome, 'default agent increments the counter').status).toBe('passed');
    expect(outcome.aiTracePath).toBe(path.join(project.dir, '.e2e', 'ai-trace.json'));
  });

  it('records one trace for the attempt: the act step, and under it the generation with a chat span per model turn and the tools it ran', () => {
    const spans = readSpans(project);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    const roots = spans.filter((span) => span.parentSpanId === undefined);
    expect(roots.map((span) => span.name)).toEqual(['default agent increments the counter']);
    const attempt = roots[0]!;
    const [step, ...others] = childrenOf(spans, attempt, '');
    expect(others).toEqual([]);
    expect(step!.name).toBe(STEP);
    expect(attributesOf(step!)).toMatchObject({
      'gen_ai.agent.name': 'default',
      'e2e.test.title': 'default agent increments the counter',
      'e2e.target': 'web',
      'e2e.test.attempt': 0,
      'e2e.step.api': 'agent.act',
    });
    expect(childrenOf(spans, step!, '').map((span) => attributesOf(span)['gen_ai.operation.name'])).toEqual(['invoke_agent']);
    expect(within(spans, step!, 'step ').map((span) => span.name)).toEqual(['step 1', 'step 2']);
    const turns = within(spans, step!, 'chat ');
    expect(turns.map((span) => span.name)).toEqual(['chat scripted-loop', 'chat scripted-loop']);
    for (const turn of turns) {
      expect(attributesOf(turn)).toMatchObject({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'fake-loop', 'gen_ai.request.model': 'scripted-loop' });
    }
    expect(jsonAttribute(turns[0]!, 'gen_ai.output.messages')).toMatchObject([{ role: 'assistant', parts: [{ type: 'tool_call', name: 'tap' }] }]);
    expect(jsonAttribute(turns[1]!, 'gen_ai.input.messages')).toMatchObject(expect.arrayContaining([{ role: 'tool', parts: [expect.objectContaining({ type: 'tool_call_response' })] }]));
    expect(within(spans, step!, 'execute_tool ').map((span) => span.name)).toEqual(['execute_tool tap', 'execute_tool complete_step']);
  });
});

it('redacts provider usage keys in the trace file without losing colliding attributes', async () => {
  const keys = ['syntheticusagekey123abc', 'syntheticusagekey456def'];
  for (const key of keys) registerProviderKey('SPEECH_KEY', key);
  const project = createProject({
    'tests/speech.e2e.ts': `import { test } from 'e2e';
import { generateSpeech } from 'ai';
import { MockSpeechModelV4 } from 'ai/test';
test('speech', async () => {
  const model = new MockSpeechModelV4({ doGenerate: async () => ({
    audio: new Uint8Array([1]), warnings: [], response: { modelId: 'speech', timestamp: new Date() },
    usage: { ${keys[0]}: 2, ${keys[1]}: 3, inputTokens: 5 },
  }) });
  await generateSpeech({ model, text: 'hello' });
});`,
  });
  try {
    const outcome = await runExisting(project, { runOptions: { aiTrace: true } });
    expect(outcome.exitCode).toBe(0);
    const speech = readSpans(project).find(span => span.name.startsWith('ai.generateSpeech '))!;
    expect(attributesOf(speech)).toMatchObject({
      'gen_ai.usage.<secret:SPEECH_KEY>': 2,
      'gen_ai.usage.<secret:SPEECH_KEY> (2)': 3,
      'gen_ai.usage.input_tokens': 5,
    });
    const file = readFileSync(outcome.aiTracePath!, 'utf8');
    for (const key of keys) expect(file).not.toContain(key);
  } finally {
    project.cleanup();
  }
});

it('marks a setup attempt SESSION_CONTRACT when its agent succeeds but the session is missing', async () => {
  const project = createProject({
    'tests/auth.setup.e2e.ts': `import { test } from 'e2e';
test.setup('sign in', { sessions: ['user'] }, async ({ app, agent }) => {
  await app.open();
  await agent.act('sign in');
});
test('account', { session: 'user' }, async () => {});
`,
  });
  const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'signed in' } }]);
  try {
    const outcome = await runExisting(project, { config: { agents: { default: { model } } }, runOptions: { aiTrace: true } });
    expect(resultByTitle(outcome, 'sign in').attempts[0]?.error?.code).toBe('SESSION_CONTRACT');
    const spans = readSpans(project);
    const attempt = spans.find(span => !span.parentSpanId)!;
    expect(attempt.status.code).toBe(2);
    expect(attributesOf(attempt)['error.type']).toBe('SESSION_CONTRACT');
    expect(childrenOf(spans, attempt, 'agent.act').map(span => span.status)).toEqual([{}]);
  } finally {
    project.cleanup();
  }
});

it('keeps the report and removes the integration when trace serialization fails', async () => {
  const project = createProject({ 'tests/ok.e2e.ts': "import { test } from 'e2e'; test('ok', async () => {});" });
  const registry = () => Reflect.get(globalThis, 'AI_SDK_TELEMETRY_INTEGRATIONS') ?? [];
  const before = [...registry()];
  const serialize = vi.spyOn(JsonTraceSerializer, 'serializeRequest').mockImplementationOnce(() => {
    throw new Error('synthetic-private-span');
  });
  try {
    const outcome = await runExisting(project, { runOptions: { aiTrace: true } });
    expect(resultByTitle(outcome, 'ok').status).toBe('passed');
    expect(outcome.aiTracePath).toBeUndefined();
    expect(outcome.report.run.errors.map(error => error.code)).toEqual(['REPORT_WRITE_FAILED']);
    const report = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');
    expect(report).toContain('REPORT_WRITE_FAILED');
    expect(report).not.toContain('synthetic-private-span');
    expect(registry()).toEqual(before);
  } finally {
    serialize.mockRestore();
    project.cleanup();
  }
});

describe('--ai-trace on child-process workers', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    // A worker re-loads the config module itself, so the scripted model is
    // built inside the config file from the shared helper.
    const helper = fileURLToPath(new URL('../helpers/fake-loop-model.ts', import.meta.url));
    const configSource = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { installFakeLoopModel } from ${JSON.stringify(helper)};

export default {
  targets: [{ name: 'web', engine: web(), app: { url: process.env.APP_URL! } }],
  workers: 2,
  agents: { default: { model: installFakeLoopModel(${RESPONDER_SOURCE}) } },
} satisfies E2EConfig;
`;
    const result = await runProjectWithConfigFile(
      { 'tests/one.e2e.ts': SUITE, 'tests/two.e2e.ts': SUITE.replace('increments', 'increments again') },
      { appUrl: app.url, configSource, runOptions: { aiTrace: true } },
    );
    outcome = result.outcome;
    project = result.project;
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('collects every worker’s model calls into one trace file', () => {
    expect(outcome.exitCode).toBe(0);
    const spans = readSpans(project);
    const attempts = spans.filter((span) => span.parentSpanId === undefined);
    expect(attempts.map((span) => span.name).toSorted()).toEqual([
      'default agent increments again the counter',
      'default agent increments the counter',
    ]);
    expect(new Set(attempts.map((span) => span.traceId)).size).toBe(2);
    for (const attempt of attempts) {
      const [step] = childrenOf(spans, attempt, '');
      expect(step!.name).toBe(STEP);
      expect(within(spans, step!, 'chat ')).toHaveLength(2);
    }
  });
});
