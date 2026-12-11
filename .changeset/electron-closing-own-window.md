---
"@e2e-dev/electron": patch
---

Fix a locator's `press()`, `click({ modifiers })`, `check()`, and `uncheck()` failing with `ACTION_FAILED` when the action closes its own window.
