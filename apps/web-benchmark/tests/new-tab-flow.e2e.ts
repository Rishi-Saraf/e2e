import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openInteractiveExample } from './support.ts';

test.describe('new tab flow', () => {
  test.beforeEach(async ({ screen }) => {
    await openInteractiveExample(screen, '/e/new-tab-flow');
  });

  test('reads the code in the tab the app opens and enters it back in the original tab', async ({ screen, context }) => {
    const verification = await context.waitForScreen(() => screen.getByTestId('open-tab-button').tap());
    await expect.poll(() => verification.title()).toBe('Verification');
    const code = await verification.getByText(/^TAB-\d+$/).textContent();
    await verification.close();
    await screen.getByTestId('code-input').fill(code ?? '');
    await screen.getByTestId('verify-button').tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Verified successfully');
  });

  test('a tap that opens a tab leaves the screen on the original tab, and activate shows the new one', async ({ screen, context }) => {
    await screen.getByTestId('open-tab-button').tap();
    await screen.getByTestId('code-input').fill('TAB-00000');
    await screen.getByTestId('verify-button').tap();
    await expect(screen.getByTestId('error-message')).toHaveText('Wrong verification code');
    await expect.poll(async () => (await context.screens()).length).toBe(2);
    const [original, verification] = await context.screens();
    expect(await original!.isActive()).toBe(true);
    await verification!.activate();
    await expect(verification!).toHaveTitle('Verification');
  });
});
