---
"@e2e-dev/web": patch
---

Fix `selectOption()` on Chromium not matching an option whose label contains a nonbreaking space, such as `Next&nbsp;day` for `'Next day'`. Labels now match with whitespace normalized on both sides, as on Firefox and WebKit.
