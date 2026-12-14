import { expect, test } from 'vitest';
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

test('applies-a-coupon', async ({ signal, task }) => {
  await using context = await launch(web(), {
    name: task.name, signal,
    app: { url: 'http://127.0.0.1:3000' },
    agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
    cache: { dir: '.e2e/cache' },
  });
  await context.screen.navigate('/products/A-1001');
  await context.agent.act('add the item to the cart and apply SAVE10');
  await context.screen.getByRole('button', /pay now/i).waitFor();
  const total = await context.screen.getByTestId('order-total').textContent();
  expect(total).toContain('$90');
});
