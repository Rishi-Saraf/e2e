import { test, type RequestTracker } from '@e2e-dev/web';
import { expect } from 'e2e';

test.describe('trackRequests', { platforms: ['web'], tags: ['network'] }, () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/network');
  });

  test('tracks requests after the action, retains bodies across navigation, and works with expect(tracker)', async ({
    screen,
    context,
  }) => {
    const users = await context.trackRequests('**/api/users');
    const missing = await context.trackRequests('**/api/missing');

    await screen.getByRole('button', 'Load users').tap();
    await expect(screen.getByRole('status', 'Network state')).toHaveText('loaded 3');

    const entry = await users.waitFor();
    expect(entry.state).toBe('responded');
    expect(entry.response).toBeDefined();
    expect(entry.response!).toBeOK();

    // Eager body capture keeps response.json() readable after navigating away.
    await screen.navigate('/');
    expect(await entry.response!.json<{ name: string }[]>()).toEqual([
      { name: 'Ada' },
      { name: 'Grace' },
      { name: 'Margaret' },
    ]);

    await expect(users).toHaveCount(1);
    await expect(users).toHaveBeenCalled();
    await expect.soft(users).toHaveCount(1);
    await expect(missing).not.toHaveBeenCalled();
  });

  test('stops recording on await using disposal and pairs with route({ times })', async ({ screen, context }) => {
    await context.route(
      '**/api/users',
      (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ name: 'Mocked' }]) }),
      { times: 1 },
    );

    const allUsers = await context.trackRequests('**/api/users');
    let scopedRef: RequestTracker | undefined;
    {
      await using scoped = await context.trackRequests('**/api/users');
      scopedRef = scoped;
      await screen.getByRole('button', 'Load users').tap();
      await expect(screen.getByText('Mocked')).toBeVisible();
      await expect(scoped).toHaveCount(1);
    }

    // Second tap hits the real server because { times: 1 } unregistered the route,
    // while `scoped` stopped recording when leaving the `await using` block.
    await screen.getByRole('button', 'Load users').tap();
    await expect(screen.getByText('Grace')).toBeVisible();
    await expect(allUsers).toHaveCount(2);
    expect(scopedRef?.count).toBe(1);

    const first = await allUsers.waitFor();
    const second = await allUsers.waitFor();
    expect(await first.response!.json<{ name: string }[]>()).toEqual([{ name: 'Mocked' }]);
    expect(await second.response!.json<{ name: string }[]>()).toHaveLength(3);
  });

  test('interrupts an in-flight waitFor immediately when a registration filter throws', async ({ screen, context }) => {
    let calls = 0;
    const tracker = await context.trackRequests((req) => {
      if (!req.url.includes('/api/users')) return false;
      calls += 1;
      if (calls === 1) throw new Error('mid-wait filter boom');
      return true;
    });

    const startedAt = Date.now();
    const [error] = await Promise.all([
      tracker.waitFor({ timeout: 5_000 }).then(() => undefined, (caught: Error) => caught),
      screen.getByRole('button', 'Load users').tap(),
    ]);
    expect(error?.message).toContain('trackRequests predicate failed: mid-wait filter boom');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
