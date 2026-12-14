---
'@e2e-dev/bidi': patch
---

Fix `fill()` on `<input type="range">` for `bidi()` targets to reject empty or non-numeric values with `ACTION_FAILED` instead of silently snapping the slider to its midpoint.
