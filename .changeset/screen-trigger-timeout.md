---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `context.waitForScreen()` hanging on a stalled trigger or accepting a screen after the timeout.
