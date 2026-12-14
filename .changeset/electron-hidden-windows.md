---
'@e2e-dev/electron': patch
---

Add `electron({ hidden: true })` to keep the app's windows hidden and hide the app from the macOS Dock, so runs never bring it to the front. Passing `--headed` turns hiding off. It needs Electron 30 or newer. CI tests Electron 45, and Electron 30.5.1 and 44.12.2 were checked by hand.

Setting `--inspect-brk-node`, `--inspect-port`, `--inspect-publish-uid`, or `--debug-port` in `app.launchArguments` now fails config validation with `INVALID_CONFIG`, with or without `hidden`. The engine opens the main process inspector itself.
