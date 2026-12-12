import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('app opens', async ({ app, screen }) => {
  await app.open('/');
  await expect(screen.locator('body')).toBeVisible();
});
