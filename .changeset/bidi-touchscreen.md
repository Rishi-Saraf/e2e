---
"@e2e-dev/bidi": patch
---

Add touchscreen emulation in Chromium for internal browser automation. `tap()` and the other touch verbs send touch input, while `click()` and `dblclick()` stay mouse input. Firefox doesn't support it.
