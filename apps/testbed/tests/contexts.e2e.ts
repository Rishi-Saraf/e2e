import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test.describe('contexts', { tags: ['auth'] }, () => {
  test('a second user signs in beside a visitor', { sessions: ['admin'] }, async ({ screen, context }) => {
    const admin = await context.create({ name: 'admin', session: 'admin' });
    expect(context.name).toBe('default');
    expect(admin.name).toBe('admin');
    expect(admin.target).toBe(context.target);

    await admin.screen.navigate('/dashboard');
    await expect(admin.screen.getByRole('status', 'Greeting')).toHaveText('Welcome back, admin!');
    expect(await admin.screen.url()).toContain('/dashboard');

    // The test's own context has no session: the same page sends it to the sign-in form.
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/login');
    await expect(screen.getByRole('heading', 'Sign in')).toBeVisible();
  });

  test('each context keeps its own cookies', { session: 'admin', sessions: ['admin-cookie'] }, async ({ screen, context }) => {
    const other = await context.create({ name: 'other-admin', session: 'admin-cookie' });
    const visitor = await context.create({ name: 'visitor' });
    await screen.navigate('/dashboard');
    await other.screen.navigate('/dashboard');
    await visitor.screen.navigate('/dashboard');
    await expect(visitor.screen.getByRole('heading', 'Sign in')).toBeVisible();

    // Signing out here ends this context's session and nobody else's.
    await screen.getByRole('link', 'Sign out').tap();
    await expect(screen).toHaveURL('/login');
    await other.screen.navigate('/dashboard');
    await expect(other.screen.getByRole('status', 'Greeting')).toHaveText('Welcome back, admin!');

    // A made context has the engine's members, as the default one does.
    const second = await other.newScreen();
    await second.navigate('/login');
    expect((await other.screens()).length).toBe(2);
    await visitor.close();
  });
});
