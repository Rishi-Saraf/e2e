---
'@e2e-dev/bidi': patch
---

Fix pointer actions (`check()`, `uncheck()`, `tap()`, and scrolling) on `bidi()` targets for visually clipped `.sr-only` checkboxes and radios by falling back to a reachable non-interactive point on their associated `<label>` when the input's own box is not directly clickable.
