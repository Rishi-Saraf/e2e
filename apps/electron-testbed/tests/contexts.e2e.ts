import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

interface Bridge {
  readonly testbed: { userData(): Promise<string> };
}

test.describe('contexts', () => {
  test('a second app process keeps data of its own', async ({ app, screen, context }) => {
    await app.open();
    const second = await context.create({ name: 'second' });
    expect(second.name).toBe('second');
    await second.app.open();

    const userData = () => (globalThis as unknown as Bridge).testbed.userData();
    const own = await screen.evaluate(userData);
    const theirs = await second.screen.evaluate(userData);
    expect(theirs).not.toBe(own);

    const ada = credentials.user('ada');
    await screen.getByRole('textbox', 'Username').fill(ada.username);
    await screen.getByRole('textbox', 'Password').fill(ada.password);
    await screen.getByRole('checkbox', 'Remember me').check();
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toContainText('Signed in as ada');
    await expect(second.screen.getByTestId('status')).toHaveText('Not signed in');

    await second.screen.getByRole('button', 'Add one').tap();
    await expect(second.screen.getByTestId('count')).toHaveText('1');
    await expect(screen.getByTestId('count')).toHaveText('0');

    // Each relaunches on its own data: only the first remembers a user.
    await app.close();
    await app.open();
    await second.app.close();
    await second.app.open();
    await expect(screen.getByTestId('status')).toHaveText('Welcome back, ada');
    await expect(second.screen.getByTestId('status')).toHaveText('Not signed in');
    expect((await second.screens()).length).toBe(1);
  });
});
