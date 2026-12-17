---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `screen.waitForURL()` hanging for weeks when called without a `timeout` in a `launch()` context. It now fails after `launch()`'s `timeout` (30 seconds by default).

Cap Web and Electron's `screen.keyboard.type()` with a `delay` at that same timeout in a `launch()` context. Pass the call's own `timeout` to allow more time.

Fix `run_code` in `e2e mcp` reporting success when the code catches a step that timed out at the 5-minute limit. It now reports the timeout.
