---
'@e2e-dev/mobile': patch
---

Report `TEST_SETUP_FAILED` when agent-device identifies a missing app during `app.open()`, `app.restart()`, `app.clearState()`, `context.openApp()`, `context.openLink()`, or `context.setPermission()`. The error names the app and explains how to install it with `context.installApp(path)`.
