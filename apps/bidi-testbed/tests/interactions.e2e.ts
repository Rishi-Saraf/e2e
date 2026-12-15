import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('pointer gestures, drag-and-drop, and scrolling', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/interactions');
  });

  test('performs tap, doubleTap, multi-tap, modifier tap, secondaryTap, hover, and longPress', async ({ screen }) => {
    const gestureBtn = screen.getByRole('button', 'Gesture target');
    const gestureLog = screen.getByRole('status', 'Gesture status');
    await gestureBtn.tap();
    await expect(gestureLog).toHaveText('tapped');
    await gestureBtn.doubleTap();
    await expect(gestureLog).toHaveText('double-tapped');

    await screen.getByRole('button', 'Multi-tap target').tap({ count: 3 });
    await expect(screen.getByRole('status', 'Multi-tap count')).toHaveText('3');

    await screen.getByRole('button', 'Modifier target').tap({ modifiers: ['Shift'] });
    await expect(screen.getByRole('status', 'Modifier status')).toHaveText('Shift');

    await screen.getByRole('button', 'Hold target').longPress({ duration: 500 });
    await expect(screen.getByRole('status', 'Hold status')).toHaveText('long-pressed');

    const menu = screen.getByRole('menu', 'File actions');
    await expect(menu).toBeHidden();
    await screen.getByText('report.pdf', { exact: true }).secondaryTap();
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', 'Rename').tap();
    await expect(screen.getByRole('status', 'Context status')).toHaveText('renamed');

    await expect(screen.getByText('Tooltip visible')).toBeHidden();
    await screen.getByText('Hover here', { exact: true }).hover();
    await expect(screen.getByText('Tooltip visible')).toBeVisible();

    await expect(screen.getByRole('button', 'Covered button').tap({ timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('another element'),
    });
  });

  test('supports pointer-driven dragTo and HTML5 draggable dragTo', async ({ screen }) => {
    await screen.getByTestId('pointer-card').dragTo(screen.getByLabel('Pointer drop zone'));
    await expect(screen.getByRole('status', 'Pointer drag status')).toHaveText('dropped');

    await screen.getByTestId('html-card').dragTo(screen.getByLabel('HTML drop zone'));
    await expect(screen.getByRole('status', 'HTML drag status')).toHaveText('dropped:html-card');
  });

  test('dispatches viewport point actions (tapAt, doubleTapAt, swipe path) and screen.mouse', async ({ screen }) => {
    const pad = screen.getByTestId('point-pad');
    await pad.scrollIntoView();

    const box = await screen.evaluate<{ x: number; y: number; width: number; height: number }>(() => {
      const rect = document.getElementById('point-pad')!.getBoundingClientRect();
      return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
    });

    const cx = box.x + Math.round(box.width / 2);
    const cy = box.y + Math.round(box.height / 2);
    const pointLog = screen.getByRole('status', 'Point pad status');

    await screen.tapAt({ x: cx, y: cy });
    await expect(pointLog).toHaveText('tap');

    await screen.doubleTapAt({ x: cx, y: cy });
    await expect(pointLog).toHaveText('doubleTap');

    await screen.swipe({ from: { x: box.x + 30, y: cy }, to: { x: box.x + box.width - 30, y: cy }, duration: 150 });
    await expect(pointLog).toHaveText('dragged:right');

    await screen.mouse.move(box.x + box.width - 30, cy);
    await screen.mouse.down();
    await screen.mouse.move(box.x + 30, cy);
    await screen.mouse.up();
    await expect(pointLog).toHaveText('dragged:left');
  });

  test('scrolls containers with scrollTo, mouse.wheel, and tracks toBeInViewport', async ({ screen }) => {
    const footnote = screen.getByText('Reached bottom footnote');
    await expect(footnote).not.toBeInViewport();

    const pane = screen.getByRole('list', 'Scrollable list');
    await pane.scrollTo('bottom');
    await expect.poll(async () => Number(await screen.getByRole('status', 'Scroll position').textContent())).toBeGreaterThan(100);

    await pane.scrollTo('top');
    await expect(screen.getByRole('status', 'Scroll position')).toHaveText('0');

    await pane.scrollIntoView();
    const paneBox = await screen.evaluate<{ x: number; y: number }>(() => {
      const rect = document.getElementById('scroll-pane')!.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    await screen.mouse.move(paneBox.x, paneBox.y);
    await screen.mouse.wheel(0, 240);
    await expect.poll(async () => Number(await screen.getByRole('status', 'Scroll position').textContent())).toBeGreaterThan(0);

    const horizontal = screen.getByLabel('Horizontal strip');
    await horizontal.scrollTo('right');
    const scrollLeft = await screen.evaluate<number>(() => document.getElementById('h-scroll-pane')!.scrollLeft);
    expect(scrollLeft).toBeGreaterThan(100);

    await screen.scrollTo('bottom');
    await expect(footnote).toBeInViewport({ ratio: 1 });
  });

  test('dispatches mouse.wheel even when the page pauses requestAnimationFrame and setTimeout', async ({ screen }) => {
    const pane = screen.getByRole('list', 'Scrollable list');
    await pane.scrollIntoView();
    const paneBox = await screen.evaluate<{ x: number; y: number }>(() => {
      const rect = document.getElementById('scroll-pane')!.getBoundingClientRect();
      Object.assign(window, { requestAnimationFrame: () => 0, setTimeout: () => 0 });
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    await screen.mouse.move(paneBox.x, paneBox.y);
    await screen.mouse.wheel(0, 240);
    await expect.poll(async () => Number(await screen.getByRole('status', 'Scroll position').textContent())).toBeGreaterThan(0);
  });
});
