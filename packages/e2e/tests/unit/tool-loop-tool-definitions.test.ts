/**
 * What a model request says about its tools when a registered secret value
 * sits in a definition: the descriptions the model only reads are masked,
 * and the rest of every definition goes out as written. No tool is refused.
 */

import { randomUUID } from 'node:crypto';
import { asSchema, jsonSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { registerProviderKey, releaseSessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { ToolSet } from 'ai';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { createFakeEngine, startWith } from '../helpers/fake-engine.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

// Random whole, with no fixed part: no variable of the shell that runs the tests can hold it, or a fixture's words and the start of it.
const VALUE = randomUUID();
const MARKER = '<secret:sample>';
const plain = { inputSchema: z.object({ item: z.string() }) };

interface Run {
  /** What `agent.act` settled with: the summary, or the error's code and message. */
  readonly outcome: { readonly summary: string } | { readonly code: string | undefined; readonly message: string };
  /** The tools of every model request, oldest first. */
  readonly requests: readonly (readonly Record<string, unknown>[])[];
  /** What a provider would have serialized for each request's tools, at the moment it was sent. */
  readonly serialized: readonly string[];
  /** The inputs the project tools ran with, by tool name. */
  readonly ran: readonly (readonly [string, unknown])[];
}

/**
 * One `agent.act` on a real fixture graph with a scripted model. The model
 * calls `call` on its first turn, when given, then ends the step.
 */
async function act(options: {
  readonly secret: string;
  /** Project tools by name; a value is `defineTool`'s first argument without `execute`. */
  readonly tools?: Record<string, Record<string, unknown>>;
  /** Pass the tools to the one call instead of the agent's config. */
  readonly perCall?: boolean;
  /** An engine that offers the whole grammar instead of `observe` alone. */
  readonly fullGrammar?: boolean;
  readonly system?: string;
  readonly call?: { readonly toolName: string; readonly input: Record<string, unknown> };
  /** Run the step on an executor built on `createToolLoopExecutor` that offers these tools of its own. */
  readonly executorTools?: (context: StepExecutorContext) => ToolSet;
  /** Judge an assertion with `explore: true` instead of acting. */
  readonly assert?: boolean;
}): Promise<Run> {
  const requests: Record<string, unknown>[][] = [];
  const serialized: string[] = [];
  const ran: [string, unknown][] = [];
  const model = createScriptedInstance('fake-loop', 'tool-definitions', async (sent: { tools?: Record<string, unknown>[] }) => {
    requests.push(sent.tools ?? []);
    serialized.push(JSON.stringify(sent.tools ?? []));
    const next = requests.length === 1 && options.call !== undefined
      ? options.call
      : { toolName: 'complete_step', input: { status: 'passed', summary: 'done' } };
    return scriptedResult([{
      type: 'tool-call', toolCallId: String(requests.length), toolName: next.toolName, input: JSON.stringify(next.input),
    }], 'tool-calls');
  });
  const tools = Object.fromEntries(Object.entries(options.tools ?? {}).map(([name, definition]) => [
    name,
    defineTool({ ...definition, execute: async (input: unknown) => { ran.push([name, input]); return 'ran'; } } as never, { mutates: false }),
  ]));
  const engine = options.fullGrammar === true
    ? createFakeEngine().engine
    : defineEngine({ name: 'fake', version: '1', platform: 'custom', start: startWith({ observe: async () => snapshot([]) }) });
  const executorTools = options.executorTools;
  const { fixtures, session } = await attemptFixtures(engine, {
    config: {
      secrets: { sample: options.secret },
      agents: {
        default: executorTools === undefined
          ? {
              model,
              ...(options.system === undefined ? {} : { system: options.system }),
              ...(options.perCall === true ? {} : { tools }),
            }
          : { executor: createToolLoopExecutor({ name: 'own-loop', model: model as never, tools: executorTools, buildPrompt: async () => 'Inspect a record' }) },
      },
    },
  });
  try {
    const step: Promise<{ summary?: string } | void> = options.assert === true
      ? fixtures.agent.assert('The record is shown', { explore: true })
      : fixtures.agent.act('Inspect a record', options.perCall === true ? { tools } : undefined);
    const outcome = await step.then(
      (result) => ({ summary: result?.summary ?? 'held' }),
      (error: Error & { code?: string }) => ({ code: error.code, message: error.message }),
    );
    return { outcome, requests, serialized, ran };
  } finally {
    // The registration lives in a ledger the process shares: left in place, `string` would be masked in every later test.
    releaseSessionLedger(session);
  }
}

/** The definition of `name` in a run's first request. */
function offered(run: Run, name: string): Record<string, unknown> | undefined {
  return run.requests[0]?.find((tool) => tool['name'] === name);
}

describe('a description the model reads', () => {
  const union = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('a'), item: z.string().describe(`Like ${VALUE}`) }),
    z.object({ kind: z.literal('b') }),
  ]);

  it.each([
    { where: 'the tool description', tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } },
    { where: 'a field description', tools: { inspect: { inputSchema: z.object({ item: z.string().describe(`Like ${VALUE}`) }) } } },
    { where: 'the description of a nested field named description', tools: { inspect: { inputSchema: z.object({ item: z.string(), outer: z.object({ description: z.string().describe(`Like ${VALUE}`) }).optional() }) } } },
    { where: 'the description of a list item', tools: { inspect: { inputSchema: z.object({ item: z.string(), list: z.array(z.string().describe(`Like ${VALUE}`)).optional() }) } } },
    { where: 'the description of a record value', tools: { inspect: { inputSchema: z.object({ item: z.string(), map: z.record(z.string(), z.string().describe(`Like ${VALUE}`)).optional() }) } } },
    { where: 'the description inside one member of a union', tools: { inspect: { inputSchema: z.object({ item: z.string(), choice: union.optional() }) } } },
    { where: 'the description of a tool passed to one call', perCall: true, tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } },
  ])('is masked in $where, and the tool still runs', async ({ tools, perCall }) => {
    const run = await act({ secret: VALUE, tools, ...(perCall === undefined ? {} : { perCall }), call: { toolName: 'inspect', input: { item: 'public item' } } });

    const sent = JSON.stringify(offered(run, 'inspect'));
    expect(sent).not.toContain(VALUE);
    expect(sent).toContain(MARKER);
    expect(offered(run, 'inspect')).toMatchObject({ inputSchema: { properties: { item: { type: 'string' } }, required: ['item'] } });
    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.ran).toEqual([['inspect', { item: 'public item' }]]);
  });

  it('is masked in a description the tool gives as a function of the call, and the tool still runs', async () => {
    const run = await act({ secret: VALUE, tools: { inspect: { ...plain, description: () => `Inspect ${VALUE}` } }, call: { toolName: 'inspect', input: { item: 'a' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.serialized[0]).toContain(`"description":"Inspect ${MARKER}"`);
    expect(run.serialized.join('')).not.toContain(VALUE);
    expect(run.ran).toEqual([['inspect', { item: 'a' }]]);
  });

  it('is masked 100 levels down a nested schema, and the step runs', async () => {
    let schema: Record<string, unknown> = { type: 'string', description: `Like ${VALUE}` };
    for (let level = 0; level < 100; level += 1) schema = { type: 'object', properties: { inner: schema } };

    const run = await act({ secret: VALUE, tools: { inspect: { inputSchema: jsonSchema(schema) } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.serialized[0]).toContain(`"description":"Like ${MARKER}"`);
    expect(run.serialized[0]).not.toContain(VALUE);
  });

  it('fails the step with POLICY_DENIED naming the tool, and sends no request, when the schema is nested too deep to mask', async () => {
    let schema: Record<string, unknown> = { type: 'string', description: `Like ${VALUE}` };
    for (let level = 0; level < 50_000; level += 1) schema = { type: 'object', properties: { inner: schema } };

    const run = await act({ secret: VALUE, tools: { inspect: { inputSchema: jsonSchema(schema) } } });

    expect(run.outcome).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('the input schema of tool "inspect" is nested too deep') });
    expect(run.requests).toEqual([]);
  });

  it('is masked in the grammar\'s own descriptions when a value is one of their words, and the step runs', async () => {
    const run = await act({ secret: 'screen', fullGrammar: true });

    const described = run.requests[0]!.map((tool) => String(tool['description']));
    expect(described.some((text) => text.includes(MARKER))).toBe(true);
    expect(described.filter((text) => /screen/i.test(text))).toEqual([]);
    expect(run.outcome).toEqual({ summary: 'done' });
  });

  it('is masked for a tool an executor built on createToolLoopExecutor offers itself', async () => {
    const run = await act({ secret: VALUE, executorTools: () => ({ inspect: { ...plain, description: `Inspect ${VALUE}`, execute: async () => 'ran' } }) as ToolSet });

    expect(offered(run, 'inspect')).toMatchObject({ description: `Inspect ${MARKER}` });
    expect(run.outcome).toEqual({ summary: 'done' });
  });

  it('is masked on an exploring assertion', async () => {
    const run = await act({ secret: VALUE, assert: true, tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } });

    expect(offered(run, 'inspect')).toMatchObject({ description: `Inspect ${MARKER}` });
  });

  it('is masked from the first request after its value is registered', async () => {
    // Made for this run, so no variable of the shell that runs the test can already hold it.
    const key = `sk-mid-step-${randomUUID()}`;
    const run = await act({
      secret: VALUE,
      executorTools: () => ({
        inspect: { inputSchema: z.object({ item: z.string() }), description: `Use ${key}`, execute: async () => { registerProviderKey('TOOL_DEFINITIONS_TEST_KEY', key); return 'ran'; } },
      }) as ToolSet,
      call: { toolName: 'inspect', input: { item: 'x' } },
    });

    // Not a registered value yet when the step's first request went out; registered by the tool that request called.
    expect(run.requests.map((tools) => tools.find((tool) => tool['name'] === 'inspect')!['description']))
      .toEqual([`Use ${key}`, expect.stringMatching(/^Use <secret:[^>]+>$/)]);
  });
});

// What masking must never take away. Every case below runs the same without this rule.
describe('the rest of a definition', () => {
  it('offers an optional action-only verdict on the built-in tap and keeps the standalone grammar unchanged', async () => {
    const run = await act({ secret: VALUE, fullGrammar: true });
    expect(offered(run, 'tap')).toMatchObject({
      inputSchema: {
        additionalProperties: false,
        required: ['target'],
        properties: { finish: { type: 'string', description: expect.stringContaining('outcome') } },
      },
    });
    const standalone = await act({ secret: VALUE, fullGrammar: true, executorTools: (context) => grammarTools(context) });
    expect(offered(standalone, 'tap')!['inputSchema']).not.toHaveProperty('properties.finish');
  });

  it('omits the tap verdict for custom instructions but treats blank instructions as absent', async () => {
    const custom = await act({ secret: VALUE, fullGrammar: true, system: 'Check the result before finishing.' });
    const blank = await act({ secret: VALUE, fullGrammar: true, system: '   ' });
    expect(offered(custom, 'tap')!['inputSchema']).not.toHaveProperty('properties.finish');
    expect(offered(blank, 'tap')!['inputSchema']).toHaveProperty('properties.finish');
  });

  it.each([
    { where: 'a field name', definition: { inputSchema: z.object({ item: z.string(), [VALUE]: z.string().optional() }) } },
    { where: 'an allowed value', definition: { inputSchema: z.object({ item: z.string(), size: z.enum([VALUE, 'other']).optional() }) } },
    { where: 'a default value', definition: { inputSchema: z.object({ item: z.string().default(VALUE) }) } },
  ])('goes out as written and the tool runs when the value is $where', async ({ definition }) => {
    const run = await act({ secret: VALUE, tools: { inspect: definition }, call: { toolName: 'inspect', input: { item: 'public item' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(JSON.stringify(offered(run, 'inspect'))).toContain(VALUE);
    expect(JSON.stringify(offered(run, 'inspect'))).not.toContain(MARKER);
    expect(run.ran).toHaveLength(1);
  });

  it.each([
    { beside: 'a UUID field and the value 000000', secret: '000000', inputSchema: z.object({ item: z.string(), id: z.uuid().optional() }) },
    { beside: 'an integer field and the value 719925', secret: '719925', inputSchema: z.object({ item: z.string(), count: z.number().int().optional() }) },
    { beside: 'the type name string', secret: 'string', inputSchema: z.object({ item: z.string().default('record') }) },
    { beside: 'a field named description and the value description', secret: 'description', inputSchema: z.object({ item: z.string(), description: z.string().optional() }) },
  ])('keeps the schema the SDK wrote for a Zod tool beside $beside', async ({ secret, inputSchema }) => {
    const run = await act({ secret, tools: { inspect: { inputSchema } }, call: { toolName: 'inspect', input: { item: 'public item' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(offered(run, 'inspect')!['inputSchema']).toEqual(await asSchema(inputSchema).jsonSchema);
    expect(run.ran).toHaveLength(1);
  });

  it('keeps a recursive schema, its generated definition and its reference', async () => {
    const node = z.object({ label: z.string(), get children() { return z.array(node); } });
    const run = await act({ secret: 'schema', tools: { inspect: { inputSchema: z.object({ tree: node }) } }, call: { toolName: 'inspect', input: { tree: { label: 'root', children: [] } } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(offered(run, 'inspect')).toMatchObject({ inputSchema: { properties: { tree: { $ref: '#/definitions/__schema0' } }, definitions: { __schema0: { type: 'object' } } } });
    expect(run.ran).toEqual([['inspect', { tree: { label: 'root', children: [] } }]]);
  });

  it.each(['observe', 'status', 'passed', 'type_secret'])('keeps the names and schemas of the whole grammar when the value is "%s"', async (word) => {
    const reference = await act({ secret: VALUE, fullGrammar: true });
    const run = await act({ secret: word, fullGrammar: true });
    const contract = (sent: Run) => sent.requests[0]!.map(({ name, inputSchema }) => [name, stripDescriptions(inputSchema)]);

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(contract(run)).toEqual(contract(reference));
    expect(contract(run).map(([name]) => name)).toEqual(expect.arrayContaining(['observe', 'type_secret', 'complete_step']));
  });

  it('keeps the grammar an executor offers beside its own tools', async () => {
    const run = await act({ secret: 'observe', executorTools: (context) => ({ ...grammarTools(context), inspect: { ...plain, execute: async () => 'ran' } }) as ToolSet });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.requests[0]!.map((tool) => tool['name'])).toEqual(expect.arrayContaining(['observe', 'inspect', 'complete_step']));
  });
});

/** A schema without its describing keywords, at any depth. */
function stripDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripDescriptions);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'description').map(([key, value]) => [key, stripDescriptions(value)]));
}
