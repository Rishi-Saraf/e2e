import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('opens an order from a link', async ({ context, screen }) => {
  await context.setPermission('location', 'grant');
  await screen.navigate('myapp://orders/42');
  await expect(screen.getByText('Order #42')).toBeVisible();
});
