import { describe, expect, it, vi } from 'vitest';
import { ActionDispatcher } from '../../src/agent/action-dispatcher.ts';
import { describeAction } from '../../src/agent/actions.ts';
import type { ActionContext, ExecutorObservation } from '../../src/agent/executor.ts';
import { grammarTools } from '../../src/agent/primitives.ts';
import { reportsScreenChange, ScreenPresenter, screenKindForPlatform } from '../../src/agent/screen-update.ts';
import type { Engine, EngineRuntime, EngineSessionHandle } from '../../src/engine/index.ts';
import { createHandleSession } from '../../src/engine/session.ts';

function screen(revision: string, lines: readonly string[], extra: Partial<ExecutorObservation> = {}): ExecutorObservation {
  return {
    revision,
    text: lines.join('\n'),
    truncated: false,
    viewport: { width: 1280, height: 720 },
    ...extra,
  };
}

const DOC = [
  '#root window "Untitled"',
  ' #n1 textbox "Document"',
  ' #n2 button "Save"',
];

describe('screenKindForPlatform', () => {
  it('uses window for desktop and Electron targets and tab otherwise', () => {
    for (const platform of ['macos', 'windows', 'linux', 'electron', 'desktop', 'macOS']) {
      expect(screenKindForPlatform(platform)).toBe('window');
    }
    for (const platform of ['web', 'ios', 'android', undefined]) {
      expect(screenKindForPlatform(platform)).toBe('tab');
    }
  });
});

describe('ScreenPresenter with window terminology', () => {
  it('names windows instead of tabs in headers, open/switch/close notices, and loop-guard change checks', () => {
    const presenter = new ScreenPresenter({ screenKind: 'window' });
    presenter.initial(screen('b1', DOC, { path: 'TextEdit › Untitled' }));

    const opened = presenter.update(
      screen('b2', DOC, { path: 'TextEdit › Untitled', tabs: { count: 2, active: 1 } }),
      { lead: 'Pressed Meta+n.', expectChange: true },
    );
    expect(opened).toContain(
      'Pressed Meta+n.\n\nThe app opened a new window (window 2 of 2). The screen still shows window 1; use switch_tab to see it. Screen unchanged since revision b1 (re-observed as revision b2, path TextEdit › Untitled, window 1 of 2)',
    );

    const second = ['#root window "Untitled 2"', ' #n1 textbox "Document"'];
    const switched = presenter.update(
      screen('b3', second, { path: 'TextEdit › Untitled 2', tabs: { count: 2, active: 2 } }),
      { lead: 'Switched to window 2.' },
    );
    expect(switched).toContain('The screen shows window 2 of 2 now. Current screen (revision b3, path TextEdit › Untitled 2, window 2 of 2, 2 nodes):');

    const twoMore = presenter.update(
      screen('b4', second, { path: 'TextEdit › Untitled 2', tabs: { count: 4, active: 2 } }),
      { lead: 'Observed.' },
    );
    expect(twoMore).toContain('The app opened 2 new windows (windows 3 to 4 of 4). The screen still shows window 2; use switch_tab to see one.');
    expect(reportsScreenChange(twoMore)).toBe(true);

    const closedMany = presenter.update(screen('b5', DOC, { path: 'TextEdit › Untitled' }), { lead: 'Observed.' });
    expect(closedMany).toContain('The other windows closed; the screen shows the one window still open. Current screen (revision b5, path TextEdit › Untitled, 3 nodes):');
    expect(reportsScreenChange(closedMany)).toBe(true);

    const observedOpen = presenter.update(screen('b6', DOC, { path: 'TextEdit › Untitled', tabs: { count: 2, active: 1 } }), { lead: 'Observed.' });
    expect(reportsScreenChange(observedOpen)).toBe(true);
    const observedSwitch = presenter.update(screen('b7', second, { path: 'TextEdit › Untitled 2', tabs: { count: 2, active: 2 } }), { lead: 'Observed.' });
    expect(reportsScreenChange(observedSwitch)).toBe(true);
    const closedOne = presenter.update(screen('b8', DOC, { path: 'TextEdit › Untitled' }), { lead: 'Observed.' });
    expect(closedOne).toContain('The other window closed; the screen shows the one window still open.');
    expect(reportsScreenChange(closedOne)).toBe(true);
  });

  it('uses window in unlisted summaries on desktop targets and keeps tab on web targets', () => {
    const observation = screen('b1', DOC, { path: 'TextEdit › Untitled', tabs: { count: 2, active: 1 } });
    expect(new ScreenPresenter({ screenKind: 'window' }).unlisted(observation)).toBe(
      'revision b1, path TextEdit › Untitled, window 1 of 2, 3 nodes',
    );
    expect(new ScreenPresenter({ screenKind: 'tab' }).unlisted(observation)).toBe(
      'revision b1, path TextEdit › Untitled, tab 1 of 2, 3 nodes',
    );
  });

  it('describes switch_tab and close_tab in window terms on desktop targets while keeping the tool names', async () => {
    const switchTab = vi.fn(async () => undefined);
    const closeTab = vi.fn(async () => undefined);
    const context: ActionContext = {
      target: { name: 'macos', platform: 'macos', verbs: new Set(['switchTab', 'closeTab']), tapModifiers: false },
      step: { kind: 'act', secrets: [] },
      budgets: { runTool: async (_call, body) => body() },
      observe: async () => screen('b1', DOC, { path: 'TextEdit › Untitled', tabs: { count: 2, active: 2 } }),
      attachScreenshot: async () => 'shot-1',
      actions: { switchTab, closeTab } as unknown as ActionContext['actions'],
    };
    const tools = grammarTools(context);
    expect(tools['switch_tab']?.description).toContain('Show another open window.');
    expect(tools['switch_tab']?.description).not.toContain('stays in the background');
    expect(tools['close_tab']?.description).toContain('Close an open window, numbered as switch_tab counts them.');
    expect(tools['close_tab']?.description).toContain("app's focused window");
    const switched = await tools['switch_tab']!.execute!({ tab: 2 }, { toolCallId: 's1', messages: [], context: undefined });
    const switchedText = typeof switched === 'string' ? switched : switched.text;
    expect(switchedText).toContain('Switched to window 2.');
    expect(switchedText).toContain('window 2 of 2');
    const closed = await tools['close_tab']!.execute!({ tab: 2 }, { toolCallId: 'c1', messages: [], context: undefined });
    const closedText = typeof closed === 'string' ? closed : closed.text;
    expect(closedText).toContain('Closed window 2.');

    // Electron uses window wording with background-opening and opener-return semantics; web keeps tab wording.
    const electronTools = grammarTools({ ...context, target: { ...context.target, name: 'electron', platform: 'electron' } });
    expect(electronTools['switch_tab']?.description).toContain('A window the app opens stays in the background');
    expect(electronTools['close_tab']?.description).toContain('window that opened it');
    const webTools = grammarTools({ ...context, target: { ...context.target, name: 'web', platform: 'web' } });
    expect(webTools['switch_tab']?.description).toContain('Show another open tab.');
    expect(webTools['close_tab']?.description).toContain('Close an open tab');
  });

  it('uses platform screen terminology in session switch/close errors and action summaries', async () => {
    const redaction = { redact: (text: string) => text, redactCut: (text: string) => text };
    expect(describeAction({ name: 'switchTab', tab: 1 }, redaction, 'window').summary).toBe('switch to window 2');
    expect(describeAction({ name: 'closeTab', tab: 0 }, redaction, 'window').summary).toBe('close window 1');
    expect(describeAction({ name: 'switchTab', tab: 1 }, redaction, 'tab').summary).toBe('switch to tab 2');

    const openSession = async (platform: Engine['platform'], count: number) => {
      const screens = Array.from({ length: count }, (_, idx) => ({ id: `w-${String(idx + 1)}`, title: `W${String(idx + 1)}` }));
      const handle: EngineSessionHandle = {
        observe: async () => ({ root: { ref: { id: 'root', revision: '' }, role: 'window' }, viewport: { width: 800, height: 600 } }),
        screens: {
          list: async () => ({ screens, primaryId: screens[0]?.id, activeId: screens[0]?.id }),
          focus: async () => undefined,
          close: async () => undefined,
        },
        dispose: async () => undefined,
      };
      const engine: Engine = {
        name: `test-${platform}`,
        version: '0.0.0',
        platform,
      };
      const runtime: EngineRuntime = { launch: async () => handle, dispose: async () => undefined };
      const adapter = createHandleSession({ engine, targetName: platform, artifactsDir: '/tmp' });
      const signal = new AbortController().signal;
      await adapter.open(runtime, { signal });
      return { session: adapter.session, call: { signal, timeoutMs: 5_000, origin: 'agent' as const } };
    };

    const mac = await openSession('macos', 1);
    await expect(mac.session.app.switchTab(1, mac.call)).rejects.toThrow('there is no window 2: 1 is open');
    await expect(mac.session.app.closeTab(0, mac.call)).rejects.toThrow('the last open window cannot be closed');
    const macTwo = await openSession('macos', 2);
    await expect(macTwo.session.app.closeTab(2, macTwo.call)).rejects.toThrow('there is no window 3: 2 are open');

    const electron = await openSession('electron', 1);
    await expect(electron.session.app.switchTab(1, electron.call)).rejects.toThrow('there is no window 2: 1 is open');
    await expect(electron.session.app.closeTab(0, electron.call)).rejects.toThrow('the last open window cannot be closed');

    const web = await openSession('web', 1);
    await expect(web.session.app.switchTab(1, web.call)).rejects.toThrow('there is no tab 2: 1 is open');
    await expect(web.session.app.closeTab(0, web.call)).rejects.toThrow('the last open tab cannot be closed');

    // ActionDispatcher validates 1-based screen numbers with platform-specific terminology too.
    const dispatcherFor = (platform: string) =>
      new ActionDispatcher(
        { target: { name: platform, platform, verbs: new Set(['switchTab', 'closeTab']), tapModifiers: false } } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
    await expect(dispatcherFor('macos').actions.switchTab(0)).rejects.toThrow('switchTab requires a window number from 1');
    await expect(dispatcherFor('electron').actions.closeTab(0)).rejects.toThrow('closeTab requires a window number from 1');
    await expect(dispatcherFor('web').actions.switchTab(0)).rejects.toThrow('switchTab requires a tab number from 1');
  });
});
