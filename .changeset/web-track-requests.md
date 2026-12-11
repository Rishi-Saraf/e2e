---
'@e2e-dev/web': patch
---

Add `context.trackRequests()` for passive request logging and `expect(tracker)` assertions, and `{ times }` on `context.route()` to limit how many matching requests a route handles before unregistering:

```ts
const orders = await context.trackRequests({ method: 'POST', url: '**/api/orders' });
await screen.getByRole('button', 'Place order').tap();

const created = await orders.waitFor();
expect(created.response).toBeDefined();
expect(created.response!).toBeOK();
expect(await created.response!.json()).toMatchObject({ status: 'created' });
await expect(orders).toHaveCount(1);

await context.route('**/api/retry', (route) => route.fulfill({ status: 503 }), { times: 2 });
```

See [trackRequests](https://e2e.com/docs/reference/web#trackrequests) and [route](https://e2e.com/docs/reference/web#route).
