---
'@e2e-dev/core': patch
---

Fix `launch(prepared)` to validate each client's overrides and allow another launch after a retryable startup failure. Operations now time out even when the engine ignores cancellation.
