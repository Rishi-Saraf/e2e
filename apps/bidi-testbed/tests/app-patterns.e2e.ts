import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('real-world app patterns', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/app-patterns');
  });

  test('enforces modal <dialog> and stacked modal inertness on background controls', async ({ screen }) => {
    await screen.getByRole('button', 'Open modal').tap();
    await expect(screen.getByRole('status', 'Modal status')).toHaveText('primary-open');

    // Background controls behind the open modal are inert: selectOption and fill must not mutate them.
    await expect(screen.locator('#bg-select').selectOption({ value: 'two' }, { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('inert'),
    });
    await expect(screen.locator('#bg-input').fill('blocked', { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('inert'),
    });

    await screen.getByLabel('Modal name').fill('Ada');
    await screen.getByRole('button', 'Save modal').tap();
    await expect(screen.getByRole('status', 'Modal status')).toHaveText('saved:Ada');

    // Open stacked confirmation modal: primary modal behind it becomes inert while confirmation stays interactive.
    await screen.getByRole('button', 'Open confirmation').tap();
    await expect(screen.getByRole('status', 'Modal status')).toHaveText('stacked-open');
    await expect(screen.locator('#modal-input').fill('blocked-by-stack', { timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('inert'),
    });
    await screen.getByRole('button', 'Confirm yes').tap();
    await expect(screen.getByRole('status', 'Modal status')).toHaveText('confirmed');

    await screen.getByRole('button', 'Close modal').tap();
    await expect(screen.getByRole('status', 'Modal status')).toHaveText('closed');

    // Background controls remain unchanged and become interactive again once all modals close.
    await expect(screen.getByLabel('Background select')).toHaveValue('one');
    await expect(screen.getByLabel('Background note')).toHaveValue('initial');
    await screen.getByLabel('Background select').selectOption({ value: 'two' });
    await expect(screen.getByLabel('Background select')).toHaveValue('two');
  });

  test('handles async skeleton loaders, mid-action DOM re-renders, and optimistic checkboxes', async ({ screen }) => {
    await screen.getByRole('button', 'Load feed').tap();
    await expect(screen.getByRole('button', 'Open feed item')).toBeVisible();
    await screen.getByRole('button', 'Open feed item').tap();
    await expect(screen.getByRole('status', 'Feed status')).toHaveText('opened-item');

    // Mid-action DOM replacement: tap retries through a detached node replaced right after locate until click lands.
    await screen.getByRole('button', 'Start re-render storm').tap();
    await screen.getByRole('button', 'Stable target').tap();
    await expect(screen.getByRole('status', 'Re-render status')).toHaveText('1:2');

    // Checking an optimistic todo that removes its own row succeeds.
    await screen.getByLabel('Complete and archive task').check();
    await expect(screen.getByRole('status', 'Todo archive status')).toHaveText('archived');

    // Checking a checkbox whose click handler cancels and detaches it unchecked fails.
    await expect(screen.getByLabel('Rejected detached task').check({ timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('unchecked'),
    });
  });

  test('waits for animated slide-in drawer before clicking', async ({ screen }) => {
    await screen.getByRole('button', 'Open drawer').tap();
    await screen.getByRole('button', 'Drawer action').tap();
    await expect(screen.getByRole('status', 'Drawer status')).toHaveText('drawer-clicked');
  });

  test('drives ARIA combobox with async options and dropdown menu with outside click & Escape', async ({ screen }) => {
    const combo = screen.getByLabel('City search');
    await combo.fill('se');
    await expect(screen.getByRole('option', 'Seoul')).toBeVisible();
    await expect(screen.getByRole('option', 'Seattle')).toBeVisible();
    await combo.press('ArrowDown');
    await combo.press('Enter');
    await expect(screen.getByRole('status', 'Selected city')).toHaveText('selected:Seattle');
    await expect(combo).toHaveValue('Seattle');

    // Dropdown open -> dismiss with Escape -> reopen -> dismiss with outside click -> reopen -> pick item.
    const trigger = screen.getByRole('button', 'More options');
    const menu = screen.getByRole('menu', 'More options menu');
    await trigger.tap();
    await expect(menu).toBeVisible();
    await screen.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(screen.getByRole('status', 'Dropdown status')).toHaveText('dismissed-escape');

    await trigger.tap();
    await expect(menu).toBeVisible();
    await screen.getByRole('button', 'Outside area').tap();
    await expect(menu).toBeHidden();
    await expect(screen.getByRole('status', 'Dropdown status')).toHaveText('dismissed-outside');

    await trigger.tap();
    await menu.getByRole('menuitem', 'Archive item').tap();
    await expect(screen.getByRole('status', 'Dropdown status')).toHaveText('picked:archive');
  });

  test('clicks SVG icon buttons, interactive SVG shapes, transformed controls, and wrapped inline links', async ({ screen }) => {
    const status = screen.getByRole('status', 'SVG and transform status');
    await screen.getByRole('button', 'Star item').tap();
    await expect(status).toHaveText('svg-btn');

    await screen.getByRole('button', 'Q1 bar').tap();
    await expect(status).toHaveText('bar-q1');

    await screen.getByRole('button', 'Q2 bar').tap();
    await expect(status).toHaveText('bar-q2');

    await screen.getByRole('button', 'Scaled button').tap();
    await expect(status).toHaveText('scaled-clicked');

    await screen.getByRole('link', 'multi word wrapped inline link').tap();
    await expect(status).toHaveText('wrapped-link-clicked');
  });

  test('scrolls past sticky header occlusion to click a covered item', async ({ screen }) => {
    // Scroll row 12 directly underneath the sticky header at the top of the viewport.
    await screen.evaluate(() => {
      const btn = document.getElementById('sticky-item-12');
      const header = document.getElementById('sticky-header');
      if (btn && header) {
        const rect = btn.getBoundingClientRect();
        window.scrollTo({ top: window.scrollY + rect.top - 10, behavior: 'instant' });
      }
      return true;
    });
    await screen.getByRole('button', 'Select row 12').tap();
    await expect(screen.getByRole('status', 'Sticky action status')).toHaveText('row-12');
  });
});
