---
'@e2e-dev/electron': patch
---

Fix `appLog` on `electron()` targets keeping the first 50 and last 49 characters of a long string logged inside an object or array, which could show part of a secret. Such a string is now written as `…`.
