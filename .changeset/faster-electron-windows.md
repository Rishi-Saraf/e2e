---
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
---

Speed up `context.screens()`, `screen.back()`, and locator reads on Electron targets, especially in apps with several windows or large documents.
