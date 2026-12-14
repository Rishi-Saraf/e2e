import { test } from '@e2e-dev/web';
import { expect, credentials } from 'e2e';

test.setup('authenticate as admin', { sessions: ['admin'] }, async ({ screen, session }) => {
  const admin = credentials.user('admin');

  await screen.navigate('/login');
  await screen.getByLabel('Username').fill(admin.username);
  await screen.getByLabel('Password').fill(admin.password);
  await screen.getByRole('button', 'Sign in').tap();

  await expect(screen).toHaveURL('/dashboard');
  await expect(screen.getByRole('status', 'Greeting')).toContainText('admin');

  await session.save('admin');
});

test.setup('authenticate as admin with a cookie', { sessions: ['admin-cookie'] }, async ({ screen, session, context }) => {
  await screen.navigate('/');
  await context.setCookies([{ name: 'session', value: 'admin', url: await screen.url(), httpOnly: true }]);
  await screen.navigate('/dashboard');

  await expect(screen).toHaveURL('/dashboard');
  await expect(screen.getByRole('status', 'Greeting')).toContainText('admin');

  await session.save('admin-cookie');
});
