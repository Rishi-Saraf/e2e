---
"@e2e-dev/web": patch
---

Fix `screen.navigate()` and `screen.reload()` on Chromium failing with `ENGINE_FAILURE` "the page crashed" when they recover a tab whose renderer had crashed. The navigation now succeeds when the new page loads.
