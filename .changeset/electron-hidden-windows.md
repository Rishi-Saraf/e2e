---
'@e2e-dev/electron': patch
---

Add `electron({ hidden: true })`, which keeps the app's windows hidden and the app out of the macOS Dock, so a run never brings the app to the front. A run with `--headed` turns hiding off. Needs Electron 30 or newer: CI tests Electron 45, and 30.5.1 and 44.12.2 were checked by hand.

`app.launchArguments` that set `--inspect-brk-node`, `--inspect-port`, `--inspect-publish-uid`, or `--debug-port` now fail config validation with `INVALID_CONFIG`, with or without `hidden`: the engine opens the main process's inspector itself.
