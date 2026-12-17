---
'@e2e-dev/web': patch
---

Fix `locator.scrollIntoView()` in Chromium failing with `ACTION_FAILED` on an element that keeps moving, such as one with an endless animation. It now waits only briefly for the element to stop, then scrolls it into view.
