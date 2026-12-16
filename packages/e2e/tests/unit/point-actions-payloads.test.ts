/**
 * Point-addressed actions on desktop-style handles:
 * - Hitting an unlisted point without bare-point pointer actions surfaces the
 *   engine's actionable `pointerActionHint` (e.g. `physicalInput: true`) and
 *   avoids attaching a redundant screenshot PNG on the refusal.
 * - Point actions that resolve by id to a listed accessibility node omit
 *   redundant full-window PNG screenshots, while bare-point actions and
 *   unlisted-content actions still attach visual feedback.
 */

import { encodeSync } from '@swc/anyfiles-image';
import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, type ObservationPixels, type PointerActionKind } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

const PHYSICAL_HINT = 'reopen with physicalInput: true (desktop({ physicalInput: true })) to enable coordinate pointer actions on unlisted content';

function solidPng(shade: number): ObservationPixels {
  return {
    data: new Uint8Array(encodeSync({ width: 400, height: 400, data: new Uint8Array(400 * 400 * 4).fill(shade) }, { format: 'png' })),
    mediaType: 'image/png',
    scale: 1,
  };
}

const FRAME_A = solidPng(255);
const FRAME_B = solidPng(128);

const SCREEN_NODES = [
  { ref: { id: 'btn', revision: '' }, role: 'button', name: 'Inspect', rect: { x: 10, y: 10, width: 100, height: 30 } },
  { ref: { id: 'input', revision: '' }, role: 'textbox', name: 'Filter', rect: { x: 10, y: 50, width: 200, height: 30 } },
  { ref: { id: 'select', revision: '' }, role: 'combobox', name: 'Mode', rect: { x: 10, y: 90, width: 140, height: 30 } },
];

describe('desktop-style point actions and screenshot payloads', () => {
  it('surfaces pointerActionHint on unlisted point verbs without physicalInput, and skips redundant PNGs on refusals and by-id listed hits', async () => {
    const pixelsByTurn: number[] = [];
    let currentTurn = -1;
    const performed: string[] = [];
    const engine = defineEngine({
      name: 'desktop-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'hover', 'fill', 'press', 'selectOption', 'dragTo'] },
        perform: async (ref, action) => {
          performed.push(`${action.kind}:${ref.id}`);
        },
        keyboard: {
          type: async () => undefined,
          press: async () => undefined,
        },
        pointerActionHint: (kind: PointerActionKind) =>
          kind === 'tap' || kind === 'hover' || kind === 'dragTo' ? PHYSICAL_HINT : undefined,
        observe: async (options) => {
          if (options?.pixels === true && currentTurn >= 0) {
            pixelsByTurn[currentTurn] = (pixelsByTurn[currentTurn] ?? 0) + 1;
          }
          return snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: FRAME_A, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      currentTurn = n;
      pixelsByTurn[n] = 0;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      // Listed button -> resolved by id, no PNG.
      if (n === 1) return [{ toolName: 'tap_at', input: { x: 50, y: 25 } }];
      // Unlisted canvas point -> refused with physicalInput hint, no PNG.
      if (n === 2) return [{ toolName: 'tap_at', input: { x: 300, y: 300 } }];
      // Listed textbox -> filled by id, no PNG.
      if (n === 3) return [{ toolName: 'type_at', input: { x: 50, y: 65, value: 'cpu' } }];
      // Unlisted point for type_at -> refused with physicalInput hint, no PNG.
      if (n === 4) return [{ toolName: 'type_at', input: { x: 300, y: 300, value: 'hi' } }];
      // Unlisted point for hover_at -> refused with physicalInput hint, no PNG.
      if (n === 5) return [{ toolName: 'hover_at', input: { x: 300, y: 300 } }];
      // Unlisted point for press_at -> refused with physicalInput hint, no PNG.
      if (n === 6) return [{ toolName: 'press_at', input: { x: 300, y: 300, key: 'Enter' } }];
      // Unlisted drag_at -> refused with physicalInput hint, no PNG.
      if (n === 7) return [{ toolName: 'drag_at', input: { x: 300, y: 300, to_x: 350, to_y: 350 } }];
      // Listed combobox -> selected by id, no PNG.
      if (n === 8) return [{ toolName: 'select_at', input: { x: 50, y: 105, value: 'Fast' } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'checked point actions' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await fixtures.agent.act('test desktop point actions');

    // `screen.tapAt` also surfaces the engine's hint when pointerActions lacks 'tap'.
    await expect(fixtures.screen.tapAt({ x: 300, y: 300 })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('physicalInput: true'),
    });
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    expect(performed).toEqual(['tap:btn', 'fill:input', 'selectOption:select']);
    // loopCalls[1] receives the result of call 0 (`screenshot`).
    expect(loopCalls[1]!.lastToolResult).toContain('"type":"file"');
    // loopCalls[2] receives call 1 (`tap_at` on listed button): resolved by id, no PNG.
    expect(loopCalls[2]!.lastToolResult).toMatch(/Tapped #\S+ button "Inspect", the control at \(50, 25\)\./);
    expect(loopCalls[2]!.lastToolResult).not.toContain('"type":"file"');
    // loopCalls[3] receives call 2 (`tap_at` on unlisted point): hint included, no PNG.
    expect(loopCalls[3]!.lastToolResult).toContain('UNSUPPORTED_CAPABILITY');
    expect(loopCalls[3]!.lastToolResult).toContain('physicalInput: true');
    expect(loopCalls[3]!.lastToolResult).not.toContain('"type":"file"');
    // loopCalls[4] receives call 3 (`type_at` on listed textbox): filled by id, no PNG.
    expect(loopCalls[4]!.lastToolResult).toMatch(/Typed into #\S+ textbox "Filter", the control at \(50, 65\)\./);
    expect(loopCalls[4]!.lastToolResult).not.toContain('"type":"file"');
    // loopCalls[5..8] receive calls 4..7 (unlisted type_at, hover_at, press_at, drag_at): hint included, no PNG.
    for (const idx of [5, 6, 7, 8]) {
      expect(loopCalls[idx]!.lastToolResult).toContain('UNSUPPORTED_CAPABILITY');
      expect(loopCalls[idx]!.lastToolResult).toContain('physicalInput: true');
      expect(loopCalls[idx]!.lastToolResult).not.toContain('"type":"file"');
    }
    // loopCalls[9] receives call 8 (`select_at` on listed combobox): selected by id, no PNG.
    expect(loopCalls[9]!.lastToolResult).toMatch(/Selected "Fast" in #\S+ combobox "Mode"/);
    expect(loopCalls[9]!.lastToolResult).not.toContain('"type":"file"');
    // Only call 0 (`screenshot`) requested pixels from the engine; calls 1-8 requested none.
    expect(pixelsByTurn[0]).toBeGreaterThan(0);
    expect(pixelsByTurn.slice(1, 9)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('attaches fresh PNGs for bare-point tap_at and post-dispatch failures with physicalInput enabled, while omitting PNGs for by-id type_at/press_at', async () => {
    const pixelsByTurn: number[] = [];
    let currentTurn = -1;
    let frame = FRAME_A;
    let inputValue = '';
    const pointerCalls: string[] = [];
    const engine = defineEngine({
      name: 'desktop-physical-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'fill', 'press'] },
        perform: async (_ref, action) => {
          if (action.kind === 'fill') inputValue = action.value;
          if (action.kind === 'press') inputValue = `${inputValue}!`;
        },
        pointerActions: { kinds: ['tap', 'hover'] },
        performAt: async (point, action) => {
          pointerCalls.push(`${action.kind}@${String(point.x)},${String(point.y)}`);
          if (point.x === 350) {
            frame = solidPng(64);
            throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'pointer ack timed out after dispatch', { retryable: false });
          }
          frame = point.x === 50 ? solidPng(200) : FRAME_B;
        },
        observe: async (options) => {
          if (options?.pixels === true && currentTurn >= 0) {
            pixelsByTurn[currentTurn] = (pixelsByTurn[currentTurn] ?? 0) + 1;
          }
          const nodes = SCREEN_NODES.map((node) =>
            node.ref.id === 'input' && inputValue !== '' ? { ...node, value: inputValue } : node,
          );
          return snapshot(nodes, options?.pixels === true ? { pixels: frame, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      currentTurn = n;
      pixelsByTurn[n] = 0;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      // Listed textbox resolved by id -> no redundant PNG.
      if (n === 1) return [{ toolName: 'type_at', input: { x: 50, y: 65, value: 'cpu' } }];
      // Listed textbox press resolved by id -> no redundant PNG.
      if (n === 2) return [{ toolName: 'press_at', input: { x: 50, y: 65, key: 'Enter' } }];
      // Bare-point tap inside a listed button -> dispatched via performAt, fresh PNG attached.
      if (n === 3) return [{ toolName: 'tap_at', input: { x: 50, y: 25 } }];
      // Bare-point tap on unlisted canvas -> fresh PNG attached.
      if (n === 4) return [{ toolName: 'tap_at', input: { x: 300, y: 300 } }];
      // Bare-point tap that fails with ACTION_MAY_HAVE_COMMITTED -> fresh PNG attached.
      if (n === 5) return [{ toolName: 'tap_at', input: { x: 350, y: 350 } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await fixtures.agent.act('test physicalInput point actions');
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    expect(pointerCalls).toEqual(['tap@50,25', 'tap@300,300', 'tap@350,350']);
    // Calls 1 & 2 (`type_at`, `press_at` on listed textbox) omitted redundant PNGs.
    expect(loopCalls[2]!.lastToolResult).not.toContain('"type":"file"');
    expect(loopCalls[3]!.lastToolResult).not.toContain('"type":"file"');
    // Calls 3, 4 & 5 (`tap_at` bare-point inside button, unlisted, and uncertain-commit failure) attached PNGs.
    expect(loopCalls[4]!.lastToolResult).toContain('"type":"file"');
    expect(loopCalls[5]!.lastToolResult).toContain('"type":"file"');
    expect(loopCalls[6]!.lastToolResult).toContain('"type":"file"');
    expect(loopCalls[6]!.lastToolResult).toContain('pointer ack timed out after dispatch');
    expect(loopCalls[6]!.lastToolResult).toContain('the screenshot changed');
    expect(pixelsByTurn[0]).toBeGreaterThan(0);
    expect(pixelsByTurn[1]).toBe(0);
    expect(pixelsByTurn[2]).toBe(0);
    expect(pixelsByTurn[3]).toBeGreaterThan(0);
    expect(pixelsByTurn[4]).toBeGreaterThan(0);
    expect(pixelsByTurn[5]).toBeGreaterThan(0);
  });

  it('rejects a same-turn verdict on a no-op unlisted tap after a listed point action repainted without pixels', async () => {
    let frame = FRAME_A;
    const engine = defineEngine({
      name: 'repaint-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'fill'] },
        perform: async () => {
          // Filling the listed textbox repaints an unlisted canvas to FRAME_B without changing the tree.
          frame = FRAME_B;
        },
        pointerActions: { kinds: ['tap'] },
        performAt: async () => {
          // No-op on the canvas: frame remains FRAME_B.
        },
        observe: async (options) =>
          snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: frame, maskedRegionCount: 0 } : {}),
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      if (n === 1) return [{ toolName: 'type_at', input: { x: 50, y: 65, value: 'paint' } }];
      if (n === 2) {
        return [
          { toolName: 'tap_at', input: { x: 300, y: 300 } },
          { toolName: 'complete_step', input: { status: 'passed', summary: 'claimed canvas changed' } },
        ];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'no-op was rejected' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await expect(fixtures.agent.act('paint then no-op')).rejects.toThrow();
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    // The same-turn verdict on turn 2 must be rejected because the earlier listed action invalidated the pixel baseline.
    expect(loopCalls[3]!.lastToolResult).toContain('Rejected: tap_at had no visible effect in this turn');
  });

  it('rejects a same-turn no-op verdict after press_at repaints on focus tap and then rejects an invalid key', async () => {
    let frame = FRAME_A;
    const engine = defineEngine({
      name: 'focus-refusal-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap'] },
        perform: async () => undefined,
        pointerActions: { kinds: ['tap'] },
        performAt: async (point) => {
          // Focus tap at (300, 300) repaints the canvas; later tap at (350, 350) is a no-op.
          if (point.x === 300) frame = FRAME_B;
        },
        keyboard: {
          type: async () => undefined,
          press: async () => undefined,
        },
        observe: async (options) =>
          snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: frame, maskedRegionCount: 0 } : {}),
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      if (n === 1) return [{ toolName: 'press_at', input: { x: 300, y: 300, key: 'NotAKey' } }];
      if (n === 2) {
        return [
          { toolName: 'tap_at', input: { x: 350, y: 350 } },
          { toolName: 'complete_step', input: { status: 'passed', summary: 'claimed no-op changed canvas' } },
        ];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'no-op was rejected' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await expect(fixtures.agent.act('focus tap then invalid key then no-op')).rejects.toThrow();
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    // Call 1 (`press_at`) dispatched the focus tap, so its failure result must attach the updated PNG.
    expect(loopCalls[2]!.lastToolResult).toContain('"type":"file"');
    expect(loopCalls[2]!.lastToolResult).toContain('the screenshot changed');
    // Call 2 (`tap_at` no-op + same-turn verdict) must be rejected instead of inheriting the focus tap's repaint.
    expect(loopCalls[3]!.lastToolResult).toContain('Rejected: tap_at had no visible effect in this turn');
  });

  it('keeps waiting for a delayed canvas redraw after an untouched point-tool refusal omitted pixels', async () => {
    let tappedAt: number | undefined;
    let observedRedrawn = false;
    const engine = defineEngine({
      name: 'canvas-delay-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'selectOption'] },
        perform: async () => undefined,
        pointerActions: { kinds: ['tap'] },
        performAt: async () => {
          tappedAt = Date.now();
        },
        observe: async (options) => {
          const redrawn = tappedAt !== undefined && Date.now() - tappedAt >= 300;
          if (redrawn && options?.pixels === true) observedRedrawn = true;
          return snapshot([], options?.pixels === true ? { pixels: redrawn ? FRAME_B : FRAME_A, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      if (n === 0) return [{ toolName: 'select_at', input: { x: 200, y: 200, value: 'Fast' } }];
      if (n === 1) return [{ toolName: 'tap_at', input: { x: 200, y: 200 } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'canvas redrew' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await fixtures.agent.act('refused select_at then delayed canvas tap');
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    // Call 0 (`select_at` on empty canvas) failed pre-dispatch without pixels.
    expect(loopCalls[1]!.lastToolResult).not.toContain('"type":"file"');
    // Call 1 (`tap_at`) must still wait out the 300 ms canvas redraw instead of short-circuiting on FRAME_A.
    expect(loopCalls[2]!.lastToolResult).toContain('"type":"file"');
    expect(loopCalls[2]!.lastToolResult).toContain('no prior screenshot baseline was available to compare against');
    expect(observedRedrawn).toBe(true);
  });

  it('keeps waiting for a delayed canvas redraw after an engine-level UNSUPPORTED_CAPABILITY refusal from performAt', async () => {
    let tappedAt: number | undefined;
    let observedRedrawn = false;
    const engine = defineEngine({
      name: 'canvas-engine-refusal-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap'] },
        perform: async () => undefined,
        pointerActions: { kinds: ['tap'] },
        performAt: async (point) => {
          if (point.x === 10) {
            throw new EngineError('UNSUPPORTED_CAPABILITY', 'point (10, 10) is in a reserved window margin', { retryable: false });
          }
          tappedAt = Date.now();
        },
        observe: async (options) => {
          const redrawn = tappedAt !== undefined && Date.now() - tappedAt >= 300;
          if (redrawn && options?.pixels === true) observedRedrawn = true;
          return snapshot([], options?.pixels === true ? { pixels: redrawn ? FRAME_B : FRAME_A, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      if (n === 0) return [{ toolName: 'tap_at', input: { x: 10, y: 10 } }];
      if (n === 1) return [{ toolName: 'tap_at', input: { x: 200, y: 200 } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'canvas redrew after engine refusal' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await fixtures.agent.act('engine-refused tap_at then delayed canvas tap');
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    expect(loopCalls[1]!.lastToolResult).not.toContain('"type":"file"');
    expect(loopCalls[2]!.lastToolResult).toContain('"type":"file"');
    expect(observedRedrawn).toBe(true);
  });

  it('rejects a same-turn no-op verdict when the app repainted independently during a pixel-omitting refusal', async () => {
    let frame = FRAME_A;
    let sawRefusalObserve = false;
    const engine = defineEngine({
      name: 'independent-repaint-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'selectOption'] },
        perform: async () => undefined,
        pointerActions: { kinds: ['tap'] },
        performAt: async () => undefined,
        observe: async (options) => {
          if (sawRefusalObserve) frame = FRAME_B;
          if (options?.pixels === false) sawRefusalObserve = true;
          return snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: frame, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      if (n === 1) return [{ toolName: 'select_at', input: { x: 300, y: 300, value: 'Fast' } }];
      if (n === 2) {
        return [
          { toolName: 'tap_at', input: { x: 350, y: 350 } },
          { toolName: 'complete_step', input: { status: 'passed', summary: 'claimed no-op changed canvas' } },
        ];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'no-op was rejected' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await expect(fixtures.agent.act('independent repaint during refusal')).rejects.toThrow();
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    expect(loopCalls[3]!.lastToolResult).toContain('Rejected: tap_at had no visible effect in this turn');
  });
});
