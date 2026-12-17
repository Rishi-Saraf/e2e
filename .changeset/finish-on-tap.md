---
'@e2e-dev/core': patch
---

Let `agent.act` finish an action-only step on its last tap without another model call, even when the model sends one tool call at a time.
