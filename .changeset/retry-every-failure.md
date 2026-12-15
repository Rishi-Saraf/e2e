---
'e2e': patch
'@e2e-dev/core': patch
---

Retry infrastructure failures (engine, device, app, and model provider errors) under `retries`, and report missing model keys as `MODEL_UNAVAILABLE` (exit 2, not retried).
