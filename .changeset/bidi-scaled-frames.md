---
"@e2e-dev/bidi": patch
---

Fix actions on elements inside an iframe scaled or mirrored by a CSS transform so they land where the page draws them.

In an iframe a transform rotates, `tap({ position })` and `locator.screenshot()` now fail with `LOCATOR_NOT_FOUND`, and `boundingBox()` returns `null`.
