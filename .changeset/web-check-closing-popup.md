---
"@e2e-dev/web": patch
---

Fix `check()`, `uncheck()`, and `tapAt()` failing when the action closes its own popup tab.

Native `check()` and `uncheck()` now succeed on Chromium and WebKit when the control reaches the wanted state, closing-popup checks fail with `ACTION_FAILED` on Firefox, `tapAt()` succeeds across all browsers when a click closes the tab, and Chromium fails actions whose tab closed before the first input went out.
