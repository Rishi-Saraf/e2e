---
'@e2e-dev/mobile': patch
---

Fix `locator.press` (and agent/MCP node press) sending keys to a previously focused field when called on an unfocused disabled text field (now fails with `ACTION_FAILED`).
