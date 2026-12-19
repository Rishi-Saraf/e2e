/** The contract's `press` grammar spelled as a native driver key combo. */

import { EngineError, parseKey, type KeyModifier, type KeyName, type ParsedKey } from '@e2e-dev/core/engine';
import type { DesktopPlatform } from './options.ts';

/**
 * The driver's name for each contract key. Its `delete` is the key that
 * deletes backwards, as a Mac labels it, so the forward Delete is
 * `forwarddelete`. Insert has no key on a Mac keyboard: only the Windows
 * driver presses it (`WINDOWS_KEY_NAMES`).
 */
const KEY_NAMES: Readonly<Record<KeyName, string | undefined>> = {
  Enter: 'return',
  Escape: 'escape',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'forwarddelete',
  Insert: undefined,
  Space: 'space',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  F1: 'f1',
  F2: 'f2',
  F3: 'f3',
  F4: 'f4',
  F5: 'f5',
  F6: 'f6',
  F7: 'f7',
  F8: 'f8',
  F9: 'f9',
  F10: 'f10',
  F11: 'f11',
  F12: 'f12',
};

const WINDOWS_KEY_NAMES: Readonly<Record<KeyName, string | undefined>> = { ...KEY_NAMES, Insert: 'insert' };

/**
 * The characters the driver's key map presses besides letters and digits,
 * on a US layout on either OS. Any other one (`!`, `é`) has no key of its own there, and is
 * refused before a locator's press focuses its control. `+` is not one: the
 * combo syntax uses it as the separator.
 */
const PUNCTUATION = new Set([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`']);

/** The driver adds Shift for a lone capital letter, so keep its case. */
function keyName(key: ParsedKey['key'], platform: DesktopPlatform): string | undefined {
  if (key.kind === 'named') return (platform === 'windows' ? WINDOWS_KEY_NAMES : KEY_NAMES)[key.name];
  if (key.char === ' ') return 'space';
  return /^[A-Za-z0-9]$/.test(key.char) || PUNCTUATION.has(key.char) ? key.char : undefined;
}

/** The driver's name for a modifier: `ControlOrMeta` is Command on a Mac and Control on Windows, where `Meta` is the Windows key. */
function modifierName(modifier: KeyModifier, platform: DesktopPlatform): string {
  switch (modifier) {
    case 'Shift':
      return 'shift';
    case 'Control':
      return 'ctrl';
    case 'Alt':
      return 'alt';
    case 'Meta':
      return platform === 'windows' ? 'win' : 'cmd';
    case 'ControlOrMeta':
      return platform === 'windows' ? 'ctrl' : 'cmd';
  }
}

type Shortcut = { readonly key: string; readonly modifiers: readonly string[] };

/**
 * The shortcuts the engine refuses to press: they quit, log out,
 * force-quit, lock the session, or switch away from the app. It refuses any
 * combo with one's key and at least its modifiers, so `cmd+q` stands for
 * `cmd+shift+q` and `ctrl+cmd+q` too. The Windows driver refuses its own list
 * again.
 */
const REFUSED_SHORTCUTS: Readonly<Record<DesktopPlatform, readonly Shortcut[]>> = {
  macos: [
    { key: 'q', modifiers: ['cmd'] },
    { key: 'escape', modifiers: ['cmd', 'alt'] },
    { key: 'backspace', modifiers: ['cmd', 'shift'] },
  ],
  windows: [
    { key: 'f4', modifiers: ['alt'] },
    { key: 'forwarddelete', modifiers: ['ctrl', 'alt'] },
    { key: 'tab', modifiers: ['alt'] },
    { key: 'escape', modifiers: ['alt'] },
    { key: 'escape', modifiers: ['ctrl', 'shift'] },
  ],
};

/**
 * Modifiers whose every combo the engine refuses: on Windows, each shortcut
 * with the Windows key is the OS's own (show the desktop, Run, lock), never
 * the app's.
 */
const REFUSED_MODIFIERS: Readonly<Record<DesktopPlatform, readonly string[]>> = { macos: [], windows: ['win'] };

const OS_NAMES: Readonly<Record<DesktopPlatform, string>> = { macos: 'macOS', windows: 'Windows' };

/**
 * The combo the driver's `press` takes for one contract key on `platform`:
 * `Enter` is `return`, `ControlOrMeta+a` is `cmd+a` on a Mac and `ctrl+a`
 * on Windows.
 * A key the driver has no name for is `UNSUPPORTED_CAPABILITY`, and so is
 * `+`, which its combo syntax uses as the separator, and a shortcut it
 * refuses (`REFUSED_SHORTCUTS`).
 */
export function toCombo(key: string, platform: DesktopPlatform): string {
  const parsed = parseKey(key);
  if (parsed === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `"${key}" is not a key in the press grammar`, { retryable: false });
  const name = keyName(parsed.key, platform);
  if (name === undefined) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `the desktop engine cannot press "${key}" on ${OS_NAMES[platform]}`, { retryable: false });
  }
  // A capital letter under Command, Control, Option, or Alt is its key alone, as on the web: `ControlOrMeta+A` is Select All.
  // The driver adds Shift only for a capital with no such modifier.
  const modifiers = parsed.modifiers.map((modifier) => modifierName(modifier, platform));
  const pressed = name.toLowerCase();
  if (REFUSED_SHORTCUTS[platform].some((shortcut) => shortcut.key === pressed && shortcut.modifiers.every((modifier) => modifiers.includes(modifier)))) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `the desktop engine refuses to press "${key}", a shortcut that quits, logs out, force-quits, locks the session, or switches away from the app; end the app with app.close()`, { retryable: false });
  }
  if (modifiers.some((modifier) => REFUSED_MODIFIERS[platform].includes(modifier))) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `the desktop engine refuses to press "${key}": a shortcut with the Windows key is Windows' own, not the app's`, { retryable: false });
  }
  return [...modifiers, name].join('+');
}
