---
'@e2e-dev/electron': patch
---

Add support for `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` to read window console messages, main-process logs, uncaught errors, and renderer crashes.

```ts
await app.open();
await screen.getByRole('button', 'Save').tap();

expect(await app.errors.snapshot()).toEqual([]);
const logs = await screen.logs.snapshot();
```

See [Console logs and errors](https://e2e.com/docs/reference/electron#console-logs-and-errors).
