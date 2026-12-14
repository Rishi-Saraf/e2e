/** Input freshness and deterministic actions through the engine contract over a scripted client. */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import type { EngineCall, SemanticNode } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from '../../src/errors.ts';
import { swipeWithin } from '../../src/support.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, openHandle, operation, recordedDevices, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, screenRootOf, sleep, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

/** A snapshot captured from a real simulator or emulator, as agent-device returns it. */
function golden(platform: 'ios' | 'android', scenario: string): unknown {
  return JSON.parse(readFileSync(path.join(import.meta.dirname, '../fixtures/snapshots', platform, `${scenario}.json`), 'utf8'));
}

describe('input freshness', () => {
  beforeEach(autoAdvanceTimers);

  /** A uniquely identified field and its neighbor, after a slow accessibility capture. */
  function form(y = 237, changes: Partial<RawNode> = {}) {
    const field: RawNode = {
      ref: '@e20', index: 1, parentIndex: 0, depth: 1, type: 'secure-text-field',
      label: 'Account', identifier: 'account', rect: { x: 40, y, width: 322, height: 49 }, ...changes,
    };
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!, field,
        { ref: '@e21', index: 2, parentIndex: 0, depth: 1, type: 'text-field', label: 'Username', identifier: 'username', rect: { x: 40, y: 218, width: 322, height: 49 } },
      ],
    };
  }

  for (const origin of ['test', 'agent'] as const) {
    for (const kind of ['fill', 'clear'] as const) {
      it(`uses one fresh binding after a slow capture for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', async () => { await sleep(600); return form(); });
        const old = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        h.fake.respond('capture.snapshot', () => form(126, { ref: '@e42' }));
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: true } : { kind };
        await h.handle.perform!(old.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: kind === 'fill' ? 'example' : '' });
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
        expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(1);
      });

      it(`acts on a sliding input with one capture for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => form(2000));
        const sliding = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        h.fake.respond('capture.snapshot', () => form(126, { ref: '@e42' }));
        const startedAt = Date.now();
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await h.handle.perform!(sliding.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: kind === 'fill' ? 'example' : '' });
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
        if (origin === 'test') expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
      });

      it(`rejects an originally non-input target before waiting or capturing for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => form(237, { type: 'button' }));
        const button = await observed(h, 'Account');
        const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
        const startedAt = Date.now();
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(button.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(Date.now()).toBe(startedAt);
        expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });

      // agent-device 0.21.33's simulator AX tree reads a Compose Multiplatform field as an unclassified `Other`:
      // an empty one over the placeholder it draws, a filled one with its text as the value.
      const unclassified = (field: Partial<RawNode>, inside?: RawNode) => {
        const snapshot = form(237, { type: 'Other', ...field });
        return inside === undefined ? snapshot : { ...snapshot, nodes: [...snapshot.nodes, inside] };
      };
      const child = (type: string, label: string): RawNode =>
        ({ ref: '@e22', index: 3, parentIndex: 1, depth: 2, type, label, rect: { x: 52, y: 252, width: 101, height: 18 } });

      it.each([
        ['empty, over its placeholder', () => unclassified({}, child('StaticText', 'Ada Lovelace'))],
        ['filled', () => unclassified({ value: 'Grace' })],
      ])(`acts on an unclassified iOS field, %s, for ${origin} ${kind}`, async (_name, snapshot) => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', snapshot);
        const field = await observed(h, 'Account');
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await h.handle.perform!(field.ref, action, { ...operation(), origin });
        expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e20', text: kind === 'fill' ? 'example' : '' });
      });

      it.each([
        ['childless and valueless, like a React Native Pressable', () => unclassified({})],
        ['holding a control', () => unclassified({}, child('Button', 'Clear'))],
      ])(`rejects an unclassified iOS element %s for ${origin} ${kind}`, async (_name, snapshot) => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', snapshot);
        const element = await observed(h, 'Account');
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(element.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });

      it(`rejects an unclassified iOS element that gained a control before typing for ${origin} ${kind}`, async () => {
        const h = harness();
        await openHandle(h);
        h.fake.respond('capture.snapshot', () => unclassified({}, child('StaticText', 'Loading')));
        const element = await observed(h, 'Account');
        h.fake.respond('capture.snapshot', () => unclassified({}, child('Button', 'Loading')));
        const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
        await expect(h.handle.perform!(element.ref, action, { ...operation(), origin })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
        expect(h.fake.methods()).not.toContain('interactions.fill');
      });
    }
  }

  it('refreshes an unchanged input even when the transition shortcut skips the wait', async () => {
    const h = harness();
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    await sleep(100);
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.label === 'Search' ? { ...node, ref: '@e42' } : node) }));
    const startedAt = Date.now();
    await h.handle.perform!(search.ref, { kind: 'clear' }, { ...operation(), origin: 'test' });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e42', text: '' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
  });

  it.each([
    ['missing', () => ({ ...form(), nodes: [SETTINGS_NODES[0]!] })],
    ['renamed', () => form(237, { label: 'Other account' })],
    ['different identifier', () => form(237, { identifier: 'other' })],
    ['truncated', () => ({ ...form(), truncated: true })],
    ['non-editable', () => form(237, { type: 'button' })],
    ['no longer secure', () => form(237, { type: 'text-field' })],
    ['disabled', () => form(237, { enabled: false })],
    ['hidden', () => form(237, { visibleToUser: false })],
  ] as const)('rejects a %s target without dispatching or exposing the value', async (_name, snapshot) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', snapshot);
    const failure = h.handle.perform!(old.ref, { kind: 'fill', value: 'not-for-diagnostics', sensitive: true }, operation());
    await expect(failure).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(failure).rejects.not.toThrow('not-for-diagnostics');
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  for (const kind of ['fill', 'clear'] as const) {
    it.each([0, 1])(`can ${kind} identical OTP input %i with the existing nearest-node matching`, async (selected) => {
      const h = harness();
      await openHandle(h);
      const digits = (refs: readonly string[], shift: number) => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          SETTINGS_NODES[0]!,
          ...refs.map((ref, index) => ({ ref, index: index + 1, parentIndex: 0, depth: 1, type: 'text-field', label: 'Digit', rect: { x: 40, y: 100 + index * 100 + shift, width: 49, height: 49 } })),
        ],
      });
      h.fake.respond('capture.snapshot', () => digits(['@e20', '@e21'], 0));
      const snapshot = await h.handle.observe!({}, operation());
      const target = [...walk(snapshot.root)].filter((node) => node.name === 'Digit')[selected]!;
      h.fake.respond('capture.snapshot', () => digits(['@e41', '@e42'], 10));
      const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
      const action = kind === 'fill' ? { kind, value: '7', sensitive: false } : { kind };
      await h.handle.perform!(target.ref, action, { ...operation(), origin: 'test' });
      expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: selected === 0 ? '@e41' : '@e42' });
      expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
    });
  }

  it('recovers from a truncated capture after re-observation', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => ({ ...form(), truncated: true }));
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.fill');
    h.fake.respond('capture.snapshot', () => form());
    await h.handle.perform!((await observed(h, 'Account')).ref, { kind: 'clear' }, operation());
    expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(1);
  });

  it('uses the newest backend ref for an unchanged uniquely identified input without taking pixels', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(237, { ref: '@e42', focused: true }));
    await h.handle.perform!(old.ref, { kind: 'fill', value: 'example', sensitive: true }, operation());
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: 'example' });
    expect(h.fake.methods()).not.toContain('capture.screenshot');
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });
  });

  it('does not silently accept changed security facts during a transition', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(126, { enabled: false }));
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await expect(h.handle.perform!(old.ref, { kind: 'fill', value: 'example', sensitive: true }, { ...operation(), origin: 'test' })).rejects.toMatchObject({ code: 'NODE_STALE' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
  });

  it('does not send input if the preflight consumed the input budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', async () => { await sleep(600); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it.each(['fill', 'clear'] as const)('does not capture or send %s after its transition wait is cancelled', async (kind) => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const controller = new AbortController();
    const action = kind === 'fill' ? { kind, value: 'example', sensitive: false } : { kind };
    const pending = h.handle.perform!(search.ref, action, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('does not dispatch when aborted during the preflight capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    const controller = new AbortController();
    h.fake.respond('capture.snapshot', async () => { controller.abort(); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });
});

describe('deterministic actions', () => {
  const test = (): EngineCall => ({ ...operation(), origin: 'test' });

  beforeEach(autoAdvanceTimers);

  it('reports mobile debug phases without device arguments, counting only actual waits and dispatches', async () => {
    const h = harness({ transition: 120 });
    const timings: [string, number][] = [];
    await h.start();
    await h.open({ onTiming: (phase, ms) => timings.push([phase, ms]) });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await sleep(2_000);
    const field = await observed(h, 'Search');
    await h.handle.perform!(field.ref, { kind: 'fill', value: 'private-value', sensitive: true }, test());

    expect(timings.filter(([phase]) => phase === 'mobile.wait.transition')).toEqual([['mobile.wait.transition', 120]]);
    expect(timings.filter(([phase]) => phase === 'mobile.snapshot')).toHaveLength(
      h.fake.methods().filter((method) => method === 'capture.snapshot').length,
    );
    expect(timings.filter(([phase]) => phase !== 'mobile.snapshot').map(([phase]) => phase))
      .toEqual(['mobile.launch', 'mobile.wait.transition', 'mobile.swipe', 'mobile.relocate', 'mobile.input']);
  });

  it('keeps device errors intact when the timing listener throws', async () => {
    const h = harness();
    await h.start();
    const listener = vi.fn(() => { throw new Error('diagnostic failure'); });
    await h.open({ onTiming: listener });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    h.fake.respond('interactions.scroll', () => { throw new Error('scroll failed'); });
    await expect(h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, operation())).rejects.toThrow('scroll failed');
    expect(listener).toHaveBeenCalledWith('mobile.swipe', expect.any(Number));
  });

  it('keeps agent-origin screen swipes immediate with driver settling', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.scroll')).toEqual({ direction: 'down', settle: true, settleQuietMs: 150 });
  });

  it.each([
    ['tap', { kind: 'tap' }, 'interactions.press'],
    ['doubleTap', { kind: 'doubleTap' }, 'interactions.press'],
    ['swipeTo', { kind: 'swipeTo', target: { x: 10, y: 300 } }, 'interactions.swipe'],
  ] as const)('waits out the remaining transition budget before a test %s at a point', async (_name, action, method) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(30);

    await h.handle.performAt!({ x: 10, y: 20 }, action, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === method)).toHaveLength(method === 'interactions.press' ? 2 : 1);
  });

  it('sends no point tap when its timeout covers only the rest of the transition', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(30);

    await expect(h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 90 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(1);
  });

  it('sends a point at once when the screen was read after the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    await observed(h, 'About');
    const readAt = Date.now();

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());

    expect(Date.now() - readAt).toBeLessThan(60);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(2);
  });

  it('sends a point at once when a keyboard check read the screen after the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    expect(await recordedDevices().deviceFor(h).isKeyboardShown()).toBe(false);

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 100 });

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(2);
  });

  it('keeps agent-origin point actions immediate', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const startedAt = Date.now();

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20, settle: true, settleQuietMs: 150 });
  });

  it('does not tap at a point whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const controller = new AbortController();
    const pending = h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('ends a point tap transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const startedAt = Date.now();

    await expect(h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('counts captures between consecutive screen swipes toward the transition budget', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const screen = await screenRootOf(h);
    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, test());
    const firstSwipeAt = Date.now();
    h.fake.respond('capture.snapshot', async () => { await sleep(50); return SETTINGS_SNAPSHOT; });
    const nextScreen = await screenRootOf(h);

    await h.handle.perform!(nextScreen.ref, { kind: 'swipe', direction: 'down' }, test());

    expect(Date.now() - firstSwipeAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.scroll')).toHaveLength(2);
  });

  it('shortens only repeat swipes, counting the read and preserving the next transition', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down' } as const;
    const start = Date.now();
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(1_500);
    await sleep(200);
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(2_000);
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(3_500);
  });

  it.each([0, 120, 500])('never extends a %i ms transition for a repeat swipe', async (transition) => {
    const h = harness({ transition });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down' } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    const start = Date.now();
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(transition);
  });

  it('does not dispatch a repeat swipe when the remaining deadline cannot fit the interval', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down' } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    await expect(h.handle.perform!(screen.ref, { ...swipe, continuation: true }, { ...test(), timeoutMs: 200 }))
      .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods().filter((method) => method === 'interactions.scroll')).toHaveLength(1);
  });

  it('does not dispatch a screen swipe whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.scroll');
  });

  it('rejects an already cancelled screen swipe without starting its transition wait', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods()).not.toContain('interactions.scroll');
  });

  it('ends a screen-swipe transition at its action budget without sending a gesture', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('interactions.scroll');
  });

  it.each([20, 20.5])('does not send a %s ms capped screen swipe when its timer wakes before the wall-clock deadline', async (timeoutMs) => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const timerNow = Date.now;
    const startedAt = timerNow();
    // The timer fires while the clock the budget reads still lags it by 1 ms.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => startedAt + Math.max(0, timerNow() - startedAt - 1));
    try {
      await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), timeoutMs })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs);
      expect(h.fake.methods()).not.toContain('interactions.scroll');
    } finally {
      clock.mockRestore();
    }
  });

  it('sends a screen swipe when its action budget can accommodate the full transition', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), timeoutMs: 200 });

    expect(Date.now() - startedAt).toBe(160);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.scroll')).toHaveLength(1);
  });

  it('reports cancellation when the caller aborts a capped transition wait', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down' }, { ...test(), signal: controller.signal, timeoutMs: 20 });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.scroll');
  });

  it('ends an arriving control transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  /**
   * Taps under a stopped clock. The fake client records a dispatch the moment
   * it is called, so a press recorded before any timer could fire, with no
   * timer left pending, is one that neither settled nor waited out a
   * transition budget. An upper bound on wall-clock time says the same only
   * on an idle machine.
   */
  async function tapsAtOnce(h: Harness, node: SemanticNode, expected: unknown): Promise<void> {
    vi.setTimerTickMode('manual');
    try {
      const pending = h.handle.perform!(node.ref, { kind: 'tap' }, test());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
      expect(h.fake.lastArgs('interactions.press')).toEqual(expected);
      await pending;
    } finally {
      vi.setTimerTickMode('nextTimerAsync');
    }
  }

  it('acts at once when the screen\'s layout did not change', async () => {
    const h = harness();
    await openHandle(h);
    // Two looks at the screen: the second is the one the action resolves from, the first stands for the screen before the launch.
    await observed(h, 'About');
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const looks = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    // The observation the tap resolves from is the only new look: nothing is waited out or found again.
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(looks + 1);
  });

  it('holds a tap on an unchanged screen until 100 ms after the last action when the control was located sooner', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    const about = await observed(h, 'About');
    const looks = h.fake.methods().filter((method) => method === 'capture.snapshot').length;

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(100);
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(looks + 1);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('waits out the transition when a read right after the last action still listed the screen before it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    // The push starts after the first read: it still lists the screen the tap left.
    const about = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it.each([
    ['role', { type: 'switch' }],
    ['test id', { identifier: 'CloseButton' }],
  ] as const)('waits out the transition when a control in an unchanged place has another %s', async (_name, change) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    // The pushed screen has its own control where the old one had Back, with the same bounds.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.ref === '@e3' ? { ...node, ...change } : node) }));
    await sleep(100);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it.each(['fill', 'swipe'] as const)('decides the wait on the read a %s takes for itself, so a control that arrived during it is not missed', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    // The read that locates the control still shows the screen the tap was aimed from; a sheet arrives by the next one.
    const target = await observed(h, kind === 'fill' ? 'Search' : 'Scroller');
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(target.ref, kind === 'fill' ? { kind, value: 'wifi', sensitive: false } : { kind, direction: 'up' }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it.each(['back()', "alert('dismiss')"] as const)('waits out the transition before a tap after %s when the only read since the tap before came within 100 ms of it', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    // The tap opens an alert; a quick check right after it still finds the screen under it.
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await observed(h, 'About');
    const device = recordedDevices().deviceFor(h);
    await (kind === 'back()' ? device.back() : device.alert('dismiss'));
    const closedAt = Date.now();

    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());

    expect(Date.now() - closedAt).toBe(120);
  });

  it('reads the screen again before acting at once when the only read since the last action started right after it, however long it took', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    // Every read from here takes 300 ms.
    h.fake.respond('capture.snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    const about = await observed(h, 'About');

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    // The read that located the cell started at once; the one after it finds the screen unchanged.
    expect(Date.now() - tappedAt).toBe(600);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('waits out the transition before a point tap when the only read since the last action started before it', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    const about = await observed(h, 'About');
    h.fake.respond('capture.snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    // A read that is still running when the tap goes out, and finishes after it.
    const reading = observed(h, 'About');
    await sleep(10);
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await reading;

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(500);
  });

  it('waits out the transition when the reads after a swipe show a sheet that arrived after the control was located', async () => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    const root = await screenRootOf(h);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    const swipedAt = Date.now();
    await sleep(100);
    const about = await observed(h, 'About');
    // The sheet arrives once the cell is located: the reads that confirm the list rests find it.
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - swipedAt).toBe(600);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('decides a drag\'s wait on the read its target was located on, where a sheet arrived', async () => {
    const h = harness({ transition: 600 });
    // Each capture issues its refs under a generation of its own, as agent-device does.
    let generation = 0;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, refsGeneration: (generation += 1) }));
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    const [source] = await h.handle.locate!(testIdQuery('ABOUT'), operation());
    h.fake.respond('capture.snapshot', () => ({ ...settingsWith(SHEET_BUTTON), refsGeneration: (generation += 1) }));
    const [destination] = await h.handle.locate!(testIdQuery('BackButton'), operation());
    if (source === undefined || destination === undefined) throw new Error('drag ends not located');

    await h.handle.perform!(source.ref, { kind: 'dragTo', target: destination.ref }, test());

    expect(Date.now() - tappedAt).toBe(600);
  });

  it('sends no scroll and asks for the locator again when the screen changed between the transition check and the scroll\'s first read', async () => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await expect(h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it.each([
    ['left nodes out', { ...SETTINGS_SNAPSHOT, truncated: true }],
    ['shows the keyboard', { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } } }],
  ])('sends no scroll and asks for the locator again when the scroll\'s first read %s with the same layout', async (_name, snapshot) => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => snapshot);
    h.fake.respond('interactions.swipe', () => {
      throw new Error('scrolled');
    });

    await expect(h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('waits out the transition when the read after the last action left nodes out', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it('acts at once after alert(\'dismiss\') when a read while the alert was up shows the screen it leaves', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    // The tap opens a system alert, which the app's tree does not list.
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await sleep(100);
    await observed(h, 'About');
    await recordedDevices().deviceFor(h).alert('dismiss');
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('gives a control that came with the last action the transition budget before acting on it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // The next look shows a control that was not there before the tap: a sheet's button.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    const startedAt = Date.now();
    const submit = await observed(h, 'Submit');
    await h.handle.perform!(submit.ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e11' });
  });

  it('acts on a control that came with the last action where a fresh snapshot lists it once the budget has passed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // Android reports a sliding modal's frames in flight: the button is first
    // seen below the screen, and lands on it with a new ref by the time the
    // budget has passed.
    const submit = (y: number, ref: string) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref, index: 10, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Submit', identifier: 'submit', rect: { x: 0, y, width: 390, height: 44 } },
      ],
    });
    h.fake.respond('capture.snapshot', () => submit(2000, '@e11'));
    const inFlight = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    await h.handle.perform!(inFlight.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });

    // A missing control must be resolved again before any input is dispatched.
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    const landed = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(landed.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);
  });

  it('does not tap a recycled ref when a native button becomes a tab during relocation', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES, { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Chat' }],
    }));
    const chat = await observed(h, 'Chat');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e10', index: 10, parentIndex: 0, depth: 1, type: 'tab-bar' },
        { ref: '@e12', index: 11, parentIndex: 10, depth: 2, type: 'button', label: 'Chat' },
        { ref: '@e11', index: 12, parentIndex: 10, depth: 2, type: 'button', label: 'Orders' },
      ],
    }));
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(chat.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);

    await h.handle.perform!((await observed(h, 'Chat')).ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e12' });
  });

  it.each(
    (['tap', 'focus', 'fill', 'clear', 'type', 'press character', 'focused character'] as const).flatMap(action =>
      (['measured', 'tree'] as const).map(signal => [action, signal] as const)),
  )('reobserves after %s when %s keyboard state changes before the control moves', async (action, signal) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const visible = signal === 'measured'
      ? { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } }
      : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, { index: 11, ref: '@keyboard', type: 'Keyboard', rect: { x: 0, y: 580, width: 390, height: 264 } }] };
    const search = await observed(h, 'Search');
    if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
    else if (action === 'focused character') await h.handle.keyboard!.press({ key: 'a' }, test());
    else if (action === 'press character') await h.handle.perform!(search.ref, { kind: 'press', key: 'a' }, test());
    else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    else if (action === 'clear') await h.handle.perform!(search.ref, { kind: 'clear' }, test());
    else await h.handle.perform!(search.ref, { kind: action }, test());
    // The first stale layout already reports the keyboard, as in the live probe.
    h.fake.respond('capture.snapshot', () => visible);
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...visible,
      nodes: visible.nodes.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it.each(['Enter', 'focused Enter', 'dismiss'] as const)('reobserves after %s hides the keyboard before the control moves', async action => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } }));
    const search = await observed(h, 'Search');
    if (action === 'Enter') await h.handle.perform!(search.ref, { kind: 'press', key: 'Enter' }, test());
    else if (action === 'focused Enter') await h.handle.keyboard!.press({ key: 'Enter' }, test());
    else await h.surface.dismissKeyboard(test().signal, h.surface.inputBudget('keyboard dismiss', test()));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' },
      nodes: SETTINGS_NODES.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it.each(['type', 'fill', 'clear'] as const)('keeps unchanged controls immediate after %s when keyboard state is unchanged', async action => {
    for (const visible of [false, true]) {
      const h = harness({ transition: 120 });
      await openHandle(h);
      await sleep(150);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT,
        keyboard: visible ? { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } : { kind: 'absent' },
      }));
      const search = await observed(h, 'Search');
      if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
      else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
      else await h.handle.perform!(search.ref, { kind: 'clear' }, test());
      await sleep(100);
      await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    }
  });

  it('acts on the alike control nearest where it was when the list around it changed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const remove = (ref: string, y: number) => ({ ref, index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Delete', identifier: 'delete', rect: { x: 0, y, width: 390, height: 44 } });
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    // The tap brings a list whose rows each carry an identical Delete button, so the next tap waits out the transition.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove('@e11', 200), { ...remove('@e12', 300), index: 11 }] }));
    const [, rowB] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (rowB === undefined) throw new Error('row B not located');
    // Row A leaves and row C arrives: row B settles 10 points lower, still the second Delete is now row C's.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove('@e20', 310), { ...remove('@e21', 410), index: 11 }] }));

    await h.handle.perform!(rowB.ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e20' });
  });

  it('sends nothing and asks for the locator again when an alike control moved into its place within 100 ms of the last action', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    const remove = (ref: string, y: number, index: number) => ({ ref, index, parentIndex: 0, depth: 1, type: 'button', label: 'Delete', identifier: 'delete', rect: { x: 0, y, width: 390, height: 44 } });
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove('@e11', 200, 10), remove('@e12', 300, 11)] }));
    const [, second] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (second === undefined) throw new Error('second Delete not located');
    // The rows slide down by one row, so the first Delete takes the second's place.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove('@e20', 300, 10), remove('@e21', 400, 11)] }));

    await expect(h.handle.perform!(second.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(1);
  });

  it.each([
    ['iOS', 'ios', 'StaticText'],
    ['Android', 'android', 'android.widget.TextView'],
  ] as const)('sends nothing and asks for the locator again when an alike %s text row moved into its place within 100 ms of the last action', async (_name, platform, type) => {
    const h = harness({ platform, transition: 500 });
    await openHandle(h);
    const row = (ref: string, y: number, index: number) => ({ ref, index, parentIndex: 0, depth: 1, type, label: 'Delete', identifier: 'delete', rect: { x: 0, y, width: 390, height: 44 } });
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, row('@e11', 200, 10), row('@e12', 300, 11)] }));
    const [, second] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (second === undefined) throw new Error('second Delete not located');
    // The rows slide down by one row, so the first Delete takes the second's place.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, row('@e20', 300, 10), row('@e21', 400, 11)] }));

    await expect(h.handle.perform!(second.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(1);
  });

  it('swipes an Android scroll view when only an unrelated control moved while the screen settled after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const captured = golden('android', 'choice-controls') as { nodes: RawNode[] };
    let captures = 0;
    // Every capture takes 55 ms; from the third on, the Small radio button sits 12 pixels lower.
    h.fake.respond('capture.snapshot', async () => {
      await sleep(55);
      captures += 1;
      if (captures < 3) return captured;
      return { ...captured, nodes: captured.nodes.map((node) => node.identifier === 'size-small' && node.rect !== undefined ? { ...node, rect: { ...node.rect, y: node.rect.y + 12 } } : node) };
    });
    await openHandle(h);
    const scroller = [...walk(await screenRootOf(h))].find((node) => node.attributes?.['class'] === 'android.widget.ScrollView' && node.rect?.y === 210);
    if (scroller === undefined) throw new Error('scroll view not observed');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'up' }, { ...test(), timeoutMs: 430 });

    expect(h.fake.methods()).toContain('interactions.swipe');
  });

  it('taps an iOS text listed inside an alike StaticText at the same bounds', async () => {
    const h = harness({ transition: 120 });
    h.fake.respond('capture.snapshot', () => golden('ios', 'login-form'));
    await openHandle(h);
    const hint = await observed(h, 'Use tester@tester.army / benchmark123');

    await h.handle.perform!(hint.ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: expect.stringMatching(/^@e[56]$/) });
  });

  for (const origin of ['test', 'agent'] as const) {
    it.each([
      ['an iOS text inside an alike StaticText', 'ios', 'login-form', (node: SemanticNode) => node.name === 'Use tester@tester.army / benchmark123'],
      ['an Android scroll view inside unnamed wrappers', 'android', 'choice-controls', (node: SemanticNode) => node.attributes?.['class'] === 'android.widget.ScrollView' && node.rect?.y === 210],
    ] as const)(`swipes %s at the same bounds for ${origin}`, async (_name, platform, scenario, matches) => {
      const h = harness({ platform, transition: 0 });
      h.fake.respond('capture.snapshot', () => golden(platform, scenario));
      await openHandle(h);
      const target = [...walk(await screenRootOf(h))].find(matches);
      if (target === undefined) throw new Error('target not observed');

      await h.handle.perform!(target.ref, { kind: 'swipe', direction: 'up' }, { ...operation(), origin });

      expect(h.fake.methods()).toContain('interactions.swipe');
    });
  }

  it('sends nothing and asks for the locator again when two alike controls are as close to where it was', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const add = (ref: string, y: number) => ({ ref, index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Add', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, add('@e11', 600)] }));
    const arriving = await observed(h, 'Add');
    // A pushed screen brings an identical Add button while the old one is still listed.
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, add('@e20', 600), { ...add('@e21', 600), index: 11 }] }));

    await expect(h.handle.perform!(arriving.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e3' });
  });

  it('gives a control that moved with the last action the budget too, and skips it once the budget has elapsed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) =>
        node.identifier === 'ABOUT' || node.label === 'About' ? { ...node, rect: { x: 0, y: 300, width: 390, height: 44 } } : node,
      ),
    }));
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    // Well after the last action, nothing waits.
    await sleep(150);
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('fills, goes back, and taps at a point without settling; the agent keeps the settle path', async () => {
    const h = harness();
    await openHandle(h);
    await sleep(0);
    const search = await observed(h, 'Search');
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: 'blue' });
    await h.handle.back!(test());
    expect(h.fake.lastArgs('command.back')).toEqual({});
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'doubleTap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20, count: 2 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress', durationMs: 700 }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 700 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress' }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 1000 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 } }, test());
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, postGestureStabilization: false });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 }, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 10, y: 20, dx: 0, dy: 280, durationMs: 400 });
    expect(h.handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });

    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'agent' });
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4', settle: true, settleQuietMs: 150 });
    const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
    expect(presses).not.toHaveLength(0);
    expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('skips the post-gesture stabilization wait for a test swipe and scroll, and keeps it for the agent', async () => {
    const h = harness({ settle: false });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    const step = test();
    const agent: EngineCall = { ...operation(), origin: 'agent' };

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, step);
    expect(h.fake.lastArgs('interactions.scroll')).toEqual({ direction: 'down', postGestureStabilization: false });
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, step);
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({
      from: expect.any(Object),
      to: expect.any(Object),
      postGestureStabilization: false,
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, agent);
    expect(h.fake.lastArgs('interactions.scroll')).toEqual({ direction: 'down' });
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, agent);
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({ from: expect.any(Object), to: expect.any(Object) });
  });

  it('re-reads a control until it rests before a test acts on it after a gesture that skipped the stabilization wait', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    // Two reads while the control still moved, one more to see it rest.
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['capture.snapshot', 'interactions.press']);

    reads = 10;
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(10);
  });

  it('keeps the input checks on every re-read, so a field that turned disabled after a gesture is never filled', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const search = await observed(h, 'Search');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const field = reads === 1 ? {} : { enabled: false };
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e7' ? { ...node, ...field, rect: { ...node.rect!, y: 220 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('stops re-reading a moving control once the action budget cannot fit another poll, and sends nothing', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y: 120 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('re-reads a control before a node swipe too, so the swipe starts from where the control rests', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e10' ? { ...node, rect: { ...node.rect!, y: 350 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test());
    // The swipe's own read finds the control moved from y 320 to 350 after
    // the gesture, and a read 100 ms later finds it resting there.
    expect(reads).toBe(2);
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { y: expect.any(Number) } });
  });

  const ORIGIN_UNKNOWN_SNAPSHOT = { ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] };
  const ORIGIN_UNKNOWN_SWIPE = `perform swipe failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Swipe the screen with screen.swipe({ direction }), or between screen points with screen.swipe({ from, to }) not taken from those bounds.`;

  it('refuses a node swipe aimed from a capture that could not place its window on the screen, and sends nothing', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');

    const refused = { code: 'NOT_ACTIONABLE', retryable: false, message: ORIGIN_UNKNOWN_SWIPE };
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test())).rejects.toMatchObject(refused);
    // The swipe shape a locator-scoped scrollUntilVisible sends (momentum: 'slow').
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', momentum: 'slow' }, test())).rejects.toMatchObject(refused);
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('fails a point swipe agent-device refuses as off its viewport as NOT_ACTIONABLE, naming duration only when the keyboard cut an untimed swipe', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    const refuse = (viewport: { width: number; height: number }, point: { x: number; y: number }) => (): never => {
      throw new AppError('INVALID_ARGS', `Gesture point (${point.x}, ${point.y}) is outside the usable area of the ${viewport.width}x${viewport.height} viewport`, {
        reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
        viewport: { x: 0, y: 0, ...viewport },
        sample: { offsetMs: 100, point },
        hint: 'Use the coordinate units snapshot reports: points on Apple platforms, not screenshot pixels.',
      });
    };
    const swipe = (durationMs?: number, context = test()) =>
      h.handle.performAt!({ x: 201, y: 261 }, { kind: 'swipeTo', target: { x: 201, y: 610 }, ...(durationMs === undefined ? {} : { durationMs }) }, context);
    const refusedWith = async (respond: () => never, durationMs: number | undefined, hint: RegExp) => {
      h.fake.respond('interactions.swipe', respond);
      h.fake.respond('interactions.pan', respond);
      const failure = swipe(durationMs);
      await expect(failure).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
      await expect(failure).rejects.toThrow(hint);
    };
    const keyboardHint = /Hint: Nothing was sent\. The open soft keyboard cuts the 844-point screen .*pass duration to send the path as given, across the keyboard\.$/;
    const ownHint = /viewport Hint: Use the coordinate units/;

    // No observation before the swipe: the screen is read when the refusal needs it.
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), undefined, keyboardHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), 100, ownHint);
    // The agent's swipe_at takes no duration, so its hint names what it can do.
    h.fake.respond('interactions.swipe', refuse({ width: 390, height: 500 }, { x: 201, y: 610 }));
    await expect(swipe(undefined, operation())).rejects.toThrow(/soft keyboard cuts the 844-point screen .*dismiss the keyboard first, or end the swipe above it\.$/);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 0, y: 400 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 603, y: 1800 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 844 }, { x: 201, y: 5000 }), undefined, ownHint);
    await refusedWith(refuse({ width: 844, height: 390 }, { x: 201, y: 610 }), undefined, ownHint);
  });

  it('refuses the agent node swipe on a capture without the window origin', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
    });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('sends the same node swipe when the capture carries only part of the origin warning', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, warnings: ['This snapshot cannot establish the window origin on screen.'] }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject(swipeWithin(scroller.rect!, 'down', undefined));
  });

  it('refuses a node swipe when only the re-read that supplied its bounds lost the window origin', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: ORIGIN_UNKNOWN_SWIPE,
    });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it.each(['test', 'agent'] as const)('refuses a node swipe for %s aimed from a capture without the window origin even when the re-read places it', async (origin) => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, { ...operation(), origin })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: ORIGIN_UNKNOWN_SWIPE,
    });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('swipes a node again once a later capture places the window', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, test());
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const placed = await observed(h, 'Scroller');
    await h.handle.perform!(placed.ref, { kind: 'swipe', direction: 'down' }, test());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject(swipeWithin(placed.rect!, 'down', undefined));
  });

  it('swipes a node inside the part of its box above the soft keyboard', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    // The keyboard covers the screen from y 583, while the Scroller runs y 320..720.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      viewport: { width: 390, height: 844 },
      keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } },
    }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test());

    // The swipe runs in the box cut off at the keyboard, y 320..583: both
    // ends of the gesture stay above it.
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({
      from: { x: 195, y: 517.25 },
      to: { x: 195, y: 385.75 },
      postGestureStabilization: false,
    });
  });

  it.each([
    ['a keyboard that covers the whole node', { kind: 'visible', frame: { x: 0, y: 300, width: 390, height: 544 } }, /the soft keyboard covers node/],
    ['a keyboard that is up with no bounds', { kind: 'visibility-only', visible: true }, /keyboard is up and its bounds are unknown/],
  ])('refuses a node swipe with %s, and sends nothing', async (_name, keyboard, message) => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard }));
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(message),
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
  });

  it('leaves a screen swipe and a ref tap on a capture without the window origin to agent-device', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, operation());
    expect(h.fake.lastArgs('interactions.scroll')).toMatchObject({ direction: 'down' });
    await h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('does not re-read a control after a gesture when the agent made it', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    const agent: EngineCall = { ...operation(), origin: 'agent' };
    const before = h.fake.methods().filter((m) => m === 'capture.snapshot').length;
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down' }, agent);
    await h.handle.perform!(about.ref, { kind: 'tap' }, agent);
    expect(h.fake.methods().filter((m) => m === 'capture.snapshot')).toHaveLength(before);
  });

  it('does not dispatch an action whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const controller = new AbortController();
    const pending = h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
  });

  it('treats every control as arriving after a launch, even one the previous screen also had', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await observed(h, 'About');
    // A relaunch: the same About cell at the same place is on the new screen too.
    await h.handle.openApp!({ restart: true }, test());
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  /** The settings screen with more nodes over it, the way a pushed screen, a sheet, or an alert adds its own. */
  function settingsWith(...extra: RawNode[]) {
    return { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, ...extra] };
  }

  const SHEET_BUTTON: RawNode = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } };

  it('waits before tapping a control that stayed in place when the last action added controls to the screen', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    // iOS reports a pushed screen in its final frames at once: the About cell never moved, but the push is still sliding in.
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('waits before tapping a control that stayed in place after an alert\'s controls went away', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => settingsWith(
      { ref: '@e12', index: 11, parentIndex: 0, depth: 1, type: 'alert', label: 'Saved', rect: { x: 40, y: 300, width: 310, height: 160 } },
      { ref: '@e13', index: 12, parentIndex: 11, depth: 2, type: 'button', label: 'OK', rect: { x: 40, y: 410, width: 310, height: 50 } },
    ));
    await sleep(150);
    await h.handle.perform!((await observed(h, 'OK')).ref, { kind: 'tap' }, test());
    const dismissedAt = Date.now();
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - dismissedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('waits before tapping a control that stayed in place on Android when the old screen stays in the tree under a pushed one', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    await openHandle(h);
    await sleep(150);
    // The first action after the launch also checks the screen rests; this one goes before the push.
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const pushedAt = Date.now();
    // The pushed screen slides in over the old one, which Android keeps listing, so About reads as unmoved.
    h.fake.respond('capture.snapshot', () => settingsWith(
      { ref: '@e14', index: 11, parentIndex: 0, depth: 1, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ...SHEET_BUTTON, index: 12, parentIndex: 11, depth: 2, type: 'android.widget.Button' },
    ));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - pushedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('acts at once when only text changed with the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // A counter's label took more digits: its text and its width changed, nothing else did.
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => node.ref === '@e2t' ? { ...node, label: 'General 10', rect: { x: 0, y: 47, width: 120, height: 44 } } : node),
    }));
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('sends nothing when the action\'s timeout cannot fit the wait for a changed screen', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    await sleep(200);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));
    const about = await observed(h, 'About');
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);
  });

  it('taps the first control after an Android launch once two reads agree on the screen', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    // The list slides in for three reads, then rests with its cell at y 120.
    const ys = [400, 300, 200, 120];
    h.fake.respond('capture.snapshot', () => {
      const y = ys.length > 1 ? ys.shift() : ys[0];
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.ref === '@e4' ? { ...node, ref: `@a${y}`, rect: { x: 0, y, width: 390, height: 44 } } : node) };
    });
    await openHandle(h);
    const startedAt = Date.now();

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@a120' });
    expect(Date.now() - startedAt).toBe(400);
    // Only the first action after the launch reads until the screen rests.
    const reads = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@a120' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(reads + 1);
  });

  it('taps the first control after an Android launch on its latest finished read when the screen does not rest within 2 seconds of the check\'s start', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    // Every capture takes 300 ms and finds the cell a pixel lower.
    h.fake.respond('capture.snapshot', async () => {
      await sleep(300);
      y += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.ref === '@e4' ? { ...node, ref: `@a${y}`, rect: { x: 0, y, width: 390, height: 44 } } : node) };
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    // Four pauses and reads end at 1.6 s; a fifth, as long as the reads before it, would end at 2 s, so none starts.
    expect(Date.now() - startedAt).toBe(1_600);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: `@a${y}` });
  });

  it('sends nothing when the action\'s timeout ends before the 2 seconds an Android screen gets to rest after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    // Every capture takes 300 ms and finds the cell a pixel lower.
    h.fake.respond('capture.snapshot', async () => {
      await sleep(300);
      y += 1;
      return aboutAt(y);
    });
    await openHandle(h);
    const about = await observed(h, 'About');

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 1_800 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('sends nothing and asks for the locator again when an alike control moved into its place while the Android screen settled after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const ys = [200, 300, 300];
    // Two identical Delete buttons 100 points apart; the list then slides down by that much and rests.
    h.fake.respond('capture.snapshot', () => {
      const y = ys.length > 1 ? ys.shift() : ys[0];
      const remove = (ref: string, at: number, index: number) => ({ ref, index, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Delete', identifier: 'delete', rect: { x: 0, y: at, width: 390, height: 44 } });
      return { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove(`@d${y}`, y ?? 0, 10), remove(`@d${(y ?? 0) + 100}`, (y ?? 0) + 100, 11)] };
    });
    await openHandle(h);
    const [, second] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (second === undefined) throw new Error('second Delete not located');

    await expect(h.handle.perform!(second.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('sends nothing and asks for the locator again when the only read the Android launch check fits finds an alike control moved into its place', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const ys = [200, 300];
    // Each capture takes 950 ms, so after the first read of the check the next would end past 2 seconds.
    h.fake.respond('capture.snapshot', async () => {
      await sleep(950);
      const y = ys.length > 1 ? ys.shift() : ys[0];
      const remove = (ref: string, at: number, index: number) => ({ ref, index, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Delete', identifier: 'delete', rect: { x: 0, y: at, width: 390, height: 44 } });
      return { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove(`@d${y}`, y ?? 0, 10), remove(`@d${(y ?? 0) + 100}`, (y ?? 0) + 100, 11)] };
    });
    const [, second] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (second === undefined) throw new Error('second Delete not located');

    await expect(h.handle.perform!(second.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('fails the first tap after an Android launch at once, with nothing sent, when its timeout cannot fit the check that the screen rests', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('capture.snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    // A pause and a read as long as the 300 ms one that located the cell do not fit in 350 ms.
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 350 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(0);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('keeps the first tap after an Android launch waiting the full 2 seconds when no read measures the control\'s bounds', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map(({ rect: _rect, ...node }) => node.ref === '@e4' ? node : { ...node, rect: _rect }) }));
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    // A read every 100 ms, none of which agrees; the last that fits ends at 1.9 s.
    expect(Date.now() - startedAt).toBe(1_900);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  /** The settings screen with its About cell at `y`, under a ref that names the place, so a tap shows which read it was aimed from. */
  function aboutAt(y: number, changes: Record<string, unknown> = {}) {
    return {
      ...SETTINGS_SNAPSHOT,
      ...changes,
      nodes: SETTINGS_NODES.map((node) => node.ref === '@e4' ? { ...node, ref: `@a${y}`, rect: { x: 0, y, width: 390, height: 44 } } : node),
    };
  }

  it('taps within 2 seconds of an Android launch even while the app is still drawing', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      // The first check finds the app redrawing: agent-device returns an empty, sparse tree, and the capture is taken again.
      return captures === 2 ? { nodes: [], truncated: true, snapshotQuality: { state: 'sparse' } } : SETTINGS_SNAPSHOT;
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    // The pause, the sparse read, and the 1.2 s before its retry, which agrees with the first read.
    expect(Date.now() - startedAt).toBe(1_300);
    expect(captures).toBe(3);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('sends nothing when the action\'s timeout runs out before an Android screen rests after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    h.fake.respond('capture.snapshot', () => {
      y += 1;
      return aboutAt(y);
    });
    await openHandle(h);

    await expect(h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, { ...test(), timeoutMs: 500 }))
      .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('still waits for the Android screen to rest when the first tap after a launch is tried again', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      // The second read, the first check that the screen rests, no longer lists the cell.
      return captures === 2 ? { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.ref !== '@e4') } : SETTINGS_SNAPSHOT;
    });
    await openHandle(h);
    await expect(h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const about = await observed(h, 'About');
    const startedAt = Date.now();
    const reads = captures;

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(100);
    expect(captures).toBe(reads + 1);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
  });

  it('taps a text row after an Android launch only once the row itself stops moving', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    // Only the row moves, and Android reads a TextView as text, which the screen's layout leaves out.
    const ys = [400, 300, 200, 120];
    h.fake.respond('capture.snapshot', () => {
      const y = ys.length > 1 ? ys.shift() : ys[0];
      return {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { ref: '@f1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { ref: `@t${y}`, index: 1, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Inbox', rect: { x: 0, y, width: 390, height: 44 } },
        ],
      };
    });
    await openHandle(h);

    await h.handle.perform!((await observed(h, 'Inbox')).ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@t120' });
  });

  it('taps at once after a waited tap once the screen came to rest', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    // Android reports the sheet in flight: below the screen when the cell is located, landed after the wait.
    const sheet = (y: number) => settingsWith({ ...SHEET_BUTTON, type: 'android.widget.Button', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('capture.snapshot', () => sheet(2000));
    const about = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => sheet(600));
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('waits before a tap after an alert closed when nothing read the screen in between', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    // The tap opens an alert the test never reads; dismissing it brings the same screen back.
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await recordedDevices().deviceFor(h).alert('dismiss');
    const dismissedAt = Date.now();

    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());

    expect(Date.now() - dismissedAt).toBe(120);
  });

  it('acts at once with the keyboard up when only its keys changed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    // The keyboard swaps letter keys for a number pad when another field takes focus.
    const keyboard = (keyWidth: number) => settingsWith(
      { ref: '@k0', index: 11, parentIndex: 0, depth: 1, type: 'keyboard', rect: { x: 0, y: 583, width: 390, height: 261 } },
      { ref: '@k1', index: 12, parentIndex: 11, depth: 2, type: 'key', label: '1', rect: { x: 0, y: 640, width: keyWidth, height: 44 } },
      { ref: '@k2', index: 13, parentIndex: 0, depth: 1, type: 'other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 540, width: 390, height: keyWidth === 39 ? 44 : 0 } },
    );
    h.fake.respond('capture.snapshot', () => keyboard(39));
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Search')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => keyboard(130));
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it.each(['fill', 'clear'] as const)('waits before a %s on a field that stayed in place when the last action added controls', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('capture.snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!((await observed(h, 'Search')).ref, kind === 'fill' ? { kind, value: 'wifi', sensitive: false } : { kind }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: kind === 'fill' ? 'wifi' : '' });
  });

  it('runs no launch check on iOS, so with no transition budget the first tap after a launch reads nothing', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const reads = h.fake.methods().filter((method) => method === 'capture.snapshot').length;

    await tapsAtOnce(h, about, { ref: '@e4' });

    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(reads);
  });

  it('holds the first tap after an Android launch 100 ms past the transition budget, until the screen reads as resting', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    await openHandle(h);
    await sleep(100);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    // The rest of the transition, then a pause before the read that confirms the one the wait took.
    expect(Date.now() - startedAt).toBe(120);
  });

  it('reads the screen 100 ms after a tap before tapping the same control again when nothing read it in between', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(100);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(2);
  });

  it('acts at once on a control located before the newest read when the screen\'s layout did not change', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    // Two locators, as a drag resolves its source and then its target: the source's capture is no longer the newest.
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), operation());
    await h.handle.locate!(testIdQuery('BackButton'), operation());
    if (about === undefined) throw new Error('About cell not located');

    await tapsAtOnce(h, about, { ref: '@e4' });
  });

  it('skips the Android launch check when the first action after a launch is a fill, and for the tap after it', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const reads = () => h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const search = await observed(h, 'Search');
    const beforeFill = reads();
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'wifi', sensitive: false }, test());
    // The fill keeps its one fresh read.
    expect(reads()).toBe(beforeFill + 1);

    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('does not count a toggle already in the wanted state as an action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    // Airplane Mode reads unchecked, so uncheck sends nothing.
    await h.handle.perform!((await observed(h, 'Airplane Mode')).ref, { kind: 'uncheck' }, test());
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Save', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    await tapsAtOnce(h, await observed(h, 'Save'), { ref: '@e11' });
  });
});
