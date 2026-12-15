---
'e2e': patch
'@e2e-dev/core': patch
---

Fix slow `agent.act()` cache replay after caret and selection keys in a focused text field, and after content that renders late, like a debounced search.
