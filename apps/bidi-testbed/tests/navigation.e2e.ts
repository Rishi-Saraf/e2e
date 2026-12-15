import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('navigation, history, matchers, and evaluate', () => {
  test('reports browser metadata and navigates with screen.navigate, reload, back, and forward', async ({ screen, context }) => {
    expect(['chromium', 'firefox']).toContain(context.metadata.browser);
    expect(context.metadata.version.length).toBeGreaterThan(0);

    await screen.navigate('/navigation');
    await expect(screen).toHaveTitle('Navigation · start');
    await expect(screen).toHaveURL('/navigation');
    const firstToken = await screen.getByRole('status', 'Load token').textContent();

    await screen.reload();
    await expect.poll(() => screen.getByRole('status', 'Load token').textContent()).not.toBe(firstToken);

    await screen.getByRole('link', 'Go to Alpha').tap();
    await expect(screen).toHaveURL('/navigation?step=alpha');
    await expect(screen).toHaveTitle('Navigation · alpha');

    await screen.getByRole('link', 'Go to Beta').tap();
    await expect(screen).toHaveURL('/navigation?step=beta');

    await screen.back();
    await expect(screen).toHaveURL('/navigation?step=alpha');

    await screen.forward();
    await expect(screen).toHaveURL('/navigation?step=beta');
  });

  test('waits for the load status after navigation and supports server redirects, pushState, and waitForURL', async ({ screen }) => {
    await screen.navigate('/navigation');

    await screen.navigate('/slow');
    await expect(screen.getByRole('heading', 'Slow Page')).toBeVisible();
    await expect(screen.getByRole('status', 'Load state')).toHaveText('loaded');
    expect(await screen.evaluate<boolean>('() => window.__slowLoadDone')).toBe(true);

    await screen.navigate('/redirect');
    await expect(screen).toHaveURL(/\/navigation\?step=redirected&from=server$/);
    await expect(screen.getByRole('status', 'Navigation source')).toHaveText('server');

    await screen.getByRole('button', 'Push /navigation/spa/42').tap();
    await expect(screen).toHaveURL('/navigation/spa/42?mode=preview', { ignoreCase: true });
    await expect(screen).toHaveTitle('Navigation · SPA 42');

    await screen.getByRole('button', 'Delayed redirect (200ms)').tap();
    await screen.waitForURL('**/navigation?step=arrived*');
    await expect(screen.getByRole('status', 'Navigation step')).toHaveText('arrived');
  });

  test('polls toHaveTitle, toHaveClass, and evaluates sync, async, and parameterized scripts', async ({ screen }) => {
    await screen.navigate('/navigation');

    await screen.getByRole('button', 'Update title').tap();
    await expect(screen).toHaveTitle('Updated BiDi Title');
    expect(await screen.title()).toBe('Updated BiDi Title');

    const badge = screen.getByTestId('status-badge');
    await expect(screen).toHaveClass(badge, 'badge idle');
    await screen.getByRole('button', 'Activate badge').tap();
    await expect(screen).toHaveClass(badge, 'badge active ready');
    await expect(screen).toHaveClass(badge, /active/);
    await expect(screen).not.toHaveClass(badge, /idle/);

    await screen.getByRole('button', 'Remove class attribute').tap();
    await expect(screen).not.toHaveClass(badge, /badge/);

    const sum = await screen.evaluate<number, { a: number; b: number }>(
      '({ a, b }) => window.__bidiTest.add(a, b)',
      { a: 19, b: 23 },
    );
    expect(sum).toBe(42);

    const doubled = await screen.evaluate<number, number>(
      '(n) => window.__bidiTest.delayedDouble(n)',
      21,
    );
    expect(doubled).toBe(42);
  });
});
