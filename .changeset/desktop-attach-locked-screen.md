---
'@e2e-dev/desktop': patch
---

Fix `desktop({ attach: true })` hanging `app.open()` on a locked screen instead of failing immediately with `the screen is locked`.
