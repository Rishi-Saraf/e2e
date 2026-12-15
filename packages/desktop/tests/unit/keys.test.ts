import { describe, expect, it } from 'vitest';
import { toCombo } from '../../src/keys.ts';

describe('toCombo on macOS', () => {
  it('names the contract keys the way the driver takes them', () => {
    expect(toCombo('Enter', 'macos')).toBe('return');
    expect(toCombo('Escape', 'macos')).toBe('escape');
    expect(toCombo('Backspace', 'macos')).toBe('backspace');
    expect(toCombo('Delete', 'macos')).toBe('forwarddelete');
    expect(toCombo('ArrowDown', 'macos')).toBe('down');
    expect(toCombo('PageUp', 'macos')).toBe('pageup');
    expect(toCombo('F5', 'macos')).toBe('f5');
    expect(toCombo('Space', 'macos')).toBe('space');
    expect(toCombo(' ', 'macos')).toBe('space');
  });

  it('maps modifiers, ControlOrMeta to Command', () => {
    expect(toCombo('Shift+Tab', 'macos')).toBe('shift+tab');
    expect(toCombo('ControlOrMeta+a', 'macos')).toBe('cmd+a');
    expect(toCombo('Meta+Alt+Tab', 'macos')).toBe('cmd+alt+tab');
    expect(toCombo('Control+c', 'macos')).toBe('ctrl+c');
  });

  it('keeps a lone capital letter capital, and reads one under a modifier as its key, as the web does', () => {
    expect(toCombo('A', 'macos')).toBe('A');
    expect(toCombo('Shift+A', 'macos')).toBe('shift+A');
    expect(toCombo('Control+A', 'macos')).toBe('ctrl+A');
    expect(toCombo('ControlOrMeta+A', 'macos')).toBe('cmd+A');
  });

  it('refuses what the driver cannot press', () => {
    expect(() => toCombo('Insert', 'macos')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/the desktop engine cannot press "Insert"/) }));
    expect(() => toCombo('+', 'macos')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    expect(() => toCombo('Hyper+a', 'macos')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    // No key of their own in the driver's macOS key map.
    for (const key of ['!', 'é', '?', 'ControlOrMeta+é']) expect(() => toCombo(key, 'macos')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
  });

  it('refuses the shortcuts that quit, log out, force-quit, or lock, with every modifier added', () => {
    for (const key of ['Meta+q', 'ControlOrMeta+Q', 'Meta+Shift+q', 'Control+Meta+q', 'Meta+Alt+Escape', 'Meta+Shift+Backspace', 'Meta+Alt+Shift+Escape']) {
      expect(() => toCombo(key, 'macos'), key).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/the desktop engine refuses to press.*app\.close\(\)/) }));
    }
    expect(toCombo('Control+q', 'macos')).toBe('ctrl+q');
    expect(toCombo('Meta+Escape', 'macos')).toBe('cmd+escape');
    expect(toCombo('Meta+Backspace', 'macos')).toBe('cmd+backspace');
  });

  it('presses the punctuation the driver has keys for', () => {
    for (const key of [',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`']) expect(toCombo(key, 'macos')).toBe(key);
    expect(toCombo('ControlOrMeta+,', 'macos')).toBe('cmd+,');
    expect(toCombo('7', 'macos')).toBe('7');
  });
});

describe('toCombo on Windows', () => {
  it('maps ControlOrMeta to Control and Meta to the Windows key', () => {
    expect(toCombo('ControlOrMeta+a', 'windows')).toBe('ctrl+a');
    expect(toCombo('ControlOrMeta+A', 'windows')).toBe('ctrl+A');
    expect(toCombo('Shift+Tab', 'windows')).toBe('shift+tab');
  });

  it('presses Insert, which a Windows keyboard has', () => {
    expect(toCombo('Insert', 'windows')).toBe('insert');
    expect(toCombo('Delete', 'windows')).toBe('forwarddelete');
  });

  it('refuses the shortcuts that close the app, lock the session, open the security screen, or switch away, and leaves the Mac ones alone', () => {
    for (const key of ['Alt+F4', 'Alt+Shift+F4', 'Control+Alt+Delete', 'ControlOrMeta+Alt+Shift+Delete', 'Alt+Tab', 'Alt+Shift+Tab', 'Alt+Escape', 'Control+Shift+Escape']) {
      expect(() => toCombo(key, 'windows'), key).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/the desktop engine refuses to press/) }));
    }
    expect(toCombo('Control+F4', 'windows')).toBe('ctrl+f4');
    expect(toCombo('Control+Tab', 'windows')).toBe('ctrl+tab');
    expect(toCombo('Control+Escape', 'windows')).toBe('ctrl+escape');
  });

  it('refuses every shortcut with the Windows key, which are Windows\' own', () => {
    for (const key of ['Meta+l', 'Meta+L', 'Meta+d', 'Meta+r', 'Meta+m', 'Meta+e', 'Meta+q', 'Meta+Shift+s']) {
      expect(() => toCombo(key, 'windows'), key).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/Windows key/) }));
    }
    expect(toCombo('Meta+e', 'macos')).toBe('cmd+e');
  });

  it('names Windows in what it cannot press', () => {
    expect(() => toCombo('é', 'windows')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/cannot press "é" on Windows/) }));
  });
});
