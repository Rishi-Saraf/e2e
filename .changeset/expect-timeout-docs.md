---
'e2e': patch
'@e2e-dev/core': patch
---

Deprecate top-level `assertionTimeout` and `toPass` config keys in favor of `expect.timeout` and `expect.toPass` (both old keys still work).
