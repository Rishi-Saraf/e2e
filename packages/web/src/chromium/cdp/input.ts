/**
 * Trusted keyboard and mouse input over CDP `Input.*` for one page target.
 */

import { TestError } from '@e2e-dev/core/engine';
import type { CdpSession } from './connection.ts';
import { KEY_LAYOUT, MAC_EDITING_COMMANDS, type KeyDescription } from './keys.ts';

type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift';
export type MouseButton = 'left' | 'right' | 'middle';

const MODIFIERS: readonly Modifier[] = ['Alt', 'Control', 'Meta', 'Shift'];
const KEYPAD_LOCATION = 3;
const IS_MAC = process.platform === 'darwin';

/** A page target that receives CDP `Input.*` commands. */
export interface InputTarget {
  readonly session: CdpSession;
}

function isModifier(key: string): key is Modifier {
  return (MODIFIERS as readonly string[]).includes(key);
}

/** `Input.*` modifiers bit mask. */
function modifiersMask(modifiers: ReadonlySet<Modifier>): number {
  return (modifiers.has('Alt') ? 1 : 0) | (modifiers.has('Control') ? 2 : 0) | (modifiers.has('Meta') ? 4 : 0) | (modifiers.has('Shift') ? 8 : 0);
}

/** `Input.dispatchMouseEvent` buttons bit mask. */
function buttonsMask(buttons: ReadonlySet<MouseButton>): number {
  return (buttons.has('left') ? 1 : 0) | (buttons.has('right') ? 2 : 0) | (buttons.has('middle') ? 4 : 0);
}

/** Resolves `ControlOrMeta` to `Meta` on macOS and `Control` elsewhere. */
function platformKey(key: string): string {
  return key === 'ControlOrMeta' ? (IS_MAC ? 'Meta' : 'Control') : key;
}

/** Whether the keyboard knows a key by this name or single character. */
export function hasKey(key: string): boolean {
  const resolved = platformKey(key);
  return KEY_LAYOUT.has(resolved) || [...resolved].length === 1;
}

/** Resolves a key name or single Unicode character into a CDP KeyDescription. */
function describeKey(name: string, modifiers: ReadonlySet<Modifier>): KeyDescription | undefined {
  const key = platformKey(name);
  let description = KEY_LAYOUT.get(key);
  if (description === undefined) {
    if ([...key].length === 1) {
      description = {
        key,
        keyCode: 0,
        keyCodeWithoutLocation: 0,
        code: '',
        text: key,
        location: 0,
      };
    } else {
      return undefined;
    }
  }
  if (modifiers.has('Shift') && description.shifted !== undefined) description = description.shifted;
  const onlyShift = modifiers.size === 1 && modifiers.has('Shift');
  return modifiers.size > 0 && !onlyShift ? { ...description, text: '' } : description;
}

/** Splits a Playwright-style chord such as `ControlOrMeta+Shift+KeyA` or `Shift++` into modifiers and the key. */
function splitChord(chord: string): { readonly modifiers: readonly string[]; readonly key: string } {
  if (chord === '+') return { modifiers: [], key: '+' };
  const parts = chord.endsWith('+') && chord.length > 1 ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  const key = parts.pop() ?? '';
  return { modifiers: parts, key };
}

/** Keyboard driver for one page over `Input.dispatchKeyEvent` and `Input.insertText`. */
export class CdpKeyboard {
  private readonly heldModifiers = new Set<Modifier>();
  private readonly heldKeys = new Set<string>();

  constructor(private readonly target: InputTarget) {}

  /** Currently held modifiers. */
  modifiers(): ReadonlySet<Modifier> {
    return this.heldModifiers;
  }

  /** Whether `modifier` is currently held. */
  holds(modifier: string): boolean {
    const key = platformKey(modifier);
    return isModifier(key) && this.heldModifiers.has(key);
  }

  /** Clears local held state on page close or crash. */
  reset(): void {
    this.heldModifiers.clear();
    this.heldKeys.clear();
  }

  /** Presses a key down and leaves it held. */
  async down(key: string): Promise<void> {
    const description = describeKey(key, this.heldModifiers);
    if (description === undefined) {
      throw new TestError('INVALID_ARGUMENT', `Unknown key: "${key}"; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`);
    }
    const modifier = isModifier(description.key) ? description.key : undefined;
    const autoRepeat = description.code !== '' && this.heldKeys.has(description.code);
    if (description.code !== '') this.heldKeys.add(description.code);
    if (modifier !== undefined) this.heldModifiers.add(modifier);
    const modifiers = this.heldModifiers;
    try {
      await this.target.session.send('Input.dispatchKeyEvent', {
        type: description.text === '' ? 'rawKeyDown' : 'keyDown',
        modifiers: modifiersMask(modifiers),
        windowsVirtualKeyCode: description.keyCodeWithoutLocation,
        code: description.code,
        commands: this.editingCommands(description.code, modifiers),
        key: description.key,
        text: description.text,
        unmodifiedText: description.text,
        autoRepeat,
        location: description.location,
        isKeypad: description.location === KEYPAD_LOCATION,
      });
    } catch (error) {
      if (description.code !== '' && !autoRepeat) this.heldKeys.delete(description.code);
      if (modifier !== undefined) this.heldModifiers.delete(modifier);
      throw error;
    }
  }

  /** Releases a previously pressed key. */
  async up(key: string): Promise<void> {
    const description = describeKey(key, this.heldModifiers);
    if (description === undefined) {
      throw new TestError('INVALID_ARGUMENT', `Unknown key: "${key}"; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`);
    }
    const modifier = isModifier(description.key) ? description.key : undefined;
    if (description.code !== '') this.heldKeys.delete(description.code);
    if (modifier !== undefined) this.heldModifiers.delete(modifier);
    await this.target.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modifiersMask(this.heldModifiers),
      key: description.key,
      windowsVirtualKeyCode: description.keyCodeWithoutLocation,
      code: description.code,
      location: description.location,
      isKeypad: description.location === KEYPAD_LOCATION,
    });
  }

  /** Presses one key or modifier chord (e.g. `ControlOrMeta+KeyA`). */
  async press(chord: string): Promise<void> {
    const { modifiers, key } = splitChord(chord);
    for (const mod of modifiers) {
      const resolved = platformKey(mod);
      if (!isModifier(resolved)) {
        throw new TestError('INVALID_ARGUMENT', `Unknown key: "${chord}"; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`);
      }
    }
    const pressedMods: string[] = [];
    try {
      for (const mod of modifiers) {
        if (!this.holds(mod)) {
          await this.down(mod);
          pressedMods.push(mod);
        }
      }
      await this.down(key);
      await this.up(key);
    } finally {
      for (const mod of pressedMods.toReversed()) {
        await this.up(mod).catch(() => undefined);
      }
    }
  }

  /** Types one character via key events when in the US layout, else `Input.insertText`. */
  async typeChar(character: string): Promise<void> {
    if (KEY_LAYOUT.has(character)) await this.press(character);
    else await this.insertText(character);
  }

  /** Inserts text directly as an IME commit (`input` event, no key events). */
  async insertText(text: string): Promise<void> {
    await this.target.session.send('Input.insertText', { text });
  }

  private editingCommands(code: string, modifiers: ReadonlySet<Modifier>): string[] {
    if (!IS_MAC || code === '') return [];
    const chord = [...(['Shift', 'Control', 'Alt', 'Meta'] as const).filter((modifier) => modifiers.has(modifier)), code].join('+');
    return (MAC_EDITING_COMMANDS[chord] ?? []).filter((command) => !command.startsWith('insert'));
  }
}

/** Mouse driver for one page in viewport CSS pixels over `Input.dispatchMouseEvent`. */
export class CdpMouse {
  private x = 0;
  private y = 0;
  private lastButton: MouseButton | 'none' = 'none';
  private readonly heldButtons = new Set<MouseButton>();

  constructor(
    private readonly target: InputTarget,
    private readonly keyboard: CdpKeyboard,
  ) {}

  /** Clears held mouse state on page close or crash. */
  reset(): void {
    this.heldButtons.clear();
    this.lastButton = 'none';
  }

  /** Moves the pointer to `(x, y)` in viewport CSS pixels. */
  async move(x: number, y: number): Promise<void> {
    this.x = x;
    this.y = y;
    await this.target.session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      button: this.lastButton,
      buttons: buttonsMask(this.heldButtons),
      x,
      y,
      modifiers: modifiersMask(this.keyboard.modifiers()),
    });
  }

  /** Presses a mouse button at the current pointer position. */
  async down(button: MouseButton = 'left', clickCount = 1): Promise<void> {
    const had = this.heldButtons.has(button);
    const prev = this.lastButton;
    this.heldButtons.add(button);
    this.lastButton = button;
    try {
      await this.target.session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button,
        buttons: buttonsMask(this.heldButtons),
        x: this.x,
        y: this.y,
        modifiers: modifiersMask(this.keyboard.modifiers()),
        clickCount,
      });
    } catch (error) {
      if (!had) this.heldButtons.delete(button);
      this.lastButton = prev;
      throw error;
    }
  }

  /** Releases a mouse button at the current pointer position. */
  async up(button: MouseButton = 'left', clickCount = 1): Promise<void> {
    this.heldButtons.delete(button);
    this.lastButton = 'none';
    await this.target.session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      button,
      buttons: buttonsMask(this.heldButtons),
      x: this.x,
      y: this.y,
      modifiers: modifiersMask(this.keyboard.modifiers()),
      clickCount,
    });
  }

  /** Moves to `(x, y)` and performs `clickCount` clicks with `button`. */
  async click(x: number, y: number, button: MouseButton = 'left', clickCount = 1): Promise<void> {
    await this.move(x, y);
    for (let count = 1; count <= clickCount; count += 1) {
      await this.down(button, count);
      await this.up(button, count);
    }
  }

  /** Sends a wheel scroll event at the current pointer position. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.target.session.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: this.x,
      y: this.y,
      buttons: buttonsMask(this.heldButtons),
      modifiers: modifiersMask(this.keyboard.modifiers()),
      deltaX,
      deltaY,
    });
  }
}
