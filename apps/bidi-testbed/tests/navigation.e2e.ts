import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('navigation, history, matchers, and evaluate', () => {
  test('reports browser metadata and navigates with goto, reload, back, and forward', async ({ app, screen, context }) => {
    expect(['chromium', 'firefox']).toContain(context.metadata.browser);
    expect(context.metadata.version.length).toBeGreaterThan(0);

    await app.open('/navigation');
    await expect(context).toHaveTitle('Navigation · start');
    await expect(context).toHaveURL('/navigation');
    const firstToken = await screen.getByRole('status', 'Load token').textContent();

    await context.reload();
    await expect.poll(() => screen.getByRole('status', 'Load token').textContent()).not.toBe(firstToken);

    await screen.getByRole('link', 'Go to Alpha').tap();
    await expect(context).toHaveURL('/navigation?step=alpha');
    await expect(context).toHaveTitle('Navigation · alpha');

    await screen.getByRole('link', 'Go to Beta').tap();
    await expect(context).toHaveURL('/navigation?step=beta');

    await context.back();
    await expect(context).toHaveURL('/navigation?step=alpha');

    await context.forward();
    await expect(context).toHaveURL('/navigation?step=beta');
  });

  test('supports waitUntil domcontentloaded, server redirects, pushState, and waitForURL', async ({ app, screen, context }) => {
    await app.open('/navigation');

    await context.goto('/slow', { waitUntil: 'domcontentloaded' });
    expect(await context.evaluate<boolean>('() => window.__slowLoadDone')).toBe(false);
    await expect(screen.getByRole('heading', 'Slow Page')).toBeVisible();
    await expect(screen.getByRole('status', 'Load state')).toHaveText('loaded');

    await context.goto('/redirect');
    await expect(context).toHaveURL(/\/navigation\?step=redirected&from=server$/);
    await expect(screen.getByRole('status', 'Navigation source')).toHaveText('server');

    await screen.getByRole('button', 'Push /navigation/spa/42').tap();
    await expect(context).toHaveURL('/navigation/spa/42?mode=preview', { ignoreCase: true });
    await expect(context).toHaveTitle('Navigation · SPA 42');

    await screen.getByRole('button', 'Delayed redirect (200ms)').tap();
    await context.waitForURL('**/navigation?step=arrived*');
    await expect(screen.getByRole('status', 'Navigation step')).toHaveText('arrived');
  });

  test('polls toHaveTitle, toHaveClass, and evaluates sync, async, and parameterized scripts', async ({ app, screen, context }) => {
    await app.open('/navigation');

    await screen.getByRole('button', 'Update title').tap();
    await expect(context).toHaveTitle('Updated BiDi Title');
    expect(await context.title()).toBe('Updated BiDi Title');

    const badge = screen.getByTestId('status-badge');
    await expect(context).toHaveClass(badge, 'badge idle');
    await screen.getByRole('button', 'Activate badge').tap();
    await expect(context).toHaveClass(badge, 'badge active ready');
    await expect(context).toHaveClass(badge, /active/);
    await expect(context).not.toHaveClass(badge, /idle/);

    await screen.getByRole('button', 'Remove class attribute').tap();
    await expect(context).not.toHaveClass(badge, /badge/);

    const sum = await context.evaluate<number, { a: number; b: number }>(
      '({ a, b }) => window.__bidiTest.add(a, b)',
      { a: 19, b: 23 },
    );
    expect(sum).toBe(42);

    const doubled = await context.evaluate<number, number>(
      '(n) => window.__bidiTest.delayedDouble(n)',
      21,
    );
    expect(doubled).toBe(42);
  });
});
