---
'e2e': patch
---

Close a context with `await using`: `await using guest = await launch({ name: 'guest' })` closes it at the end of the block. On the test's own context it does nothing.

Pass a storage `Blob` or a saved session to `launch()`. The test controls cancellation.

Use `defineExecutor` to type a custom step executor and `builtInAgent` to build the default executor from `e2e/agent`.
