import { expect, test as base } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

const test = base.extend<{ shop: Context<WebEngine> }>({
  shop: [async ({}, use) => {
    await using shop = await launch(web(), {
      app: { url: 'http://127.0.0.1:3000' },
      agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
      cache: { dir: '.e2e/cache' },
    });
    await use(shop);
  }, { scope: 'file' }],
});

test('applies-a-coupon', async ({ shop, signal, task }) => {
  await using context = await shop.create({ name: task.name, signal });
  await context.screen.navigate('/products/A-1001');
  await context.agent.act('add the item to the cart and apply SAVE10');
  await context.screen.getByRole('button', /pay now/i).waitFor();
  const total = await context.screen.getByTestId('order-total').textContent();
  expect(total).toContain('$90');
});
