import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

test('signs in and opens settings', async ({ app, screen, context }) => {
  await app.open();
  const ada = credentials.user('ada');
  await screen.getByRole('textbox', 'Username').fill(ada.username);
  await screen.getByRole('textbox', 'Password').fill(ada.password);
  await screen.getByRole('button', 'Sign in').tap();
  await expect(screen.getByTestId('status')).toContainText('Signed in as ada');

  const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
  await expect(settings.getByRole('heading', 'Settings')).toBeVisible();

  const userData = await app.evaluate(({ app: main }) => main.getPath('userData'));
  expect(userData).toContain('e2e-electron-');
});
