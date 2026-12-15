---
'@e2e-dev/bidi': patch
---

Add support for `app.logs`, `app.errors`, `screen.logs`, and `screen.errors`.

Each tab and its frames report console messages with their level and source location, plus uncaught errors and unhandled rejections with their `name`, `message`, and `stack`.

```ts
const logs = await screen.logs.snapshot();
const errors = await app.errors.snapshot();
expect(errors).toEqual([]);
```

See [app.logs](https://e2e.com/docs/reference/app#logs) and [screen.logs](https://e2e.com/docs/reference/context#screen-logs-and-screen-errors).
