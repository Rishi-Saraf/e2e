import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('first passing test', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('heading', 'Playground')).toBeVisible();
});

test('second passing test', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('link', 'Todos')).toBeVisible();
});
