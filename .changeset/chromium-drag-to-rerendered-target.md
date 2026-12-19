---
"@e2e-dev/web": patch
---

Fix `dragTo()` on Chromium failing with `ACTION_FAILED` when the app re-renders the drop target as the drag starts. The drop now goes to the one element the target locator matches at that point.
