---
'@e2e-dev/electron': patch
---

Fix `electron.keyboard.down()` and `electron.mouse.down()` losing held state across window switches, and reject additional engine-owned Electron launch flags and invalid env var names.
