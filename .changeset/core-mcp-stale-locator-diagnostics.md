---
'@e2e-dev/core': patch
'e2e': patch
---

Preserve engine error details on stale-node `LOCATOR_NOT_FOUND` errors instead of collapsing them to `node became stale`, and run `e2e mcp` test-line locator probes without retrying stale reads when the current observation is truncated so actions return immediately while still emitting test lines on truncated observations.
