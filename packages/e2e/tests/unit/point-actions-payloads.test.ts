/**
 * Point-addressed actions on desktop-style handles:
 * - Hitting an unlisted point without bare-point pointer actions surfaces the
 *   engine's actionable `pointerActionHint` (e.g. `physicalInput: true`) and
 *   avoids attaching a redundant screenshot PNG on the refusal.
 * - Point actions that resolve to a listed accessibility node omit redundant
 *   full-window PNG screenshots, while acting on unlisted content still
 *   attaches visual feedback.
 */

import { encodeSync } from '@swc/anyfiles-image';
import { describe, expect, it } from 'vitest';
import { defineEngine, type ObservationPixels, type PointerActionKind } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

const PHYSICAL_HINT = 'reopen with physicalInput: true (desktop({ physicalInput: true })) to enable coordinate pointer actions on unlisted content';

const SCREEN_PIXELS: ObservationPixels = {
  data: new Uint8Array(encodeSync({ width: 400, height: 400, data: new Uint8Array(400 * 400 * 4).fill(255) }, { format: 'png' })),
  mediaType: 'image/png',
  scale: 1,
};

const SCREEN_NODES = [
  { ref: { id: 'btn', revision: '' }, role: 'button', name: 'Inspect', rect: { x: 10, y: 10, width: 100, height: 30 } },
  { ref: { id: 'input', revision: '' }, role: 'textbox', name: 'Filter', rect: { x: 10, y: 50, width: 200, height: 30 } },
];

describe('desktop-style point actions and screenshot payloads', () => {
  it('surfaces pointerActionHint on unlisted tap_at/type_at/press_at without physicalInput, and skips redundant PNGs on refusals and listed hits', async () => {
    const pixelsByTurn: number[] = [];
    let currentTurn = -1;
    const performed: string[] = [];
    const engine = defineEngine({
      name: 'desktop-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'fill', 'press'] },
        perform: async (ref, action) => {
          performed.push(`${action.kind}:${ref.id}`);
        },
        keyboard: {
          type: async () => undefined,
          press: async () => undefined,
        },
        pointerActionHint: (kind: PointerActionKind) => (kind === 'tap' || kind === 'hover' ? PHYSICAL_HINT : undefined),
        observe: async (options) => {
          if (options?.pixels === true && currentTurn >= 0) {
            pixelsByTurn[currentTurn] = (pixelsByTurn[currentTurn] ?? 0) + 1;
          }
          return snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: SCREEN_PIXELS, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      currentTurn = n;
      pixelsByTurn[n] = 0;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      // Listed button at CSS (50, 25) -> image (50, 25) on 1:1 scale.
      if (n === 1) return [{ toolName: 'tap_at', input: { x: 50, y: 25 } }];
      // Unlisted canvas point at (300, 300) -> refused with physicalInput hint, no PNG.
      if (n === 2) return [{ toolName: 'tap_at', input: { x: 300, y: 300 } }];
      // Listed textbox at (50, 65) -> filled by id, no PNG.
      if (n === 3) return [{ toolName: 'type_at', input: { x: 50, y: 65, value: 'cpu' } }];
      // Unlisted point for type_at -> refused with physicalInput hint, no PNG.
      if (n === 4) return [{ toolName: 'type_at', input: { x: 300, y: 300, value: 'hi' } }];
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

    expect(performed).toEqual(['tap:btn', 'fill:input']);
    // Turn 1: screenshot attached a PNG.
    expect(loopCalls[1]!.lastToolResult).toContain('"type":"file"');
    // Turn 2: tap_at on listed button omitted redundant PNG.
    expect(loopCalls[2]!.lastToolResult).toMatch(/Tapped #\S+ button "Inspect", the control at \(50, 25\)\./);
    expect(loopCalls[2]!.lastToolResult).not.toContain('"type":"file"');
    // Turn 3: tap_at on unlisted point included physicalInput: true hint and omitted redundant PNG.
    expect(loopCalls[3]!.lastToolResult).toContain('UNSUPPORTED_CAPABILITY');
    expect(loopCalls[3]!.lastToolResult).toContain('physicalInput: true');
    expect(loopCalls[3]!.lastToolResult).not.toContain('"type":"file"');
    // Turn 4: type_at on listed textbox omitted redundant PNG.
    expect(loopCalls[4]!.lastToolResult).toMatch(/Typed into #\S+ textbox "Filter", the control at \(50, 65\)\./);
    expect(loopCalls[4]!.lastToolResult).not.toContain('"type":"file"');
    // Turn 5: type_at on unlisted point included physicalInput: true hint and omitted redundant PNG.
    expect(loopCalls[5]!.lastToolResult).toContain('UNSUPPORTED_CAPABILITY');
    expect(loopCalls[5]!.lastToolResult).toContain('physicalInput: true');
    expect(loopCalls[5]!.lastToolResult).not.toContain('"type":"file"');
    // Only turn 0 (the explicit `screenshot` tool) requested pixels from the engine; turns 1-4 requested none.
    expect(pixelsByTurn[0]).toBeGreaterThan(0);
    expect(pixelsByTurn.slice(1, 5)).toEqual([0, 0, 0, 0]);
  });

  it('attaches a fresh PNG when acting on unlisted content with physicalInput enabled, while still skipping PNGs on listed nodes', async () => {
    const pixelsByTurn: number[] = [];
    let currentTurn = -1;
    const pointerCalls: string[] = [];
    const engine = defineEngine({
      name: 'desktop-physical-stub',
      version: '1.0.0',
      platform: 'macos',
      start: startWith({
        actions: { kinds: ['tap', 'fill', 'press'] },
        perform: async () => undefined,
        pointerActions: { kinds: ['tap', 'hover'] },
        performAt: async (point, action) => {
          pointerCalls.push(`${action.kind}@${String(point.x)},${String(point.y)}`);
        },
        observe: async (options) => {
          if (options?.pixels === true && currentTurn >= 0) {
            pixelsByTurn[currentTurn] = (pixelsByTurn[currentTurn] ?? 0) + 1;
          }
          return snapshot(SCREEN_NODES, options?.pixels === true ? { pixels: SCREEN_PIXELS, maskedRegionCount: 0 } : {});
        },
      }),
    });

    const model = installFakeLoopModel((call) => {
      const n = call.toolResults.length;
      currentTurn = n;
      pixelsByTurn[n] = 0;
      if (n === 0) return [{ toolName: 'screenshot', input: {} }];
      // Listed button -> no redundant PNG.
      if (n === 1) return [{ toolName: 'tap_at', input: { x: 50, y: 25 } }];
      // Unlisted canvas point -> fresh PNG attached.
      if (n === 2) return [{ toolName: 'tap_at', input: { x: 300, y: 300 } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
    });

    const { fixtures, session } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await fixtures.agent.act('tap listed then unlisted');
    await session.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });

    expect(pointerCalls).toEqual(['tap@50,25', 'tap@300,300']);
    // Turn 2: listed control tap_at omitted PNG.
    expect(loopCalls[2]!.lastToolResult).not.toContain('"type":"file"');
    // Turn 3: unlisted content tap_at attached fresh PNG.
    expect(loopCalls[3]!.lastToolResult).toContain('"type":"file"');
    // Explicit screenshot and unlisted tap_at requested pixels; listed tap_at requested none.
    expect(pixelsByTurn[0]).toBeGreaterThan(0);
    expect(pixelsByTurn[1]).toBe(0);
    expect(pixelsByTurn[2]).toBeGreaterThan(0);
  });
});
