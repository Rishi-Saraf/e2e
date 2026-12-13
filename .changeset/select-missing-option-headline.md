---
'@e2e-dev/web': patch
---

`selectOption` for an option the select does not have now fails with "selectOption found no option labeled ..." instead of "did not become actionable in time", so a run or an agent no longer reads a visible, enabled select as blocked.
