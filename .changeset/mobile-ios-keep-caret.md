---
'@e2e-dev/mobile': patch
---

Fix `locator.focus()` and `locator.pressSequentially()` selecting the last word in an already focused iOS text field, which could cause the next keystroke to replace it.
