import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext, ExecutorActions, ExecutorObservation, ExecutorObserveOptions, ExecutorPixels, ExecutorVerb } from '../../src/agent/executor.ts';
import { grammarTools } from '../../src/agent/primitives.ts';
import { isScreenOutput } from '../../src/agent/screen-update.ts';
import { defineEngine, type EngineCall, type PointerActionKind } from '../../src/engine/index.ts';
import { createHandleSession } from '../../src/engine/session.ts';
import { TestError } from '../../src/internal/errors.ts';

const PIXELS: ExecutorPixels = {
  data: new Uint8Array([137, 80, 78, 71]),
  mediaType: 'image/png',
  width: 800,
  height: 600,
  scale: 1,
  maskedRegionCount: 0,
};

const CALL_OPTIONS = { toolCallId: 'call-1', messages: [], context: undefined };
const ENGINE_CALL: EngineCall = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' };

/** Builds a minimal `ActionContext` and records the `pixels` flag of every `observe` call. */
function makeContext(overrides: {
  readonly verbs?: readonly ExecutorVerb[];
  readonly actions?: Partial<ExecutorActions>;
} = {}) {
  let revision = 0;
  const pixelRequests: boolean[] = [];
  const observe = vi.fn(async (options?: ExecutorObserveOptions): Promise<ExecutorObservation> => {
    revision += 1;
    const requested = options?.pixels === true;
    pixelRequests.push(requested);
    return {
      revision: `b${String(revision)}`,
      text: '#n1 window "App"\n #n2 button "Save"\n #n3 textbox "Name"\n #n4 combobox "Plan"',
      truncated: false,
      viewport: { width: 800, height: 600 },
      ...(requested ? { pixels: PIXELS } : {}),
    };
  });
  const noop = async () => undefined;
  const actions: ExecutorActions = {
    tap: noop,
    doubleTap: noop,
    longPress: noop,
    secondaryTap: noop,
    hover: noop,
    type: noop,
    typeSecret: noop,
    press: noop,
    select: noop,
    check: noop,
    drag: noop,
    scrollTo: noop,
    scrollUntil: noop,
    upload: noop,
    scroll: noop,
    navigate: noop,
    back: noop,
    resize: noop,
    switchTab: noop,
    closeTab: noop,
    tapAt: async (point) => ({ point, summary: `Tapped the point (${String(point.x)}, ${String(point.y)}).` }),
    hoverAt: async (point) => ({ point, summary: `Hovered over the point (${String(point.x)}, ${String(point.y)}).` }),
    dragAt: async (from, to) => ({ from, to, summary: `Dragged from (${String(from.x)}, ${String(from.y)}) to (${String(to.x)}, ${String(to.y)}).` }),
    swipeAt: async (from, to) => ({ from, to, summary: `Swiped from (${String(from.x)}, ${String(from.y)}) to (${String(to.x)}, ${String(to.y)}).` }),
    typeText: noop,
    pressKey: noop,
    dismissKeyboard: noop,
    hitTest: async (point) => ({ point, summary: `nothing the screen lists is at (${String(point.x)}, ${String(point.y)})` }),
    ...overrides.actions,
  };
  const verbs = new Set<ExecutorVerb>(
    overrides.verbs ?? ['tap', 'hover', 'type', 'press', 'select', 'drag', 'tapAt', 'hoverAt', 'dragAt', 'typeText', 'pressKey'],
  );
  const context: ActionContext = {
    target: { name: 'desktop', platform: 'macos', verbs, tapModifiers: false },
    step: { kind: 'act', secrets: [] },
    budgets: { runTool: async (_call, body) => body() },
    observe,
    actions,
    attachScreenshot: async () => 'shot',
  };
  return { context, pixelRequests };
}

describe('point action screenshot payloads', () => {
  it('omits redundant PNGs when point tools act on listed controls and attaches PNGs on unlisted content', async () => {
    const { context, pixelRequests } = makeContext({
      actions: {
        tapAt: async (point) =>
          point.x < 100
            ? { point, target: { id: 'n2' }, summary: 'Tapped #n2 button "Save", the control at (50, 50).' }
            : { point, summary: 'Tapped the point (300, 300); no listed control is there.' },
        hoverAt: async (point) =>
          point.x < 100
            ? { point, target: { id: 'n2' }, summary: 'Hovered over #n2 button "Save", the control at (50, 50).' }
            : { point, summary: 'Hovered over the point (300, 300); no listed control is there.' },
        dragAt: async (from, to) =>
          from.x < 100 && to.x < 100
            ? { from, to, source: { id: 'n2' }, destination: { id: 'n3' }, summary: 'Dragged #n2 onto #n3.' }
            : { from, to, summary: 'Dragged between bare points.' },
        hitTest: async (point) =>
          point.x < 100
            ? { point, control: { id: 'n3' }, summary: '#n3 textbox "Name", the control at (50, 50)' }
            : { point, summary: 'nothing the screen lists is at (300, 300)' },
      },
    });
    const tools = grammarTools(context);

    // Enter pixel mode via screenshot.
    const shot = await tools['screenshot']!.execute!({}, CALL_OPTIONS);
    expect(isScreenOutput(shot)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);

    // Listed control hits omit redundant screenshots.
    for (const [name, input] of [
      ['tap_at', { x: 50, y: 50 }],
      ['hover_at', { x: 50, y: 50 }],
      ['drag_at', { x: 50, y: 50, to_x: 60, to_y: 60 }],
      ['type_at', { x: 50, y: 50, value: 'ada' }],
      ['press_at', { x: 50, y: 50, key: 'Enter' }],
      ['select_at', { x: 50, y: 50, value: 'Pro' }],
    ] as const) {
      const result = await tools[name]!.execute!(input, CALL_OPTIONS);
      expect(typeof result, `${name} on listed control returns text only`).toBe('string');
      expect(pixelRequests.at(-1), `${name} on listed control skips pixel capture`).toBe(false);
    }

    // Unlisted content hits still attach visual feedback.
    for (const [name, input] of [
      ['tap_at', { x: 300, y: 300 }],
      ['hover_at', { x: 300, y: 300 }],
      ['drag_at', { x: 300, y: 300, to_x: 400, to_y: 400 }],
      ['type_at', { x: 300, y: 300, value: 'hi' }],
      ['press_at', { x: 300, y: 300, key: 'Enter' }],
    ] as const) {
      const result = await tools[name]!.execute!(input, CALL_OPTIONS);
      expect(isScreenOutput(result), `${name} on unlisted content attaches pixels`).toBe(true);
      expect(pixelRequests.at(-1), `${name} on unlisted content captures pixels`).toBe(true);
    }
  });

  it('omits redundant PNGs when a point tool fails before touching unlisted content, but attaches one after tapping unlisted content', async () => {
    const { context, pixelRequests } = makeContext({
      actions: {
        tapAt: async (point) => {
          if (point.x === 100) {
            throw new TestError(
              'UNSUPPORTED_CAPABILITY',
              'the point (100, 100) is on nothing the screen lists and this engine taps listed nodes only; tap a node by id instead, or reopen with physicalInput: true',
            );
          }
          return { point, summary: 'Tapped the point (300, 300); no listed control is there.' };
        },
        typeText: async () => {
          throw new TestError('NOT_ACTIONABLE', 'no field has keyboard focus');
        },
      },
    });
    const tools = grammarTools(context);
    await tools['screenshot']!.execute!({}, CALL_OPTIONS);

    // Refusal before touching unlisted content: no redundant PNG.
    const refusedTap = await tools['tap_at']!.execute!({ x: 100, y: 100 }, CALL_OPTIONS);
    expect(typeof refusedTap).toBe('string');
    expect(refusedTap).toContain('UNSUPPORTED_CAPABILITY');
    expect(refusedTap).toContain('physicalInput: true');
    expect(pixelRequests.at(-1)).toBe(false);

    const refusedType = await tools['type_at']!.execute!({ x: 100, y: 100, value: 'hello' }, CALL_OPTIONS);
    expect(typeof refusedType).toBe('string');
    expect(refusedType).toContain('physicalInput: true');
    expect(pixelRequests.at(-1)).toBe(false);

    const refusedSelect = await tools['select_at']!.execute!({ x: 100, y: 100, value: 'Pro' }, CALL_OPTIONS);
    expect(typeof refusedSelect).toBe('string');
    expect(pixelRequests.at(-1)).toBe(false);

    // Failure after actually tapping unlisted content keeps visual feedback.
    const failedAfterTap = await tools['type_at']!.execute!({ x: 300, y: 300, value: 'hello' }, CALL_OPTIONS);
    expect(isScreenOutput(failedAfterTap)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);
  });
});

describe('HandleSession pointerActionHint', () => {
  it('forwards engine pointerActionHint and includes it when performAt refuses an undeclared kind', async () => {
    const hintText = 'reopen with physicalInput: true to enable coordinate pointer actions';
    const engine = defineEngine({
      name: 'hinted',
      version: '1.0.0',
      platform: 'macos',
      start: async () => ({
        launch: async () => ({
          actions: { kinds: ['tap'] },
          perform: async () => undefined,
          pointerActionHint: (kind: PointerActionKind) => (kind === 'tap' ? hintText : undefined),
          dispose: async () => undefined,
        }),
        dispose: async (_options) => undefined,
      }),
    });
    const runtime = await engine.start!({
      app: { declared: {} },
      projectRoot: process.cwd(),
      headed: false,
      signal: ENGINE_CALL.signal,
      onEvent: () => undefined,
    });
    const handleSession = createHandleSession({ engine, targetName: 'desktop', artifactsDir: tmpdir() });
    await handleSession.open(runtime, { signal: ENGINE_CALL.signal });
    const { session } = handleSession;
    expect(session.pointerActionHint?.('tap')).toBe(hintText);
    expect(session.pointerActionHint?.('dragTo')).toBeUndefined();
    await expect(session.performAt({ x: 100, y: 100 }, { kind: 'tap' }, ENGINE_CALL)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(hintText),
    });
    await expect(session.performAt({ x: 100, y: 100 }, { kind: 'dragTo', target: { x: 200, y: 200 } }, ENGINE_CALL)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.not.stringContaining(hintText),
    });
    await session.close(ENGINE_CALL);
    await runtime.dispose({ signal: ENGINE_CALL.signal });
  });
});
