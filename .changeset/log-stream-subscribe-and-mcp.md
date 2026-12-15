---
'@e2e-dev/core': patch
'e2e': patch
---

Add `subscribe(listener, { signal })` to `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` to receive existing entries oldest first and new ones as they arrive. In `e2e mcp`, `run_code` on a held test shares its `app.logs` and `app.errors`, and `test_lines` skips `snapshot()` calls on log streams.

```ts
const warnings: string[] = [];
const stop = app.logs.subscribe((entry) => {
  if (entry.level === 'warning') warnings.push(entry.text);
});

await screen.getByRole('button', 'Sync').tap();
stop();
```

See [app.logs](https://e2e.com/docs/reference/app#logs) and [e2e mcp](https://e2e.com/docs/reference/mcp#run_code).
