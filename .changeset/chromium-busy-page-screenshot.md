---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` on Chromium failing with `POLICY_DENIED` while the page runs a long script for more than 2 seconds. The screenshot now waits for the page within the action timeout, and a page that stays busy past it fails with `ACTION_FAILED` as a timeout.
