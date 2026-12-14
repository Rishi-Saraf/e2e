---
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Fix `getByLabel()` on `bidi()` and `electron()` targets matching elements without a label, such as buttons named by their own text.

`getByLabel()` now matches only elements labeled by `aria-label`, `aria-labelledby`, or a `<label>`, as on `web()` for exact string queries.
