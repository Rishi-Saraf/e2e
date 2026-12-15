---
'e2e': patch
---

Fix `e2e run` so tests that haven't started get one replacement worker after a crash or engine startup failure. Workers now try to tear down fixtures and dispose of the engine before exiting on a fatal error.
