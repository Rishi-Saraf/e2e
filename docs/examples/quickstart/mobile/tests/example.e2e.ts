import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('Settings opens', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button', 'General')).toBeVisible();
});
