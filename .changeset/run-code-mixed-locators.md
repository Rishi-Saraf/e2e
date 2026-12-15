---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `e2e mcp` `run_code` failing with `INVALID_LOCATOR` when combining `screen` queries and `screen.locator(selector)` in `or`, `filter({ has })`, `dragTo`, or `within`.
