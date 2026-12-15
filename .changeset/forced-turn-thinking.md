---
'@e2e-dev/core': patch
---

Fix Anthropic invalid `signature` errors on forced `agent.act` verdict turns by not replaying thinking blocks generated under the full tool list.
