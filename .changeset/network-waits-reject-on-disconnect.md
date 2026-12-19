---
"@e2e-dev/web": patch
---

Fix a pending `context.waitForRequest()` or `context.waitForResponse()` on Chromium waiting until its timeout after the browser died or its CDP connection closed. It now fails at once with `ENGINE_FAILURE`.
