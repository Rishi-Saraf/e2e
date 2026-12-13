---
'e2e': patch
'@e2e-dev/core': patch
---

Speed up runs on Node 22, where every test made the later tests in its worker slower. Node 24 and later were not affected.
