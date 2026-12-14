---
'e2e': patch
---

Speed up programs that call `run()` or `explore()` from `e2e/runner` many times in one process on Node 22, where each call made the later ones slower. Node 24 and later were not affected.
