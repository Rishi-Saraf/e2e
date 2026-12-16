import type { Tool, ToolSet } from 'ai';
import { z } from 'zod';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { createGrammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { createSessionCatalog } from '../../src/session-tools/catalog.ts';
import { catalogLine, catalogTool, describeToolDetail, errorResult, firstScreenLine, invokeTool, resultFromOutput, toolJsonSchema } from '../../src/session-tools/tools.ts';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';

const extra = { signal: new AbortController().signal };

// The catalog renders synchronously off the loaded SDK, as it does after the session host primes it.
beforeAll(() => loadAiSdk());

const tap: ToolSet[string] = {
  description: 'Tap or click one node. The result waits for the effect and reports what changed.',
  inputSchema: z.object({ target: z.string().min(1).describe('Node id'), times: z.number().int().optional() }),
  execute: async (input: { target: string }) => `Tapped #${input.target}.`,
};

describe('catalogLine', () => {
  it('shows the name, the argument names with optional ones marked, and the first sentence', () => {
    expect(catalogLine('tap', tap, false)).toBe('- tap {target, times?}: Tap or click one node.');
  });

  it('does not end the sentence at an abbreviation and bounds a run-on sentence', () => {
    const press: ToolSet[string] = { description: 'Send one key (e.g. "Enter", "Escape", "Tab") to one node. More text.', inputSchema: z.object({ key: z.string() }), execute: async () => 'ok' };
    expect(catalogLine('press', press, false)).toBe('- press {key}: Send one key (e.g. "Enter", "Escape", "Tab") to one node.');
    const long: ToolSet[string] = { description: `${'word '.repeat(60)}end`, inputSchema: z.object({}), execute: async () => 'ok' };
    const line = catalogLine('long', long, false);
    expect(line.length).toBeLessThan(200);
    expect(line.endsWith('…')).toBe(true);
  });

  it('redacts a secret that spans the catalog sentence cutoff', () => {
    const secret = 'private. part is not for the catalog';
    const tool = { ...tap, description: `Uses ${secret}. More details.` };
    expect(catalogLine('tap', tool, false, (value) => value.replaceAll(secret, '<secret:token>')))
      .toBe('- tap {target, times?}: Uses <secret:token>.');
  });
});

describe('firstScreenLine', () => {
  const observation = { revision: 'b1', text: '#n1 document "Home"\n #n2 button "Save"', truncated: false, path: '/', viewport: { width: 1280, height: 720 } };

  it('names the screen, says results are changes against it, and points at observe', () => {
    expect(firstScreenLine(new ScreenPresenter(), observation)).toBe(
      'Screen: revision b1, path /, 2 nodes, not listed. Action results report changes against it; call {tool: "observe"} lists its nodes.',
    );
  });

  it('points at screenshot when the screen has no tree to list', () => {
    expect(firstScreenLine(new ScreenPresenter(), { ...observation, text: '[semantic capture unavailable: no nodes were read]', treeUnavailable: true })).toBe(
      'Screen: revision b1, path /, semantic capture unavailable; call {tool: "screenshot"} shows it.',
    );
  });
});

describe('describeToolDetail and toolJsonSchema', () => {
  it('renders the full description and the JSON Schema without the draft marker', () => {
    const detail = describeToolDetail('tap', tap, false);
    expect(detail).toContain('Tap or click one node. The result waits for the effect and reports what changed.');
    expect(detail).toContain('Arguments (JSON Schema):');
    expect(detail).not.toContain('$schema');
    expect(toolJsonSchema(tap)).toMatchObject({
      type: 'object',
      required: ['target'],
      properties: { target: { type: 'string', description: 'Node id' }, times: { type: 'integer' } },
    });
  });
});

describe('invokeTool', () => {
  it('does not run a tool whose request was cancelled while queued', async () => {
    const execute = vi.fn(async () => 'never');
    const reason = new Error('cancelled before dispatch');
    await expect(invokeTool('tap', { ...tap, execute }, { target: 'n4' }, { signal: AbortSignal.abort(reason) })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not run a tool cancelled while its async schema validates', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during validation');
    const execute = vi.fn(async () => 'never');
    const inputSchema = z.object({ target: z.string() }).superRefine(async () => {
      controller.abort(reason);
    });
    await expect(invokeTool('tap', { ...tap, inputSchema, execute }, { target: 'n4' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects wrong arguments before the tool runs, naming the field and pointing at tools', async () => {
    let ran = false;
    const guarded: ToolSet[string] = {
      ...tap,
      execute: async () => {
        ran = true;
        return 'never';
      },
    };
    await expect(invokeTool('tap', guarded, { target: 5 }, extra)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringMatching(/^call tap: target: .*; tools \{tool: "tap"\} shows its arguments$/),
    });
    await expect(invokeTool('tap', guarded, {}, extra)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(ran).toBe(false);
  });

  it('refuses an argument a grammar tool does not declare, before anything is dispatched', async () => {
    const { context, dispatched } = fakeExecutorContext();
    const grammar = createGrammarTools(context);
    await expect(invokeTool('tap', grammar['tap']!, { target: 'n4', force: true }, extra)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'call tap: Unrecognized key: "force"; tools {tool: "tap"} shows its arguments',
    });
    expect(dispatched).toEqual([]);
  });

  it("refuses an argument the session catalog's observe and locate do not declare", async () => {
    const { context, dispatched } = fakeExecutorContext();
    const readAllNow = vi.fn(async () => []);
    const { tools } = createSessionCatalog({
      context,
      screen: new ScreenPresenter(),
      locator: { readAllNow } as never,
      session: {} as never,
      tools: {},
      redaction: { redact: (text) => text, redactCut: (text) => text },
      projectRoot: '/project',
      attemptDir: '/project/.e2e/results/attempt',
      recorder: undefined,
      warn: () => undefined,
    });
    await expect(invokeTool('observe', tools['observe']!, { verbose: true }, extra)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'call observe: Unrecognized key: "verbose"; tools {tool: "observe"} shows its arguments',
    });
    await expect(invokeTool('locate', tools['locate']!, { role: 'button', selector: '#save' }, extra)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'call locate: Unrecognized key: "selector"; tools {tool: "locate"} shows its arguments',
    });
    expect(dispatched).toEqual([]);
    expect(readAllNow).not.toHaveBeenCalled();
  });

  it('resolves only own catalog names, and serves a project tool named like an inherited member', () => {
    const { context } = fakeExecutorContext();
    const warn = vi.fn();
    const catalog = createSessionCatalog({
      context,
      screen: new ScreenPresenter(),
      locator: {} as never,
      session: {} as never,
      tools: { toString: defineTool(tap, { mutates: false }) },
      redaction: { redact: (text) => text, redactCut: (text) => text },
      projectRoot: '/project',
      recorder: undefined,
      warn,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(catalog.project.has('toString')).toBe(true);
    expect(catalogTool(catalog, 'toString')).toBeDefined();
    expect(catalogTool(catalog, 'constructor')).toBeUndefined();
    expect(catalogTool(catalog, '__proto__')).toBeUndefined();
  });

  it('omits locate, test_lines, and per-action locator probes when testLines is false', async () => {
    const { context: base } = fakeExecutorContext();
    const observation = { revision: 'b1', text: '#n4 button "Save"', truncated: false, viewport: { width: 800, height: 600 } };
    const context = {
      ...base,
      observe: async () => observation,
      actions: { ...base.actions, tap: async () => undefined },
    };
    const readAllNow = vi.fn(async () => []);
    const { tools } = createSessionCatalog({
      context,
      screen: new ScreenPresenter(),
      locator: { readAllNow, operation: () => ({ signal: extra.signal, timeoutMs: 5_000, origin: 'test' }) } as never,
      session: { artifacts: {} } as never,
      tools: {},
      redaction: { redact: (text) => text, redactCut: (text) => text },
      projectRoot: '/project',
      recorder: undefined,
      testLines: false,
      warn: () => undefined,
    });
    expect(tools['locate']).toBeUndefined();
    expect(tools['test_lines']).toBeUndefined();
    expect(tools['activate']).toBeUndefined();
    const tapped = await invokeTool('tap', tools['tap']!, { target: 'n4' }, extra);
    const text = tapped.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(text).toContain('Tapped #n4.');
    expect(text).not.toContain('Test line:');
    expect(text).not.toContain('No test line:');
    expect(readAllNow).not.toHaveBeenCalled();
  });

  it('exposes activate when the session has addressable windows, attaches screenshots in pixel mode, and re-observes on failure', async () => {
    const { context: base } = fakeExecutorContext();
    const pixels = { data: new Uint8Array([1, 2, 3, 4]), mediaType: 'image/png' as const, width: 800, height: 600, maskedRegionCount: 0, scale: 1 };
    const observeCalls: Array<{ pixels?: boolean | undefined } | undefined> = [];
    let rev = 0;
    const context = {
      ...base,
      observe: async (options?: { readonly pixels?: boolean }) => {
        observeCalls.push(options);
        rev += 1;
        return {
          revision: `b${String(rev)}`,
          text: '#n1 window "Inspector"',
          truncated: false,
          viewport: { width: 800, height: 600 },
          ...(options?.pixels === true ? { pixels } : {}),
        };
      },
    };
    const focused: { id: string; foreground?: boolean }[] = [];
    const failedCauses: unknown[] = [];
    let screens = [{ id: 'w-1', title: 'Notes' }, { id: 'w-2', title: 'Inspector' }];
    let activeId: string | undefined = 'w-2';
    const screen = new ScreenPresenter();
    const { tools, readOnly } = createSessionCatalog({
      context,
      screen,
      locator: {
        readAllNow: async () => [],
        operation: () => ({ signal: extra.signal, timeoutMs: 5_000, origin: 'test' }),
      },
      session: {
        artifacts: {},
        windows: {
          addressable: true,
          list: async () => ({ screens, primaryId: screens[0]?.id, activeId }),
          focus: async (id, _op, opts) => {
            focused.push({ id, ...(opts?.foreground === undefined ? {} : { foreground: opts.foreground }) });
          },
        },
      },
      tools: {},
      redaction: { redact: (text) => text, redactCut: (text) => text },
      projectRoot: '/project',
      recorder: undefined,
      onActionFailed: (cause) => failedCauses.push(cause),
      warn: () => undefined,
    });
    expect(tools['activate']).toBeDefined();
    expect(readOnly.has('activate')).toBe(false);
    const result = await invokeTool('activate', tools['activate']!, {}, extra);
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(result.isError).not.toBe(true);
    expect(focused).toEqual([{ id: 'w-2', foreground: true }]);
    expect(text).toMatch(/^Activated window "Inspector"\.\nNo test line: foreground activation has no test equivalent\./);
    const draft = await invokeTool('test_lines', tools['test_lines']!, {}, extra);
    const draftText = draft.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(draftText).toContain('// activate: no test line: foreground activation has no test equivalent');

    // Once screenshot enables pixel mode, activate attaches a fresh screenshot on both success and failure.
    await invokeTool('screenshot', tools['screenshot']!, {}, extra);
    expect(screen.showingPixels).toBe(true);
    const withImage = await invokeTool('activate', tools['activate']!, {}, extra);
    expect(withImage.isError).not.toBe(true);
    expect(withImage.content.some((part) => part.type === 'image')).toBe(true);

    screens = [];
    activeId = undefined;
    const failed = await invokeTool('activate', tools['activate']!, {}, extra);
    expect(failed.isError).toBe(true);
    const failedText = failed.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(failedText).toContain('activate failed: ACTION_FAILED: no open window to activate');
    expect(failedText).toContain('Screen');
    expect(failed.content.some((part) => part.type === 'image')).toBe(true);
    expect(failedCauses).toHaveLength(1);
    expect(observeCalls.at(-1)?.pixels).toBe(true);
  });

  it('lets a tool failure propagate with its code, for the host to render', async () => {
    const failing: ToolSet[string] = {
      description: 'Capture a fresh observation.',
      inputSchema: z.object({}),
      execute: async () => {
        throw new TestError('LOCATOR_NOT_FOUND', 'no observation has been captured yet');
      },
    };
    await expect(invokeTool('observe', failing, {}, extra)).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
  });

  it('refuses a tool without an execute function', async () => {
    const inert: ToolSet[string] = { description: 'x', inputSchema: z.object({}) };
    await expect(invokeTool('inert', inert, {}, extra)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});

describe('resultFromOutput', () => {
  const plain: Tool = { description: 'x', inputSchema: z.object({}) };

  it('passes text through and serializes structured output as JSON', async () => {
    expect(await resultFromOutput(plain, 'Done.')).toEqual({ content: [{ type: 'text', text: 'Done.' }] });
    expect(await resultFromOutput(plain, { ok: true })).toEqual({ content: [{ type: 'text', text: '{\n  "ok": true\n}' }] });
    expect(await resultFromOutput(plain, undefined)).toEqual({ content: [{ type: 'text', text: 'Done.' }] });
  });

  it('renders a toModelOutput file part as an image, the way the device screenshot tool does', async () => {
    const screenshot: Tool = {
      ...plain,
      toModelOutput: ({ output }) =>
        (output as { png?: string }).png === undefined
          ? { type: 'text', value: 'Screenshot withheld: UNSUPPORTED_CAPABILITY' }
          : { type: 'content', value: [{ type: 'file', data: { type: 'data', data: (output as { png: string }).png }, mediaType: 'image/png' }] },
    };
    expect(await resultFromOutput(screenshot, { png: 'AAAA' })).toEqual({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
    expect(await resultFromOutput(screenshot, { withheld: 'UNSUPPORTED_CAPABILITY' })).toEqual({
      content: [{ type: 'text', text: 'Screenshot withheld: UNSUPPORTED_CAPABILITY' }],
    });
  });

  it('hands the call arguments to a renderer that reads its input', async () => {
    const echo: Tool = {
      description: 'x',
      inputSchema: z.object({ label: z.string() }),
      toModelOutput: ({ input, output }) => ({ type: 'text', value: `${(input as { label: string }).label}: ${String(output)}` }),
    };
    expect(await resultFromOutput(echo, 42, { label: 'answer' })).toEqual({ content: [{ type: 'text', text: 'answer: 42' }] });
  });
});

describe('errorResult', () => {
  it('prefixes runner errors with their code and leaves foreign errors as their message', () => {
    expect(errorResult(new TestError('ACTION_FAILED', 'covered'))).toEqual({ content: [{ type: 'text', text: 'ACTION_FAILED: covered' }], isError: true });
    expect(errorResult(new Error('boom'))).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true });
  });
});
