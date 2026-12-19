/**
 * The tools a session offers: the built-in agent's action tools
 * (`createGrammarTools` from `e2e/agent`) and its `complete_step`
 * (`createVerdictTool`). An ACP session lists its tools once, while e2e
 * builds them per step, so the session lists them from its first step and
 * each call runs the active step's own tool of that name. Every action goes
 * through `ctx.actions`, where the runner authorizes, counts, and records
 * it, so steps replay from the cache as the built-in agent's do.
 */

import type { ExecutorExtension, StepExecutorContext, StepVerdict } from 'e2e';
import { createGrammarTools, createProjectTools, createVerdictTool, isRuntimeHardStop, redactSecrets, redactStepText, type ScreenOutput, type VerdictTool } from 'e2e/agent';
import { ConfigurationError } from 'e2e/engine';
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServedTool, ToolResult } from './mcp.ts';
import { encodeImage, message } from './turns.ts';

/** One tool as `e2e/agent` builds it: an AI SDK tool. */
interface SdkTool {
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly execute?: (input: unknown, options: { toolCallId: string; messages: [] }) => unknown;
  readonly toModelOutput?: (options: { toolCallId: string; input: unknown; output: unknown }) => unknown;
}
type SdkTools = Readonly<Record<string, SdkTool>>;

/** Tools from `defineTool` a session offers beside the action tools, by name. */
export type ExtraTools = NonNullable<ExecutorExtension['tools']>;

/** The step a session serves now. */
export interface ActiveStep {
  readonly ctx: StepExecutorContext;
  /** The step's `complete_step`, which holds its verdict once the agent concludes. */
  readonly conclusion: VerdictTool;
  /** A runtime error a tool hit; the turn is cancelled and `runStep` rethrows it. */
  halted: unknown;
  /** A tool of the agent's own that ran without asking; the turn is cancelled and the step fails. */
  denied: string | undefined;
  /** Tool names in call order, for the transcript. */
  readonly calls: string[];
  /** The step's own action tools and the extra ones it offers; its screens report changes against the one before. */
  readonly tools: SdkTools;
}

/** The step a session starts serving, with nothing concluded yet. */
export function activeStep(ctx: StepExecutorContext, extra: ExtraTools): ActiveStep {
  const active: ActiveStep = {
    ctx,
    conclusion: createVerdictTool(ctx.step.kind),
    halted: undefined,
    denied: undefined,
    calls: [],
    tools: {
      ...(createProjectTools(ctx, guardedExtra(extra, guard)) as SdkTools),
      ...(createGrammarTools(ctx, { guard }) as SdkTools),
    },
  };
  // Runs when a call's turn in the queue comes, so a call batched behind the verdict or a stop is skipped.
  function guard<T>(body: () => Promise<T>): Promise<T | string> {
    return stopped(active) ? Promise.resolve(STEP_ENDED) : body();
  }
  return active;
}

/** The extra tools with `guard` around each body: the runner queues a mutating one behind the action in flight, and the guard runs when its turn comes. */
function guardedExtra(extra: ExtraTools, guard: (body: () => Promise<unknown>) => Promise<unknown>): ExtraTools {
  return Object.fromEntries(
    Object.entries(extra).map(([name, defined]) => {
      const tool = defined.tool as SdkTool;
      const execute: SdkTool['execute'] = (input, options) => guard(async () => tool.execute?.(input, options));
      return [name, { ...defined, tool: { ...tool, execute } }];
    }),
  );
}

/** The verdict the agent concluded the step with, if it did. */
export function verdictOf(active: ActiveStep): StepVerdict | undefined {
  return active.conclusion.verdict();
}

/** Where the tools find the active step, and how a tool ends the turn early. */
export interface StepSlot {
  active: ActiveStep | undefined;
  /** Called when a tool hit a runtime error: cancels the agent's turn. */
  halt(): void;
}

/** Whether the step takes no more actions: concluded, halted by a runtime error, or stopped for a tool of the agent's own. */
function stopped(active: ActiveStep): boolean {
  return active.conclusion.concluded() || active.halted !== undefined || active.denied !== undefined;
}

const STEP_ENDED = 'The step has ended. Wait for the next instruction.';

/** Runs one tool and returns what it answered. */
async function run(tools: SdkTools, name: string, input: unknown): Promise<unknown> {
  const tool = tools[name];
  if (tool?.execute === undefined) throw new Error(unavailable(name));
  return tool.execute(input, { toolCallId: name, messages: [] });
}

/** Runs one action tool or `complete_step`, which answer a screen. */
async function runAction(tools: SdkTools, name: string, input: unknown): Promise<ScreenOutput> {
  return (await run(tools, name, input)) as ScreenOutput;
}

/** The step's first screen, whole: the first look of its action tools, which later results report changes against. */
export async function openingScreen(active: ActiveStep): Promise<string> {
  const output = await runAction(active.tools, 'observe', {});
  return typeof output === 'string' ? output : output.text;
}

/** The listed tools the active step does not offer, by the reason it would give. */
export function missingTools(active: ActiveStep, listed: readonly ServedTool[]): string[] {
  return listed.filter((tool) => tool.name !== 'complete_step' && active.tools[tool.name] === undefined).map((tool) => `${tool.name} (${unavailable(tool.name)})`);
}

/** The session's tools, listed from its first step. */
export function stepTools(slot: StepSlot, first: StepExecutorContext, extra: ExtraTools): ServedTool[] {
  const current = (name: string): ActiveStep => {
    const active = slot.active;
    if (active === undefined || stopped(active)) {
      throw new Error('No step is active. Wait for the next instruction.');
    }
    active.calls.push(name);
    return active;
  };
  /** Runs a tool body against the active step; a runtime error ends the turn, anything else goes back to the agent as the call's error. */
  const guarded = async (name: string, body: (active: ActiveStep) => Promise<ToolResult>): Promise<ToolResult> => {
    let active: ActiveStep | undefined;
    try {
      active = current(name);
      return await body(active);
    } catch (error) {
      if (active !== undefined && isRuntimeHardStop(error)) {
        active.halted = error;
        slot.halt();
        return { text: `The step has ended (${error.code}). Stop and wait for the next instruction.`, isError: true };
      }
      // Redacted whole, before the first line is taken: an extension's tool is the project's code, and its error may quote a secret.
      const said = active === undefined ? redactSecrets(message(error)) : redactStepText(active.ctx, message(error));
      return { text: `${name} failed: ${said.split('\n')[0] ?? ''}`, isError: true };
    }
  };
  const serve = (name: string, tool: SdkTool, readOnly: boolean, answer: (active: ActiveStep, args: unknown) => Promise<ToolResult>): ServedTool => ({
    name,
    // Read each time the agent lists its tools: masked with what the run knows at that read.
    get description() {
      const described = name === 'type_secret' ? TYPE_SECRET : (tool.description ?? name);
      // Only text is masked. The AI SDK also takes a function of the call here, which no list can show: it goes on as it did before.
      return typeof described === 'string' ? redactStepText(first, described) : described;
    },
    inputSchema: listedSchema(tool.inputSchema, (text) => redactStepText(first, text)),
    readOnly,
    openWorld: true,
    run: (args) =>
      guarded(name, async (active) => {
        if (!readOnly && active.ctx.step.kind === 'assert') {
          throw new Error('this step is an assertion: read the screen and conclude, do not change it');
        }
        // A session lists the tools of earlier steps of its attempt too: one this step does not offer runs none of its code, its schema's included.
        if (active.tools[name] === undefined) throw new Error(unavailable(name));
        return answer(active, await validated(tool.inputSchema, args));
      }),
  });
  const widest = widestStep(first);
  const assertionContext = Object.create(first, { step: { value: { ...first.step, kind: 'assert' } } }) as StepExecutorContext;
  const readOnlyTools = createGrammarTools(assertionContext);
  const actions = createGrammarTools(widest) as SdkTools;
  const tools = Object.entries(actions).map(([name, tool]) =>
    serve(name, tool, Object.hasOwn(readOnlyTools, name), async (active, args) => screen(await runAction(active.tools, name, args))),
  );
  const offered = createProjectTools(widest, extra) as SdkTools;
  for (const [name, defined] of Object.entries(extra)) {
    const tool = offered[name];
    // Scoped to another platform: no step of this attempt gets it.
    if (tool === undefined) continue;
    if (Object.hasOwn(actions, name) || name === 'complete_step') {
      throw new ConfigurationError('INVALID_CONFIG', `the ${name} tool name is reserved for the agent's own tools`);
    }
    const unlisted = unlistable(name, tool.inputSchema);
    if (unlisted !== undefined) throw new ConfigurationError('INVALID_CONFIG', `the ${name} tool cannot be listed to an ACP agent: ${unlisted}`);
    tools.push(serve(name, tool, !defined.annotations.mutates, async (active, input) => projectResult(active, name, input, await run(active.tools, name, input))));
  }
  const conclusion = createVerdictTool().tool as SdkTool;
  tools.push({
    name: 'complete_step',
    get description() {
      return redactStepText(first, conclusion.description ?? 'complete_step');
    },
    inputSchema: listedSchema(conclusion.inputSchema, (text) => redactStepText(first, text)),
    readOnly: true,
    openWorld: false,
    run: (args) =>
      guarded('complete_step', async (active) => {
        const answer = await runAction({ complete_step: active.conclusion.tool as SdkTool }, 'complete_step', await validated(conclusion.inputSchema, args));
        const text = typeof answer === 'string' ? answer : answer.text;
        return { text: active.conclusion.concluded() ? `${text} Wait for the next instruction.` : text };
      }),
  });
  return tools;
}

/** Listed in place of the grammar's own description, which names one step's secrets. */
const TYPE_SECRET =
  'Fill one declared secret into an input by its name; the plaintext never passes through you. A password fills only a password field; a generic-secret fills any editable input. The step message lists the secrets it declares.';

/**
 * The first step as the one with the most tools any step of the attempt can
 * get: an action, with a secret, since `type_secret` is built only for a step
 * that declares one. A call of a tool the active step lacks says why.
 */
function widestStep(first: StepExecutorContext): StepExecutorContext {
  return Object.create(first, {
    step: { value: { ...first.step, kind: 'act', secrets: [{ name: 'secret', purpose: 'password' }] } },
  }) as StepExecutorContext;
}

function unavailable(name: string): string {
  if (name === 'type_secret') return 'this step declares no secrets';
  return `${name} is not available in this step`;
}

/** A rendered screen as an MCP result: its text, with the screenshot as an image when it carries one. */
function screen(output: ScreenOutput): ToolResult {
  return typeof output === 'string' ? { text: output } : { text: output.text, image: encodeImage(output.pixels) };
}

/** What an extra tool returned as an MCP result: text as it is, anything else as JSON. */
function plain(output: unknown): ToolResult {
  return { text: typeof output === 'string' ? output : (JSON.stringify(output) ?? '') };
}

/**
 * What the agent reads of a project tool's result, as the built-in agent's
 * model reads it: what the tool's own `toModelOutput` makes of it, when it
 * has one. The runner has redacted the result, and cut it when it is text,
 * but `toModelOutput` can add a secret of its own, so its text is redacted again.
 */
async function projectResult(active: ActiveStep, name: string, input: unknown, output: unknown): Promise<ToolResult> {
  // The step's own copy: the runner keeps what it renders as that step's evidence.
  const render = active.tools[name]?.toModelOutput;
  if (render === undefined) return plain(output);
  const result = modelOutput(await render({ toolCallId: 'e2e', input, output }));
  return { ...result, text: redactStepText(active.ctx, result.text) };
}

/** An AI SDK tool result output as an MCP result: its text, JSON, or the text and first image of its content. */
function modelOutput(output: unknown): ToolResult {
  const { type, value, reason } = output as { readonly type?: string; readonly value?: unknown; readonly reason?: unknown };
  if (type === 'text' || type === 'error-text') return { text: String(value), isError: type === 'error-text' };
  if (type === 'json' || type === 'error-json') return { text: JSON.stringify(value) ?? '', isError: type === 'error-json' };
  if (type === 'execution-denied') return { text: typeof reason === 'string' ? reason : 'The tool refused this call.', isError: true };
  if (type !== 'content' || !Array.isArray(value)) return plain(output);
  const texts: string[] = [];
  let image: ToolResult['image'];
  for (const part of value as readonly Record<string, unknown>[]) {
    if (part['type'] === 'text' && typeof part['text'] === 'string') texts.push(part['text']);
    else if (image === undefined) image = imageOf(part);
  }
  return { text: texts.join('\n'), ...(image === undefined ? {} : { image }) };
}

/** A content part's image inline as base64, when it holds one; a link or a provider's reference has nothing to send. */
function imageOf(part: Readonly<Record<string, unknown>>): ToolResult['image'] {
  const mediaType = part['mediaType'];
  if (typeof mediaType !== 'string' || !mediaType.startsWith('image/')) return undefined;
  const file = part['data'] as { readonly type?: unknown; readonly data?: unknown } | string | undefined;
  if (typeof file === 'string') return { data: file, mimeType: mediaType };
  if (file?.type !== 'data') return undefined;
  const { data } = file;
  if (typeof data === 'string') return { data, mimeType: mediaType };
  return data instanceof Uint8Array ? encodeImage({ data, mediaType }) : undefined;
}

/** `args` as the tool's schema parses them. Validated here, not by the MCP server, so the call's error is masked like any other. */
async function validated(schema: unknown, args: unknown): Promise<unknown> {
  const result = await (schema as StandardSchemaWithJSON)['~standard'].validate(args);
  if (result.issues === undefined) return result.value;
  const issues = result.issues.map((issue) => {
    const path = (issue.path ?? []).map((key) => String(typeof key === 'object' ? key.key : key)).join('.');
    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });
  throw new Error(`invalid input: ${issues.join('; ')}`);
}

/** Why an MCP server cannot list a tool, with what to do about it; undefined when it can. */
export function unlistable(name: string, schema: unknown): string | undefined {
  // The MCP SDK keeps its tools by name in a plain object.
  if (name in Object.prototype) return 'an MCP server cannot list a tool named like a property of every object: rename it';
  try {
    inputJsonSchema(schema);
    return undefined;
  } catch (error) {
    return `${message(error)}: give it a z.object() inputSchema`;
  }
}

/**
 * `schema` as the tool list shows it: the `description`, `title` and
 * `$comment` of its JSON Schema masked with what the run knows each time the
 * agent lists its tools, as the built-in agent masks them in a model
 * request. The MCP server takes any input: the tool's call validates it.
 */
function listedSchema(schema: unknown, redact: (text: string) => string): StandardSchemaWithJSON<Record<string, unknown>> {
  const standard = (schema as StandardSchemaWithJSON)['~standard'];
  let json: Record<string, unknown> | undefined;
  const listed = () => maskSchema((json ??= inputJsonSchema(schema)), redact) as Record<string, unknown>;
  return { '~standard': { version: 1, vendor: standard.vendor, validate: (value) => ({ value: value as Record<string, unknown> }), jsonSchema: { input: listed, output: listed } } };
}

/** The JSON Schema an MCP server lists for `schema`, by the MCP SDK's rules: an object, or a root with no type, which it lists as one. */
function inputJsonSchema(schema: unknown): Record<string, unknown> {
  if ((typeof schema !== 'object' && typeof schema !== 'function') || schema === null || !('~standard' in schema)) throw new Error('its inputSchema is not a Standard Schema');
  const standard = (schema as StandardSchemaWithJSON)['~standard'];
  let json: Record<string, unknown>;
  if (typeof standard.jsonSchema?.input === 'function') {
    json = standard.jsonSchema.input({ target: 'draft-2020-12' });
  } else if ('_zod' in schema) {
    // Zod before 4.2 has no Standard JSON Schema: the MCP SDK converts it with Zod itself.
    json = z.toJSONSchema(schema as z.ZodType, { target: 'draft-2020-12', io: 'input' });
  } else {
    throw new Error(`its inputSchema, a ${standard.vendor} schema, has no JSON Schema`);
  }
  if (json.type !== undefined && json.type !== 'object') throw new Error(`its inputSchema describes ${JSON.stringify(json.type)}, not an object`);
  if (!objectShaped(json, json, new Set())) throw new Error('its inputSchema is not an object, or a union of objects');
  return json;
}

/**
 * Whether a JSON Schema takes only objects: one, a union or intersection of
 * them, or a reference to one in the root's `$defs` or `definitions`. A
 * reference this cannot follow, or one back to a schema it is checking, does
 * not count.
 */
function objectShaped(json: unknown, root: Record<string, unknown>, following: Set<string>): boolean {
  if (typeof json !== 'object' || json === null) return false;
  const node = json as Record<string, unknown>;
  const type = node['type'];
  if (type === 'object' || (Array.isArray(type) && type.length === 1 && type[0] === 'object')) return true;
  if (type !== undefined) return false;
  const ref = node['$ref'];
  if (typeof ref === 'string') {
    const local = /^#\/(\$defs|definitions)\/([^/~%]+)$/.exec(ref);
    if (local === null || following.has(ref)) return false;
    const defs = root[local[1]!] as Record<string, unknown> | undefined;
    return objectShaped(defs?.[local[2]!], root, new Set([...following, ref]));
  }
  if (['properties', 'patternProperties', 'additionalProperties', 'required'].some((key) => key in node)) return true;
  const members = ['anyOf', 'oneOf', 'allOf'].flatMap((key) => (Array.isArray(node[key]) ? (node[key] as unknown[]) : []));
  return members.length > 0 && members.every((member) => objectShaped(member, root, following));
}

/** The JSON Schema keywords whose value is one schema or a list of schemas. */
const SCHEMA_APPLICATORS: ReadonlySet<string> = new Set([
  'additionalItems', 'additionalProperties', 'allOf', 'anyOf', 'contains', 'contentSchema', 'else', 'if', 'items',
  'not', 'oneOf', 'prefixItems', 'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
]);

/** The JSON Schema keywords whose value maps the author's names to schemas. */
const SCHEMA_NAME_MAPS: ReadonlySet<string> = new Set(['$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties']);

/**
 * A JSON Schema with its `description`, `title` and `$comment` masked
 * wherever it holds a schema. Data (a default, an allowed value, an example)
 * goes out as written, as the built-in agent's masking leaves it: this is
 * that walk over the plain data a converter returns, since `e2e/agent` does
 * not export it to the `e2e` versions this package supports.
 */
function maskSchema(node: unknown, redact: (text: string) => string): unknown {
  if (Array.isArray(node)) return node.map((item) => maskSchema(item, redact));
  // Only plain data is copied: anything else, such as an instance with its own `toJSON`, goes on as it is.
  if (typeof node !== 'object' || node === null || ![Object.prototype, null].includes(Object.getPrototypeOf(node))) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (key === 'description' || key === 'title' || key === '$comment') return [key, typeof value === 'string' ? redact(value) : value];
      if (SCHEMA_APPLICATORS.has(key)) return [key, maskSchema(value, redact)];
      if (SCHEMA_NAME_MAPS.has(key) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, maskSchema(schema, redact)]))];
      }
      return [key, value];
    }),
  );
}
