---
'e2e': patch
---

Fix `toMatchObject` so a `URL` in the expected object compares by `href` instead of accepting any value.
