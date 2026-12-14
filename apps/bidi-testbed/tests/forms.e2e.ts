import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('advanced forms and input edge cases', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/forms');
  });

  test('fills special HTML5 input types (number, date, time, datetime-local, color, range) and rejects invalid values', async ({ screen }) => {
    const num = screen.getByLabel('Quantity');
    await num.fill('-42.5');
    await expect(num).toHaveValue('-42.5');
    await num.clear();
    await expect(num).toHaveValue('');
    await expect(num.fill('not-a-number', { timeout: 400 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    const date = screen.getByLabel('Start date');
    await date.fill('2026-05-15');
    await expect(date).toHaveValue('2026-05-15');
    await expect(date.fill('not-a-date', { timeout: 400 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    const time = screen.getByLabel('Alarm time');
    await time.fill('14:30');
    await expect(time).toHaveValue('14:30');

    const dt = screen.getByLabel('Meeting datetime');
    await dt.fill('2026-05-15T14:30');
    await expect(dt).toHaveValue('2026-05-15T14:30');

    const color = screen.getByLabel('Accent color');
    await color.fill('#ff3366');
    await expect(color).toHaveValue('#ff3366');
    await expect(color.fill('red', { timeout: 400 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    const range = screen.getByLabel('Volume');
    await range.fill('75');
    await expect(range).toHaveValue('75');
  });

  test('handles multiline textarea, rich contenteditable replace/clear, and Unicode/emoji input', async ({ screen }) => {
    const bio = screen.getByLabel('Multiline bio');
    await bio.fill('line 1\nline 2\nline 3');
    await expect(bio).toHaveValue('line 1\nline 2\nline 3');
    await bio.clear();
    await expect(bio).toHaveValue('');

    const unicode = screen.getByLabel('Unicode field');
    await unicode.fill('안녕하세요 🎉 café');
    await expect(unicode).toHaveValue('안녕하세요 🎉 café');

    await unicode.clear();
    await unicode.focus();
    await screen.keyboard.type('한글 🚀');
    await expect(unicode).toHaveValue('한글 🚀');

    await unicode.clear();
    await unicode.focus();
    await screen.keyboard.type('Hello, 世界!');
    await expect(unicode).toHaveValue('Hello, 世界!');

    const editor = screen.getByRole('textbox', 'Rich editor');
    await editor.fill('Clean plain text');
    await expect(editor).toHaveText('Clean plain text');
    await editor.clear();
    await expect(screen.getByRole('status', 'Rich editor length')).toHaveText('0');
  });

  test('checks and unchecks visually hidden checkboxes (display:none, sr-only wrapped) and mixed ARIA checkbox', async ({ screen }) => {
    const status = screen.getByRole('status', 'Hidden checkboxes status');

    const cbDisplayNone = screen.locator('#cb-display-none');
    await cbDisplayNone.check();
    await expect(cbDisplayNone).toBeChecked();
    await expect(status).toHaveText('1,0,0,mixed');

    const cbSrWrapped = screen.locator('#cb-sr-wrapped');
    await cbSrWrapped.check();
    await expect(cbSrWrapped).toBeChecked();
    await expect(status).toHaveText('1,0,1,mixed');

    const mixed = screen.getByRole('checkbox', 'Select all items');
    await mixed.check();
    await expect(mixed).toBeChecked();
    await expect(status).toHaveText('1,0,1,true');

    await cbDisplayNone.uncheck();
    await cbSrWrapped.uncheck();
    await mixed.uncheck();
    await expect(status).toHaveText('0,0,0,false');
  });

  test('supports optgroups, async select options, disabled fieldset rules, and aria-disabled overrides', async ({ screen }) => {
    const region = screen.getByLabel('Region');
    await region.selectOption('US');
    await expect(region).toHaveValue('us');
    await region.selectOption('Canada');
    await expect(region).toHaveValue('ca');
    await expect(region.selectOption('Mars Colony', { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('disabled'),
    });

    // Async option waits until the option arrives.
    const asyncSelect = screen.getByLabel('Async choices');
    await screen.getByRole('button', 'Load options').tap();
    await asyncSelect.selectOption('Pro Plan');
    await expect(asyncSelect).toHaveValue('pro');

    // Disabled fieldset disables form controls inside it, but NOT links.
    await expect(screen.getByLabel('Locked input').fill('nope', { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('disabled'),
    });
    await expect(screen.getByRole('button', 'Locked button').tap({ timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('disabled'),
    });
    await screen.getByRole('link', 'Billing help link').tap();
    await expect(screen.getByRole('status', 'Fieldset status')).toHaveText('link-clicked');

    // aria-disabled="true" ancestor is overridden by nearer aria-disabled="false".
    await expect(screen.getByRole('button', 'Inherited disabled').tap({ timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('disabled'),
    });
    await screen.getByRole('button', 'Re-enabled child').tap();
    await expect(screen.getByRole('status', 'Fieldset status')).toHaveText('override-clicked');
  });

  test('submits form with Enter key and respects native HTML5 validation', async ({ screen }) => {
    const email = screen.getByLabel('Work email');
    const code = screen.getByLabel('Invite code');
    const status = screen.getByRole('status', 'Signup status');

    await email.fill('not-an-email');
    await code.fill('ab');
    await code.press('Enter');
    await expect(status).toHaveText('idle');

    await email.fill('ada@example.test');
    await code.fill('BETA42');
    await code.press('Enter');
    await expect(status).toHaveText('submitted:ada@example.test:BETA42');
  });

  test('handles file uploads via label chooser, button chooser replace/clear, and Shadow DOM file input', async ({ screen }) => {
    // Label-triggered file chooser
    await screen.getByText('Upload via label').setInputFiles('fixtures/note.txt');
    await expect(screen.getByRole('status', 'Label file status')).toHaveText('note.txt');

    // Button-triggered chooser: upload -> replace -> clear with []
    const pickBtn = screen.getByRole('button', 'Pick via button');
    await pickBtn.setInputFiles('fixtures/note.txt');
    await expect(screen.getByRole('status', 'Chooser file status')).toHaveText('note.txt');
    await pickBtn.setInputFiles('fixtures/second.txt');
    await expect(screen.getByRole('status', 'Chooser file status')).toHaveText('second.txt');
    await pickBtn.setInputFiles([]);
    await expect(screen.getByRole('status', 'Chooser file status')).toHaveText('empty');

    // Shadow DOM file input
    await screen.getByLabel('Shadow file').setInputFiles('fixtures/note.txt');
    await expect(screen.getByRole('status', 'Shadow file status')).toHaveText('note.txt');
  });
});
