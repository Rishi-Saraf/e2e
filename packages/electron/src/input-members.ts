import { timeoutOption, keyLabel, rejectUnknownOptions, TestError, type EngineStepFactory } from '@e2e-dev/core/engine';
import { keyChord, sendWheel, typeKeys } from './actions.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import { unsupported } from './errors.ts';
import type { ElectronKeyboard, ElectronMouse, ElectronPressOptions, ElectronTypeOptions } from './fixtures.ts';
import type { ElectronSurface } from './surface.ts';

/** Keyboard steps bound to one screen. */
export function createKeyboard(surface: ElectronSurface, step: EngineStepFactory): ElectronKeyboard {
  const plainText = (value: unknown, method: string): string => {
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
    return value;
  };
  const pressLabel = (key: unknown, options?: ElectronPressOptions): string => `${keyLabel(key)}${typeof options === 'object' && options !== null && options.native === true ? ' (native)' : ''}`;
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  /** Typing with a delay between keys, which asks for time on top of the action. */
  const paced = (options?: ElectronTypeOptions): boolean => {
    const delay = options?.delay;
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
  };
  const knownKey = (key: unknown, direction: 'down' | 'up'): void => {
    const name = plainText(key, direction);
    if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
  };
  const holdKey = (direction: 'down' | 'up') =>
    step({ name: `screen.keyboard.${direction}`, label: keyLabel }, async (call, key: string) => {
      knownKey(key, direction);
      await surface.input(`keyboard.${direction}`, (window, budget) => budget.send(() => window.page.keyboard[direction](key)), call);
    });
  return {
    press: step<[key: string, options?: ElectronPressOptions], void>(
      {
        name: 'screen.keyboard.press', label: pressLabel, timeout: (_key, options) => timeoutOption(options),
      },
      async (call, key, options) => {
        keyChord(plainText(key, 'press'));
        rejectUnknownOptions('screen.keyboard.press', options, ['native', 'timeout']);
        if (options?.native !== undefined && typeof options.native !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'screen.keyboard.press({ native }) takes a boolean');
        await (options?.native === true ? surface.pressNativeKey(key, call) : surface.pressKey(key, call));
      },
    ),
    down: holdKey('down'),
    up: holdKey('up'),
    type: step<[text: string, options?: ElectronTypeOptions], void>(
      // A delay per character can outlast the action timeout: paced typing gets the test's.
      {
        name: 'screen.keyboard.type', label: charsLabel, timeout: (_value, options) => timeoutOption(options) ?? (paced(options) ? 'test' : 'action'),
      },
      async (call, value, options) => {
        plainText(value, 'type');
        rejectUnknownOptions('screen.keyboard.type', options, ['delay', 'timeout']);
        const delay = options?.delay ?? 0;
        if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', 'screen.keyboard.type({ delay }) takes a number of milliseconds');
        await surface.input('keyboard.type', (window, budget) => typeKeys(window, value, delay, budget), call);
      },
    ),
    insertText: step({ name: 'screen.keyboard.insertText', label: charsLabel }, async (call, value: string) => {
      plainText(value, 'insertText');
      await surface.input('keyboard.insertText', (window, budget) => budget.send(() => window.page.keyboard.insertText(value)), call);
    }),
  };
}

/** Mouse steps bound to one screen. */
export function createMouse(surface: ElectronSurface, step: EngineStepFactory): ElectronMouse {
  const mouseButton = (options: { readonly button?: MouseButton } | undefined): MouseButton => {
    const chosen = options?.button ?? 'left';
    if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') throw new TestError('INVALID_ARGUMENT', `screen.mouse takes { button: 'left' | 'right' | 'middle' }`);
    return chosen;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `screen.mouse.${call} takes two numbers`);
  };
  return {
    move: step({ name: 'screen.mouse.move' }, async (call, x: number, y: number) => {
      numbers('move(x, y)', x, y);
      await surface.input('mouse.move', (window, budget) => budget.send(() => window.page.mouse.move(x, y)), call);
    }),
    down: step({ name: 'screen.mouse.down' }, async (call, options?: { readonly button?: MouseButton }) => {
      const pressed = mouseButton(options);
      await surface.input('mouse.down', (window, budget) => budget.send(() => window.page.mouse.down(pressed)), call);
    }),
    up: step({ name: 'screen.mouse.up' }, async (call, options?: { readonly button?: MouseButton }) => {
      const released = mouseButton(options);
      await surface.input('mouse.up', (window, budget) => budget.send(() => window.page.mouse.up(released)), call);
    }),
    wheel: step({ name: 'screen.mouse.wheel' }, async (call, deltaX: number, deltaY: number) => {
      numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
      await surface.input('mouse.wheel', (window, budget) => sendWheel(budget, window, deltaX, deltaY), call);
    }),
  };
}
