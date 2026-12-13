---
'e2e': patch
'@e2e-dev/core': patch
---

Fix secrets leaking into reported errors, skip reasons, and annotations when an ANSI escape sequence splits them, a shorter secret starts them, or a test exports a provider key after its last step.
