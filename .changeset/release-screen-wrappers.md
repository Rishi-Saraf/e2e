---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()` after their windows close. Engines can use the optional `EngineCall.background` flag to skip cleanup reads that would start a reconnect. On desktop, keep a reference to preserve extension state if a window temporarily disappears from listings.
