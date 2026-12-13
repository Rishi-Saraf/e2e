import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('opens an order from a deep link', async ({ app, context, screen }) => {
  await context.setPermission('location', 'grant');
  await app.open();
  await context.openLink('myapp://orders/42');
  await expect(screen.getByTestId('order_title')).toHaveText('Order #42');
});
