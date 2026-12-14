---
'@e2e-dev/core': patch
---

Fix HTTP 429 provider throttles (such as Amazon Bedrock) being reported as `CONTEXT_OVERFLOW` instead of `MODEL_PROVIDER_FAILED`.
