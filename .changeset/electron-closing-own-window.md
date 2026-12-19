---
"@e2e-dev/electron": patch
---

Fix `click()`, `dblclick()`, `tapAt()`, locator `press()`, `screen.keyboard.press()`, native checkbox `check()` and `uncheck()`, and native radio `check()` failing with `ACTION_FAILED` when the action closes its own window and the app stays open.

Actions still fail with `ACTION_FAILED` if the app is quitting, if the `EnableNodeCliInspectArguments` fuse is off, or if `check()` or `uncheck()` leaves the control unchanged. On a custom ARIA control, `check()` and `uncheck()` can still fail with `ACTION_FAILED` when the change closes the window.
