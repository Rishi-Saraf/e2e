---
'@e2e-dev/core': patch
---

Validate `agent.assert`, `agent.waitFor`, and `agent.extract` instructions up front, failing with `INVALID_ARGUMENT` for non-string or blank instructions before calling a model.
