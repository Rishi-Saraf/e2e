---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing closed screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()`. Engines can provide `screens.listForCleanup` for background checks. After an open or restart succeeds or fails, engines without `screens.listForCleanup` can keep closed screen objects until the next successful listing. Update web and core together. An older web build can omit a live tab from a listing during a CDP disconnect and lose extension state unless you keep a reference to that screen. On desktop, keep a screen reference to preserve extension state if a window temporarily disappears from listings.

If the local browser closes while `context.screens()` is reading open tabs, the call fails with `ENGINE_FAILURE`. If the local browser is already closed, `context.screens()` returns `[]`.

Engine authors can reuse `list` as `listForCleanup` for [background checks](https://e2e.com/docs/reference/engine#screens) if `list` only reads open windows and never starts connection recovery.

```diff
   screens: {
     list,
+    listForCleanup: list,
```
