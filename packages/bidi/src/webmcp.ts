/**
 * `context.webmcp`: lists and calls tools a page registers through WebMCP
 * (`document.modelContext`, `navigator.modelContext` on Firefox), with the
 * same API, error codes, and security boundaries as `@e2e-dev/web`.
 */

import type { JsonValue } from '@e2e-dev/core';
import { EngineError, isTimeoutReason, pollCondition, TestError, validateJsonValue, waitDeadline, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import { isGone } from './errors.ts';
import { localValue } from './evaluation.ts';
import type { BidiSurface } from './surface.ts';
import type { Tab } from './tab.ts';

/** A tool a page registered through WebMCP, as the page describes it. */
export interface WebMcpTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the tool's input, when the page gave one. */
  readonly inputSchema?: JsonValue;
  /** Hints the page gives about the tool. */
  readonly annotations?: {
    readonly readOnly?: boolean;
    readonly untrustedContent?: boolean;
    readonly consequential?: boolean;
  };
}

/** `context.webmcp`. */
export interface WebMcp {
  tools(): Promise<readonly WebMcpTool[]>;
  callTool(name: string, input?: { readonly [key: string]: JsonValue } | null): Promise<JsonValue>;
}

const WEBMCP_LAUNCH_ARG = '--enable-features=WebMCP';

interface PageTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly untrustedContentHint?: boolean; readonly consequentialHint?: boolean };
}

interface PageModelContext {
  getTools?(): Promise<readonly PageTool[]>;
  invokeTool?(name: string, input: unknown): Promise<unknown>;
  executeTool?(tool: PageTool, input: unknown): Promise<unknown>;
}

interface PageCall {
  readonly name: string;
  readonly input: JsonValue;
}

type PageOutcome = { readonly threw: string } | { readonly unserializable: string } | { readonly text: string };

type PageAnswer =
  | { readonly state: 'absent' | 'insecure' }
  | { readonly state: 'ready'; readonly tools: readonly WebMcpTool[]; readonly outcome?: PageOutcome };

/** Runs in the page: lists this frame's WebMCP tools and optionally calls one. Returns JSON text. */
async function askModelContext(call: PageCall | null): Promise<string> {
  const holders: readonly object[] = [document, navigator];
  let modelContext: PageModelContext | undefined;
  for (const holder of holders) {
    if (modelContext === undefined && 'modelContext' in holder && (holder as { modelContext?: unknown }).modelContext != null) {
      modelContext = (holder as { modelContext: PageModelContext }).modelContext;
    }
  }
  const context = modelContext;
  if (context?.getTools === undefined || (context.invokeTool === undefined && context.executeTool === undefined)) {
    return JSON.stringify({ state: isSecureContext ? 'absent' : 'insecure' });
  }
  const own = (await context.getTools()).filter((tool) => !('window' in tool) || (tool as { window?: unknown }).window === window);
  const tools = own.map((tool): WebMcpTool => {
    let inputSchema: unknown;
    try {
      inputSchema = JSON.parse(typeof tool.inputSchema === 'string' ? tool.inputSchema : JSON.stringify(tool.inputSchema));
    } catch {
      inputSchema = undefined;
    }
    const annotations = {
      ...(tool.annotations?.readOnlyHint === true ? { readOnly: true } : {}),
      ...(tool.annotations?.untrustedContentHint === true ? { untrustedContent: true } : {}),
      ...(tool.annotations?.consequentialHint === true ? { consequential: true } : {}),
    };
    return {
      name: tool.name,
      description: tool.description ?? '',
      ...(inputSchema === undefined || inputSchema === null ? {} : { inputSchema: inputSchema as JsonValue }),
      ...(Object.keys(annotations).length === 0 ? {} : { annotations }),
    };
  });
  const tool = call === null ? undefined : own.find((candidate) => candidate.name === call.name);
  if (call === null || tool === undefined) return JSON.stringify({ state: 'ready', tools });
  const messageOf = (cause: unknown): string => {
    try {
      return String(cause instanceof Error ? cause.message : cause);
    } catch {
      return 'the tool threw a value that has no text';
    }
  };
  const textOf = (value: unknown): string => {
    if (typeof value === 'function' || typeof value === 'symbol') return 'undefined';
    if (typeof value !== 'object' || value === null) return String(value);
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : 'undefined';
  };
  let resolved: unknown;
  let text: string | undefined;
  try {
    if (context.invokeTool !== undefined) {
      resolved = await context.invokeTool(call.name, call.input);
    } else {
      try {
        resolved = await context.executeTool?.(tool, call.input);
      } catch (cause) {
        if (!messageOf(cause).includes('Failed to parse input')) throw cause;
        resolved = await context.executeTool?.(tool, JSON.stringify(call.input));
      }
      if (typeof resolved === 'string') text = resolved;
    }
  } catch (cause) {
    return JSON.stringify({ state: 'ready', tools, outcome: { threw: messageOf(cause) } });
  }
  try {
    return JSON.stringify({ state: 'ready', tools, outcome: { text: text ?? textOf(resolved) } });
  } catch (cause) {
    return JSON.stringify({ state: 'ready', tools, outcome: { unserializable: messageOf(cause) } });
  }
}

const ASK_DECLARATION = askModelContext.toString();

async function ask(surface: BidiSurface, tab: Tab, label: string, call: PageCall | null, op: EngineCall): Promise<Extract<PageAnswer, { state: 'ready' }>> {
  const arg: JsonValue = call === null ? null : { name: call.name, input: call.input };
  const raw = await surface.evaluate(tab, ASK_DECLARATION, localValue(arg), op, label);
  // oxlint-disable-next-line e2e/no-unchecked-json -- serialized by askModelContext above
  const answer = JSON.parse(raw) as PageAnswer;
  if (answer.state === 'ready') return answer;
  if (answer.state === 'insecure') {
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `${label}: this page has no WebMCP because it is not a secure context; serve it on https: or localhost`,
      { retryable: false },
    );
  }
  throw new EngineError(
    'UNSUPPORTED_CAPABILITY',
    `${label}: this browser runs without WebMCP; set bidi({ webmcp: true }), or start a browser the engine attaches to with ${WEBMCP_LAUNCH_ARG}`,
    { retryable: false },
  );
}

/** Lists tools on `tab`, retrying if a navigation replaces the document mid-read. */
async function listTools(surface: BidiSurface, tab: Tab, label: string, op: EngineCall): Promise<Extract<PageAnswer, { state: 'ready' }>> {
  const deadline = waitDeadline(op.timeoutMs);
  let found: Extract<PageAnswer, { state: 'ready' }> | undefined;
  await pollCondition({
    deadline,
    signal: op.signal,
    negated: false,
    evaluate: async () => {
      try {
        found = await ask(surface, tab, label, null, { ...op, timeoutMs: Math.max(1, deadline.remaining()) });
        return true;
      } catch (cause) {
        if (isGone(cause) && !tab.closed) return false;
        throw cause;
      }
    },
    onTimeout: () => new EngineError('OPERATION_TIMEOUT', `${label} timed out while the page was navigating`, { retryable: false }),
  });
  return found!;
}

function missingTool(label: string, name: string, tools: readonly WebMcpTool[]): TestError {
  const available = tools.length === 0 ? 'The page registers no WebMCP tools.' : `Available tools: ${tools.map((tool) => tool.name).join(', ')}.`;
  return new TestError('ACTION_FAILED', `${label}: No WebMCP tool named ${JSON.stringify(name)}. ${available}`);
}

function resultOf(text: string): JsonValue {
  if (text === 'undefined') return null;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- tool result parsed as JSON when valid, else raw text
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/** Creates `context.webmcp` for the active tab of `surface`. */
export function createWebMcp(surface: BidiSurface, step: EngineStepFactory): WebMcp {
  return {
    tools: step({ name: 'context.webmcp.tools' }, async (call) => {
      const label = 'context.webmcp.tools';
      const answer = await listTools(surface, surface.tabFor(call), label, call);
      return answer.tools;
    }),
    callTool: step({ name: 'context.webmcp.callTool', label: (name) => String(name) }, async (call, name: string, input?: { readonly [key: string]: JsonValue } | null) => {
      const label = 'context.webmcp.callTool';
      if (typeof name !== 'string' || name === '') {
        throw new TestError('INVALID_ARGUMENT', `${label}: name must be a non-empty string`);
      }
      validateJsonValue(input, `${label} input`);
      if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
        throw new TestError('INVALID_ARGUMENT', `${label}: input must be an object, got ${Array.isArray(input) ? 'an array' : `a ${typeof input}`}`);
      }
      const tab = surface.tabFor(call);
      const listed = await listTools(surface, tab, label, call);
      if (!listed.tools.some((tool) => tool.name === name)) throw missingTool(label, name, listed.tools);
      call.signal.throwIfAborted();
      let answer: Extract<PageAnswer, { state: 'ready' }>;
      try {
        answer = await ask(surface, tab, label, { name, input: input ?? {} }, call);
      } catch (cause) {
        if (isTimeoutReason(cause)) {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the tool ${JSON.stringify(name)} did not answer in time; it may have run`, { retryable: false, cause });
        }
        if (isGone(cause)) {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the page navigated before the tool ${JSON.stringify(name)} answered; the tool may have run`, { retryable: false, cause });
        }
        throw cause;
      }
      if (answer.outcome === undefined) throw missingTool(label, name, answer.tools);
      if ('threw' in answer.outcome) throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} failed: ${answer.outcome.threw}`);
      if ('unserializable' in answer.outcome) {
        throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} ran, and its result has no JSON form: ${answer.outcome.unserializable}`);
      }
      return resultOf(answer.outcome.text);
    }),
  };
}
