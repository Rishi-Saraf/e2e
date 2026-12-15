---
'@e2e-dev/electron': patch
---

Fix `context.storage.clear()` on a closed Electron context recreating its deleted user-data directory instead of failing with `INVALID_STATE`.
