---
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Fix timed-out steps on `bidi()` and `electron()` targets occasionally dispatching one more input after the deadline.
