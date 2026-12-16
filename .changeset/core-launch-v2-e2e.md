---
'e2e': patch
---

Close a client at the end of a block with `await using guest = await launch({ name: 'guest' })`. On the test's own context, `await using` does nothing.

Pass a storage `Blob` or a saved session to the [`launch` fixture](https://e2e.com/docs/reference/context#launch). Its `signal` cancels opening and later operations.

Use `defineExecutor` to type a custom step executor and `builtInAgent` to build the default executor from `e2e/agent`.
