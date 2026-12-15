import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openInteractiveExample } from './support.ts';

test.describe('native dialogs', () => {
  test.beforeEach(async ({ screen }) => {
    await openInteractiveExample(screen, '/e/native-dialogs');
  });

  test('answers the confirm, prompt, and alert chain', async ({ screen, context }) => {
    const seen: string[] = [];
    const dispose = await context.onDialog(async (dialog) => {
      seen.push(dialog.message);
      if (dialog.message === 'Enter your gift code') {
        await dialog.accept('GIFT-7');
        return;
      }
      await dialog.accept();
    });
    await screen.getByRole('button', 'Place order').tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Order placed with code GIFT-7');
    expect(seen).toEqual(['Place this order?', 'Enter your gift code', 'Order placed. Thank you!']);
    await dispose();
  });

  test('dismissing the confirm cancels the order', async ({ screen, context }) => {
    const dispose = await context.onDialog('dismiss');
    await screen.getByRole('button', 'Place order').tap();
    await expect(screen.getByTestId('error-message')).toHaveText('Order was cancelled');
    await dispose();
  });

  test('a wrong gift code is rejected', async ({ screen, context }) => {
    const dispose = await context.onDialog(async (dialog) => {
      await dialog.accept(dialog.message === 'Enter your gift code' ? 'GIFT-9' : undefined);
    });
    await screen.getByRole('button', 'Place order').tap();
    await expect(screen.getByTestId('error-message')).toHaveText('Invalid gift code');
    await dispose();
  });
});
