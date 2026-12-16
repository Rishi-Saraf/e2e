---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing closed screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()`. Engines can provide `screens.listForCleanup` for background checks. On desktop, hold a screen reference to keep extension state if a window temporarily disappears from listings.
