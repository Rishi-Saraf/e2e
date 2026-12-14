---
'@e2e-dev/electron': patch
---

Fix `app.clearState()` on a closed Electron context recreating its deleted user-data directory instead of failing with `INVALID_STATE`.
