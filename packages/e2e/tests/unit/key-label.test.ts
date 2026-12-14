import { describe, expect, it } from 'vitest';
// From lib, not the @e2e-dev/core entry: a unit file that inlines the entry leaves two copies of module state for the integration project.
import { secrets } from '@e2e-dev/core/lib/secrets';
import { keyLabel } from '@e2e-dev/core/engine';

describe('keyLabel', () => {
  it.each(['Enter', 'ArrowDown', 'KeyA', 'F1', 'F24', 'Digit5', 'NumpadEnter', 'ShiftLeft', 'PageDown', 'MediaPlayPause', 'Shift+Tab', 'ControlOrMeta+KeyA', 'Control+a', 'Meta+Shift+Z', 'AltGraph+Quote'])('labels the named key or chord %s as written', (key) => {
    expect(keyLabel(key)).toBe(key);
  });

  it.each([
    ['a', '1 char'],
    ['A', '1 char'],
    ['+', '1 char'],
    ['hunter2', '7 chars'],
    ['pass+word', '9 chars'],
    ['Shift+hunter2', '13 chars'],
    ['Hunter22', '8 chars'],
    ['Password', '8 chars'],
    ['F25', '3 chars'],
    ['KeyAB', '5 chars'],
    ['Hunter+Tab', '10 chars'],
    ['Shift+Hunter22', '14 chars'],
  ])('labels %s by its length', (key, label) => {
    expect(keyLabel(key)).toBe(label);
  });

  it('labels a non-string nothing, never turning a secret handle into text', () => {
    const secret = secrets.get('PIN');
    expect(keyLabel(secret)).toBe('');
    expect(keyLabel(8)).toBe('');
  });
});
