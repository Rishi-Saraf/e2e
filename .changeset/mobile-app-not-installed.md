---
'@e2e-dev/mobile': patch
---

Report `TEST_SETUP_FAILED` when agent-device identifies a missing app during `app.open()`, `context.storage.clear()`, `app.open({ app })`, `screen.navigate()` to a link that launches an app, or `context.setPermission()`. The error names the app and explains how to install it with `app.install(path)`.
