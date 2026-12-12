---
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
---

Fail with `SESSION_INVALID` instead of `INVALID_STATE` when a storage `Blob` to restore holds no storage the engine wrote, a malformed cookie or origin included, and leave the open context as it was.
