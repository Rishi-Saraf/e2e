---
'@e2e-dev/web': patch
---

Fix `context.waitForResponse` and `context.waitForRequest` timing out earlier than their configured timeout by applying the wait margin twice.
