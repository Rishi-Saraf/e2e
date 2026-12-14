---
'@e2e-dev/electron': patch
---

Add `electron({ hidden: true })`, which keeps the app's windows hidden and the app out of the macOS Dock, so a run never brings the app to the front. A run with `--headed` turns hiding off. Needs Electron 30 or newer.
