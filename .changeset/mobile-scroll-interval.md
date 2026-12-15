---
'@e2e-dev/mobile': patch
'@e2e-dev/core': patch
'e2e': patch
---

Speed up `screen.scrollUntilVisible()` on mobile when `transition` exceeds 500 ms. Repeat swipes in one search cap the wait at 500 ms. The first swipe and subsequent taps keep the configured wait.
