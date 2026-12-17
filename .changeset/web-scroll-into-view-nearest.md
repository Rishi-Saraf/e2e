---
'@e2e-dev/web': patch
---

Change `locator.scrollIntoView()` on the web to scroll just enough to show the whole element instead of centering it. An element that never stops moving, such as one with an endless animation, now scrolls into view instead of failing with `ACTION_FAILED`.
