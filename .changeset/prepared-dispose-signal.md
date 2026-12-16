---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a `provision` result's `dispose` failing with `CLEANUP_TIMEOUT` before it could report its own error. Its `signal` now aborts when `cleanupTimeout` is spent, as documented, so a `dispose` that stops on it reports what it could not release.
