---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
---

Keep `screen` in `e2e mcp` `run_code` usable after an app closes its startup window while another window is open.

When the first screen closes with another window open, `run_code` falls back to the active open window instead of failing with `ACTION_FAILED`, while `e2e run` tests keep `screen` pinned to the first screen. Export `closedScreenError` from `@e2e-dev/core/engine` so engines can signal a closed first screen before dispatch.
