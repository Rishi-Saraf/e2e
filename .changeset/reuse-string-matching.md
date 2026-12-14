---
'e2e': patch
---

Fix `expect.stringMatching` so a global or sticky RegExp starts at index 0 on every comparison. A negated `expect.poll` could pass on the second read even when the text never changed.
