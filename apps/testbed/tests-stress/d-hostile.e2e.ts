import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('title with  bell, [31mANSI[0m, and a tab\tinside', async ({ screen }) => {
  await screen.navigate('/');
});

test(`very long title ${'x'.repeat(400)}`, async ({ screen }) => {
  await screen.navigate('/');
});

test('fails with a 20 KiB message', async ({ screen }) => {
  await screen.navigate('/');
  throw new Error(`huge: ${'y'.repeat(20_000)}`);
});

test.describe('nested suite', () => {
  test('fails inside a helper so the frame is deeper', async ({ screen }) => {
    await screen.navigate('/');
    await assertMissing(screen);
  });
});

async function assertMissing(screen: {
  getByRole(role: 'heading', options: { name: string }): unknown;
}) {
  await expect(screen.getByRole('heading', 'Nowhere') as never).toBeVisible({ timeout: 200 });
}
