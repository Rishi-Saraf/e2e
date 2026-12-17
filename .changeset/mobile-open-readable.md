---
'@e2e-dev/mobile': patch
---

Fix `app.open()` on mobile returning before the launched app's accessibility tree is ready to automate. `app.open()` and `open_app` now wait for an initial accessibility snapshot under the launch budget, retrying transient startup errors (stopping after 10 s when the device keeps reporting the app as not running) and deferred sparse captures, and failing with `ENGINE_FAILURE` if the screen stays unreadable.
