import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('keyboard input and focus traversal', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/keyboard');
  });

  test('dispatches locator.press chords and screen.keyboard press/down/up/type', async ({ screen }) => {
    const keyInput = screen.getByLabel('Key target');
    const lastKey = screen.getByRole('status', 'Last key');

    await keyInput.press('Shift+ArrowLeft');
    await expect(lastKey).toHaveText('Shift+ArrowLeft');

    await keyInput.press('Control+a');
    await expect(lastKey).toHaveText('Control+a');

    await keyInput.press('Escape');
    await expect(lastKey).toHaveText('Escape');

    await keyInput.focus();
    await screen.keyboard.down('Shift');
    await screen.keyboard.press('ArrowRight');
    await screen.keyboard.up('Shift');
    await expect(lastKey).toHaveText('Shift+ArrowRight');

    await keyInput.clear();
    await keyInput.focus();
    await screen.keyboard.type('BiDi keys');
    await expect(keyInput).toHaveValue('BiDi keys');
  });

  test('moves focus with Tab/Shift+Tab and types into contenteditable via screen.keyboard', async ({ screen }) => {
    const first = screen.getByLabel('First field');
    const second = screen.getByLabel('Second field');

    await first.focus();
    await expect(first).toBeFocused();
    await screen.keyboard.press('Tab');
    await expect(second).toBeFocused();
    await screen.keyboard.type('typed via screen');
    await expect(second).toHaveValue('typed via screen');

    await screen.keyboard.press('Shift+Tab');
    await expect(first).toBeFocused();

    const editor = screen.getByRole('textbox', 'Rich editor');
    await editor.fill('Updated rich text');
    await expect(editor).toHaveText('Updated rich text');
  });
});
