import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('tabs, popups, and multi-screen control', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/tabs');
  });

  test('manages popups via waitForScreen, background-tab actions, activation, and close', async ({ screen, context }) => {
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Open popup').tap());
    await expect.poll(() => popup.title()).toBe('Popup Receipt · BiDi Testbed');
    expect(await popup.url()).toContain('/tabs/popup?via=button');

    // Opening a popup leaves the original tab active.
    expect([await screen.isActive(), await popup.isActive()]).toEqual([true, false]);
    expect((await context.screens()).length).toBe(2);

    // Matcher form finds the already-open popup.
    expect((await context.waitForScreen({ title: /Popup Receipt/, url: /via=button/ })) === popup).toBe(true);

    // Act on the background popup without activating it first.
    await popup.getByLabel('Receipt note').fill('order-99');
    await popup.getByRole('button', 'Confirm receipt').tap();
    await expect(screen.getByRole('status', 'Opener status')).toHaveText('confirmed:order-99');

    // Activate the popup, then act on the background opener screen.
    await popup.activate();
    expect([await screen.isActive(), await popup.isActive()]).toEqual([false, true]);
    await expect(popup).toHaveTitle('Popup Receipt · BiDi Testbed');

    await screen.getByRole('button', 'Main tab ping').tap();
    await expect(screen.getByRole('status', 'Main tab ping')).toHaveText('1');

    // Close the popup and verify the opener regains active state.
    await popup.close();
    expect(await popup.isClosed()).toBe(true);
    expect((await context.screens()).length).toBe(1);
    await expect(screen).toHaveTitle('Tabs · BiDi Testbed');
  });

  test('opens a new screen with context.newScreen and navigates it independently', async ({ screen, context }) => {
    const blank = await context.newScreen();
    await blank.navigate('/navigation?step=second-tab');
    await expect.poll(() => blank.title()).toBe('Navigation · second-tab');
    expect(await blank.url()).toContain('/navigation?step=second-tab');

    const token = await blank.evaluate<string>('() => window.__bidiTest.token');
    expect(token.length).toBeGreaterThan(0);

    // Original screen remains at /tabs.
    expect(await screen.url()).toContain('/tabs');
    await blank.close();
    expect(await blank.isClosed()).toBe(true);
  });

  test('waits for a delayed popup opened by a timer', async ({ screen, context }) => {
    const delayed = await context.waitForScreen(() => screen.getByRole('button', 'Open delayed popup (180ms)').tap());
    await expect.poll(() => delayed.url()).toContain('/tabs/popup?via=delayed');
    await delayed.close();
  });

  test('opens a target=_blank link and syncs localStorage updates back to the opener', async ({ screen, context }) => {
    const tab = await context.waitForScreen(() => screen.getByRole('link', 'Open link in new tab').tap());
    await expect.poll(() => tab.url()).toContain('/tabs/popup?via=link');
    await tab.getByLabel('Receipt note').fill('synced');
    await tab.getByRole('button', 'Broadcast via storage').tap();
    await expect(screen.getByRole('status', 'Opener status')).toContainText('storage:synced-');
    await tab.close();
  });
});
