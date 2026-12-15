import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('pays in the checkout popup', async ({ screen, context }) => {
  await screen.navigate('/cart');
  const checkout = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
  await checkout.getByLabel('Card number').fill('4242 4242 4242 4242');
  await checkout.getByRole('button', 'Confirm').tap();

  // `screen` is still the tab that opened the popup.
  await expect(screen.getByRole('status')).toHaveText('Paid');
});
