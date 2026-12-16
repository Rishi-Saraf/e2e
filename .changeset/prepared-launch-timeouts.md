---
'@e2e-dev/core': patch
---

Fix `launch(prepared)` to validate each client's overrides and allow another launch after a retryable startup failure. Operations now time out shortly after their budget even when the engine ignores cancellation.
