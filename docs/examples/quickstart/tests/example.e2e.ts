import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('app opens', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.locator('body')).toBeVisible();
});
