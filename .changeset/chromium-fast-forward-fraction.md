---
"@e2e-dev/web": patch
---

Fix `context.clock.fastForward()` on Chromium firing a timer early when given a fractional duration. It now drops the fraction, as WebKit does, so `fastForward(1000 / 60)` advances 16 ms and leaves a 17 ms timer pending.
