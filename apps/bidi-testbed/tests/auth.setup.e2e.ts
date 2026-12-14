import { test } from '@e2e-dev/bidi';
import { credentials, expect } from 'e2e';

test.setup('authenticate as ada', { sessions: ['ada'] }, async ({ app, screen, session, context }) => {
  const ada = credentials.user('ada');

  await app.open('/login');
  await screen.getByLabel('Username').fill(ada.username);
  await screen.getByLabel('Password').fill(ada.password);
  await screen.getByLabel('Theme').selectOption({ value: 'forest' });
  await screen.getByRole('button', 'Sign in').tap();

  await expect(context).toHaveURL('/dashboard');
  await expect(screen.getByRole('status', 'Greeting')).toContainText('ada');
  await expect(screen.getByRole('status', 'Saved theme')).toHaveText('forest');

  await session.save('ada');
});
