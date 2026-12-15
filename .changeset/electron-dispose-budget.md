---
'@e2e-dev/electron': patch
---

Fix Electron cleanup overrunning `cleanupTimeout`: an app that does not quit in time is now killed when the cleanup budget runs out or cleanup is interrupted.

Fix `context.screens()` pointing at a first or active screen it does not list when a window is replaced while the list is read.
