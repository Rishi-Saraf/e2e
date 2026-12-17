---
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Scroll the matched element into view after `scrollUntilVisible()` finds it, even when it matches on the first check. On the web, an already-rendered element below the fold scrolls into view without a swipe. On a device, an element clipped at the edge of its scroll container is dragged toward the middle. An element that keeps moving still counts as found, even if it can't be scrolled into view. See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).
