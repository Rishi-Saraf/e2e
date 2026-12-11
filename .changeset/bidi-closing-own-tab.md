---
"@e2e-dev/bidi": patch
---

Fix a locator's `dblclick()`, `check()`, and `press()` failing with `ACTION_FAILED` when the action closes its own popup tab.

`click()` and `screen.tapAt()` also no longer fail when the popup closes on `pointerdown` or `mousedown`.
