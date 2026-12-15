import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

await using root = await launch(web(), { app: { url: 'https://shop.example.com' } });

for (const sku of ['A-1001', 'B-2040']) {
  await using context = await root.create({ name: sku });
  await context.screen.navigate(`/products/${sku}`);
  const soldOut = context.screen.getByText('Sold out', { exact: false, visible: true });
  if (await soldOut.isVisible()) continue;
  const price = await context.screen.getByTestId('sale-price').textContent();
  console.log(sku, price);
}
