---
'e2e': patch
'@e2e-dev/core': patch
---

Fix locator waits sleeping past their deadline and resolving one more time after the timeout. Locator reads and assertions now stop at the deadline.
