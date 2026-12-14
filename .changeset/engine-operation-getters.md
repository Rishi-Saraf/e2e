---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `app.open()` and other actions reporting success without running when an engine exposes an operation through a getter that changes between reads.
