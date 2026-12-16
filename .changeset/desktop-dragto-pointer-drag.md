---
'@e2e-dev/desktop': patch
---

Support `dragTo` on locators and point-to-point drags (`performAt` with `dragTo`) when `desktop({ physicalInput: true })` is enabled. Drags move smoothly across interpolated steps and always release the mouse button if cancelled or timed out.
