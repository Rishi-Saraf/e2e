---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing closed screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()`. Engines can provide `screens.listForCleanup` for background checks. Update web and core together for CDP recovery. On desktop, keep a screen reference to preserve extension state if a window temporarily disappears from listings.

If the local browser closes while `context.screens()` is reading open tabs, the call fails with `ENGINE_FAILURE`. If the local browser is already closed, `context.screens()` returns `[]`.
