import { EngineError } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { nativeCombo } from '../../src/native-keys.ts';

function refused(key: string): string | undefined {
  try {
    nativeCombo(key);
  } catch (error) {
    return error instanceof EngineError ? error.code : 'other';
  }
  return undefined;
}

describe('nativeCombo', () => {
  it('spells a press key as the desktop driver names it', () => {
    expect(nativeCombo('ControlOrMeta+Shift+K')).toBe('cmd+shift+K');
    expect(nativeCombo('Meta+,')).toBe('cmd+,');
    expect(nativeCombo('Control+Alt+F5')).toBe('ctrl+alt+f5');
    expect(nativeCombo('Delete')).toBe('forwarddelete');
    expect(nativeCombo('Backspace')).toBe('backspace');
    expect(nativeCombo('Enter')).toBe('return');
    expect(nativeCombo('ArrowUp')).toBe('up');
    expect(nativeCombo(' ')).toBe('space');
    // Meta and ControlOrMeta are both Command: one is enough.
    expect(nativeCombo('Meta+ControlOrMeta+A')).toBe('cmd+A');
  });

  it('adds the modifiers held by keyboard.down, and refuses a quit they complete', () => {
    expect(nativeCombo('Shift+K', ['Meta'])).toBe('cmd+shift+K');
    expect(nativeCombo('ArrowUp', ['Shift'])).toBe('shift+up');
    expect(nativeCombo('Meta+K', ['Meta'])).toBe('cmd+K');
    expect(() => nativeCombo('Q', ['Meta'])).toThrow(EngineError);
  });

  it('refuses a key the driver has no name for, and a shortcut that quits or ends the session', () => {
    expect(refused('Insert')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('é')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('NotAKey')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('Meta+Q')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('Shift+ControlOrMeta+q')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('Meta+Alt+Escape')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('Meta+Shift+Backspace')).toBe('UNSUPPORTED_CAPABILITY');
    expect(refused('Meta+Backspace')).toBeUndefined();
  });
});
