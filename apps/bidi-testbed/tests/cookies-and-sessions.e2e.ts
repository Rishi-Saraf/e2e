import { test } from '@e2e-dev/bidi';
import { credentials, expect } from 'e2e';

test.describe('cookies, saved sessions, and multi-context isolation', () => {
  test('reads, sets, and selectively clears cookies', async ({ screen, context }) => {
    await screen.navigate('/cookies');
    const currentUrl = await screen.url();

    await context.setCookies([
      { name: 'theme', value: 'solar', url: currentUrl },
      { name: 'secret_session', value: 's-123', url: currentUrl, httpOnly: true },
      { name: 'pref_lang', value: 'ko', url: currentUrl },
    ]);

    const all = await context.cookies();
    expect(all).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'theme', value: 'solar' }),
        expect.objectContaining({ name: 'secret_session', value: 's-123', httpOnly: true }),
        expect.objectContaining({ name: 'pref_lang', value: 'ko' }),
      ]),
    );

    const scoped = await context.cookies(currentUrl);
    expect(scoped.map((cookie) => cookie.name)).toEqual(expect.arrayContaining(['theme', 'secret_session', 'pref_lang']));

    await screen.getByRole('button', 'Refresh view').tap();
    await expect(screen.getByTestId('server-cookies')).toContainText('"secret_session":"s-123"');
    await expect(screen.getByTestId('client-cookies')).toContainText('theme=solar');
    await expect(screen.getByTestId('client-cookies')).not.toContainText('secret_session');

    await context.clearCookies({ name: /^pref_/ });
    const afterRegexClear = await context.cookies();
    expect(afterRegexClear.some((cookie) => cookie.name === 'pref_lang')).toBe(false);
    expect(afterRegexClear.some((cookie) => cookie.name === 'theme')).toBe(true);

    await context.clearCookies();
    expect(await context.cookies()).toHaveLength(0);
  });

  test('restores saved HttpOnly cookie and localStorage from session.save', { session: 'ada' }, async ({ screen, context }) => {
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL('/dashboard');
    await expect(screen.getByRole('status', 'Greeting')).toHaveText('Welcome, ada');
    await expect(screen.getByRole('status', 'Saved theme')).toHaveText('forest');

    const cookies = await context.cookies();
    expect(cookies).toContainEqual(expect.objectContaining({ name: 'bidi_session', value: 'ada', httpOnly: true }));
  });

  test('isolates cookies and storage between user contexts via context.create', { sessions: ['ada'] }, async ({ screen, context }) => {
    await screen.navigate('/cookies');
    await context.setCookies([{ name: 'owner', value: 'primary', url: await screen.url() }]);
    await screen.getByRole('button', 'Save storage').tap();
    await expect(screen.getByTestId('storage-dump')).toContainText('"bidi.note":"hello"');

    const second = await context.create({ name: 'grace-user' });
    try {
      await second.screen.navigate('/cookies');
      await expect(second.screen.getByTestId('storage-dump')).toHaveText('{}');

      const grace = credentials.user('grace');
      await second.screen.navigate('/login');
      await second.screen.getByLabel('Username').fill(grace.username);
      await second.screen.getByLabel('Password').fill(grace.password);
      await second.screen.getByLabel('Theme').selectOption({ value: 'ember' });
      await second.screen.getByRole('button', 'Sign in').tap();

      await expect(second.screen).toHaveURL('/dashboard');
      await expect(second.screen.getByRole('status', 'Greeting')).toHaveText('Welcome, grace');
      await expect(second.screen.getByRole('status', 'Saved theme')).toHaveText('ember');

      expect((await second.cookies()).some((cookie) => cookie.name === 'owner')).toBe(false);
      expect((await context.cookies()).some((cookie) => cookie.name === 'bidi_session')).toBe(false);

      await screen.getByRole('button', 'Refresh view').tap();
      await expect(screen.getByTestId('storage-dump')).toContainText('"bidi.note":"hello"');
      await expect(screen.getByTestId('storage-dump')).not.toContainText('ember');
    } finally {
      await second.close();
    }

    const restored = await context.create({ name: 'ada-restored', session: 'ada' });
    try {
      await restored.screen.navigate('/dashboard');
      await expect(restored.screen.getByRole('status', 'Greeting')).toHaveText('Welcome, ada');
      await expect(restored.screen.getByRole('status', 'Saved theme')).toHaveText('forest');
    } finally {
      await restored.close();
    }
  });
});
