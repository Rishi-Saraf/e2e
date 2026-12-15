---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Add `app.logs` and `app.errors` to read console output and uncaught errors during a test on `@e2e-dev/web`.

```ts
await screen.navigate('/checkout');
const logs = app.logs.watch();

await screen.getByRole('button', 'Place order').tap();
await expect(screen.getByText('Order placed')).toBeVisible();

expect(await app.errors.snapshot()).toEqual([]);
expect((await logs.snapshot()).filter((entry) => entry.level === 'error')).toEqual([]);
```

A custom engine supports them by setting `logs` and `errors` on its session handle and sending `console` and `pageError` events, which now take `location`, `error`, `traceOnly`, and the `debug` level. Web `console` events that `launch({ onEvent })` receives now carry the location in `location`, not at the end of `text`. They also include `console.debug()` and `console.trace()` messages with the new `debug` level, so a handler that switches over every `level` needs a case for it. When a page throws a value that isn't an `Error`, such as `throw 'Request failed: 500'`, its `pageError` event now has the whole text in `message` and an empty `name`.

See [`app.logs`](https://e2e.com/docs/reference/app#logs) and [`app.errors`](https://e2e.com/docs/reference/app#errors).
