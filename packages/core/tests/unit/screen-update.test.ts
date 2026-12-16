import { describe, expect, it, vi } from 'vitest';
import type { ActionContext, ExecutorObservation } from '../../src/agent/executor.ts';
import { grammarTools } from '../../src/agent/primitives.ts';
import { reportsScreenChange, ScreenPresenter, screenKindForPlatform } from '../../src/agent/screen-update.ts';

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
    expect(tools['close_tab']?.description).toContain('Close an open window, numbered as switch_tab counts them.');
    const switched = await tools['switch_tab']!.execute!({ tab: 2 }, { toolCallId: 's1', messages: [], context: undefined });
    const switchedText = typeof switched === 'string' ? switched : switched.text;
    expect(switchedText).toContain('Switched to window 2.');
    expect(switchedText).toContain('window 2 of 2');
    const closed = await tools['close_tab']!.execute!({ tab: 2 }, { toolCallId: 'c1', messages: [], context: undefined });
    const closedText = typeof closed === 'string' ? closed : closed.text;
    expect(closedText).toContain('Closed window 2.');
  });
});
