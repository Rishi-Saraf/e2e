import { expect } from 'e2e';
import { test } from '@e2e-dev/desktop';

test('opens a menu bar app on its status items, with no window', async ({ app, context, screen }) => {
  await app.open();
  await expect(screen.getByRole('menuitem', 'Focus')).toBeVisible();
  expect(await context.screens()).toHaveLength(0);
  await expect(screen.getByRole('menuitem', 'Focus')).not.toBeExpanded();
  // An image-only status item is named by its image's description, and with none by its tooltip.
  await expect(screen.getByRole('menuitem', 'Reminders')).toBeVisible();
  await expect(screen.getByRole('menuitem', 'Quick note')).toBeVisible();
  // A closed menu's items are on no screen.
  await expect(screen.getByRole('menuitem', 'Start focus')).toBeHidden();
});

test('opens the status item menu and picks from it', async ({ app, screen }) => {
  await app.open();
  const focus = screen.getByRole('menubar').getByRole('menuitem').first();
  await focus.tap();
  await expect(focus).toBeExpanded();
  await expect(screen.getByRole('menuitem', 'Idle')).toBeDisabled();
  await screen.getByRole('menuitem', 'Start focus').tap();
  // The pick closed the menu, and the app shows its new state in the status item.
  await expect(screen.getByRole('menuitem', 'Start focus')).toBeHidden();
  await expect(screen.getByRole('menuitem', 'Focus 25:00')).toBeVisible();
  // The menu is built again each time it opens.
  await screen.getByRole('menuitem', 'Focus 25:00').tap();
  await expect(screen.getByRole('menuitem', 'Focusing for 25 minutes')).toBeVisible();
  await expect(screen.getByRole('menuitem', 'Stop focus')).toBeVisible();
});

test('closes the menu on a second tap of its status item', async ({ app, screen }) => {
  await app.open();
  const focus = screen.getByRole('menuitem', 'Focus');
  await focus.tap();
  await expect(screen.getByRole('menuitem', 'Settings…')).toBeVisible();
  await focus.tap();
  await expect(screen.getByRole('menuitem', 'Settings…')).toBeHidden();
  await focus.tap();
  await expect(screen.getByRole('menuitem', 'Settings…')).toBeVisible();
});

test('picks from a submenu', async ({ app, screen }) => {
  await app.open();
  const focus = screen.getByRole('menuitem', 'Focus');
  await focus.tap();
  // A submenu's items show once its item is tapped.
  await expect(screen.getByRole('menuitem', '50 minutes')).toBeHidden();
  await screen.getByRole('menuitem', 'Duration').tap();
  await screen.getByRole('menuitem', '50 minutes').tap();
  await focus.tap();
  await screen.getByRole('menuitem', 'Start focus').tap();
  await expect(screen.getByRole('menuitem', 'Focus 50:00')).toBeVisible();
});

test('follows the window a menu item opens, and still reads the status items', async ({ app, context, screen }) => {
  await app.open();
  await screen.getByRole('menuitem', 'Focus').tap();
  const settings = await context.waitForScreen(() => screen.getByRole('menuitem', 'Settings…').tap());
  expect(await settings.title()).toBe('FocusTimer Settings');
  await screen.getByRole('checkbox', 'Play a sound when focus ends').check();
  await expect(screen.getByRole('checkbox', 'Play a sound when focus ends')).toBeChecked();
  await expect(screen.getByRole('menuitem', 'Focus')).toBeVisible();
  await settings.close();
  await expect(screen.getByRole('checkbox', 'Play a sound when focus ends')).toBeHidden();
  await expect(screen.getByRole('menuitem', 'Focus')).toBeVisible();
});

test('reads and fills the popover a status item shows', async ({ app, screen }) => {
  await app.open();
  const note = screen.getByRole('menuitem', 'Quick note');
  await note.tap();
  await screen.getByRole('textbox', 'Note').fill('Ship the menu bar tests');
  await screen.getByRole('button', 'Save note').tap();
  await expect(screen.getByTestId('saved-note')).toHaveText('Saved: Ship the menu bar tests');
  await note.tap();
  await expect(screen.getByRole('button', 'Save note')).toBeHidden();
});

test("finds an item of the popover's long list out of view, and taps it", async ({ app, screen }) => {
  await app.open();
  const note = screen.getByRole('menuitem', 'Quick note');
  await note.tap();
  // Out of view, the item is still read for a locator by test id, which an observation counts and leaves out.
  const last = screen.getByTestId('past-note-150');
  await expect(last).toHaveText('Past note 150');
  await expect(last).not.toBeVisible();
  await screen.scrollUntilVisible(last, { direction: 'down' });
  await expect(last).toBeVisible();
  await last.tap();
  await expect(screen.getByTestId('saved-note')).toHaveText('Opened Past note 150');
  await note.tap();
});
