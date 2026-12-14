import { describe, expect, it } from 'vitest';
import { hasKey, Keyboard, Mouse, parseChord } from '../../src/input.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** A keyboard over a connection that answers every command with success. */
function keyboard(): Keyboard {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Keyboard(new BidiConnection(transport), () => 'context');
}

describe('parseChord', () => {
  it('reads a key alone and after modifiers', () => {
    expect(parseChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseChord('Control+Shift+ArrowLeft')).toEqual({ key: 'ArrowLeft', modifiers: ['Control', 'Shift'] });
  });

  it('reads the plus key alone and after a modifier', () => {
    expect(parseChord('+')).toEqual({ key: '+', modifiers: [] });
    expect(parseChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('turns a code key into the character it types, shifted when Shift is held', () => {
    expect(parseChord('KeyA')).toEqual({ key: 'a', modifiers: [] });
    expect(parseChord('Shift+KeyA')).toEqual({ key: 'A', modifiers: ['Shift'] });
    expect(parseChord('Shift+Digit1')).toEqual({ key: '!', modifiers: ['Shift'] });
  });

  it('refuses an empty chord, a trailing plus, an unknown key, and a repeated modifier', () => {
    expect(parseChord('')).toBeUndefined();
    expect(parseChord('Shift+')).toBeUndefined();
    expect(parseChord('a+')).toBeUndefined();
    expect(parseChord('NoSuchKey')).toBeUndefined();
    expect(parseChord('Shift+Shift+a')).toBeUndefined();
    expect(parseChord('a+b')).toBeUndefined();
  });

  it('refuses a name every object inherits, which is no key', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(hasKey(key)).toBe(false);
      expect(parseChord(key)).toBeUndefined();
      expect(parseChord(`Shift+${key}`)).toBeUndefined();
    }
  });

  it('knows the numpad and the sided modifiers', () => {
    for (const key of ['NumpadEnter', 'NumpadDecimal', 'Numpad0', 'ShiftLeft', 'ControlRight', 'Meta']) expect(hasKey(key)).toBe(true);
  });

  it('refuses a control or private-use character, which the protocol would read as a raw key code', () => {
    for (const key of ['\uE008', '\uE006', '\u0007', '\u200B']) expect(hasKey(key)).toBe(false);
    for (const key of ['a', 'é', '+', '\n', '\r']) expect(hasKey(key)).toBe(true);
    expect(parseChord('Shift+\uE008')).toBeUndefined();
  });
});

describe('Keyboard', () => {
  it('holds a plain modifier while either side of it is down', async () => {
    const keys = keyboard();
    await keys.down('ShiftRight');
    expect(keys.holds('Shift')).toBe(true);
    expect(keys.holds('ShiftLeft')).toBe(false);
    await keys.up('ShiftRight');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once a press released it', async () => {
    const keys = keyboard();
    await keys.down('Shift');
    await keys.press('Shift');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once typing it released it', async () => {
    const keys = keyboard();
    await keys.down('a');
    await keys.type('ab');
    expect(keys.holds('a')).toBe(false);
  });

  it('batches modifier chords into one input.performActions call and skips modifiers already held', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const keys = new Keyboard(new BidiConnection(transport), () => 'context');
    await keys.pressChord('a', ['Control', 'Shift']);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      context: 'context',
      actions: [
        {
          type: 'key',
          id: 'e2e-keyboard',
          actions: [
            { type: 'keyDown', value: '\uE009' },
            { type: 'keyDown', value: '\uE008' },
            { type: 'keyDown', value: 'a' },
            { type: 'keyUp', value: 'a' },
            { type: 'keyUp', value: '\uE008' },
            { type: 'keyUp', value: '\uE009' },
          ],
        },
      ],
    });
    await keys.down('Shift');
    await keys.pressChord('a', ['Control', 'Shift']);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({
      context: 'context',
      actions: [
        {
          type: 'key',
          id: 'e2e-keyboard',
          actions: [
            { type: 'keyDown', value: '\uE009' },
            { type: 'keyDown', value: 'a' },
            { type: 'keyUp', value: 'a' },
            { type: 'keyUp', value: '\uE009' },
          ],
        },
      ],
    });
    expect(keys.holds('Shift')).toBe(true);
  });

  it('deduplicates resolved modifier key codes in pressChord', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const keys = new Keyboard(new BidiConnection(transport), () => 'context');
    await keys.pressChord('Enter', ['Meta', 'MetaLeft']);
    expect(sent).toEqual([
      {
        context: 'context',
        actions: [
          {
            type: 'key',
            id: 'e2e-keyboard',
            actions: [
              { type: 'keyDown', value: '\uE03D' },
              { type: 'keyDown', value: '\uE006' },
              { type: 'keyUp', value: '\uE006' },
              { type: 'keyUp', value: '\uE03D' },
            ],
          },
        ],
      },
    ]);
  });
});

describe('Mouse', () => {
  it('releases modifiers on a failed batched modified click before rethrowing', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        if (sent.length === 1) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id: parsed.id, error: 'move target out of bounds', message: 'out of bounds' })));
        } else {
          queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
        }
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const mouse = new Mouse(new BidiConnection(transport), () => 'context');
    await expect(mouse.click(9999, 9999, 'left', 1, ['\uE009', '\uE008'])).rejects.toThrow(/out of bounds/);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      context: 'context',
      actions: [
        {
          type: 'key',
          id: 'e2e-keyboard',
          actions: [
            { type: 'keyUp', value: '\uE008' },
            { type: 'keyUp', value: '\uE009' },
          ],
        },
      ],
    });
  });

  it('preserves pressed-button pressure on pointerMove in wheelAt', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const mouse = new Mouse(new BidiConnection(transport), () => 'context');
    await mouse.down('left');
    await mouse.wheelAt(20, 30, 0, 120);
    expect(sent[1]).toEqual({
      context: 'context',
      actions: [
        { type: 'pointer', id: 'e2e-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: 20, y: 30, origin: 'viewport', pressure: 0.5 }] },
        { type: 'wheel', id: 'e2e-wheel', actions: [{ type: 'pause', duration: 0 }, { type: 'scroll', x: 20, y: 30, deltaX: 0, deltaY: 120, origin: 'viewport' }] },
      ],
    });
  });

  it('batches moveAndDown and dragFinish into single input.performActions calls', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const mouse = new Mouse(new BidiConnection(transport), () => 'context');
    await mouse.moveAndDown(10, 20);
    await mouse.dragFinish([{ x: 30, y: 40 }, { x: 50, y: 60 }]);
    expect(sent).toEqual([
      {
        context: 'context',
        actions: [
          {
            type: 'pointer',
            id: 'e2e-mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', x: 10, y: 20, origin: 'viewport' },
              { type: 'pointerDown', button: 0, pressure: 0.5 },
            ],
          },
        ],
      },
      {
        context: 'context',
        actions: [
          {
            type: 'pointer',
            id: 'e2e-mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', x: 30, y: 40, origin: 'viewport', pressure: 0.5 },
              { type: 'pointerMove', x: 50, y: 60, origin: 'viewport', pressure: 0.5 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      },
    ]);
  });

  it('resyncs pointer coordinates on cleanup when dragFinish fails mid-sequence', async () => {
    const sent: unknown[] = [];
    let receive: (message: string) => void = () => undefined;
    let calls = 0;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: unknown };
        sent.push(parsed.params);
        calls += 1;
        // Succeed moveAndDown (call 1), fail dragFinish (call 2), succeed cleanup (call 3).
        if (calls === 2) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id: parsed.id, error: 'move target out of bounds', message: 'out of bounds' })));
          return;
        }
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: {} })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const mouse = new Mouse(new BidiConnection(transport), () => 'context');
    await mouse.moveAndDown(10, 20);
    await expect(mouse.dragFinish([{ x: 30, y: 40 }, { x: 9999, y: 9999 }])).rejects.toThrow(/out of bounds/);
    expect(mouse.position).toEqual({ x: 10, y: 20 });
    expect(sent[2]).toEqual({
      context: 'context',
      actions: [
        {
          type: 'pointer',
          id: 'e2e-mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerUp', button: 0 },
            { type: 'pointerMove', x: 10, y: 20, origin: 'viewport' },
          ],
        },
      ],
    });
  });
});
