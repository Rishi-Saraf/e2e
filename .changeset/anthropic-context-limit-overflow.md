---
'@e2e-dev/core': patch
---

Fix `agent.act` failing with `MODEL_PROVIDER_FAILED` instead of shrinking history on Anthropic's `input length and max_tokens exceed context limit` error.
