/**
 * `screen.webMcp` over CDP: lists and invokes tools registered through the
 * page's `document.modelContext` / `navigator.modelContext`.
 */

import type { JsonValue } from '@e2e-dev/core';
import { EngineError, isTimeoutReason, TestError, validateJsonValue, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { WebMcp, WebMcpTool } from '../webmcp.ts';
import { NAV_RACE_PATTERN, translateCdpError } from './errors.ts';
import { isClassified, message } from '../support.ts';
import type { CdpPage } from './page-target.ts';

const WEBMCP_LAUNCH_ARG = '--enable-features=WebMCP';

interface PageCall {
  readonly name: string;
  readonly input: unknown;
}

type PageOutcome = { readonly threw: string } | { readonly unserializable: string } | { readonly text: string };
type PageAnswer =
  | { readonly state: 'absent' | 'insecure' }
  | { readonly state: 'ready'; readonly tools: readonly WebMcpTool[]; readonly outcome?: PageOutcome };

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

/** Runs in the page's main world to query or invoke WebMCP tools. Self-contained. */
async function askModelContext(call: PageCall | null): Promise<PageAnswer> {
  const holders: readonly object[] = [document, navigator];
  let modelContext: PageModelContext | undefined;
  for (const holder of holders) {
    if (modelContext === undefined && 'modelContext' in holder && holder.modelContext != null) {
      modelContext = holder.modelContext as PageModelContext;
    }
  }
  const context = modelContext;
  if (context?.getTools === undefined || (context.invokeTool === undefined && context.executeTool === undefined)) {
    return { state: isSecureContext ? 'absent' : 'insecure' };
  }
  const own = (await context.getTools()).filter((tool) => !('window' in tool) || tool.window === window);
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
  if (call === null || tool === undefined) return { state: 'ready', tools };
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
    return { state: 'ready', tools, outcome: { threw: messageOf(cause) } };
  }
  try {
    return { state: 'ready', tools, outcome: { text: text ?? textOf(resolved) } };
  } catch (cause) {
    return { state: 'ready', tools, outcome: { unserializable: messageOf(cause) } };
  }
}

async function askPage(page: CdpPage, label: string, call: PageCall | null): Promise<Extract<PageAnswer, { state: 'ready' }>> {
  const answer = await page.evaluateMainWorld<PageAnswer>(`(${askModelContext.toString()})(${JSON.stringify(call)})`);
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
    `${label}: this browser runs without WebMCP; set web({ webMcp: true }), or start a browser the engine attaches to with ${WEBMCP_LAUNCH_ARG}`,
    { retryable: false },
  );
}

function missingTool(label: string, name: string, tools: readonly WebMcpTool[]): TestError {
  const available = tools.length === 0 ? 'The page registers no WebMCP tools.' : `Available tools: ${tools.map((tool) => tool.name).join(', ')}.`;
  return new TestError('ACTION_FAILED', `${label}: No WebMCP tool named ${JSON.stringify(name)}. ${available}`);
}

function resultOf(text: string): JsonValue {
  if (text === 'undefined') return null;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- WebMCP returns JSON text or plain text
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/** Creates `screen.webMcp` bound to a CDP surface tab runner. */
export function createCdpWebMcp(
  runOnTab: <T>(
    call: EngineCall,
    label: string,
    work: (page: CdpPage, operation: EngineCall) => Promise<T>,
    translate?: (cause: unknown, label: string) => Error,
  ) => Promise<T>,
  step: EngineStepFactory,
): WebMcp {
  return {
    listTools: step({ name: 'screen.webMcp.listTools' }, async (operationCall) => {
      const label = 'screen.webMcp.listTools';
      const answer = await runOnTab(operationCall, label, (page) => askPage(page, label, null));
      return answer.tools;
    }),
    callTool: step({ name: 'screen.webMcp.callTool', label: (name) => String(name) }, async (operationCall, name: string, input?: { readonly [key: string]: JsonValue } | null) => {
      const label = 'screen.webMcp.callTool';
      if (typeof name !== 'string' || name === '') {
        throw new TestError('INVALID_ARGUMENT', `${label}: name must be a non-empty string`);
      }
      validateJsonValue(input, `${label} input`);
      if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
        throw new TestError('INVALID_ARGUMENT', `${label}: input must be an object, got ${Array.isArray(input) ? 'an array' : `a ${typeof input}`}`);
      }
      const call: PageCall = { name, input: input ?? {} };
      let called = false;
      const answer = await runOnTab(
        operationCall,
        label,
        async (page, operation) => {
          const listed = await askPage(page, label, null);
          if (!listed.tools.some((tool) => tool.name === name)) throw missingTool(label, name, listed.tools);
          operation.signal.throwIfAborted();
          called = true;
          return askPage(page, label, call);
        },
        (cause, opLabel) => {
          if (!called) return translateCdpError(cause, opLabel);
          if (isTimeoutReason(cause)) {
            return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${opLabel}: the tool ${JSON.stringify(name)} did not answer in time; it may have run`, {
              retryable: false,
              cause,
            });
          }
          if (!isClassified(cause) && NAV_RACE_PATTERN.test(message(cause))) {
            return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${opLabel}: the page navigated before the tool ${JSON.stringify(name)} answered; the tool may have run`, {
              retryable: false,
              cause,
            });
          }
          return translateCdpError(cause, opLabel);
        },
      );
      if (answer.outcome === undefined) throw missingTool(label, name, answer.tools);
      if ('threw' in answer.outcome) throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} failed: ${answer.outcome.threw}`);
      if ('unserializable' in answer.outcome) {
        throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} ran, and its result has no JSON form: ${answer.outcome.unserializable}`);
      }
      return resultOf(answer.outcome.text);
    }),
  };
}
