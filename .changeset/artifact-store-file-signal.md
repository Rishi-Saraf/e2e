---
'@e2e-dev/core': patch
'e2e': patch
---

Pass `artifact.file` (disk path) and an `AbortSignal` (5-minute timeout) to `artifacts.store`, and deprecate `artifact.bytes`.
