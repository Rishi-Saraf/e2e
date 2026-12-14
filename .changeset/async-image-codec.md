---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Speed up screenshot resize (~30%) and stop full-page screenshot encoding from blocking the worker event loop (~3 ms vs ~240 ms).
