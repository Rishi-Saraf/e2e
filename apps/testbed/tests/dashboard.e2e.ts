import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test.describe('dashboard', { tags: ['auth'] }, () => {
  test('authenticated session reaches the dashboard directly', { session: 'admin' }, async ({ screen }) => {
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/dashboard');
    await expect(screen.getByRole('status', 'Greeting')).toHaveText(
      'Welcome back, admin!',
    );
  });

  test('a session saved from a cookie reaches the dashboard directly', { session: 'admin-cookie' }, async ({ screen }) => {
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/dashboard');
    await expect(screen.getByRole('status', 'Greeting')).toHaveText(
      'Welcome back, admin!',
    );
  });

  test('cookies read from the browser can be set again', { session: 'admin' }, async ({ screen, context }) => {
    await screen.navigate('/dashboard');
    const cookies = await context.cookies();
    expect(cookies.map((cookie) => cookie.name)).toContain('session');

    await context.clearCookies();
    await context.setCookies(cookies);

    await screen.reload();
    await expect(screen.getByRole('status', 'Greeting')).toHaveText('Welcome back, admin!');
  });

  test('signing out invalidates the session', { session: 'admin' }, async ({ screen }) => {
    await screen.navigate('/dashboard');
    await screen.getByRole('link', 'Sign out').tap();
    await expect(screen).toHaveURL('/login');
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/login');
  });

  test('anonymous visitors are redirected to login', async ({ screen }) => {
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/login');
    await expect(screen.getByRole('heading', 'Sign in')).toBeVisible();
  });

  test('wrong credentials surface an alert', async ({ screen }) => {
    await screen.navigate('/login');
    await screen.getByLabel('Username').fill('admin');
    await screen.getByLabel('Password').fill('wrong-password');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByRole('alert')).toHaveText('Invalid credentials');
  });
});
