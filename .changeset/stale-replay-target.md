---
'@e2e-dev/core': patch
'e2e': patch
---

Fix cached `agent.act()` retries so a same-named replacement can't take the place of a control that replay matched by test ID.
