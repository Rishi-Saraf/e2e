import { test } from '@e2e-dev/bidi';
import { expect, secrets } from 'e2e';

test.describe('forms, controls, locators, and file uploads', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/controls');
  });
  test('fills, clears, focuses, blurs, and handles secrets and read-only inputs', async ({ screen, context }) => {
    const displayName = screen.getByLabel('Display name');
    const apiKey = screen.getByLabel('API key');
    const bio = screen.getByPlaceholder('Write a short bio');
    const readonlyCode = screen.getByLabel('Read-only code');
    const focusState = screen.getByRole('status', 'Focus state');

    await displayName.fill('Ada Lovelace');
    await expect(displayName).toHaveValue('Ada Lovelace');
    await expect(screen.getByDisplayValue('Ada Lovelace')).toBeVisible();

    await displayName.clear();
    await expect(displayName).toHaveValue('');

    await apiKey.fill(secrets.get('apiToken'));
    const secretLength = await context.evaluate<number>("() => document.getElementById('api-key').value.length");
    expect(secretLength).toBe('bidi-secret-token-7742'.length);
    expect(await screen.tree()).not.toContain('bidi-secret-token-7742');
    await bio.focus();
    await expect(bio).toBeFocused();
    await expect(focusState).toHaveText('focused:bio');
    await bio.blur();
    await expect(bio).not.toBeFocused();
    await expect(focusState).toHaveText('blurred:bio');

    await expect(readonlyCode).not.toBeEditable();
    await expect(readonlyCode.fill('blocked', { timeout: 400 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('read-only') });
  });

  test('checks, unchecks, switches, radios, and selects options', async ({ screen }) => {
    const agree = screen.getByLabel('Agree to terms');
    await agree.check();
    await expect(agree).toBeChecked();
    await agree.uncheck();
    await expect(agree).not.toBeChecked();

    const delayed = screen.getByLabel('Delayed opt-in');
    await delayed.check();
    await expect(delayed).toBeChecked();
    await delayed.uncheck();
    await expect(delayed).not.toBeChecked();

    const darkMode = screen.getByRole('switch', 'Dark mode');
    await darkMode.check();
    await expect(darkMode).toBeChecked();
    await darkMode.uncheck();
    await expect(darkMode).not.toBeChecked();

    await screen.getByRole('radio', 'Medium').check();
    await expect(screen.getByRole('radio', 'Medium')).toBeChecked();
    await expect(screen.getByRole('radio', 'Small')).not.toBeChecked();

    const color = screen.getByLabel('Color');
    await color.selectOption({ value: 'blue' });
    await expect(color).toHaveValue('blue');

    const fruit = screen.getByLabel('Fruit (no value attr)');
    await fruit.selectOption({ label: 'Mango' });
    await expect(fruit).toHaveValue('Mango');

    const tags = screen.getByLabel('Tags (multiple)');
    await tags.selectOption({ index: 1 });
    await expect(screen.getByRole('option', 'BiDi')).toBeSelected();
  });

  test('handles delayed enable, disclosure, tabs, inert controls, and locator filters', async ({ screen }) => {
    const publish = screen.getByRole('button', 'Publish');
    await expect(publish).toBeDisabled();
    await screen.getByRole('button', 'Prepare publish').tap();
    await expect(publish).toBeEnabled();

    const details = screen.getByRole('button', 'Details');
    await expect(details).not.toBeExpanded();
    await expect(screen.getByText('Hidden disclosure details revealed.')).toBeHidden();
    await details.tap();
    await expect(details).toBeExpanded();
    await expect(screen.getByText('Hidden disclosure details revealed.')).toBeVisible();

    await screen.getByRole('tab', 'Settings').tap();
    await expect(screen.getByRole('tab', 'Settings')).toBeSelected();
    await expect(screen.getByRole('status', 'Active tab')).toHaveText('Settings');

    await expect(screen.getByLabel('Inert select').selectOption({ value: 'two' }, { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('inert'),
    });

    const banners = screen.getByTestId('banner');
    await expect(banners).toHaveCount(2);
    await expect(screen.getByTestId('banner', { visible: true })).toHaveText('Visible banner');

    const tickets = screen.getByRole('list', 'Tickets').getByRole('listitem');
    await expect(tickets).toHaveCount(3);
    await expect(tickets.filter({ has: screen.getByText('urgent') })).toHaveCount(2);
    await expect(tickets.filter({ has: screen.getByText('urgent') }).filter({ has: screen.getByRole('button') })).toContainText('Ticket A');

    // CSS and XPath escape hatches
    await expect(screen.locator('#display-name')).toBeVisible();
    await expect(screen.locator('xpath=//button[@id="details-toggle"]')).toBeVisible();
  });

  test('uploads single, multiple, cleared, and chooser-triggered files via setInputFiles', async ({ screen }) => {
    const summary = screen.getByRole('status', 'Uploaded files');

    const single = screen.getByLabel('Single attachment');
    await single.setInputFiles('fixtures/note.txt');
    await expect(summary).toHaveText('note.txt:hello from bidi testbed');
    await single.setInputFiles([]);
    await expect(summary).toHaveText('none');

    const multi = screen.getByLabel('Multiple attachments');
    await multi.setInputFiles(['fixtures/note.txt', 'fixtures/second.txt']);
    await expect(summary).toHaveText('note.txt:hello from bidi testbed | second.txt:second fixture file');

    await screen.getByRole('button', 'Choose via button').setInputFiles('fixtures/second.txt');
    await expect(summary).toHaveText('second.txt:second fixture file');
  });
});
