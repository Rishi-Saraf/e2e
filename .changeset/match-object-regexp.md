---
'e2e': patch
---

Fix `toMatchObject` so a `RegExp` in the expected object compares by source and flags instead of accepting any value. Use `expect.stringMatching` to test a string.
