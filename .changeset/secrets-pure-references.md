---
'@e2e-dev/core': patch
'e2e': patch
---

Fix importing `e2e.config.ts` during test collection crashing with `SECRET_UNAVAILABLE` when the config uses `secrets.get(name)`.
