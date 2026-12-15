---
'@e2e-dev/core': patch
'e2e': patch
---

Fix memory growth in long-lived contexts by releasing screen objects after their tabs close. This applies to `context.screens()`, `context.newScreen()`, and `context.waitForScreen()`.
