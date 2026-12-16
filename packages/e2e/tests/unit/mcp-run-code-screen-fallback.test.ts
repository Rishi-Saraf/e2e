/**
 * Interactive `run_code` screen fallback: while the first screen is open,
 * `screen` stays pinned to `FIRST_SCREEN` even if another window takes focus.
 * Once an app closes its startup window while another window is open (such as
 * TextEdit closing its Open dialog when a new document opens), `run_code`'s
 * `screen` falls back to the active open window while `attempt.client.screen`
 * (real `e2e run` test semantics) remains strictly pinned to `FIRST_SCREEN`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineEngine, FIRST_SCREEN, resolveExpression, TestError, type EngineCall, type SemanticNode } from '@e2e-dev/core/engine';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { startHost, type StandaloneHost } from '@e2e-dev/core/lib/run/standalone';
import { openInteractiveSession } from '../../src/agent/interactive-session.ts';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { createSessionCatalog } from '../../src/session-tools/catalog.ts';
import { runCodeSession } from '../../src/session-tools/run-code.ts';
import { invokeTool, sessionScreen } from '../../src/session-tools/tools.ts';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';

interface WindowState {
  readonly id: string;
  title: string;
  text: string;
  readonly buttonName: string;
  taps: number;
}

/**
 * In-memory desktop-like windowed engine modeling an app that opens on a
 * startup dialog (`Open`) and replaces it with a new document window
 * (`Untitled`) when `ControlOrMeta+n` is pressed or `New Document` is tapped.
 */
function createStartupWindowEngine() {
  let seq = 1;
  let firstId: string | undefined;
  let firstClosed = false;
  let activeId: string | undefined;
  const open: WindowState[] = [];
  const keyboardEvents: { readonly windowId: string; readonly method: 'press' | 'type'; readonly value: string }[] = [];

  const addWindow = (title: string, buttonName: string, focus = false): WindowState => {
    const id = `win-${String(seq++)}`;
    const win: WindowState = { id, title, text: '', buttonName, taps: 0 };
    if (open.length === 0) {
      firstId = id;
      firstClosed = false;
      activeId = id;
    } else if (focus) {
      activeId = id;
    }
    open.push(win);
    return win;
  };

  const closeWindowById = (id: string): void => {
    const index = open.findIndex((each) => each.id === id);
    if (index === -1) return;
    open.splice(index, 1);
    if (id === firstId) {
      firstId = undefined;
      firstClosed = open.length > 0;
    }
    if (open.length === 0) {
      firstId = undefined;
      firstClosed = false;
      activeId = undefined;
    } else if (activeId === id) {
      activeId = open.at(-1)?.id;
    }
  };

  const replaceStartupWithDocument = (title = 'Untitled'): WindowState => {
    const previous = activeId;
    const doc = addWindow(title, 'Save', true);
    if (previous !== undefined) closeWindowById(previous);
    return doc;
  };

  const resolveWindow = (screenId: string | undefined): WindowState => {
    if (screenId === undefined) {
      const current = open.find((each) => each.id === activeId) ?? open[0];
      if (current === undefined) throw new TestError('ACTION_FAILED', 'no window is open');
      return current;
    }
    if (screenId === FIRST_SCREEN) {
      if (firstClosed || firstId === undefined) {
        throw new TestError('ACTION_FAILED', 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones');
      }
      const first = open.find((each) => each.id === firstId);
      if (first === undefined) {
        throw new TestError('ACTION_FAILED', 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones');
      }
      return first;
    }
    const found = open.find((each) => each.id === screenId);
    if (found === undefined) throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
    return found;
  };

  const treeOf = (win: WindowState): SemanticNode => ({
    ref: { id: `${win.id}:root`, revision: '1' },
    role: 'window',
    name: win.title,
    children: [
      { ref: { id: `${win.id}:editor`, revision: '1' }, role: 'textbox', name: 'Document', value: win.text, text: win.text, states: { focused: true } },
      { ref: { id: `${win.id}:action`, revision: '1' }, role: 'button', name: win.buttonName },
    ],
  });

  const engine = defineEngine({
    name: 'fake-desktop',
    version: '0.0.0',
    platform: 'macos',
    async start() {
      return {
        async launch() {
          return {
            actions: { kinds: ['tap', 'fill'] as const },
            async openApp() {
              open.length = 0;
              firstId = undefined;
              firstClosed = false;
              activeId = undefined;
              addWindow('Open', 'New Document', true);
            },
            async closeApp() {
              open.length = 0;
              firstId = undefined;
              firstClosed = false;
              activeId = undefined;
            },
            async observe(_options, call: EngineCall) {
              const win = resolveWindow(call.screenId);
              return { root: treeOf(win), viewport: { width: 800, height: 600 }, location: `TextEdit › ${win.title}` };
            },
            async locate(expression, call: EngineCall) {
              const win = resolveWindow(call.screenId);
              return resolveExpression(expression, [treeOf(win)]);
            },
            async perform(ref, action, call: EngineCall) {
              const win = resolveWindow(call.screenId);
              if (action.kind === 'fill' && ref.id === `${win.id}:editor`) {
                win.text = action.value;
                return;
              }
              if (action.kind === 'tap' && ref.id === `${win.id}:action`) {
                win.taps += 1;
                if (win.buttonName === 'New Document') replaceStartupWithDocument('Untitled');
                return;
              }
              throw new TestError('ACTION_FAILED', `unexpected action ${action.kind} on ${ref.id}`);
            },
            keyboard: {
              async press({ key }, call: EngineCall) {
                const win = resolveWindow(call.screenId);
                keyboardEvents.push({ windowId: win.id, method: 'press', value: key });
                if (key === 'ControlOrMeta+n') replaceStartupWithDocument('Untitled');
              },
              async type({ text, replace }, call: EngineCall) {
                const win = resolveWindow(call.screenId);
                keyboardEvents.push({ windowId: win.id, method: 'type', value: text });
                win.text = replace === true ? text : `${win.text}${text}`;
              },
            },
            screens: {
              async list() {
                return {
                  screens: open.map((win) => ({ id: win.id, title: win.title, location: `TextEdit › ${win.title}` })),
                  primaryId: firstId,
                  activeId,
                };
              },
              async focus({ id }) {
                const win = resolveWindow(id);
                activeId = win.id;
              },
              async close({ id }) {
                const win = resolveWindow(id);
                closeWindowById(win.id);
              },
            },
            extend: () => ({
              screen: (_shown, step) => ({
                customTitle: step({ name: 'screen.customTitle', kind: 'resource' }, async (call) => resolveWindow(call.screenId).title),
              }),
            }),
            async dispose() {
              open.length = 0;
            },
          };
        },
        async dispose() {},
      };
    },
  });

  return { engine, open, keyboardEvents, addWindow, closeWindowById, replaceStartupWithDocument };
}

interface Harness {
  readonly attempt: AutomationSession;
  readonly host: StandaloneHost;
  readonly commands: ReturnType<typeof openInteractiveSession>;
  readonly callTool: (name: string, args?: Record<string, unknown>) => Promise<{ readonly text: string; readonly failed: boolean }>;
  readonly runCode: (code: string) => Promise<{ readonly text: string; readonly failed: boolean }>;
  readonly testLines: () => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Opens a standalone MCP-like session harness with `run_code`, single-action tools, and `test_lines`. */
async function openHarness(engine: ReturnType<typeof createStartupWindowEngine>['engine']): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-run-code-fallback-'));
  const signal = new AbortController().signal;
  const config = resolveConfig(
    { targets: [{ name: 'desktop', engine, app: { bundleId: 'com.apple.TextEdit' } }], cache: 'off' },
    { projectRoot: dir, env: {} },
  );
  const target = config.targets[0]!;
  const host = await startHost({ config, target, headed: false, signal, services: {} });
  const attempt = await launchSession(host, {
    signal,
    timeoutMs: 30_000,
    output: (id) => ({ testId: 'session:desktop', segments: ['mcp', id], artifactsRoot: dir }),
  });
  await attempt.client.app.open();
  const commands = openInteractiveSession(attempt.agentRuntime, undefined, 30_000);
  const presenter = sessionScreen();
  const runCode = runCodeSession(attempt);
  const catalog = createSessionCatalog({
    context: commands.context,
    screen: presenter,
    session: attempt.session,
    tools: {},
    redaction: { redact: attempt.agentRuntime.redact, redactCut: attempt.agentRuntime.redactCut },
    projectRoot: dir,
    attemptDir: attempt.artifactsDir,
    recorder: undefined,
    locator: LocatorEngine.create({
      session: attempt.session,
      budget: attempt.budget,
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      actionTimeout: config.actionTimeout,
      assertionTimeout: config.assertionTimeout,
    }),
    warn: () => undefined,
    runCode,
  });
  await commands.run('observe', () => catalog.context.observe());

  const textOf = (result: Awaited<ReturnType<typeof invokeTool>>): string =>
    result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');

  const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<{ readonly text: string; readonly failed: boolean }> => {
    const tool = catalog.tools[name]!;
    const result = await commands.run(name, () => invokeTool(name, tool, args, { signal }));
    return { text: textOf(result), failed: result.isError === true };
  };

  const invokeRunCode = (code: string): Promise<{ readonly text: string; readonly failed: boolean }> => callTool('run_code', { code });

  const testLines = async (): Promise<string> => (await callTool('test_lines')).text;

  const cleanup = async (): Promise<void> => {
    await commands.close().catch(() => undefined);
    await attempt.close().catch(() => undefined);
    await host.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);

  return { attempt, host, commands, callTool, runCode: invokeRunCode, testLines, cleanup };
}

describe('run_code startup-window replacement fallback', () => {
  it('keeps run_code screen usable after a single-action press closes the startup dialog and opens a document window', async () => {
    const fake = createStartupWindowEngine();
    const { attempt, callTool, runCode, testLines } = await openHarness(fake.engine);

    // Single-action press (like TextEdit Cmd+N) closes the Open dialog and opens Untitled.
    const pressed = await callTool('press', { key: 'ControlOrMeta+n' });
    expect(pressed.failed, pressed.text).toBe(false);
    expect(fake.open.map((win) => win.title)).toEqual(['Untitled']);

    // Deterministic test fixture (`attempt.client.screen`) remains strictly pinned to FIRST_SCREEN.
    await expect(attempt.client.screen.getByRole('textbox').count()).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/the first screen, the one `screen` stays on, has closed/),
    });

    // Interactive `run_code` falls back cleanly to the active open document window.
    const result = await runCode(`
const same = screen === context.screen && app === context.app;
const title = await screen.title();
const custom = await screen.customTitle();
await screen.keyboard.type('Hello TextEdit');
await screen.getByRole('textbox', 'Document').fill('Edited body');
await expect(screen).toHaveTitle('Untitled');
await expect(screen.getByRole('textbox', 'Document')).toHaveValue('Edited body');
const tree = await screen.tree();
return { same, title, custom, closed: await screen.isClosed(), active: await screen.isActive(), hasUntitled: tree.includes('Untitled') };
`);
    expect(result.failed, result.text).toBe(false);
    expect(result.text).toContain('Returned: {"same":true,"title":"Untitled","custom":"Untitled","closed":false,"active":true,"hasUntitled":true}');
    expect(fake.open[0]?.text).toBe('Edited body');

    // Recorded non-read lines carry guidance for deterministic test files; reads stay excluded.
    const drafted = await testLines();
    expect(drafted).toContain("await screen.keyboard.type('Hello TextEdit'); // the first screen closed; in a test take the new screen with context.waitForScreen() or context.screens()");
    expect(drafted).toContain("await screen.getByRole('textbox', 'Document').fill('Edited body'); // the first screen closed; in a test take the new screen with context.waitForScreen() or context.screens()");
    expect(drafted).toContain("await expect(screen).toHaveTitle('Untitled'); // the first screen closed; in a test take the new screen with context.waitForScreen() or context.screens()");
    expect(drafted).not.toContain('screen.title()');
    expect(drafted).not.toContain('screen.isClosed()');
  });

  it('keeps screen usable within the same run_code call when an action closes the startup dialog and opens a new window', async () => {
    const fake = createStartupWindowEngine();
    const { runCode, testLines } = await openHarness(fake.engine);

    const result = await runCode(`
const before = await screen.title();
await screen.getByRole('button', 'New Document').tap();
const after = await screen.title();
await screen.keyboard.type('Typed right after');
await expect(screen.getByRole('button', 'Save')).toBeVisible();
return { before, after };
`);
    expect(result.failed, result.text).toBe(false);
    expect(result.text).toContain('Returned: {"before":"Open","after":"Untitled"}');
    expect(fake.open[0]?.text).toBe('Typed right after');

    const drafted = await testLines();
    // The tap ran while the first screen was still open, so it carries no fallback comment.
    expect(drafted).toContain("await screen.getByRole('button', 'New Document').tap();\n");
    // Lines after the startup window closed carry the fallback guidance comment.
    expect(drafted).toContain("await screen.keyboard.type('Typed right after'); // the first screen closed; in a test take the new screen with context.waitForScreen() or context.screens()");
  });

  it('follows chained startup window replacements (splash -> open dialog -> document)', async () => {
    const fake = createStartupWindowEngine();
    const { runCode } = await openHarness(fake.engine);

    fake.replaceStartupWithDocument('Welcome');
    expect((await runCode('return await screen.title();')).text).toContain('Returned: "Welcome"');

    fake.replaceStartupWithDocument('Document 1');
    const result = await runCode(`
await screen.keyboard.type('Third window');
return await screen.title();
`);
    expect(result.failed, result.text).toBe(false);
    expect(result.text).toContain('Returned: "Document 1"');
    expect(fake.open[0]?.text).toBe('Third window');
  });

  it('keeps screen pinned to the first window while it is still open even when another window takes focus', async () => {
    const fake = createStartupWindowEngine();
    const { runCode, testLines } = await openHarness(fake.engine);

    fake.addWindow('Inspector', 'Inspect', true);
    const result = await runCode(`
const title = await screen.title();
const custom = await screen.customTitle();
await screen.keyboard.type('Still on first');
return { title, custom, active: await screen.isActive(), closed: await screen.isClosed() };
`);
    expect(result.failed, result.text).toBe(false);
    expect(result.text).toContain('Returned: {"title":"Open","custom":"Open","active":false,"closed":false}');
    expect(fake.open[0]?.text).toBe('Still on first');
    expect(fake.open[1]?.text).toBe('');

    const drafted = await testLines();
    expect(drafted).toContain("await screen.keyboard.type('Still on first');\n");
    expect(drafted).not.toContain('the first screen closed');
  });

  it('keeps explicit context.screens() handles pinned and closes the fallback screen cleanly', async () => {
    const fake = createStartupWindowEngine();
    const { runCode } = await openHarness(fake.engine);

    fake.replaceStartupWithDocument('Untitled');
    const pinnedClosed = await runCode(`
const [doc] = await context.screens();
await doc.close();
try {
  await doc.title();
  return 'unexpected';
} catch (error) {
  return { code: error.code, screenClosed: await screen.isClosed() };
}
`);
    expect(pinnedClosed.failed, pinnedClosed.text).toBe(false);
    expect(pinnedClosed.text).toContain('Returned: {"code":"ACTION_FAILED","screenClosed":true}');

    // Opening a fresh window after closing all windows resets FIRST_SCREEN.
    fake.addWindow('Fresh', 'Save', true);
    const reopened = await runCode(`
await screen.close();
return await screen.isClosed();
`);
    expect(reopened.failed, reopened.text).toBe(false);
    expect(reopened.text).toContain('Returned: true');
  });
});
