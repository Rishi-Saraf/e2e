---
'e2e': patch
---

Fix `timeout` and `cleanupTimeout` so tests, hooks, and test fixture teardowns cannot pass after blocking the event loop past their deadlines. Report worker fixture failures before another teardown can stall shutdown.
