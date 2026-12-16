---
'@e2e-dev/core': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing screen objects returned by `context.screens()`, `context.newScreen()`, and `context.waitForScreen()` after their windows close. On desktop, keep a reference to an open window to preserve extension state if the window temporarily disappears from listings.
