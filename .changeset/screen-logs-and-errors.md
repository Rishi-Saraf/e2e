---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Add `screen.logs` and `screen.errors` to read console entries and uncaught errors for a single tab or window.

```ts
const popup = await context.waitForScreen(() => screen.getByRole('link', 'Receipt').tap());
await expect(popup.getByText('Paid')).toBeVisible();
expect(await popup.errors.snapshot()).toEqual([]);
```

See [screen.logs and screen.errors](https://e2e.com/docs/reference/context#screen-logs-and-screen-errors).
