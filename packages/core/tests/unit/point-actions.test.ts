import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext, ExecutorActions, ExecutorObservation, ExecutorObserveOptions, ExecutorPixels, ExecutorVerb } from '../../src/agent/executor.ts';
import { grammarTools } from '../../src/agent/primitives.ts';
import { isScreenOutput } from '../../src/agent/screen-update.ts';
import { defineEngine, EngineError, type EngineCall, type PointerActionKind } from '../../src/engine/index.ts';
import { createHandleSession } from '../../src/engine/session.ts';
import { TestError } from '../../src/internal/errors.ts';

function makePixels(marker: number): ExecutorPixels {
  return {
    data: new Uint8Array([137, 80, 78, 71, marker]),
    mediaType: 'image/png',
    width: 800,
    height: 600,
    scale: 1,
    maskedRegionCount: 0,
  };
}

const CALL_OPTIONS = { toolCallId: 'call-1', messages: [], context: undefined };
const ENGINE_CALL: EngineCall = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' };

/** Builds a minimal `ActionContext` and records the `pixels` flag of every `observe` call. */
function makeContext(overrides: {
  readonly verbs?: readonly ExecutorVerb[];
  readonly actions?: Partial<ExecutorActions>;
  readonly frame?: () => number;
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
      ...(requested ? { pixels: makePixels(overrides.frame?.() ?? 1) } : {}),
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
  it('omits redundant PNGs when point tools resolve by id to listed controls on an engine without bare pointer actions', async () => {
    const { context, pixelRequests } = makeContext({
      verbs: ['tap', 'hover', 'type', 'press', 'select', 'drag', 'typeText', 'pressKey'],
      actions: {
        tapAt: async (point) => ({ point, target: { id: 'n2' }, summary: 'Tapped #n2 button "Save", the control at (50, 50).' }),
        hoverAt: async (point) => ({ point, target: { id: 'n2' }, summary: 'Hovered over #n2 button "Save", the control at (50, 50).' }),
        dragAt: async (from, to) => ({ from, to, source: { id: 'n2' }, destination: { id: 'n3' }, summary: 'Dragged #n2 onto #n3.' }),
        hitTest: async (point) => ({ point, control: { id: 'n3' }, summary: '#n3 textbox "Name", the control at (50, 50)' }),
      },
    });
    const tools = grammarTools(context);

    // Enter pixel mode via screenshot.
    const shot = await tools['screenshot']!.execute!({}, CALL_OPTIONS);
    expect(isScreenOutput(shot)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);

    for (const [name, input] of [
      ['tap_at', { x: 50, y: 50 }],
      ['hover_at', { x: 50, y: 50 }],
      ['drag_at', { x: 50, y: 50, to_x: 60, to_y: 60 }],
      ['type_at', { x: 50, y: 50, value: 'ada' }],
      ['press_at', { x: 50, y: 50, key: 'Enter' }],
      ['select_at', { x: 50, y: 50, value: 'Pro' }],
    ] as const) {
      const result = await tools[name]!.execute!(input, CALL_OPTIONS);
      expect(typeof result, `${name} resolved by id returns text only`).toBe('string');
      expect(pixelRequests.at(-1), `${name} resolved by id skips pixel capture`).toBe(false);
    }
  });

  it('attaches fresh PNGs for bare-point tap_at/hover_at/drag_at even inside a listed control, while keeping by-id type_at/press_at/select_at text-only', async () => {
    let frame = 1;
    const { context, pixelRequests } = makeContext({
      frame: () => frame,
      actions: {
        tapAt: async (point) => {
          frame += 1;
          return point.x < 100
            ? { point, target: { id: 'n2' }, summary: 'Tapped the point (50, 50) inside #n2 button "Save".' }
            : { point, summary: 'Tapped the point (300, 300); no listed control is there.' };
        },
        hoverAt: async (point) => {
          frame += 1;
          return point.x < 100
            ? { point, target: { id: 'n2' }, summary: 'Hovered over the point (50, 50) inside #n2 button "Save".' }
            : { point, summary: 'Hovered over the point (300, 300); no listed control is there.' };
        },
        dragAt: async (from, to) => {
          frame += 1;
          return from.x < 100 && to.x < 100
            ? { from, to, source: { id: 'n2' }, destination: { id: 'n3' }, summary: 'Dragged from (50, 50) to (60, 60).' }
            : { from, to, summary: 'Dragged between bare points.' };
        },
        hitTest: async (point) =>
          point.x < 100
            ? { point, control: { id: 'n3' }, summary: '#n3 textbox "Name", the control at (50, 50)' }
            : { point, summary: 'nothing the screen lists is at (300, 300)' },
      },
    });
    const tools = grammarTools(context);
    await tools['screenshot']!.execute!({}, CALL_OPTIONS);

    // Bare-point verbs always capture fresh pixels, even when the coordinate falls inside a listed control's rect.
    for (const [name, input] of [
      ['tap_at', { x: 50, y: 50 }],
      ['hover_at', { x: 50, y: 50 }],
      ['drag_at', { x: 50, y: 50, to_x: 60, to_y: 60 }],
      ['tap_at', { x: 300, y: 300 }],
      ['hover_at', { x: 300, y: 300 }],
      ['drag_at', { x: 300, y: 300, to_x: 400, to_y: 400 }],
      ['type_at', { x: 300, y: 300, value: 'hi' }],
      ['press_at', { x: 300, y: 300, key: 'Enter' }],
    ] as const) {
      const result = await tools[name]!.execute!(input, CALL_OPTIONS);
      expect(isScreenOutput(result), `${name} at (${String(input.x)}, ${String(input.y)}) attaches pixels`).toBe(true);
      expect(pixelRequests.at(-1), `${name} captures pixels`).toBe(true);
    }

    // Node-resolved type_at / press_at / select_at still omit redundant PNGs.
    for (const [name, input] of [
      ['type_at', { x: 50, y: 50, value: 'ada' }],
      ['press_at', { x: 50, y: 50, key: 'Enter' }],
      ['select_at', { x: 50, y: 50, value: 'Pro' }],
    ] as const) {
      const result = await tools[name]!.execute!(input, CALL_OPTIONS);
      expect(typeof result, `${name} on listed control returns text only`).toBe('string');
      expect(pixelRequests.at(-1), `${name} on listed control skips pixel capture`).toBe(false);
    }
  });

  it('keeps fresh screenshots when type_at falls back to the keyboard on an unfillable listed node', async () => {
    let frame = 1;
    const { context, pixelRequests } = makeContext({
      frame: () => frame,
      actions: {
        hitTest: async (point) => ({ point, control: { id: 'n2' }, summary: '#n2 button "Canvas Pad", the control at (50, 50)' }),
        type: async () => {
          throw new TestError('ACTION_FAILED', 'fill failed', {
            cause: new EngineError('NOT_ACTIONABLE', 'node is not an input', { retryable: false }),
          });
        },
        typeText: async () => {
          frame += 1;
        },
      },
    });
    const tools = grammarTools(context);
    await tools['screenshot']!.execute!({}, CALL_OPTIONS);

    const typed = await tools['type_at']!.execute!({ x: 50, y: 50, value: 'yo' }, CALL_OPTIONS);
    expect(isScreenOutput(typed)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);
    if (isScreenOutput(typed)) {
      expect(typed.text).toContain('is not an input; tapped it to focus it and typed through the keyboard');
      expect(typed.text).toContain('the screenshot changed');
    }
  });

  it('omits PNGs on pre-dispatch refusals, but keeps PNGs on post-dispatch and ACTION_MAY_HAVE_COMMITTED failures', async () => {
    const { context: noBareContext, pixelRequests: noBarePixels } = makeContext({
      verbs: ['tap', 'hover', 'type', 'press', 'select', 'drag', 'typeText', 'pressKey'],
      actions: {
        tapAt: async () => {
          throw new TestError(
            'UNSUPPORTED_CAPABILITY',
            'the point (100, 100) is on nothing the screen lists and this engine taps listed nodes only; tap a node by id instead, or reopen with physicalInput: true',
          );
        },
      },
    });
    const noBareTools = grammarTools(noBareContext);
    await noBareTools['screenshot']!.execute!({}, CALL_OPTIONS);

    const refusedTap = await noBareTools['tap_at']!.execute!({ x: 100, y: 100 }, CALL_OPTIONS);
    expect(typeof refusedTap).toBe('string');
    expect(refusedTap).toContain('UNSUPPORTED_CAPABILITY');
    expect(refusedTap).toContain('physicalInput: true');
    expect(noBarePixels.at(-1)).toBe(false);

    const refusedType = await noBareTools['type_at']!.execute!({ x: 100, y: 100, value: 'hello' }, CALL_OPTIONS);
    expect(typeof refusedType).toBe('string');
    expect(refusedType).toContain('physicalInput: true');
    expect(noBarePixels.at(-1)).toBe(false);

    const refusedSelect = await noBareTools['select_at']!.execute!({ x: 100, y: 100, value: 'Pro' }, CALL_OPTIONS);
    expect(typeof refusedSelect).toBe('string');
    expect(noBarePixels.at(-1)).toBe(false);

    // Uncertain commit or post-dispatch error keeps visual feedback across every bare-point verb.
    let frame = 1;
    const uncertain = () => {
      frame += 1;
      return Promise.reject(
        new TestError('ACTION_FAILED', 'pointer action failed', {
          cause: new EngineError('ACTION_MAY_HAVE_COMMITTED', 'input may have reached the app', { retryable: false }),
        }),
      );
    };
    const unreachable = () => {
      frame += 1;
      return Promise.reject(new EngineError('APP_UNREACHABLE', 'window closed after dispatch', { retryable: false }));
    };
    const { context: bareContext, pixelRequests: barePixels } = makeContext({
      frame: () => frame,
      verbs: ['tap', 'hover', 'type', 'press', 'select', 'drag', 'tapAt', 'hoverAt', 'dragAt', 'typeText', 'pressKey'],
      actions: {
        tapAt: uncertain,
        hoverAt: unreachable,
        dragAt: uncertain,
      },
    });
    const bareTools = grammarTools(bareContext);
    await bareTools['screenshot']!.execute!({}, CALL_OPTIONS);

    for (const [name, input] of [
      ['tap_at', { x: 300, y: 300 }],
      ['hover_at', { x: 300, y: 300 }],
      ['drag_at', { x: 300, y: 300, to_x: 400, to_y: 400 }],
      ['type_at', { x: 300, y: 300, value: 'hello' }],
      ['press_at', { x: 300, y: 300, key: 'Enter' }],
    ] as const) {
      const failed = await bareTools[name]!.execute!(input, CALL_OPTIONS);
      expect(isScreenOutput(failed), `${name} preserves screenshot on post-dispatch failure`).toBe(true);
      expect(barePixels.at(-1), `${name} captures pixels on post-dispatch failure`).toBe(true);
    }

    // swipe_at also preserves screenshots on ACTION_MAY_HAVE_COMMITTED.
    const { context: swipeContext, pixelRequests: swipePixels } = makeContext({
      frame: () => frame,
      verbs: ['tap', 'swipeAt'],
      actions: { swipeAt: uncertain },
    });
    const swipeTools = grammarTools(swipeContext);
    await swipeTools['screenshot']!.execute!({}, CALL_OPTIONS);
    const failedSwipe = await swipeTools['swipe_at']!.execute!({ x: 300, y: 300, to_x: 100, to_y: 300 }, CALL_OPTIONS);
    expect(isScreenOutput(failedSwipe)).toBe(true);
    expect(swipePixels.at(-1)).toBe(true);
  });

  it('attaches a fresh PNG and updates the baseline when keyboard validation or refusal fails after a completed focus tap', async () => {
    let frame = 1;
    const { context, pixelRequests } = makeContext({
      frame: () => frame,
      actions: {
        tapAt: async (point) => {
          if (point.x === 300) frame = 2;
          return { point, summary: `Tapped the point (${String(point.x)}, ${String(point.y)}).` };
        },
        pressKey: async (key) => {
          if (key === 'NotAKey') throw new TestError('INVALID_ARGUMENT', 'press key "NotAKey" is not a key');
          throw new TestError('UNSUPPORTED_CAPABILITY', `cannot send key "${key}"`);
        },
      },
    });
    const tools = grammarTools(context);
    await tools['screenshot']!.execute!({}, CALL_OPTIONS);

    // Focus tap repaints frame 1 -> 2, then pressKey fails with INVALID_ARGUMENT.
    const invalidPress = await tools['press_at']!.execute!({ x: 300, y: 300, key: 'NotAKey' }, CALL_OPTIONS);
    expect(isScreenOutput(invalidPress)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);
    if (isScreenOutput(invalidPress)) expect(invalidPress.text).toContain('the screenshot changed');

    // A subsequent no-op tap sees frame 2 === frame 2 and reports no change instead of crediting the earlier focus tap.
    const noOp = await tools['tap_at']!.execute!({ x: 350, y: 350 }, CALL_OPTIONS);
    expect(isScreenOutput(noOp)).toBe(true);
    if (isScreenOutput(noOp)) {
      expect(noOp.text).not.toContain('the screenshot changed');
      expect(noOp.text).toContain('The screen did not change');
    }

    // Same for UNSUPPORTED_CAPABILITY on pressKey after a focus tap.
    frame = 3;
    const unsupportedPress = await tools['press_at']!.execute!({ x: 300, y: 300, key: '+' }, CALL_OPTIONS);
    expect(isScreenOutput(unsupportedPress)).toBe(true);
    expect(pixelRequests.at(-1)).toBe(true);

    // Listed-node keyboard fallback: tap completes, then typeText fails with UNSUPPORTED_CAPABILITY.
    let fallbackFrame = 1;
    const { context: fbContext, pixelRequests: fbPixels } = makeContext({
      frame: () => fallbackFrame,
      actions: {
        hitTest: async (point) => ({ point, control: { id: 'n2' }, summary: '#n2 button "Pad", the control at (50, 50)' }),
        type: async () => {
          throw new TestError('ACTION_FAILED', 'fill failed', {
            cause: new EngineError('NOT_ACTIONABLE', 'node is not an input', { retryable: false }),
          });
        },
        tap: async () => {
          fallbackFrame = 2;
        },
        typeText: async () => {
          throw new TestError('UNSUPPORTED_CAPABILITY', 'keyboard input refused');
        },
      },
    });
    const fbTools = grammarTools(fbContext);
    await fbTools['screenshot']!.execute!({}, CALL_OPTIONS);
    const failedFallback = await fbTools['type_at']!.execute!({ x: 50, y: 50, value: 'yo' }, CALL_OPTIONS);
    expect(isScreenOutput(failedFallback)).toBe(true);
    expect(fbPixels.at(-1)).toBe(true);
    if (isScreenOutput(failedFallback)) expect(failedFallback.text).toContain('the screenshot changed');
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
