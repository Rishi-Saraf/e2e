import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('frames and Shadow DOM', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/frames');
  });

  test('locates and acts inside same-origin, nested, and cross-origin iframes', async ({ screen }) => {
    const inner = screen.frameLocator('#inner-frame');
    await inner.getByLabel('Frame note').fill('from parent');
    await inner.getByRole('button', 'Apply inner').tap();
    await expect(inner.getByRole('status', 'Inner frame status')).toHaveText('inner:from parent');

    const nested = inner.frameLocator('#nested-frame');
    await nested.getByRole('button', 'Deep action').tap();
    await expect(nested.getByRole('status', 'Nested frame status')).toHaveText('deep-clicked');

    const cross = screen.frameLocator('#cross-frame');
    await cross.getByLabel('Cross input').fill('across origins');
    await cross.getByRole('button', 'Cross submit').tap();
    await expect(cross.getByRole('status', 'Cross-origin status')).toHaveText('cross:across origins');
  });

  test('interacts with Open Shadow DOM controls and refuses aria-disabled shadow hosts', async ({ screen }) => {
    await screen.getByLabel('Shadow note').fill('inside shadow');
    await screen.getByRole('button', 'Save shadow').tap();
    await expect(screen.getByRole('status', 'Shadow output')).toHaveText('inside shadow');

    await expect(screen.getByRole('button', 'Shadow disabled action').tap({ timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('disabled'),
    });
  });
});
