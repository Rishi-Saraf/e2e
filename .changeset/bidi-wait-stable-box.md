---
'@e2e-dev/bidi': patch
---

Fix `tap()`, `hover()`, and other locator pointer actions so they wait until an element stops moving and fail with `ACTION_FAILED` if it never stops.

`check()`, `uncheck()`, and `setInputFiles()` on a control that opens a file chooser wait too, but actions at a fixed position like `tap({ position })` do not.
