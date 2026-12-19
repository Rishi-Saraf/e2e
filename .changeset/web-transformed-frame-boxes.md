---
"@e2e-dev/web": patch
---

Fix `boundingBox()`, `tap({ position })`, `click({ position })`, and `locator.screenshot()` coordinates inside moved or scaled iframes.

In rotated, mirrored, or otherwise unsupported iframes, `boundingBox()` now returns `null` and positioned actions and `locator.screenshot()` fail with `LOCATOR_NOT_FOUND` instead of using wrong coordinates. See [`frameLocator`](https://e2e.com/docs/reference/web#framelocator).
