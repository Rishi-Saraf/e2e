---
'@e2e-dev/core': patch
---

Two `close_tab` calls at once on one session no longer close the last open tab. Calls within one agent step already ran in order; this happened across overlapping steps or direct `app.closeTab()` callers sharing a session. Tab closes now take turns, so the second sees the first and fails with `ACTION_FAILED`.
