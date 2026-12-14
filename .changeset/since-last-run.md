---
'e2e': patch
---

Add `e2e run --since-last-run` (and `sinceLastRun` on `run()` / `list()`) to skip tests that already passed against the current git working tree.

```sh
npx e2e run --since-last-run
```

See [`--since-last-run`](https://e2e.com/docs/reference/cli#since-last-run).
