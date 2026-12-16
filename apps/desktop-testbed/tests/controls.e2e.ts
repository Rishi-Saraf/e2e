import { test as base } from '@e2e-dev/desktop';
import { expect, type WindowScreen } from 'e2e';
import { frontmost, TESTBED_APP } from './frontmost.ts';

/**
 * `test` with the Controls window open and active in every test, and
 * `controls`, that window as a screen: `screen` stays on the Sign In window.
 */
const test = base.extend<{ controls: WindowScreen }>({
  controls: [
    async ({ app, context, screen }, use) => {
      await app.open();
      const controls = await context.waitForScreen(() => screen.getByRole('button', 'Controls…').tap());
      await controls.activate();
      await use(controls);
    },
    { auto: true },
  ],
});

/**
 * The controls window: one test per capability the sign-in form does not
 * reach, all without physical input. The engine launches the app in the
 * background and the app does not activate itself, so these drive an app
 * that is not in front.
 */
test.describe('controls window', () => {
  test('reads the window the trigger opened as the active one, and switches back by title', async ({ screen, context }) => {
    const signIn = await context.waitForScreen({ title: /^Sign/ });
    const controls = await context.waitForScreen({ title: 'Controls' });
    expect(await context.screens()).toHaveLength(2);
    expect([await controls.isActive(), await signIn.isActive(), await controls.isClosed()]).toEqual([true, false, false]);
    await signIn.activate();
    expect([await controls.isActive(), await signIn.isActive()]).toEqual([false, true]);
    await expect(screen.getByRole('button', 'Sign in')).toBeVisible();
    const missing = await context.waitForScreen({ title: 'Settings' }, { timeout: 500 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(String(missing)).toMatch(/no screen with title "Settings" was open in time; open: /);
  });

  test('closes the active window, and reads the focused one again', async ({ screen, context }) => {
    const controls = await context.waitForScreen({ title: 'Controls' });
    await controls.close();
    expect(await controls.isClosed()).toBe(true);
    const refused = await controls.activate().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(refused).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/the screen has closed/) });
    await expect(screen.getByRole('button', 'Sign in')).toBeVisible();
    expect(await (await context.waitForScreen({ title: /^Sign/ })).isActive()).toBe(true);
    expect(await context.screens()).toHaveLength(1);
  });

  test('types into the focused field through the desktop keyboard', async ({ controls }) => {
    const note = controls.getByRole('textbox', 'Note');
    await note.focus();
    await controls.keyboard.type('ada');
    await expect(note).toHaveValue('ada');
  });

  test('scrolls a list until an item shows, and selects it', async ({ controls }) => {
    const last = controls.getByText('Item 40');
    await expect(last).toBeHidden();
    await controls.scrollUntilVisible(last, { direction: 'down' });
    await expect(last).toBeVisible();
    await controls.getByRole('table', 'Items').selectOption('Item 40');
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected Item 40');
  });

  test('finds a row and a cell by the text inside them, and selects a row by tapping its cell', async ({ controls }) => {
    await expect(controls.getByRole('row', 'Item 1')).toBeVisible();
    await expect(controls.getByRole('cell', 'Item 2')).toBeVisible();
    await controls.getByRole('cell', 'Item 2').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected Item 2');
    // A row takes a tap too: the table selects it, though the row offers no press of its own.
    await controls.getByRole('row', 'Item 3').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected Item 3');
  });

  test('selects a row of a two-column table by all its text, and refuses a label two rows show', async ({ controls }) => {
    const accounts = controls.getByRole('table', 'Accounts');
    await accounts.selectOption('Checking USD');
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected account 1: Checking USD');
    const refused = await accounts.selectOption('Savings EUR', { timeout: 1_000 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(String(refused)).toMatch(/more than one option/);
    // Neither alike row was chosen: the status still shows the first choice.
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected account 1: Checking USD');
  });

  test("keeps a content button with the close-button subrole, and leaves out the window's own title-bar buttons", async ({ controls }) => {
    await expect(controls.getByTestId('close-tab')).toBeVisible();
    // The window names its title-bar buttons, and only those are window chrome: none of them is read as a button.
    await expect(controls.getByRole('button', 'Close')).toHaveCount(0);
    await expect(controls.getByRole('button', 'Minimize')).toHaveCount(0);
  });

  test('presses keys into a field of an app in the background, and types into it', async ({ controls }) => {
    // The keys go into the app's own event queue: it must not be the app in front, before or after.
    expect(frontmost()).not.toBe(TESTBED_APP);
    const note = controls.getByRole('textbox', 'Note');
    await note.fill('hello');
    await note.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: hello');
    // Return can leave the text selected, so a second entry starts from an empty field and is checked whole.
    await note.clear();
    await note.pressSequentially('typed');
    await note.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: typed');
    expect(frontmost()).not.toBe(TESTBED_APP);
  });

  test('presses a key into a look-alike field that grows as it takes the keyboard', async ({ controls }) => {
    // Nothing names the two Tag fields apart, and the press focuses the first, which makes it wider than it was read.
    const tag = controls.getByRole('textbox', 'Tag').first();
    await tag.press('x');
    await expect(tag).toHaveValue('x');
    await tag.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: x');
  });

  test('sends no key to a field that gave the keyboard away as it was focused', async ({ controls }) => {
    // The field hands focus to Note: the key must not follow it there.
    const refused = await controls
      .getByRole('textbox', 'Hands off')
      .press('x')
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(String(refused)).toMatch(/did not take keyboard focus|lost keyboard focus/);
    await expect(controls.getByRole('textbox', 'Note')).toHaveValue('');
  });

  test('stops typing when a key opens another window, so the rest of the text does not follow the keyboard there', async ({ controls, context }) => {
    const opener = controls.getByRole('textbox', 'Opener');
    // The first character opens the Popup window and moves the keyboard into its field.
    const failure = await opener.pressSequentially('xyz').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(String(failure)).toMatch(/typing stopped/);
    await expect(opener).toHaveValue('x');
    const popup = await context.waitForScreen({ title: 'Popup' });
    await expect(popup.getByRole('textbox', 'Popup field')).toHaveValue('');
  });

  test('stops typing when a key after a Tab opens another window', async ({ controls, context }) => {
    // The Tab takes the keyboard from the Note to the Opener, whose first character opens the Popup.
    const failure = await controls
      .getByRole('textbox', 'Note')
      .pressSequentially('ab\txyz')
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(String(failure)).toMatch(/typing stopped/);
    await expect(controls.getByRole('textbox', 'Opener')).toHaveValue('x');
    const popup = await context.waitForScreen({ title: 'Popup' });
    await expect(popup.getByRole('textbox', 'Popup field')).toHaveValue('');
  });

  test('reads native tabs as tabs, the active one selected, and switches between them', async ({ controls }) => {
    const first = controls.getByRole('tab', 'First');
    const second = controls.getByRole('tab', 'Second');
    await expect(first).toBeSelected();
    await expect(second).not.toBeSelected();
    await second.tap();
    await expect(second).toBeSelected();
    await expect(first).not.toBeSelected();
    // A tab list selects by label too, and checks the tab shows it is selected.
    await controls.getByRole('tablist').selectOption('First');
    await expect(first).toBeSelected();
    // Its options are its tabs alone: the first tab's page holds a radio button "Third" and a text "Second".
    const missing = await controls.getByRole('tablist').selectOption('Third').then(() => undefined, (error: unknown) => error);
    expect(String(missing)).toMatch(/no option "Third"/);
    await controls.getByRole('tablist').selectOption('Second');
    await expect(second).toBeSelected();
  });

  test('types text whose characters take two UTF-16 units each, whole', async ({ controls }) => {
    const note = controls.getByRole('textbox', 'Note');
    // One key event per character, a surrogate pair in one. AppKit would rejoin a split pair, so this checks such text
    // types whole, not how the driver cuts it, which its unit tests cover.
    const text = '123456789012345😀 café 👍🏽';
    await note.pressSequentially(text);
    await expect(note).toHaveValue(text);
  });

  test('opens a context menu and chooses one of its items', async ({ controls }) => {
    await controls.getByRole('button', 'Options').secondaryTap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Context menu opened');
    await controls.getByRole('menuitem', 'Copy').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Chose Copy');
  });

  test('sets a slider and reads a disabled button', async ({ controls }) => {
    await controls.getByRole('slider', 'Volume').fill('40');
    await expect(controls.getByRole('slider', 'Volume')).toHaveValue('40');
    // A value set through accessibility does not always fire the control's action: the status line shows the app saw it.
    await expect(controls.getByTestId('controls-status')).toHaveText('Volume 40');
    await expect(controls.getByRole('button', 'Disabled')).toBeDisabled();
    // AppKit acknowledges a press on a disabled button and ignores it: the tap waits for it to be enabled, then fails.
    const refused = await controls
      .getByRole('button', 'Disabled')
      .tap({ timeout: 1_000 })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(String(refused)).toMatch(/disabled/);
  });

  for (const [button, effect] of [
    ['Cancel', 'Kept the draft'],
    ['Delete', 'Deleted the draft'],
  ] as const) {
    test(`taps ${button} in a SwiftUI alert, which closes it`, async ({ controls }) => {
      await controls.getByRole('button', 'Delete draft…').tap();
      await expect(controls.getByText('Delete draft?')).toBeVisible();
      // SwiftUI answers the press with an error once it closed the alert: the tap still passes, as it landed.
      await controls.getByRole('button', button).tap();
      await expect(controls.getByTestId('controls-status')).toHaveText(effect);
      await expect(controls.getByText('Delete draft?')).toBeHidden();
    });
  }

  test('finds a label by its text, and the value it names by its own text or by that label', async ({ controls }) => {
    await expect(controls.getByText('Words')).toHaveText('Words');
    await expect(controls.getByText('5')).toHaveAccessibleName('Words');
    await expect(controls.getByLabel('Words')).toHaveCount(2);
  });

  test('waits for a disabled list to be enabled before it selects an option', async ({ controls }) => {
    await expect(controls.getByRole('combobox', 'Size')).toBeDisabled();
    // The app enables the list half a second after this tap: the select starts while it is still disabled.
    await controls.getByRole('button', 'Enable later').tap();
    await controls.getByRole('combobox', 'Size').selectOption('Large');
    await expect(controls.getByRole('combobox', 'Size')).toHaveValue('Large');
  });

  test('waits for a disabled box to be enabled before it checks it', async ({ controls }) => {
    await expect(controls.getByRole('checkbox', 'Agree')).toBeDisabled();
    await controls.getByRole('button', 'Enable later').tap();
    await controls.getByRole('checkbox', 'Agree').check();
    await expect(controls.getByRole('checkbox', 'Agree')).toBeChecked();
  });

  test('selects preset options on editable and read-only combo boxes in the background and lists available options on miss', async ({ controls }) => {
    expect(frontmost()).not.toBe(TESTBED_APP);
    const fontSize = controls.getByRole('combobox', 'Font size');
    const scale = controls.getByRole('combobox', 'Scale');
    const placeholderScale = controls.getByRole('combobox', 'Placeholder scale');

    // Editable NSComboBox initialized via stringValue ("12", index -1): selecting "12" still commits the preset once.
    await fontSize.selectOption('12');
    await expect(fontSize).toHaveValue('12');
    await expect(controls.getByTestId('controls-status')).toHaveText('Font size 12 (#1, idx 1)');

    // Editable NSComboBox: selects another preset in the background and fires target/action once.
    await fontSize.selectOption('24');
    await expect(fontSize).toHaveValue('24');
    await expect(controls.getByTestId('controls-status')).toHaveText('Font size 24 (#2, idx 3)');

    // Missing preset on editable combo box fails with ACTION_FAILED, lists available options, and suggests fill().
    const missingEditable = await fontSize.selectOption('15').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(missingEditable).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "15" \(available: "9", "12", "18", "24"\); use fill\(\)/),
    });
    await expect(fontSize).toHaveValue('24');

    // Read-only NSComboBox initialized via stringValue ("1x", index -1): commits presets without invoking focused Font size.
    await fontSize.focus();
    await scale.selectOption('1x');
    await expect(scale).toHaveValue('1x');
    await scale.selectOption('3x');
    await expect(scale).toHaveValue('3x');
    await expect(controls.getByTestId('controls-status')).toHaveText('Scale 3x');
    await scale.selectOption('1x');
    await expect(scale).toHaveValue('1x');
    await expect(controls.getByTestId('controls-status')).toHaveText('Scale 1x');

    // Read-only NSComboBox displaying nonexistent placeholder text refuses that text as missing.
    const placeholderMiss = await placeholderScale.selectOption('Select…').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(placeholderMiss).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "Select…" \(available: "1x", "2x", "3x"\)/),
    });

    // Missing preset on non-editable combo box lists available options without fill() guidance.
    const missingReadOnly = await scale.selectOption('4x').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(missingReadOnly).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "4x" \(available: "1x", "2x", "3x"\)/),
    });
    expect(String(missingReadOnly)).not.toMatch(/fill\(\)/);
    expect(frontmost()).not.toBe(TESTBED_APP);
  });

  test('opens a pull-down menu button and AXShowMenu-fallback toolbar menu button and picks an item', async ({ controls }) => {
    const mode = controls.getByTestId('mode');
    await mode.tap();
    await expect(controls.getByRole('menuitem', 'Basic')).toBeVisible();
    await expect(controls.getByRole('menuitem', 'Scientific')).toBeVisible();
    await controls.getByRole('menuitem', 'Scientific').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Mode Scientific');

    // Custom AXMenuButton whose AXPress is a no-op: tap() falls back to AXShowMenu.
    await controls.getByTestId('toolbar-menu').tap();
    await expect(controls.getByRole('menuitem', 'Toolbar One')).toBeVisible();
    await controls.getByRole('menuitem', 'Toolbar Two').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Toolbar Toolbar Two');

    // Custom AXPopUpButton whose menu opens via detached NSMenu.popUp: selectOption works from closed and already-open.
    const detachedPopUp = controls.getByRole('combobox', 'Detached popup');
    await detachedPopUp.selectOption('Beta');
    await expect(detachedPopUp).toHaveValue('Beta');
    await expect(controls.getByTestId('controls-status')).toHaveText('Detached Beta');

    // Already-open detached popup: selecting a different option, the displayed option, or a missing option reuses and closes it.
    await detachedPopUp.tap();
    await expect(controls.getByRole('menuitem', 'Alpha')).toBeVisible();
    await detachedPopUp.selectOption('Alpha');
    await expect(detachedPopUp).toHaveValue('Alpha');
    await expect(controls.getByRole('menuitem', 'Alpha')).toHaveCount(0);

    await detachedPopUp.tap();
    await expect(controls.getByRole('menuitem', 'Alpha')).toBeVisible();
    await detachedPopUp.selectOption('Alpha');
    await expect(controls.getByRole('menuitem', 'Alpha')).toHaveCount(0);

    await detachedPopUp.tap();
    await expect(controls.getByRole('menuitem', 'Alpha')).toBeVisible();
    const detachedMiss = await detachedPopUp.selectOption('Ghost').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(detachedMiss).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "Ghost" \(available: "Alpha", "Beta"\)/),
    });
    await expect(controls.getByRole('menuitem', 'Alpha')).toHaveCount(0);
  });

  test('surfaces a standalone detached popup menu only in its owning window even when another window is active', async ({ screen, controls, context }) => {
    const signIn = await context.waitForScreen({ title: /^Sign/ });
    await signIn.activate();
    await controls.getByRole('button', 'Quick actions').tap();
    await expect(controls.getByRole('menuitem', 'Pin')).toBeVisible();
    await expect(controls.getByRole('menuitem', 'Archive')).toBeVisible();
    // Active unrelated Sign In window must not surface Controls's detached popup menu.
    await expect(screen.getByRole('menuitem', 'Pin')).toHaveCount(0);
    await controls.getByRole('menuitem', 'Pin').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Quick Pin');
  });
});
