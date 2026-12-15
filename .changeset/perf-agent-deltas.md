---
'e2e': patch
'@e2e-dev/core': patch
---

Fix slow `agent.act()` cache recording when a step replaces a long list of controls.
